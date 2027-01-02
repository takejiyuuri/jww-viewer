#if canImport(Network)
import Foundation
import Network

struct LinkHello: Codable {
    /// "fresh"＝はじめて（数字を見比べる）、"resume"＝続きから（見比べはやり直さない）
    var mode: String
    /// 転送の番号（送る側が、でたらめに作る 16 バイト）。知られてもよい値
    var tid: String
    /// 送る側が名のる名前（はじめてのときだけ）
    var name: String?
}

struct LinkReady: Codable {
    var sid: String
    var port: Int
}

/// 受け取るかどうかの、人の答え。6 桁が同じだったこととは別に聞く
public enum LinkConsent: Equatable {
    /// 受け取る。skip は、もう持っているので送ってもらわない品の番号
    case accept(skip: Set<Int>)
    case decline
}

/// 検査のための指定：ここまで進んだら止める（アプリが急に終了したのと同じ）
enum LinkCut: Equatable {
    /// 6 桁を両方が確かめた直後（暗号の窓口を開く前）
    case paired
    /// 暗号の窓口が開いた直後（目録を送る前）
    case secure
    /// 目録を送った（受け取った）直後。同意の前
    case offered
    /// 同意の直後（区切りを 1 つも送る前）
    case accepted
    /// この数の区切りを送った（受け取った）あと
    case chunks(Int)
    /// 全部の区切りを送った（受け取った）あと、「終わり」の前
    case allSent
    /// 送る側：「終わり」を送ったあと、返事を読む前。受け取る側：受け取り済みにしたあと、「届きました」を返す前
    case finished
}

/// 受け取る側
final class LinkHost {
    struct Options {
        /// 近くの端末に見せる名前。nil なら名前を出さない（自動検査）
        var advertise: String?
        var txt: [String: String] = [:]
        var route: LinkRoute = .noCell
        /// 6 桁と相手の名前を人に見せて、同じかどうかの答えをもらう
        var confirm: (String, String) async -> Bool = { _, _ in true }
        /// 届くものを人に見せて、受け取るかどうかの答えをもらう。相手がいなくなったら、この問いは取り消される（Task の取り消し）
        var consent: (LinkCatalog, String) async -> LinkConsent = { _, _ in .accept(skip: []) }
        /// 続きの申し込みを、いま受けてよいか（アプリを開き直したあとは、人が「続きを受け取る」を押すまで受けない）
        var mayResume: (Data) -> Bool = { _ in true }
        /// 空いている容量（バイト）
        var freeSpace: () -> UInt64 = { .max }
        var gateRule = LinkGate.Rule()
        /// 1 回終わるたびに、はじめての申し込みの受け付けを開き直す（検査用）
        var reopen = false
        var onEvent: (String, [String: String]) -> Void = { _, _ in }
        var onState: (String) -> Void = { _ in }
        var timeout: TimeInterval = 20
        /// 受け取っている間、この秒数 1 バイトも届かなければ、切れたとみなして片づける
        var idle: TimeInterval = 8
        /// 人の「受け取る」を待つ秒数
        var consentWait: TimeInterval = 120
        /// 検査用
        var cut: LinkCut?
        /// 検査用：受け取り終える（まとめて移す）直前に待つ
        var beforeFinish: (() async -> Void)?
    }

    /// 受け取りの途中で空きがなくならないように残しておく量
    static let spaceMargin: UInt64 = 50 << 20

    /// いま進んでいる 1 件
    private final class Live {
        let tid: Data
        var channels: [LinkChannel] = []
        var data: LinkChannel?
        let ended = LinkInbox<Bool>()
        init(tid: Data) { self.tid = tid }
    }

    let receiver: LinkReceiver
    var options: Options
    private let lock = NSLock()
    private var gate: LinkGate
    private var live: Live?
    private var reopen = false
    private var listener: LinkListener?
    private var channels: [LinkChannel] = []
    private var stopped = false
    private(set) var port: UInt16 = 0

    init(receiver: LinkReceiver, options: Options = Options()) {
        self.receiver = receiver
        self.options = options
        gate = LinkGate(rule: options.gateRule)
        reopen = options.reopen
    }

