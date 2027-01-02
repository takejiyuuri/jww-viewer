#if canImport(Network)
import XCTest
import Network
@testable import LinkKit

/// I-150 の再現。実機で使った確認用アプリの部品（枝 feature/170-linktest、a1d6545）に、この検査だけを足して流す。
/// ここでは「前の作りでは、実機の記録と同じ断られ方になる」ことを確かめる。直したあとの同じ順番は、
/// 本体用の部品の検査（NetTests の testFieldCase…）で確かめる
final class ReproI150Tests: XCTestCase {
    static let chunk: UInt32 = 256 << 10

    override func setUp() {
        LinkNet.loopbackOnly = true
        continueAfterFailure = false
    }

    func tmp() -> URL {
        let u = FileManager.default.temporaryDirectory.appendingPathComponent("repro-" + randomBytes(6).hex, isDirectory: true)
        try! FileManager.default.createDirectory(at: u, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: u) }
        return u
    }

    func endpoint(_ port: UInt16) -> NWEndpoint { .hostPort(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: port)!) }

    func host(_ base: URL, timeout: TimeInterval) async throws -> LinkHost {
        var o = LinkHost.Options()
        o.reopen = true
        o.timeout = timeout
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

    func offer(_ dir: URL, mb: Double) throws -> LinkOffer {
        let f = dir.appendingPathComponent("d"), r = dir.appendingPathComponent("r")
        try LinkPayload.write(to: f, bytes: Int(mb * 1_048_576), seed: 1)
        try LinkPayload.record(seed: 1, count: 50).write(to: r)
        return try LinkOffer(tid: randomBytes(16), chunk: ReproI150Tests.chunk, files: [f, r], kinds: ["drawing", "record"], names: ["見本.jww", "記録"])
    }

    func idle(_ h: LinkHost, seconds: Double = 40) async throws {
        let until = Date().addingTimeInterval(seconds)
        while Date() < until {
            if !h.isBusy { return }
            try await Task.sleep(nanoseconds: 100_000_000)
        }
        XCTFail("受け取る側が片づかない")
    }

    func outcome(_ f: () async throws -> Void) async -> String {
        do { try await f() } catch { return "\(error)" }
        return "通った"
    }

    /// 実機の記録の 1 つ目：「切れた：時間切れ：接続」のあと「切れた：断られた：知らない転送」
    func testReproUnknownTransfer() async throws {
        let base = tmp(), h = try await host(base, timeout: 4), o = try offer(tmp(), mb: 2)
        // だれも待っていない番号
        let l = try LinkListener(params: LinkNet.plain(.standard), service: nil) { $0.cancel() }
        try await l.start()
        let dead = l.port
        l.cancel()
        try await Task.sleep(nanoseconds: 200_000_000)
        // 6 桁は両方で確かめられたが、暗号の窓口につながらない
        var key: Data?
        let first = await outcome {
            _ = try await self.client { $0.timeout = 3; $0.onKey = { key = $0 }; $0.dataEndpoint = { [unowned self] _, _ in self.endpoint(dead) } }.run(to: self.endpoint(h.port), offer: o)
        }
        XCTAssertEqual(first, "時間切れ：接続")
        // 送る側は続きの鍵を持っている。受け取る側は何も書いていない
        XCTAssertNotNil(key)
        XCTAssertFalse(h.receiver.knows(o.catalog.tid))
        try await idle(h)
        // アプリを開き直して、続きを申し込む
        let second = await outcome { _ = try await self.client().run(to: self.endpoint(h.port), offer: o, resumeKey: key) }
        XCTAssertEqual(second, "断られた：知らない転送")
        print("I-150 再現 1：", first, "→", second)
    }

    /// 実機の記録の 2 つ目：送っている途中でアプリが消えた → 開き直してすぐ続き →「切れた：断られた：使用中」が続く
    func testReproBusy() async throws {
        let base = tmp(), h = try await host(base, timeout: 12), o = try offer(tmp(), mb: 8)
        var key: Data?
        var relay: FreezeRelay?
        let c = client {
            $0.timeout = 30
            $0.pace = 0.05
            $0.onKey = { key = $0 }
            $0.dataEndpoint = { [unowned self] _, port in
                relay = try! FreezeRelay(target: port)
                return self.endpoint(relay!.port)
            }
            // 区切りを 8 個送った所で、流れを止める（閉じない）
            $0.onProgress = { sent, _ in if sent >= 8 { relay?.freeze() } }
        }
        let port = h.port
        let t = Task { _ = try? await c.run(to: self.endpoint(port), offer: o) }
        let until = Date().addingTimeInterval(20)
        while Date() < until, relay?.frozen != true { try await Task.sleep(nanoseconds: 50_000_000) }
        XCTAssertEqual(relay?.frozen, true)
        try await Task.sleep(nanoseconds: 500_000_000)
        XCTAssertTrue(h.isBusy)
        // アプリを開き直して、すぐ続きを申し込む（1 秒おきに 3 回）
        var answers: [String] = []
        let t0 = Date()
        for _ in 0..<3 {
            answers.append(await outcome { _ = try await self.client { $0.timeout = 5 }.run(to: self.endpoint(h.port), offer: o, resumeKey: key) })
            try await Task.sleep(nanoseconds: 1_000_000_000)
        }
        XCTAssertEqual(answers, ["断られた：使用中", "断られた：使用中", "断られた：使用中"])
        // 受け取る側が、前の通信の時間切れ（ここでは 12 秒。実機では 20 秒）に気づいたあとは、続けられる
        try await idle(h)
        let waited = Date().timeIntervalSince(t0)
        let last = try await client().run(to: endpoint(h.port), offer: o, resumeKey: key)
        XCTAssertTrue(last.finished)
        t.cancel()
        relay?.stop()
        print("I-150 再現 2：", answers.joined(separator: " → "), "→ 受け取る側が片づくまで", String(format: "%.1f", waited), "秒 → 続きから", last.v["続きから"] ?? "", "→ 完了")
    }
}
#endif
