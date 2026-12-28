#if canImport(Network)
import Foundation
import Network

/// 送るもの。files は目録の品と同じ順
struct LinkOffer {
    var catalog: LinkCatalog
    var files: [URL]

    /// ファイルから目録を作る。kinds と names は files と同じ順
    init(tid: Data, chunk: UInt32, files: [URL], kinds: [String], names: [String]) throws {
        var items: [LinkItem] = []
        for (n, f) in files.enumerated() { items.append(try LinkItem(kind: kinds[n], name: names[n], file: f, chunk: chunk)) }
        catalog = LinkCatalog(tid: tid, chunk: chunk, items: items)
        self.files = files
    }

    init(catalog: LinkCatalog, files: [URL]) {
        self.catalog = catalog
        self.files = files
    }
}

/// 送る側
final class LinkClient {
    struct Options {
        var route: LinkRoute = .standard
        var interface: NWInterface?
        /// 暗号つきの窓口の場所。実機では名前（sid）で探す。自動検査では番号（port）でつなぐ
        var dataEndpoint: (String, UInt16) -> NWEndpoint = { sid, _ in .service(name: sid, type: LinkProto.dataService, domain: "local.", interface: nil) }
        var confirm: (String) async -> Bool = { _ in true }
        var timeout: TimeInterval = 20
        var onProgress: (Int, Int) -> Void = { _, _ in }
        // ここから下は試験のための指定
        /// この数の区切りを送ったら、だまって切る
        var cutAfter: Int?
        /// わざと違う鍵で暗号の窓口につなぐ
        var wrongKey = false
        /// 暗号の窓口が開いたら、何も送らずに終わる
        var connectOnly = false
        /// 区切りを 1 つ送るごとに待つ秒数（人が操作する試験で、送信を長引かせる）
        var pace: TimeInterval = 0
        /// 続きから送るための鍵が決まったとき（途中でアプリが終了しても続けられるように、すぐ保存する）
        var onKey: (Data) -> Void = { _ in }
    }

    struct Outcome {
        /// 最後まで送れて、受け取る側が「そろった」と答えた
        var finished = false
        /// 試験の指定どおり、途中で切った
        var cut = false
        /// 続きから送るときに使う鍵（はじめての回に決まる）
        var resumeKey: Data?
        var digits = ""
        var sent = 0
        var v: [String: String] = [:]
    }

    var options: Options

    init(options: Options = Options()) { self.options = options }