    private func service() -> NWListener.Service? {
        options.advertise.map { NWListener.Service(name: $0, type: LinkProto.pairService, domain: nil, txtRecord: NWTXTRecord(options.txt)) }
    }

    func start() async throws {
        let l = try LinkListener(params: LinkNet.plain(options.route), service: service()) { [weak self] conn in
            guard let self else { conn.cancel(); return }
            Task { await self.serve(conn) }
        }
        l.onState = options.onState
        try await l.start()
        listener = l
        port = l.port
    }

    /// 窓口を閉じ、進んでいる通信も切る（アプリが終了したときと同じ）
    func stop() {
        listener?.cancel()
        listener = nil
        lock.lock()
        stopped = true
        let all = channels
        channels = []
        lock.unlock()
        all.forEach { $0.cancel() }
    }

    /// 休む（画面が閉じた・ほかのアプリに切り替えた）。相手に「休みます」と知らせてから、窓口と通信を閉じる。届いた分は残る
    func pause() async {
        let (l, d) = locked { (live, live?.data) }
        if let l, let d {
            try? await d.send(LinkFrame(.pause), timeout: 2)
            // 相手が読んで閉じるのを少し待つ（すぐ閉じると、知らせが届く前に「切れた」ように見える）
            _ = try? await l.ended.take(timeout: 1.5)
        }
        stop()
    }

    /// やめる。相手に知らせて、続きの鍵と途中のデータを消す
    func cancel(_ tid: Data) async {
        let (l, d) = locked { () -> (Live?, LinkChannel?) in
            let l = live?.tid == tid ? live : nil
            return (l, l?.data)
        }
        if let l {
            if let d { try? await d.send(LinkFrame(.bye, utf8(LinkWhy.cancelled)), timeout: 2) }
            if (try? await l.ended.take(timeout: 1.5)) == nil {
                locked { l.channels }.forEach { $0.cancel() }
                _ = try? await l.ended.take(timeout: 5)
            }
        }
        receiver.discard(tid)
    }

    private func track(_ ch: LinkChannel) {
        lock.lock()
        let dead = stopped
        if !dead { channels.append(ch) }
        lock.unlock()
        if dead { ch.cancel() }
    }

    /// この通信を、進んでいる 1 件のものとして覚える（引き継ぎのときに切るため）
    private func attach(_ ch: LinkChannel, to l: Live, data: Bool = false) {
        lock.lock(); defer { lock.unlock() }
        l.channels.append(ch)
        if data { l.data = ch }
    }

    private func untrack(_ ch: LinkChannel) {
        lock.lock(); defer { lock.unlock() }
        channels.removeAll { $0 === ch }
    }

    /// 近くの端末に見せる知らせを書き換える
    func setTXT(_ txt: [String: String]) {
        options.txt = txt
        listener?.setService(service())
    }

    /// 人が「受け取る」の画面を開いた
    func openGate(rule: LinkGate.Rule? = nil) {
        lock.lock(); defer { lock.unlock() }
        if let rule { gate = LinkGate(rule: rule) } else { gate.open() }
    }

    var gateFails: Int { lock.lock(); defer { lock.unlock() }; return gate.fails }
    var gateClosed: Bool { lock.lock(); defer { lock.unlock() }; return gate.closed }
    /// いま 1 件を受け付けている最中か
    var isBusy: Bool { lock.lock(); defer { lock.unlock() }; return live != nil }

    private func locked<T>(_ f: () -> T) -> T {
        lock.lock(); defer { lock.unlock() }
        return f()
    }

    private func gated<T>(_ f: (inout LinkGate) -> T) -> T {
        lock.lock(); defer { lock.unlock() }
        return f(&gate)
    }

    /// 1 件ぶんの場所を取る。ほかの 1 件が進んでいれば nil
    private func claim(_ tid: Data) -> Live? {
        lock.lock(); defer { lock.unlock() }
        if live != nil || stopped { return nil }
        let l = Live(tid: tid)
        live = l
        return l
    }

