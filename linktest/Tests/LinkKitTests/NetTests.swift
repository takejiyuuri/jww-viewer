#if canImport(Network)
import XCTest
import Network
@testable import LinkKit

/// 通信の部分の検査。同じ計算機の中で、受け取る側と送る側を本物の通信でつなぐ（クラウドの Mac で流す）。
/// ここで見られるのは「暗号・再開・断り方が決めたとおりか」まで。端末どうしの直接の道（Wi-Fi）は実機でしか見られない
final class NetTests: XCTestCase {
    static let chunk: UInt32 = 256 << 10

    override func setUp() {
        LinkNet.loopbackOnly = true
        continueAfterFailure = false
    }

    func tmp() -> URL {
        let u = FileManager.default.temporaryDirectory.appendingPathComponent("linknet-" + randomBytes(6).hex, isDirectory: true)
        try! FileManager.default.createDirectory(at: u, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: u) }
        return u
    }

    func endpoint(_ port: UInt16) -> NWEndpoint { .hostPort(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: port)!) }

    /// 受け取る側を立てる
    func host(_ base: URL, _ m: (inout LinkHost.Options) -> Void = { _ in }) async throws -> LinkHost {
        var o = LinkHost.Options()
        o.reopen = true
        o.timeout = 10
        m(&o)
        let h = LinkHost(receiver: try LinkReceiver(base: base), options: o)
        try await h.start()
        addTeardownBlock { h.stop() }
        return h
    }

    func client(_ m: (inout LinkClient.Options) -> Void = { _ in }) -> LinkClient {
        var o = LinkClient.Options()
        o.timeout = 10
        o.dataEndpoint = { [unowned self] _, port in self.endpoint(port) }
        m(&o)
        return LinkClient(options: o)
    }

    /// 送るもの（図面のかわりの大きなファイルと、記録のかわりの小さなファイル）
    func offer(_ dir: URL, mb: Double, seed: UInt64 = 1, tid: Data? = nil) throws -> LinkOffer {
        let f = dir.appendingPathComponent("d-\(seed)-\(mb)"), r = dir.appendingPathComponent("r-\(seed)-\(mb)")
        try LinkPayload.write(to: f, bytes: Int(mb * 1_048_576), seed: seed)
        try LinkPayload.record(seed: seed, count: 50).write(to: r)
        return try LinkOffer(tid: tid ?? randomBytes(16), chunk: NetTests.chunk, files: [f, r], kinds: ["drawing", "record"], names: ["見本.jww", "記録"])
    }

    /// 受け取る側が前の 1 件を片づけ終わるのを待つ
    func idle(_ h: LinkHost) async throws {
        for _ in 0..<150 {
            try await Task.sleep(nanoseconds: 100_000_000)
            if !h.isBusy { return }
        }
        XCTFail("受け取る側が片づかない")
    }

    func same(_ a: URL, _ b: URL) -> Bool { FileManager.default.contentsEqual(atPath: a.path, andPath: b.path) }

    func arrived(_ base: URL, _ o: LinkOffer) -> Bool {
        let out = base.appendingPathComponent("done/\(o.catalog.tid.hex)")
        return same(out.appendingPathComponent("0"), o.files[0]) && same(out.appendingPathComponent("1"), o.files[1])
    }

    func refusal(_ f: () async throws -> Void) async -> String {
        do { try await f() } catch LinkError.refused(let s) { return s } catch { return "ほかの失敗 \(error)" }
        return "通ってしまった"
    }

    func failed(_ f: () async throws -> Void) async -> Bool {
        do { try await f() } catch { return true }
        return false
    }

    // MARK: ふつうに送る

    func testSendSmall() async throws {
        let base = tmp(), h = try await host(base), o = try offer(tmp(), mb: 3)
        let r = try await client().run(to: endpoint(h.port), offer: o)
        XCTAssertTrue(r.finished)
        XCTAssertEqual(r.digits.count, 6)
        XCTAssertTrue(arrived(base, o))
        // 実際に決まった暗号：TLS 1.2（0303）、前もって持ち合った鍵＋AES-128-GCM（00a8）
        XCTAssertEqual(r.v["暗号の版"], "0303")
        XCTAssertEqual(r.v["暗号の方式"], "00a8")
        XCTAssertEqual(r.v["受・暗号の版"], "0303")
        XCTAssertEqual(r.v["続きから"], "0,0")
        print("小さい送信", r.v)
    }

    func testConnectOnlyTenTimes() async throws {
        let base = tmp(), h = try await host(base)
        for _ in 0..<10 {
            let r = try await client { $0.connectOnly = true }.run(to: endpoint(h.port), offer: nil)
            XCTAssertTrue(r.finished)
            XCTAssertEqual(r.v["暗号の版"], "0303")
        }
        XCTAssertEqual(h.receiver.kept().count, 0)
    }

    func big(_ mb: Double) async throws {
        let base = tmp(), h = try await host(base), o = try offer(tmp(), mb: mb)
        let before = LinkMemory.footprint()
        let r = try await client().run(to: endpoint(h.port), offer: o)
        XCTAssertTrue(r.finished)
        XCTAssertTrue(arrived(base, o))
        // 送る側と受け取る側が同じプログラムの中にいるので、両方を合わせた増えを見る。図面の大きさに比例して増えないこと
        let grew = Double(LinkMemory.footprint()) - Double(before)
        print("\(Int(mb))MB", r.v["速さ MB/秒"] ?? "", "MB/秒・メモリ", r.v["メモリの増え MB"] ?? "", "/", r.v["受・メモリの増え MB"] ?? "", "MB・終わったあとの増え", Int(grew / 1_048_576), "MB")
        XCTAssertLessThan(Double(r.v["メモリの増え MB"]!)!, 48)
        XCTAssertLessThan(Double(r.v["受・メモリの増え MB"]!)!, 48)
    }

    func testSend100MB() async throws { try await big(100) }
    func testSend190MB() async throws { try await big(190) }

    // MARK: 途中で切って、続きから

    func testCutAndResume() async throws {
        for percent in [10, 50, 95] {
            let base = tmp(), h = try await host(base), o = try offer(tmp(), mb: 100)
            let total = o.catalog.items.reduce(0) { $0 + $1.sums.count }
            let first = try await client { $0.cutAfter = total * percent / 100 }.run(to: endpoint(h.port), offer: o)
            XCTAssertTrue(first.cut)
            XCTAssertFalse(arrived(base, o))
            try await idle(h)
            // 数字の見比べをしないで、続きから
            var asked = 0
            let second = try await client { $0.confirm = { _ in asked += 1; return true } }.run(to: endpoint(h.port), offer: o, resumeKey: first.resumeKey)
            XCTAssertTrue(second.finished)
            XCTAssertEqual(asked, 0)
            XCTAssertTrue(arrived(base, o))
            // 送り直したのは残りだけ（切ったときに届いていなかった分が少し戻ることはある）
            let again = second.sent
            XCTAssertLessThanOrEqual(again, total - first.sent + 64, "\(percent)%")
            XCTAssertGreaterThanOrEqual(again, total - first.sent)
            print("\(percent)% で切って続きから：1 回目 \(first.sent)・2 回目 \(again)・全部 \(total)")
        }
    }

    func testResumeAfterHostRestart() async throws {
        let base = tmp(), o = try offer(tmp(), mb: 20)
        var h = try await host(base)
        let first = try await client { $0.cutAfter = 40 }.run(to: endpoint(h.port), offer: o)
        try await idle(h)
        h.stop() // 受け取る側のアプリが終了した
        h = try await host(base)
        let second = try await client().run(to: endpoint(h.port), offer: o, resumeKey: first.resumeKey)
        XCTAssertTrue(second.finished)
        XCTAssertTrue(arrived(base, o))
        XCTAssertLessThan(second.sent, o.catalog.items.reduce(0) { $0 + $1.sums.count })
    }

    func testResumeRefusals() async throws {
        let base = tmp(), h = try await host(base), dir = tmp(), o = try offer(dir, mb: 10)
        let first = try await client { $0.cutAfter = 20 }.run(to: endpoint(h.port), offer: o)
        try await idle(h)
        let key = first.resumeKey!
        func attempt(_ x: LinkOffer, _ k: Data) async -> String {
            let r = await refusal { _ = try await self.client { $0.timeout = 6 }.run(to: self.endpoint(h.port), offer: x, resumeKey: k) }
            try? await idle(h)
            return r
        }
        // 記録だけが変わった・図面だけが変わった（番号は同じ）
        var rec = o
        try LinkPayload.record(seed: 1, count: 51).write(to: dir.appendingPathComponent("r2"))
        rec.files[1] = dir.appendingPathComponent("r2")
        rec = try LinkOffer(tid: o.catalog.tid, chunk: NetTests.chunk, files: rec.files, kinds: ["drawing", "record"], names: ["見本.jww", "記録"])
        let r1 = await attempt(rec, key)
        XCTAssertEqual(r1, "目録ちがい")
        let dr = try offer(dir, mb: 10, seed: 2, tid: o.catalog.tid)
        let r2 = await attempt(dr, key)
        XCTAssertEqual(r2, "目録ちがい")
        // 受け取る側が知らない番号
        let r3 = await attempt(try offer(dir, mb: 1, seed: 3), key)
        XCTAssertEqual(r3, "知らない転送")
        // 別の端末（鍵を持っていない）：暗号の窓口がそもそも開かない
        let other = await failed { _ = try await self.client { $0.timeout = 6 }.run(to: self.endpoint(h.port), offer: o, resumeKey: randomBytes(32)) }
        XCTAssertTrue(other)
        try await idle(h)
        // 断ったあとも、途中のものは残っていて、正しい相手なら続きから送れる
        let last = try await client().run(to: endpoint(h.port), offer: o, resumeKey: key)
        XCTAssertTrue(last.finished)
        XCTAssertTrue(arrived(base, o))
        XCTAssertNotEqual(last.v["続きから"], "0,0")
        // 終わった転送は、もう続きを受け付けない
        let r4 = await attempt(o, key)
        XCTAssertEqual(r4, "知らない転送")
    }

    // MARK: 相手の確かめ

    func testWrongKeyCannotOpen() async throws {
        let base = tmp(), h = try await host(base), o = try offer(tmp(), mb: 1)
        let bad = await failed { _ = try await self.client { $0.wrongKey = true; $0.timeout = 6 }.run(to: self.endpoint(h.port), offer: o) }
        XCTAssertTrue(bad)
        XCTAssertEqual(h.receiver.kept().count, 0)
        XCTAssertFalse(arrived(base, o))
    }

    func testDigitsMismatchSendsNothing() async throws {
        var events: [String] = []
        let base = tmp(), o = try offer(tmp(), mb: 1)
        // 送る側の人が「ちがう」を押した
        var h = try await host(base) { $0.reopen = false; $0.onEvent = { name, _ in events.append(name) } }
        let r1 = await refusal { _ = try await self.client { $0.confirm = { _ in false } }.run(to: self.endpoint(h.port), offer: o) }
        XCTAssertEqual(r1, "数字が合わない")
        try await idle(h)
        XCTAssertEqual(h.gateFails, 1)
        h.stop()
        // 受け取る側の人が「ちがう」を押した
        h = try await host(base) { $0.reopen = false; $0.confirm = { _ in false } }
        let r2 = await refusal { _ = try await self.client().run(to: self.endpoint(h.port), offer: o) }
        XCTAssertEqual(r2, "数字が合わない")
        try await idle(h)
        XCTAssertEqual(h.gateFails, 1)
        XCTAssertEqual(h.receiver.kept().count, 0)
        XCTAssertFalse(arrived(base, o))
        XCTAssertFalse(events.contains("終わり"))
    }

    func testGateStopsGuessing() async throws {
        let base = tmp()
        var rule = LinkGate.Rule()
        rule.pause = 1
        let h = try await host(base) { $0.reopen = false; $0.gateRule = rule }
        var shown = 0, answers: [String] = []
        // 当てずっぽうの相手が、できるだけ速く申し込んで、毎回まちがえる
        let until = Date().addingTimeInterval(20)
        while Date() < until, !h.gateClosed {
            var saw = false
            let r = await refusal { _ = try await self.client { $0.confirm = { _ in saw = true; return false } }.run(to: self.endpoint(h.port), offer: nil) }
            if saw { shown += 1 }
            answers.append(r)
            try await Task.sleep(nanoseconds: 50_000_000)
        }
        try await idle(h)
        XCTAssertTrue(h.gateClosed)
        XCTAssertEqual(shown, 10, "数字が出た回数")
        XCTAssertTrue(answers.contains("待"))
        // 閉じたあとは、数字を出さずに断る
        let r = await refusal { _ = try await self.client().run(to: self.endpoint(h.port), offer: nil) }
        XCTAssertEqual(r, "閉")
        // 人が「受け取る」を押し直すと、また受け付ける
        h.openGate()
        let ok = try await client { $0.connectOnly = true }.run(to: endpoint(h.port), offer: nil)
        XCTAssertTrue(ok.finished)
    }

    func testNoSpaceRefusedBeforeAnyData() async throws {
        let base = tmp(), h = try await host(base) { $0.freeSpace = { 20 << 20 } }, o = try offer(tmp(), mb: 5)
        let r = await refusal { _ = try await self.client().run(to: self.endpoint(h.port), offer: o) }
        XCTAssertEqual(r, "空きが足りない")
        XCTAssertEqual(h.receiver.kept().count, 0)
    }

    func testCtlRoundTrip() async throws {
        let h = try await host(tmp()) { $0.onCtl = { d in utf8("答え:") + d } }
        let back = try await LinkClient.ctl(to: endpoint(h.port), utf8("問い"))
        XCTAssertEqual(String(data: back, encoding: .utf8), "答え:問い")
    }

    // MARK: 通信を写し取る

    func testWireIsEncrypted() async throws {
        let mark = utf8(LinkPayload.marker)
        // 写し取りの道具が働いていることの確かめ：暗号なしで流すと、目印が見つかる
        let plainGot = LinkInbox<Data>()
        let l = try LinkListener(params: LinkNet.plain(.standard), service: nil) { c in
            let ch = LinkChannel(c)
            Task { try? await ch.open(); if let f = try? await ch.receive() { plainGot.offer(f.payload) } }
        }
        try await l.start()
        let tap0 = try await LinkRelay.start(target: l.port)
        let ch = LinkChannel(NWConnection(to: endpoint(tap0.port), using: LinkNet.plain(.standard)))
        try await ch.open()
        try await ch.send(LinkFrame(.ctl, mark + randomBytes(1000)))
        _ = try await plainGot.take(timeout: 5)
        try await Task.sleep(nanoseconds: 200_000_000)
        XCTAssertNotNil(tap0.seen().range(of: mark), "暗号なしなら目印が見える")
        ch.cancel(); l.cancel(); tap0.stop()

        // 本番の流れ：暗号つきの窓口を写し取っても、中身は見えない
        let base = tmp(), h = try await host(base), o = try offer(tmp(), mb: 4)
        var tap: LinkRelay?
        let c = client { $0.dataEndpoint = { [unowned self] _, port in
            tap = try! LinkRelay.startSync(target: port)
            return self.endpoint(tap!.port)
        } }
        let pairTap = try await LinkRelay.start(target: h.port)
        let r = try await c.run(to: endpoint(pairTap.port), offer: o)
        XCTAssertTrue(r.finished)
        XCTAssertTrue(arrived(base, o))
        let wire = tap!.seen()
        XCTAssertGreaterThan(wire.count, 4 << 20, "中身はこの道を通った")
        XCTAssertNil(wire.range(of: mark), "図面の中身が見える")
        XCTAssertNil(wire.range(of: utf8("見本.jww")), "図面の名前が見える")
        XCTAssertNil(wire.range(of: utf8("記録")), "記録の中身が見える")
        // 確かめの窓口（暗号なし）には、公開してよい値しか流れない
        let pairWire = pairTap.seen()
        XCTAssertNil(pairWire.range(of: mark))
        XCTAssertNil(pairWire.range(of: r.resumeKey!))
        XCTAssertNil(pairWire.range(of: utf8(r.digits)))
        XCTAssertNil(pairWire.range(of: utf8("見本.jww")))
        XCTAssertLessThan(pairWire.count, 2000)
        tap?.stop(); pairTap.stop()
    }

    func testTamperedWireIsRejected() async throws {
        let base = tmp(), h = try await host(base), o = try offer(tmp(), mb: 4)
        var tap: LinkRelay?
        // 暗号つきの通信の途中の 1 バイトを書き換える
        let c = client { $0.timeout = 6; $0.dataEndpoint = { [unowned self] _, port in
            tap = try! LinkRelay.startSync(target: port, flipAt: 1 << 20)
            return self.endpoint(tap!.port)
        } }
        let bad = await failed { _ = try await c.run(to: self.endpoint(h.port), offer: o) }
        XCTAssertTrue(bad)
        XCTAssertFalse(arrived(base, o))
        tap?.stop()
    }
}