    /// pair は相手の「確かめの窓口」。resumeKey を渡すと、数字の見比べをせずに続きから送る
    func run(to pair: NWEndpoint, offer: LinkOffer?, resumeKey: Data? = nil) async throws -> Outcome {
        var out = Outcome()
        let t0 = LinkNet.nowMs()
        let ch = LinkChannel(NWConnection(to: pair, using: LinkNet.plain(options.route, options.interface)))
        defer { ch.cancel() }
        try await ch.open(timeout: options.timeout)
        let tOpen = LinkNet.nowMs()
        for (k, x) in ch.path { out.v["確かめ・" + k] = x }

        let s: LinkSession
        if let key = resumeKey, let offer {
            try await ch.send(LinkFrame(.hello, json: LinkHello(mode: "resume", tid: offer.catalog.tid.hex)))
            let nb = try await ch.expect(.nonce, timeout: options.timeout).payload
            guard nb.count == 32 else { throw LinkError.malformed("使い捨ての値") }
            let na = randomBytes(32)
            try await ch.send(LinkFrame(.nonce, na))
            s = Pairing.resumeSession(resumeKey: key, na: na, nb: nb)
        } else {
            try await ch.send(LinkFrame(.hello, json: LinkHello(mode: "fresh", tid: nil)))
            let key = LinkKey(), nonce = randomBytes(32)
            try await ch.send(LinkFrame(.commit, Pairing.commitment(pub: key.pub, nonce: nonce)))
            let bPub = try await ch.expect(.pubB, timeout: options.timeout).payload
            try await ch.send(LinkFrame(.reveal, pack(key.pub, nonce)))
            s = try Pairing.session(mine: key, their: bPub, aPub: key.pub, bPub: bPub)
            out.digits = s.digits
            let mine = await options.confirm(s.digits)
            try await ch.send(LinkFrame(.verdict, Data([mine ? 1 : 0])))
            guard mine else { throw LinkError.refused("数字が合わない") }
            let theirs = try await ch.expect(.verdict, timeout: 40).payload
            guard theirs == Data([1]) else { throw LinkError.refused("数字が合わない") }
        }
        out.resumeKey = s.resume
        if resumeKey == nil { options.onKey(s.resume) }
        let tPair = LinkNet.nowMs()

        let ready = try await ch.expect(.ready, timeout: options.timeout).json(LinkReady.self)
        guard ready.sid == s.sid, let port = UInt16(exactly: ready.port) else { throw LinkError.malformed("窓口の知らせ") }
        let psk = options.wrongKey ? randomBytes(32) : s.psk
        let params = LinkNet.secure(psk: psk, identity: utf8(s.sid), options.route, options.interface)
        let d = LinkChannel(NWConnection(to: options.dataEndpoint(ready.sid, port), using: params))
        defer { d.cancel() }
        try await d.open(timeout: options.timeout)
        let tSecure = LinkNet.nowMs()
        for (k, x) in d.path.merging(d.tls, uniquingKeysWith: { a, _ in a }) { out.v[k] = x }
        out.v["つながるまで ms"] = String(Int(tOpen - t0))
        out.v["確かめまで ms"] = String(Int(tPair - tOpen))
        out.v["暗号の窓口まで ms"] = String(Int(tSecure - tPair))

        let nb = try await d.expect(.nonce, timeout: options.timeout).payload
        guard nb.count == 32 else { throw LinkError.malformed("使い捨ての値") }
        guard let offer, !options.connectOnly else {
            try await d.send(LinkFrame(.bye, utf8("つなぐだけ")))
            _ = try? await d.receive(timeout: 5)
            out.finished = true
            return out
        }
        let cat = offer.catalog
        let na = randomBytes(32)
        let proofKey = resumeKey ?? s.resume
        try await d.send(LinkFrame(.catalog, pack(cat.encoded(), na, LinkCatalog.prove(key: proofKey, role: "send", na: na, nb: nb, catalog: cat))))
        guard let h = unpack(try await d.expect(.have, timeout: options.timeout).payload), h.count == 2, let counts = unpack(h[0]), counts.count == cat.items.count else { throw LinkError.malformed("持っている数") }
        // 受け取る側も、同じ鍵を持つ相手かを確かめる
        guard sameBytes(LinkCatalog.prove(key: proofKey, role: "recv", na: na, nb: nb, catalog: cat), h[1]) else { throw LinkError.refused("受け取る側の印が合わない") }
        let have = counts.map { Int($0.readU32(at: 0) ?? 0) }
        out.v["続きから"] = have.map(String.init).joined(separator: ",")

        let total = cat.items.reduce(0) { $0 + $1.sums.count }
        let base = LinkMemory.footprint()
        var peak = base, bytes = 0
        let tSend = LinkNet.nowMs()
        for (a, item) in cat.items.enumerated() {
            guard have[a] <= item.sums.count else { throw LinkError.malformed("持っている数") }
            if have[a] == item.sums.count { continue }
            let fh = try FileHandle(forReadingFrom: offer.files[a])
            defer { try? fh.close() }
            try fh.seek(toOffset: UInt64(have[a]) * UInt64(cat.chunk))
            for i in have[a]..<item.sums.count {
                let part: Data = try pooled { try fh.read(upToCount: Int(cat.chunk)) ?? Data() }
                try await d.send(LinkFrame.chunk(item: a, index: i, data: part))
                out.sent += 1
                bytes += part.count
                if out.sent % 16 == 0 {
                    peak = max(peak, LinkMemory.footprint())
                    options.onProgress(have.reduce(0, +) + out.sent, total)
                }
                if options.pace > 0 { try await Task.sleep(nanoseconds: UInt64(options.pace * 1_000_000_000)) }
                if out.sent == options.cutAfter {
                    d.cancel()
                    ch.cancel()
                    out.cut = true
                    out.v["切った所"] = "\(have.reduce(0, +) + out.sent)/\(total)"
                    return out
                }
            }
        }
        try await d.send(LinkFrame(.done))
        let theirs = try await d.expect(.done, timeout: 120).json([String: String].self)
        let sec = max(0.001, (LinkNet.nowMs() - tSend) / 1000)
        for (k, x) in theirs { out.v["受・" + k] = x }
        out.v["送った量"] = String(bytes)
        out.v["送り 秒"] = String(format: "%.2f", sec)
        out.v["速さ MB/秒"] = String(format: "%.1f", Double(bytes) / 1_048_576 / sec)
        out.v["メモリの増え MB"] = String(format: "%.1f", Double(peak - min(peak, base)) / 1_048_576)
        out.finished = theirs["受け取り"] == "完了"
        return out
    }

    /// 試験の進行のやりとり（1 往復）
    static func ctl(to pair: NWEndpoint, _ body: Data, route: LinkRoute = .standard, interface: NWInterface? = nil, timeout: TimeInterval = 20) async throws -> Data {
        let ch = LinkChannel(NWConnection(to: pair, using: LinkNet.plain(route, interface)))
        defer { ch.cancel() }
        try await ch.open(timeout: timeout)
        try await ch.send(LinkFrame(.ctl, body))
        return try await ch.expect(.ctl, timeout: timeout).payload
    }
}
#endif