    private func release(_ l: Live) {
        receiver.close()
        lock.lock()
        if live === l { live = nil }
        let again = reopen
        lock.unlock()
        if again { openGate() }
        l.ended.offer(true)
    }

    private func liveTid() -> Data? { lock.lock(); defer { lock.unlock() }; return live?.tid }

    /// 同じ転送の前の通信が残っていれば切り、片づくのを待ってから場所を取る。
    /// 呼んでよいのは、相手が続きの鍵を持っていると確かめたあとだけ
    private func takeover(_ tid: Data) async -> Live? {
        if let old = locked({ live }) {
            guard old.tid == tid else { return nil }
            locked { old.channels }.forEach { $0.cancel() }
            _ = try? await old.ended.take(timeout: 5)
        }
        return claim(tid)
    }

    private func now() -> TimeInterval { ProcessInfo.processInfo.systemUptime }

    private func refuse(_ ch: LinkChannel, _ why: String) async -> LinkError {
        // 空きの量から分かったことは、端末の外へ出さない（Apple の決まり：空き容量を見る理由 E174.1）。
        // 相手には「受け取れない」とだけ伝え、空きが足りないことは、この端末の画面にだけ出す
        let wire = why == LinkWhy.noSpace ? LinkWhy.cannot : why
        try? await ch.send(LinkFrame(.bye, utf8(wire)), timeout: 5)
        return LinkError.refused(why)
    }

    /// 検査用：アプリが急に終了したのと同じように、全部を切る
    private func die(at c: LinkCut) throws {
        guard options.cut == c else { return }
        stop()
        throw LinkError.closed("検査で止めた")
    }

    private func serve(_ conn: NWConnection) async {
        let ch = LinkChannel(conn)
        track(ch)
        var mine: Live?
        var tidHex = ""
        do {
            try await ch.open(timeout: options.timeout)
            let first = try await ch.receive(timeout: options.timeout)
            guard first.kind == .hello else { throw LinkError.malformed("あいさつ") }
            let hello = try first.json(LinkHello.self)
            guard let tid = Data(hex: hello.tid), tid.count == 16 else { throw LinkError.malformed("番号") }
            tidHex = tid.hex
            mine = claim(tid)
            // 同じ転送の前の通信が、ちょうどいま終わった所なら、もう一度場所を取る（「使用中」と断らない）
            if mine == nil, hello.mode == "resume", liveTid() == nil { mine = claim(tid) }
            if let m = mine {
                attach(ch, to: m)
            } else {
                // 同じ転送の続きなら、相手を確かめたあとで前の通信を引き継ぐ。それ以外は断る
                guard hello.mode == "resume", liveTid() == tid else { throw await refuse(ch, LinkWhy.busy) }
            }
            let v = try await session(ch, hello, tid, &mine)
            options.onEvent("終わり", v.merging(["番号": tidHex]) { a, _ in a })
        } catch {
            var v = ["理由": "\(error)", "種類": LinkWhy.kind(error), "番号": tidHex]
            if case LinkError.refused(let why) = error { v["わけ"] = why }
            if case LinkError.paused(let who) = error { v["わけ"] = who }
            options.onEvent("失敗", v)
        }
        ch.cancel()
        untrack(ch)
        if let m = mine { release(m) }
    }

