#if canImport(Network)
import Foundation
import Network

struct LinkHello: Codable {
    /// "fresh"＝はじめて（数字を見比べる）、"resume"＝続きから（見比べはやり直さない）
    var mode: String
    var tid: String?
}

struct LinkReady: Codable {
    var sid: String
    var port: Int
}

/// 受け取る側
final class LinkHost {
    struct Options {
        /// 近くの端末に見せる名前。nil なら名前を出さない（自動検査）
        var advertise: String?
        var txt: [String: String] = [:]
        /// 6 桁を人に見せて、同じかどうかの答えをもらう
        var confirm: (String) async -> Bool = { _ in true }
        /// 空いている容量（バイト）
        var freeSpace: () -> UInt64 = { .max }
        var gateRule = LinkGate.Rule()
        /// 試験の間は、1 回終わるたびに受け付けを開き直す（人が「受け取る」を押し直すかわり）。あとから setReopen で変えられる
        var reopen = false
        /// 試験の進行のやりとり（製品には無い）
        var onCtl: ((Data) async -> Data)?
        var onEvent: (String, [String: String]) -> Void = { _, _ in }
        var onState: (String) -> Void = { _ in }
        var timeout: TimeInterval = 20
    }

    /// 受け取りの途中で空きがなくならないように残しておく量
    static let spaceMargin: UInt64 = 50 << 20

    let receiver: LinkReceiver
    var options: Options
    private let lock = NSLock()
    private var gate: LinkGate
    private var busy = false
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

    func setReopen(_ on: Bool) {
        lock.lock(); defer { lock.unlock() }
        reopen = on
    }

    private func service() -> NWListener.Service? {
        options.advertise.map { NWListener.Service(name: $0, type: LinkProto.pairService, domain: nil, txtRecord: NWTXTRecord(options.txt)) }
    }

