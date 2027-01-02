#if canImport(Network)
import Foundation
import Network

/// 送るもの。files は目録の品と同じ順
struct LinkOffer {
    var catalog: LinkCatalog
    var files: [URL]

    /// ファイルから目録を作る。kinds・names・notes は files と同じ順
    init(tid: Data, chunk: UInt32, files: [URL], kinds: [String], names: [String], notes: [String]? = nil) throws {
        var items: [LinkItem] = []
        for (n, f) in files.enumerated() { items.append(try LinkItem(kind: kinds[n], name: names[n], note: notes?[n] ?? "", file: f, chunk: chunk)) }
        catalog = LinkCatalog(tid: tid, chunk: chunk, items: items)
        self.files = files
    }

    init(catalog: LinkCatalog, files: [URL]) {
        self.catalog = catalog
        self.files = files
    }
}

/// 送る側の 1 回ぶんの通信
final class LinkClient {
    struct Options {
        /// 受け取る側に名のる名前
        var name = ""
        var route: LinkRoute = .noCell
        var interface: NWInterface?
        /// 暗号つきの窓口の場所。実機では名前（sid）で探す。自動検査では番号（port）でつなぐ
        var dataEndpoint: (String, UInt16) -> NWEndpoint = { sid, _ in .service(name: sid, type: LinkProto.dataService, domain: "local.", interface: nil) }
        var confirm: (String) async -> Bool = { _ in true }
        var timeout: TimeInterval = 20
        /// 最初につながるまでを待つ秒数（直接の道だけを短く試すとき）。nil なら timeout と同じ
        var openTimeout: TimeInterval?
        /// 送っている間、この秒数 1 バイトも届かなければ（相手の答えを待っているとき）、切れたとみなす
        var idle: TimeInterval = 8
        /// 相手の人が「受け取る」を押すのを待つ秒数
        var consentWait: TimeInterval = 150
        /// 届いたバイト数（前に届いていた分も入れる）と、全部のバイト数
        var onProgress: (UInt64, UInt64) -> Void = { _, _ in }
        /// いま何をしているか（connecting／digits／answer／secure／offered／sending／closing）
        var onState: (String) -> Void = { _ in }
        /// 実際に通っている道と暗号のようす（暗号の窓口が開いたとき）
        var onPath: ([String: String]) -> Void = { _ in }
        /// 続きから送るための鍵が決まったとき（6 桁を両方が確かめた直後。アプリが終了しても続けられるように、すぐ保存する）
        var onKey: (Data) -> Void = { _ in }
        // ここから下は検査のための指定
        /// ここまで進んだら、だまって切る（アプリが急に終了したのと同じ）
        var cut: LinkCut?
        /// ここまで進んだら、切らずに黙る（急に消えたのに、切れたことが相手に伝わらないとき）
        var stall: LinkCut?
        /// わざと違う鍵で暗号の窓口につなぐ
        var wrongKey = false
        /// 暗号の窓口が開いたら、何も送らずに終わる
        var connectOnly = false
        /// 区切りを 1 つ送るごとに待つ秒数
        var pace: TimeInterval = 0
    }

    struct Outcome {
        /// 最後まで送れて、受け取る側が「そろった」と答えた
        var finished = false
        /// 受け取る側は、前の回でもう受け取り終わっていた（「届きました」の知らせだけが届いていなかった）
        var already = false
        /// 検査の指定どおり、途中で切った
        var cut = false
        /// 続きから送るときに使う鍵（はじめての回に決まる）
        var resumeKey: Data?
        var digits = ""
        var sent = 0
        var v: [String: String] = [:]
    }

    var options: Options
    private let pausing = LinkBoxed(false)
    private let switching = LinkBoxed(false)
    private let cancelling = LinkBoxed(false)
    private let chans = LinkBoxed<[LinkChannel]>([])

    init(options: Options = Options()) { self.options = options }

    /// 休む（画面が閉じた・ほかのアプリに切り替えた）。次の区切りの前に、相手に「休みます」と知らせて閉じる
    func pause() { pausing.value = true }

    /// 道を選び直すために、いったん閉じる。次の区切りの前に、相手に「すぐ戻ります」と知らせる
    func handover() { switching.value = true }

    /// やめる。次の区切りの前に、相手に知らせて閉じる
    func cancel() { cancelling.value = true }

    /// いますぐ切る（相手に知らせる間もないとき）
    func drop() { chans.value.forEach { $0.cancel() } }

    private func hit(_ c: LinkCut, _ chs: [LinkChannel]) async throws -> Bool {
        if options.stall == c {
            // 通信は開いたまま、何もしない。外から止められるまで待つ
            try await Task.sleep(nanoseconds: 3600 * 1_000_000_000)
        }
        guard options.cut == c else { return false }
        chs.forEach { $0.cancel() }
        return true
    }