/// 間に入って、流れるバイトを写し取る中継（検査のためだけの道具）
final class LinkRelay {
    private let lock = NSLock()
    private var captured = Data()
    private var count = 0
    private var listener: NWListener!
    private var conns: [NWConnection] = []
    private let target: UInt16
    private let flipAt: Int?
    private let q = DispatchQueue(label: "linkkit.relay")

    var port: UInt16 { listener.port?.rawValue ?? 0 }

    private init(target: UInt16, flipAt: Int?) {
        self.target = target
        self.flipAt = flipAt
    }

    static func startSync(target: UInt16, flipAt: Int? = nil) throws -> LinkRelay {
        let r = LinkRelay(target: target, flipAt: flipAt)
        let p = NWParameters.tcp
        p.requiredInterfaceType = .loopback
        r.listener = try NWListener(using: p)
        let ready = DispatchSemaphore(value: 0)
        r.listener.stateUpdateHandler = { if case .ready = $0 { ready.signal() } }
        r.listener.newConnectionHandler = { [unowned r] a in
            let p = NWParameters.tcp
            p.requiredInterfaceType = .loopback
            let b = NWConnection(to: .hostPort(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: r.target)!), using: p)
            r.conns += [a, b]
            a.start(queue: r.q); b.start(queue: r.q)
            r.pump(a, b, record: true)
            r.pump(b, a, record: true)
        }
        r.listener.start(queue: r.q)
        guard ready.wait(timeout: .now() + 5) == .success else { throw LinkError.timeout("中継") }
        return r
    }

    static func start(target: UInt16, flipAt: Int? = nil) async throws -> LinkRelay {
        try await withCheckedThrowingContinuation { k in
            DispatchQueue.global().async { k.resume(with: Result { try startSync(target: target, flipAt: flipAt) }) }
        }
    }

    private func pump(_ from: NWConnection, _ to: NWConnection, record: Bool) {
        from.receive(minimumIncompleteLength: 1, maximumLength: 1 << 16) { [weak self] data, _, complete, error in
            guard let self else { return }
            if var d = data, !d.isEmpty {
                self.lock.lock()
                if let f = self.flipAt, self.count <= f, f < self.count + d.count { d[d.startIndex + f - self.count] ^= 0x01 }
                self.count += d.count
                self.captured.append(d)
                self.lock.unlock()
                to.send(content: d, completion: .contentProcessed { _ in self.pump(from, to, record: record) })
            } else if complete || error != nil {
                to.cancel()
            } else {
                self.pump(from, to, record: record)
            }
        }
    }

    func seen() -> Data {
        lock.lock(); defer { lock.unlock() }
        return captured
    }

    func stop() {
        listener.cancel()
        conns.forEach { $0.cancel() }
    }
}
#endif