    func start() async throws {
        let l = try LinkListener(params: LinkNet.plain(.standard), service: service()) { [weak self] conn in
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

    private func track(_ ch: LinkChannel) {
        lock.lock()
        let dead = stopped
        if !dead { channels.append(ch) }
        lock.unlock()
        if dead { ch.cancel() }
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

    /// 人が「受け取る」を押した
    func openGate(rule: LinkGate.Rule? = nil) {
        lock.lock(); defer { lock.unlock() }
        if let rule { gate = LinkGate(rule: rule) } else { gate.open() }
    }

    var gateFails: Int { lock.lock(); defer { lock.unlock() }; return gate.fails }
    var gateClosed: Bool { lock.lock(); defer { lock.unlock() }; return gate.closed }
    /// いま 1 件を受け付けている最中か
    var isBusy: Bool { lock.lock(); defer { lock.unlock() }; return busy }

    private func gated<T>(_ f: (inout LinkGate) -> T) -> T {
        lock.lock(); defer { lock.unlock() }
        return f(&gate)
    }

    private func takeBusy() -> Bool {
        lock.lock(); defer { lock.unlock() }
        if busy { return false }
        busy = true
        return true
    }

    private func releaseBusy() {
        lock.lock(); defer { lock.unlock() }
        busy = false
    }

    private func now() -> TimeInterval { ProcessInfo.processInfo.systemUptime }

    private func refuse(_ ch: LinkChannel, _ why: String) async -> LinkError {
        try? await ch.send(LinkFrame(.bye, utf8(why)), timeout: 5)
        return LinkError.refused(why)
    }

    private func serve(_ conn: NWConnection) async {
        let ch = LinkChannel(conn)
        track(ch)
        defer { ch.cancel(); untrack(ch) }
        do {
            try await ch.open(timeout: options.timeout)
            let first = try await ch.receive(timeout: options.timeout)
            if first.kind == .ctl {
                let reply = await options.onCtl?(first.payload) ?? Data()
                try await ch.send(LinkFrame(.ctl, reply))
                _ = try? await ch.receive(timeout: 5) // 相手が読み終えて閉じるのを待つ
                return
            }
            guard first.kind == .hello else { throw LinkError.malformed("あいさつ") }
            let hello = try first.json(LinkHello.self)
            guard takeBusy() else { throw await refuse(ch, "使用中") }
            defer {
                receiver.close()
                releaseBusy()
                if gated({ _ in reopen }) { openGate() }
            }
            let v = try await session(ch, hello)
            options.onEvent("終わり", v)
        } catch {
            options.onEvent("失敗", ["理由": "\(error)"])
        }
    }

    private func session(_ ch: LinkChannel, _ hello: LinkHello) async throws -> [String: String] {
        let t0 = LinkNet.nowMs()
        let s: LinkSession
        var resumeTid: Data?
        if hello.mode == "resume" {
            guard let tid = hello.tid.flatMap({ Data(hex: $0) }), receiver.knows(tid) else { throw await refuse(ch, "知らない転送") }
            let key = try receiver.resumeKey(tid)
            let nb = randomBytes(32)
            try await ch.send(LinkFrame(.nonce, nb))
            let na = try await ch.expect(.nonce, timeout: options.timeout).payload
            guard na.count == 32 else { throw LinkError.malformed("使い捨ての値") }
            s = Pairing.resumeSession(resumeKey: key, na: na, nb: nb)
            resumeTid = tid
        } else if hello.mode == "fresh" {
            let answer = gated { $0.ask(at: now()) }
            guard answer == .show else { throw await refuse(ch, answer.rawValue) }
            do {
                let commit = try await ch.expect(.commit, timeout: options.timeout).payload
                let key = LinkKey()
                try await ch.send(LinkFrame(.pubB, key.pub))
                guard let r = unpack(try await ch.expect(.reveal, timeout: options.timeout).payload), r.count == 2, r[0].count == 32, r[1].count == 32 else { throw LinkError.malformed("鍵") }
                guard sameBytes(Pairing.commitment(pub: r[0], nonce: r[1]), commit) else { throw await refuse(ch, "約束ちがい") }
                let made = try Pairing.session(mine: key, their: r[0], aPub: r[0], bPub: key.pub)
                options.onEvent("数字", ["数字": made.digits])
                let mine = await options.confirm(made.digits)
                try await ch.send(LinkFrame(.verdict, Data([mine ? 1 : 0])))
                let theirs = try await ch.expect(.verdict, timeout: gated { $0.rule.wait } + 5).payload
                guard mine, theirs == Data([1]) else { throw LinkError.refused("数字が合わない") }
                s = made
                gated { $0.ok() }
            } catch {
                gated { $0.fail(at: now()) }
                throw error
            }
        } else {
            throw LinkError.malformed("あいさつの種類")
        }
        let tPair = LinkNet.nowMs()

        // 暗号つきの窓口を開く。鍵を持つ相手しかつながらない
        let inbox = LinkInbox<NWConnection>()
        let name = options.advertise == nil ? nil : NWListener.Service(name: s.sid, type: LinkProto.dataService)
        let dl = try LinkListener(params: LinkNet.secure(psk: s.psk, identity: utf8(s.sid), .standard), service: name) { inbox.offer($0) }
        try await dl.start()
        defer { dl.cancel() }
        try await ch.send(LinkFrame(.ready, json: LinkReady(sid: s.sid, port: Int(dl.port))))
        // 送る側がやめた（確かめの窓口を閉じた）ら、待つのをやめる
        Task { _ = try? await ch.receive(timeout: 3600); inbox.fail(LinkError.closed("相手がやめた")) }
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
        var v = try await receive(d, s, resumeTid)
        v["確かめまで ms"] = String(Int(tPair - t0))
        return v
    }

    private func receive(_ d: LinkChannel, _ s: LinkSession, _ resumeTid: Data?) async throws -> [String: String] {
        var v = d.path.merging(d.tls) { a, _ in a }
        let nb = randomBytes(32)
        try await d.send(LinkFrame(.nonce, nb))
        let f = try await d.receive(timeout: options.timeout)
        if f.kind == .bye {
            v["受け取り"] = "つなぐだけ"
            return v
        }
        guard f.kind == .catalog, let p = unpack(f.payload), p.count == 3, p[1].count == 32, p[2].count == 32 else { throw LinkError.malformed("目録") }
        let cat = try LinkCatalog(decoding: p[0])
        let na = p[1], proof = p[2]
        var have: [Int]
        do {
            if let tid = resumeTid {
                guard cat.tid == tid else { throw LinkError.refused("目録ちがい") }
                have = try receiver.resume(cat, na: na, nb: nb, proof: proof)
            } else {
                guard sameBytes(LinkCatalog.prove(key: s.resume, role: "send", na: na, nb: nb, catalog: cat), proof) else { throw LinkError.refused("相手ちがい") }
                have = cat.items.map { _ in 0 }
            }
            var left: UInt64 = 0
            for (n, item) in cat.items.enumerated() { left += item.size - min(item.size, UInt64(have[n]) * UInt64(cat.chunk)) }
            guard options.freeSpace() >= left + LinkHost.spaceMargin else { throw LinkError.refused("空きが足りない") }
            if resumeTid == nil { try receiver.start(cat, key: s.resume) }
        } catch LinkError.refused(let why) {
            throw await refuse(d, why)
        }
        let key = resumeTid == nil ? s.resume : try receiver.resumeKey(cat.tid)
        let counts = pack(have.map { u32(UInt32($0)) })
        try await d.send(LinkFrame(.have, pack(counts, LinkCatalog.prove(key: key, role: "recv", na: na, nb: nb, catalog: cat))))
        v["続きから"] = have.map(String.init).joined(separator: ",")

        let t0 = LinkNet.nowMs()
        let base = LinkMemory.footprint()
        var peak = base, got = 0, bytes = 0
        loop: while true {
            let f = try await d.receive(timeout: options.timeout)
            switch f.kind {
            case .chunk:
                let c = try f.chunkParts()
                let r = try receiver.put(item: c.item, index: c.index, data: c.data)
                guard r == .ok else { throw await refuse(d, "区切りが合わない") }
                got += 1
                bytes += c.data.count
                if got % 16 == 0 {
                    peak = max(peak, LinkMemory.footprint())
                    options.onEvent("進み", ["受け取った": String(bytes), "全部": String(cat.totalSize)])
                }
            case .done:
                break loop
            case .bye:
                throw LinkError.closed("相手がやめた")
            default:
                throw LinkError.malformed("順番")
            }
        }
        let out = try receiver.finish()
        let sec = (LinkNet.nowMs() - t0) / 1000
        v["受け取り"] = "完了"
        v["受け取った量"] = String(bytes)
        v["受け取り 秒"] = String(format: "%.2f", sec)
        v["メモリの増え MB"] = String(format: "%.1f", Double(peak - min(peak, base)) / 1_048_576)
        v["置き場"] = out.lastPathComponent
        try await d.send(LinkFrame(.done, json: v))
        _ = try? await d.receive(timeout: 5) // 相手が読み終えて閉じるのを待つ
        return v
    }
}
#endif