    /// 自分から休む・やめるの指定が出ていれば、相手に知らせて閉じる
    private func giveWay(_ d: LinkChannel) async throws {
        if cancelling.value {
            try? await d.send(LinkFrame(.bye, utf8(LinkWhy.cancelled)), timeout: 2)
            throw LinkError.refused(LinkWhy.cancelled + "（自分）")
        }
        if pausing.value {
            try? await d.send(LinkFrame(.pause), timeout: 2)
            throw LinkError.paused("自分")
        }
        if switching.value {
            try? await d.send(LinkFrame(.pause, utf8("switch")), timeout: 2)
            throw LinkError.paused("自分・道")
        }
    }

    /// 送っている最中に通信が閉じたとき。相手が「休みます」「やめます」と言ってから閉じたのなら、そちらを理由にする
    private func reason(_ error: Error, _ pump: LinkPump) async -> Error {
        for _ in 0..<10 {
            if let e = pump.gone as? LinkError {
                switch e {
                case .paused, .refused: return e
                default: break
                }
            }
            try? await Task.sleep(nanoseconds: 30_000_000)
        }
        return error
    }

    /// pair は相手の「確かめの窓口」。resumeKey を渡すと、数字の見比べをせずに続きから送る
    func run(to pair: NWEndpoint, offer: LinkOffer?, resumeKey: Data? = nil) async throws -> Outcome {
        var out = Outcome()
        let t0 = LinkNet.nowMs()
        options.onState("connecting")
        let ch = LinkChannel(NWConnection(to: pair, using: LinkNet.plain(options.route, options.interface)))
        chans.value.append(ch)
        defer { ch.cancel() }
        try await ch.open(timeout: options.openTimeout ?? options.timeout)
        let tOpen = LinkNet.nowMs()
        for (k, x) in ch.path { out.v["確かめ・" + k] = x }
        let tid = offer?.catalog.tid ?? randomBytes(16)

        let s: LinkSession
        if let key = resumeKey, offer != nil {
            try await ch.send(LinkFrame(.hello, json: LinkHello(mode: "resume", tid: tid.hex, name: nil)))
            let nb = try await ch.expect(.nonce, timeout: options.timeout).payload
            guard nb.count == 32 else { throw LinkError.malformed("使い捨ての値") }
            let na = randomBytes(32)
            try await ch.send(LinkFrame(.nonce, na))
            s = Pairing.resumeSession(resumeKey: key, na: na, nb: nb)
        } else {
            try await ch.send(LinkFrame(.hello, json: LinkHello(mode: "fresh", tid: tid.hex, name: String(options.name.prefix(64)))))
            let key = LinkKey(), nonce = randomBytes(32)
            try await ch.send(LinkFrame(.commit, Pairing.commitment(pub: key.pub, nonce: nonce)))
            let bPub = try await ch.expect(.pubB, timeout: options.timeout).payload
            try await ch.send(LinkFrame(.reveal, pack(key.pub, nonce)))
            s = try Pairing.session(mine: key, their: bPub, aPub: key.pub, bPub: bPub)
            out.digits = s.digits
            options.onState("digits")
            let mine = await options.confirm(s.digits)
            try await ch.send(LinkFrame(.verdict, Data([mine ? 1 : 0])))
            guard mine else { throw LinkError.refused(LinkWhy.digits) }
            options.onState("answer")
            let theirs = try await ch.expect(.verdict, timeout: 40).payload
            guard theirs == Data([1]) else { throw LinkError.refused(LinkWhy.digits) }
            // 両方が確かめた。ここで続きの鍵を残す（受け取る側も、同じ時点で書く）
            options.onKey(s.resume)
        }
        out.resumeKey = s.resume
        let tPair = LinkNet.nowMs()
        if try await hit(.paired, [ch]) { out.cut = true; return out }

        let ready = try await ch.expect(.ready, timeout: options.timeout).json(LinkReady.self)
        guard ready.sid == s.sid, let port = UInt16(exactly: ready.port) else { throw LinkError.malformed("窓口の知らせ") }
        let psk = options.wrongKey ? randomBytes(32) : s.psk
        let params = LinkNet.secure(psk: psk, identity: utf8(s.sid), options.route, options.interface)
        let d = LinkChannel(NWConnection(to: options.dataEndpoint(ready.sid, port), using: params))
        chans.value.append(d)
        defer { d.cancel() }
        try await d.open(timeout: options.timeout)
        let tSecure = LinkNet.nowMs()
        for (k, x) in d.path.merging(d.tls, uniquingKeysWith: { a, _ in a }) { out.v[k] = x }
        out.v["つながるまで ms"] = String(Int(tOpen - t0))
        out.v["確かめまで ms"] = String(Int(tPair - tOpen))
        out.v["暗号の窓口まで ms"] = String(Int(tSecure - tPair))
        options.onState("secure")
        options.onPath(out.v)
        let both = [ch, d]
        if try await hit(.secure, both) { out.cut = true; return out }

        let pump = LinkPump(d)
        let nb = try await pump.expect(.nonce, idle: options.timeout).payload
        guard nb.count == 32 else { throw LinkError.malformed("使い捨ての値") }
        guard let offer, !options.connectOnly else {
            try await d.send(LinkFrame(.bye, utf8("つなぐだけ")))
            _ = try? await pump.next(idle: 5)
            out.finished = true
            return out
        }
        let cat = offer.catalog
        let na = randomBytes(32)
        let proofKey = resumeKey ?? s.resume
        try await d.send(LinkFrame(.catalog, pack(cat.encoded(), na, LinkCatalog.prove(key: proofKey, role: "send", na: na, nb: nb, catalog: cat))))
        options.onState("offered")
        if try await hit(.offered, both) { out.cut = true; return out }

        // 相手の人が「受け取る」を押すのを待つ。待っている間、相手は「まだいます」を送ってくる
        var answer: LinkFrame?
        let tAsk = ProcessInfo.processInfo.systemUptime
        while answer == nil {
            try await giveWay(d)
            let left = options.consentWait - (ProcessInfo.processInfo.systemUptime - tAsk)
            let f = try await pump.next(idle: options.idle, limit: max(0.1, left))
            switch f.kind {
            case .wait, .ping: continue
            case .bye, .pause: throw LinkPump.meaning(f)
            case .have, .done: answer = f
            default: throw LinkError.malformed("順番（\(f.kind) が来た）")
            }
        }
        if answer!.kind == .done {
            // 前の回で、もう受け取り終わっていた
            let theirs = try answer!.json([String: String].self)
            for (k, x) in theirs { out.v["受・" + k] = x }
            out.finished = theirs["受け取り"] == "完了"
            out.already = true
            return out
        }
        guard let h = unpack(answer!.payload), h.count == 2, let counts = unpack(h[0]), counts.count == cat.items.count else { throw LinkError.malformed("持っている数") }
        // 受け取る側も、同じ鍵を持つ相手かを確かめる
        guard sameBytes(LinkCatalog.prove(key: proofKey, role: "recv", na: na, nb: nb, catalog: cat), h[1]) else { throw LinkError.refused("受け取る側の印が合わない") }
        let have = counts.map { Int($0.readU32(at: 0) ?? 0) }
        out.v["続きから"] = have.map(String.init).joined(separator: ",")
        if try await hit(.accepted, both) { out.cut = true; return out }

        let totalBytes = cat.totalSize
        var held: UInt64 = 0
        for (n, item) in cat.items.enumerated() {
            guard have[n] <= item.sums.count else { throw LinkError.malformed("持っている数") }
            held += min(item.size, UInt64(have[n]) * UInt64(cat.chunk))
        }
        options.onState("sending")
        options.onProgress(held, totalBytes)
        let base = LinkMemory.footprint()
        var peak = base, bytes = 0
        let tSend = LinkNet.nowMs()
        for (a, item) in cat.items.enumerated() {
            if have[a] == item.sums.count { continue }
            let fh = try FileHandle(forReadingFrom: offer.files[a])
            defer { try? fh.close() }
            try fh.seek(toOffset: UInt64(have[a]) * UInt64(cat.chunk))
            for i in have[a]..<item.sums.count {
                // 相手が「やめます」「休みます」と言ってきた・切れた、に送っている最中でも気づく
                if let e = pump.gone { throw e }
                try await giveWay(d)
                let part: Data = try pooled { try fh.read(upToCount: Int(cat.chunk)) ?? Data() }
                do {
                    try await d.send(LinkFrame.chunk(item: a, index: i, data: part), timeout: max(12, options.idle))
                } catch {
                    throw await reason(error, pump)
                }
                out.sent += 1
                bytes += part.count
                if out.sent % 8 == 0 {
                    peak = max(peak, LinkMemory.footprint())
                    options.onProgress(held + UInt64(bytes), totalBytes)
                }
                if options.pace > 0 { try await Task.sleep(nanoseconds: UInt64(options.pace * 1_000_000_000)) }
                if try await hit(.chunks(out.sent), both) {
                    out.cut = true
                    out.v["切った所"] = "\(out.sent)"
                    return out
                }
            }
        }
        options.onProgress(held + UInt64(bytes), totalBytes)
        if try await hit(.allSent, both) { out.cut = true; return out }
        options.onState("closing")
        do { try await d.send(LinkFrame(.done)) } catch { throw await reason(error, pump) }
        if try await hit(.finished, both) { out.cut = true; return out }
        let theirs = try await pump.expect(.done, idle: 60, limit: 120).json([String: String].self)
        let sec = max(0.001, (LinkNet.nowMs() - tSend) / 1000)
        for (k, x) in theirs { out.v["受・" + k] = x }
        out.v["送った量"] = String(bytes)
        out.v["送り 秒"] = String(format: "%.2f", sec)
        out.v["速さ MB/秒"] = String(format: "%.1f", Double(bytes) / 1_048_576 / sec)
        out.v["メモリの増え MB"] = String(format: "%.1f", Double(peak - min(peak, base)) / 1_048_576)
        out.finished = theirs["受け取り"] == "完了"
        return out
    }
}
#endif