    private func session(_ ch: LinkChannel, _ hello: LinkHello, _ tid: Data, _ mine: inout Live?) async throws -> [String: String] {
        let t0 = LinkNet.nowMs()
        let s: LinkSession
        let key: Data
        var already = false
        if hello.mode == "resume" {
            if let sv = receiver.saved(tid) {
                guard options.mayResume(tid) else { throw await refuse(ch, LinkWhy.notNow) }
                key = sv.key
            } else if let f = receiver.finishedKey(tid) {
                // 受け取り終わっている。相手を確かめてから「もう届いています」と答える
                key = f.key
                already = true
            } else {
                throw await refuse(ch, LinkWhy.unknown)
            }
            let nb = randomBytes(32)
            try await ch.send(LinkFrame(.nonce, nb))
            let na = try await ch.expect(.nonce, timeout: options.timeout).payload
            guard na.count == 32 else { throw LinkError.malformed("使い捨ての値") }
            s = Pairing.resumeSession(resumeKey: key, na: na, nb: nb)
        } else if hello.mode == "fresh" {
            let answer = gated { $0.ask(at: now()) }
            guard answer == .show else { throw await refuse(ch, answer.rawValue) }
            let peer = String((hello.name ?? "").prefix(64))
            do {
                let commit = try await ch.expect(.commit, timeout: options.timeout).payload
                let k = LinkKey()
                try await ch.send(LinkFrame(.pubB, k.pub))
                guard let r = unpack(try await ch.expect(.reveal, timeout: options.timeout).payload), r.count == 2, r[0].count == 32, r[1].count == 32 else { throw LinkError.malformed("鍵") }
                guard sameBytes(Pairing.commitment(pub: r[0], nonce: r[1]), commit) else { throw await refuse(ch, "約束ちがい") }
                let made = try Pairing.session(mine: k, their: r[0], aPub: r[0], bPub: k.pub)
                options.onEvent("数字", ["数字": made.digits, "相手": peer, "番号": tid.hex])
                let ok = await options.confirm(made.digits, peer)
                try await ch.send(LinkFrame(.verdict, Data([ok ? 1 : 0])))
                let theirs = try await ch.expect(.verdict, timeout: gated { $0.rule.wait } + 5).payload
                guard ok, theirs == Data([1]) else { throw LinkError.refused(LinkWhy.digits) }
                // 両方が確かめた。ここで続きの鍵を書く。このあとどこで切れても、同じ相手となら 6 桁をやり直さずに続けられる。
                // 受け取ることへの同意は、まだもらっていない（別に聞く）
                try receiver.pair(tid, key: made.resume, peer: peer)
                s = made
                key = made.resume
                gated { $0.ok() }
            } catch {
                gated { $0.fail(at: now()) }
                throw error
            }
            try die(at: .paired)
        } else {
            throw LinkError.malformed("あいさつの種類")
        }
        let tPair = LinkNet.nowMs()

        // 暗号つきの窓口を開く。鍵を持つ相手しかつながらない
        let inbox = LinkInbox<NWConnection>()
        let name = options.advertise == nil ? nil : NWListener.Service(name: s.sid, type: LinkProto.dataService)
        let dl = try LinkListener(params: LinkNet.secure(psk: s.psk, identity: utf8(s.sid), options.route), service: name) { inbox.offer($0) }
        try await dl.start()
        defer { dl.cancel() }
        try await ch.send(LinkFrame(.ready, json: LinkReady(sid: s.sid, port: Int(dl.port))))
        // 送る側がやめた（確かめの窓口を閉じた）ら、待つのをやめる
        Task { _ = try? await ch.receive(timeout: 24 * 3600); inbox.fail(LinkError.closed("相手がやめた")) }
        let until = now() + options.timeout
        var data: LinkChannel?
        while data == nil {
            // 鍵の合わない接続が先に来ても、時間内は本物を待つ
            let c = LinkChannel(try await inbox.take(timeout: max(0.1, until - now())))
            do { try await c.open(timeout: 10); data = c } catch { c.cancel() }
        }
        let d = data!
        track(d)
        defer { d.cancel(); untrack(d) }
        // ここまで来た相手は、続きの鍵を持っている。同じ転送の前の通信が残っていれば、待たずに引き継ぐ
        if mine == nil {
            mine = await takeover(tid)
            guard let m = mine else { throw await refuse(d, LinkWhy.busy) }
            attach(ch, to: m)
            // 引き継ぎを待つ間に、前の通信が受け取り終えていることがある（送る側が最後の区切りを送った直後に終了して、
            // すぐ続きを申し込んだとき）。あいさつの時に読んだ「途中」はもう無く、同じ鍵の「受け取り終わった控え」がある。
            // 「知らない転送」と断らずに、「もう届いています」と答える
            if !already, receiver.saved(tid) == nil, let f = receiver.finishedKey(tid), sameBytes(f.key, key) { already = true }
        }
        if let m = mine { attach(d, to: m, data: true) }
        try die(at: .secure)
        var v = try await receive(d, tid, key, already)
        v["確かめまで ms"] = String(Int(tPair - t0))
        return v
    }

    /// 相手を待たせている間（人の答え・残っている分の確かめ）、2 秒おきに「まだいます」を送る
    private func keepAlive(_ d: LinkChannel) -> Task<Void, Never> {
        Task {
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 2_000_000_000)
                if Task.isCancelled { break }
                try? await d.send(LinkFrame(.wait), timeout: 5)
            }
        }
    }

    /// 人の答えを待つ。相手がいなくなったら、問いを取り消す
    private func ask(_ pump: LinkPump, _ d: LinkChannel, _ cat: LinkCatalog, _ peer: String) async throws -> LinkConsent {
        let race = LinkInbox<Result<LinkConsent, Error>>()
        let consent = options.consent
        let asking = Task { race.offer(.success(await consent(cat, peer))) }
        pump.watch { e in
            // 先に「相手がいなくなった」を入れる。取り消されたあとに出た答えは、使わない
            race.offer(.failure(e))
            asking.cancel()
        }
        defer { pump.unwatch() }
        do {
            return try await race.take(timeout: options.consentWait).get()
        } catch LinkError.timeout {
            asking.cancel()
            // 答えが無いまま時間が過ぎた。同意は書かない。続きの申し込みが来たら、もう一度聞く
            throw LinkError.refused(LinkWhy.noAnswer)
        } catch {
            asking.cancel()
            throw error
        }
    }

    private func receive(_ d: LinkChannel, _ tid: Data, _ key: Data, _ already: Bool) async throws -> [String: String] {
        var v = d.path.merging(d.tls) { a, _ in a }
        let pump = LinkPump(d)
        let nb = randomBytes(32)
        try await d.send(LinkFrame(.nonce, nb))
        let f = try await pump.next(idle: options.timeout)
        if f.kind == .bye {
            // つないだだけでやめた。書いたばかりの続きの鍵は残さない
            if !already, receiver.saved(tid)?.bind == nil { receiver.discard(tid) }
            v["受け取り"] = "つなぐだけ"
            return v
        }
        if f.kind == .pause { throw LinkPump.meaning(f) }
        guard f.kind == .catalog, let p = unpack(f.payload), p.count == 3, p[1].count == 32, p[2].count == 32 else { throw LinkError.malformed("目録") }
        let cat = try LinkCatalog(decoding: p[0])
        let na = p[1], proof = p[2]
        // 相手・転送の番号・送る中身を、書き留めたものと照らし合わせる
        guard cat.tid == tid else { throw await refuse(d, LinkWhy.changed) }
        guard sameBytes(LinkCatalog.prove(key: key, role: "send", na: na, nb: nb, catalog: cat), proof) else { throw await refuse(d, LinkWhy.stranger) }
        if already {
            guard let fin = receiver.finishedKey(tid), sameBytes(fin.bind, cat.bind) else { throw await refuse(d, LinkWhy.changed) }
            v["受け取り"] = "完了"
            v["前に受け取り済み"] = "はい"
            try await d.send(LinkFrame(.done, json: v))
            _ = try? await pump.next(idle: 5)
            return v
        }
        let have: [Int]
        let alive = keepAlive(d)
        do {
            defer { alive.cancel() }
            let sv = try receiver.offer(cat)
            try die(at: .offered)
            if !sv.consented {
                // 同意の前に空きを確かめる。足りなければ、人に聞く前に断る
                guard options.freeSpace() >= cat.totalSize + LinkHost.spaceMargin else {
                    receiver.discard(tid)
                    throw LinkError.refused(LinkWhy.noSpace)
                }
                options.onEvent("目録", ["相手": sv.peer, "番号": tid.hex])
                switch try await ask(pump, d, cat, sv.peer) {
                case .decline:
                    receiver.discard(tid)
                    throw LinkError.refused(LinkWhy.declined)
                case .accept(let skip):
                    try receiver.accept(tid, skip: skip)
                }
            }
            try die(at: .accepted)
            have = try receiver.begin(cat)
            var left: UInt64 = 0
            for (n, item) in cat.items.enumerated() { left += item.size - min(item.size, UInt64(have[n]) * UInt64(cat.chunk)) }
            guard options.freeSpace() >= left + LinkHost.spaceMargin else { throw LinkError.refused(LinkWhy.noSpace) }
        } catch LinkError.refused(let why) {
            // 答えを待っている間に、相手がやめた。続きの鍵と途中のデータを消す
            if why == LinkWhy.cancelled { receiver.discard(tid) }
            throw await refuse(d, why)
        }
        let counts = pack(have.map { u32(UInt32($0)) })
        try await d.send(LinkFrame(.have, pack(counts, LinkCatalog.prove(key: key, role: "recv", na: na, nb: nb, catalog: cat))))
        v["続きから"] = have.map(String.init).joined(separator: ",")

        var held: UInt64 = 0
        for (n, item) in cat.items.enumerated() { held += min(item.size, UInt64(have[n]) * UInt64(cat.chunk)) }
        let total = cat.totalSize
        options.onEvent("始まり", v.merging(["受け取った": String(held), "全部": String(total), "番号": tid.hex]) { a, _ in a })
        let t0 = LinkNet.nowMs()
        let base = LinkMemory.footprint()
        var peak = base, got = 0, bytes = 0
        loop: while true {
            let f = try await pump.next(idle: options.idle)
            switch f.kind {
            case .chunk:
                let c = try f.chunkParts()
                let r = try receiver.put(item: c.item, index: c.index, data: c.data)
                guard r == .ok else { throw await refuse(d, LinkWhy.badChunk) }
                got += 1
                bytes += c.data.count
                if got % 8 == 0 {
                    peak = max(peak, LinkMemory.footprint())
                    options.onEvent("進み", ["受け取った": String(held + UInt64(bytes)), "全部": String(total), "番号": tid.hex])
                }
                try die(at: .chunks(got))
            case .ping, .wait:
                continue
            case .done:
                break loop
            case .pause:
                throw LinkPump.meaning(f)
            case .bye:
                let why = String(data: f.payload, encoding: .utf8) ?? ""
                // 相手がやめた。続きの鍵と途中のデータを消す
                if why == LinkWhy.cancelled { receiver.discard(tid) }
                throw LinkError.refused(why)
            default:
                throw LinkError.malformed("順番")
            }
        }
        try die(at: .allSent)
        await options.beforeFinish?()
        let out: URL
        do {
            out = try receiver.finish()
        } catch LinkError.refused(let why) {
            throw await refuse(d, why)
        }
        try die(at: .finished)
        let sec = (LinkNet.nowMs() - t0) / 1000
        v["受け取り"] = "完了"
        v["受け取った量"] = String(bytes)
        v["受け取り 秒"] = String(format: "%.2f", sec)
        v["メモリの増え MB"] = String(format: "%.1f", Double(peak - min(peak, base)) / 1_048_576)
        v["置き場"] = out.lastPathComponent
        try await d.send(LinkFrame(.done, json: v))
        _ = try? await pump.next(idle: 5) // 相手が読み終えて閉じるのを待つ
        return v
    }
}

/// 断る・やめるときに相手へ送る理由（決まった言葉だけ。画面の文は、使うアプリが決める）
public enum LinkWhy {
    public static let busy = "使用中"
    public static let unknown = "知らない転送"
    public static let notNow = "いまは受けない"
    public static let changed = "目録ちがい"
    public static let stranger = "相手ちがい"
    public static let digits = "数字が合わない"
    /// 空きが足りない。この端末の中だけで使う（相手には cannot を送る）
    public static let noSpace = "空きが足りない"
    /// 受け取れない（理由は言わない）
    public static let cannot = "受け取れない"
    public static let declined = "受け取らない"
    public static let noAnswer = "答えがなかった"
    public static let cancelled = "やめた"
    public static let badChunk = "区切りが合わない"

    /// 失敗の種類（画面の出し分けに使う）
    static func kind(_ e: Error) -> String {
        switch e as? LinkError {
        case .paused?: return "休み"
        case .refused?: return "断り"
        case .timeout?, .closed?: return "切れた"
        default: return "ほか"
        }
    }
}
#endif
