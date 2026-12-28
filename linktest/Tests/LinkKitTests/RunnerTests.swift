#if canImport(Network)
import XCTest
import Network
@testable import LinkKit

/// 進行役の検査。同じ計算機の中に 3 台ぶんの進行役を立てて、本物の通信で予定を最後まで流す（送る量は小さくしてある）
final class RunnerTests: XCTestCase {
    /// 3 台をつなぐ台（近くの端末を探す仕組みのかわり）
    final class Hub {
        let lock = NSLock()
        var runners: [String: LinkRunner] = [:]
        var ads: [String: LinkAd] = [:]
        var ports: [String: UInt16] = [:]
        var snaps: [String: LinkRunner.Snapshot] = [:]
        var bases: [String: URL] = [:]
        var answers: [String: Bool] = [:]
        var shown: [String: String] = [:]
        var mostAtOnce = 0
        var tune: (inout LinkRunner.Config) -> Void = { _ in }

        func locked<T>(_ f: () -> T) -> T { lock.lock(); defer { lock.unlock() }; return f() }

        func add(_ id: String, base: URL) async throws {
            var c = LinkRunner.Config(device: LinkDevice(id: id, model: "Test\(id)", os: "0"), base: base)
            c.advertise = false
            c.scale = 0.01
            c.chunk = 16 << 10
            c.tick = 0.05
            c.timeout = 8
            c.gatePause = 0.3
            c.patience = 3
            c.pace = 0.02
            tune(&c)
            let r = LinkRunner(config: c)
            await r.setHandlers(onUpdate: { [weak self] s in self?.update(id, s) }, onAd: { [weak self] a in
                self?.locked { self?.ads[id] = a }
                self?.push()
            })
            try await r.start()
            let port = await r.port
            locked { runners[id] = r; ports[id] = port; bases[id] = base }
            push()
        }

        func remove(_ id: String) async {
            let r = locked { runners.removeValue(forKey: id) }
            // 閉じたアプリからは、もう何も届かない
            await r?.setHandlers(onUpdate: { _ in }, onAd: { _ in })
            await r?.stop()
            locked { ads[id] = nil; ports[id] = nil; snaps[id] = nil }
            push()
        }

        func update(_ id: String, _ s: LinkRunner.Snapshot) {
            var answer: Bool?
            locked {
                snaps[id] = s
                // 同時に進んでいる自動の試験のまとまりの数
                let keys = Set(snaps.values.compactMap { $0.running }.filter { !$0.hasPrefix("manual") })
                mostAtOnce = max(mostAtOnce, keys.count)
                if let d = s.digits { shown[id] = d; answer = answers[id] }
            }
            if let answer, let r = locked({ runners[id] }) { Task { await r.answer(answer) } }
        }

        func push() {
            let (rs, ads, ports) = locked { (runners, self.ads, self.ports) }
            for (id, r) in rs {
                var list: [LinkRunner.Peer] = []
                for (other, ad) in ads where other != id {
                    guard let port = ports[other] else { continue }
                    list.append(LinkRunner.Peer(ad: ad, pair: .hostPort(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: port)!), direct: nil,
                                                data: { _, p in .hostPort(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: p)!) }))
                }
                let peers = list
                Task { await r.setPeers(peers) }
            }
        }

        func stopAll() async { for id in locked({ Array(runners.keys) }) { await remove(id) } }

        func env(_ e: LinkEnv) async { for r in locked({ Array(runners.values) }) { await r.setEnv(e) } }

        func journals() async -> [LinkJournal] {
            var out: [LinkJournal] = []
            for r in locked({ Array(runners.values) }) { out.append(await r.snapshotJournal()) }
            return out
        }
    }

    override func setUp() {
        LinkNet.loopbackOnly = true
        continueAfterFailure = false
    }

    func tmp() -> URL {
        let u = FileManager.default.temporaryDirectory.appendingPathComponent("linkrun-" + randomBytes(6).hex, isDirectory: true)
        try! FileManager.default.createDirectory(at: u, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: u) }
        return u
    }

    struct TimedOut: Error, CustomStringConvertible {
        var description: String
    }

    /// 時間内に終わらなければ、その検査をそこでやめる
    func wait(_ what: String, _ seconds: Double, _ cond: () async -> Bool) async throws {
        let until = Date().addingTimeInterval(seconds)
        while Date() < until {
            if await cond() { return }
            try? await Task.sleep(nanoseconds: 100_000_000)
        }
        throw TimedOut(description: "時間内に終わらなかった：\(what)")
    }

    func blocks(_ ids: [String], _ cond: LinkCond) -> [LinkBlock] { LinkPlan.order(ids: ids).filter { $0.cond == cond } }

    /// 終わっていないもの・失敗したものの一覧
    func problems(_ j: LinkJournal, _ bs: [LinkBlock]) -> [String] {
        var out: [String] = []
        for b in bs { for s in LinkPlan.steps(b.cond) { for n in 1...s.count {
            let id = LinkPlan.recordID(b, s, n)
            guard let r = j.current(b, id) else { out.append("まだ：\(id)"); continue }
            if !r.ok { out.append("失敗：\(id) \(r.v)") }
        } } }
        return out
    }

    func testThreeDevicesRunWholePlan() async throws {
        let hub = Hub(), ids = ["a", "b", "c"]
        addTeardownBlock { await hub.stopAll() }
        for id in ids { try await hub.add(id, base: tmp()) }
        let wifi = LinkEnv(infra: true, cell: true)
        for (cond, env) in [(LinkCond.infra, wifi), (.cell, LinkEnv(infra: false, cell: true)), (.none, LinkEnv(infra: false, cell: false))] {
            await hub.env(env)
            let bs = blocks(ids, cond)
            XCTAssertEqual(bs.count, 6)
            // 送る側の帳面に、そのまとまりの全部の回が書かれるまで
            try await wait("\(cond)", 240) {
                let js = await hub.journals()
                return bs.allSatisfy { b in js.contains { $0.finished(b) } }
            }
            var all = LinkJournal()
            for j in await hub.journals() { all.merge(j) }
            let bad = problems(all, bs)
            XCTAssertTrue(bad.isEmpty, bad.prefix(8).joined(separator: "\n"))
            print("条件 \(cond.title)：6 まとまり・\(bs.reduce(0) { $0 + all.progress($1).all }) 回 すべて合格")
        }
        // 3 台の帳面が同じになる（どの端末から書き出しても、全部の結果が入っている）
        try await wait("帳面の足し合わせ", 90) { Set(await hub.journals().map { $0.revision }).count == 1 }
        let js = await hub.journals()
        XCTAssertEqual(js[0].records.count, js[1].records.count)
        XCTAssertTrue(problems(js[0], LinkPlan.order(ids: ids)).isEmpty)
        // 同時に進む試験は、いつも 1 組だけ
        XCTAssertEqual(hub.locked { hub.mostAtOnce }, 1)
        let text = await hub.locked({ hub.runners["a"]! }).summary()
        XCTAssertTrue(text.contains("ルーターなし・携帯回線あり"))
        print(text.split(separator: "\n").prefix(40).joined(separator: "\n"))
        for id in ids { await hub.remove(id) }
    }

    func testContinuesAfterAppIsClosed() async throws {
        let hub = Hub(), ids = ["a", "b"]
        addTeardownBlock { await hub.stopAll() }
        for id in ids { try await hub.add(id, base: tmp()) }
        await hub.env(LinkEnv(infra: true, cell: false))
        // 途中まで進んだところで、片方のアプリを閉じる
        try await wait("途中まで", 60) { await hub.journals().contains { $0.records.count >= 30 } }
        let base = hub.locked { hub.bases["b"]! }
        await hub.remove("b")
        try await Task.sleep(nanoseconds: 1_500_000_000)
        try await hub.add("b", base: base)
        await hub.env(LinkEnv(infra: true, cell: false))
        let bs = blocks(ids, .infra)
        try await wait("閉じたあとの続き", 240) {
            let js = await hub.journals()
            return bs.allSatisfy { b in js.contains { $0.finished(b) } }
        }
        var all = LinkJournal()
        for j in await hub.journals() { all.merge(j) }
        // 閉じたせいで止まった回は、失敗とは数えずにやり直している
        let bad = problems(all, bs)
        XCTAssertTrue(bad.isEmpty, bad.prefix(8).joined(separator: "\n"))
        for id in ids { await hub.remove(id) }
    }

    func testManualTests() async throws {
        let hub = Hub(), ids = ["a", "b"]
        addTeardownBlock { await hub.stopAll() }
        hub.tune = { $0.scale = 0.02; $0.auto = false }
        for id in ids { try await hub.add(id, base: tmp()) }
        await hub.env(LinkEnv(infra: true, cell: false))
        func a() -> LinkRunner { hub.locked { hub.runners["a"]! } }
        func record(_ t: LinkManual) async -> LinkRecord? { await a().snapshotJournal().records["manual|\(t.rawValue)|a>b"] }
        func progress() -> Int {
            let d = hub.locked { hub.snaps["a"]?.detail ?? "" }
            guard let r = d.range(of: "（送信 ") else { return 0 }
            return Int(d[r.upperBound...].prefix { $0.isNumber }) ?? 0
        }
        try await wait("相手が見える", 10) { hub.locked { hub.snaps["a"]?.peers.count == 1 } }

        // 数字が同じ：両方で「同じ」
        hub.locked { hub.answers = ["a": true, "b": true] }
        await a().startManual(.digitsSame, peer: "b")
        try await wait("数字が同じ", 20) { await record(.digitsSame) != nil }
        let same = await record(.digitsSame)
        XCTAssertEqual(same?.ok, true)
        XCTAssertEqual(hub.locked { hub.shown["a"] }, hub.locked { hub.shown["b"] })

        // 数字がちがう：受け取る側には違う数字が出て、「ちがう」を押す
        hub.locked { hub.answers = ["a": true, "b": false]; hub.shown = [:] }
        await a().startManual(.digitsDiff, peer: "b")
        try await wait("数字がちがう", 20) { await record(.digitsDiff) != nil }
        let diff = await record(.digitsDiff)
        XCTAssertEqual(diff?.ok, true)
        XCTAssertNotEqual(hub.locked { hub.shown["a"] }, hub.locked { hub.shown["b"] })

        // 画面を消す：裏に回ったことを見て、最後まで送れたら合格
        await a().startManual(.screenOff, peer: "b")
        try await wait("送信が始まる", 20) { progress() >= 10 }
        await a().setPhase("裏")
        await a().setPhase("前")
        try await wait("画面を消す", 30) { await record(.screenOff) != nil }
        let off = await record(.screenOff)
        XCTAssertEqual(off?.ok, true)

        // 操作の前に送り終わったときは、記録しない（やり直してもらう）
        await a().startManual(.otherApp, peer: "b")
        try await wait("操作なしで終わる", 30) { hub.locked { hub.snaps["a"]?.status.contains("操作の前に") ?? false } }
        let none = await record(.otherApp)
        XCTAssertNil(none)

        // 受け取る側のアプリを終了して、開き直す
        await a().startManual(.killReceiver, peer: "b")
        try await wait("送信が進む", 20) { progress() >= 20 }
        let baseB = hub.locked { hub.bases["b"]! }
        await hub.remove("b")
        try await Task.sleep(nanoseconds: 800_000_000)
        try await hub.add("b", base: baseB)
        await hub.env(LinkEnv(infra: true, cell: false))
        try await wait("受け取る側の終了", 40) { await record(.killReceiver) != nil }
        let kr = await record(.killReceiver)
        XCTAssertEqual(kr?.ok, true, "\(String(describing: kr?.v))")
        XCTAssertNotEqual(kr?.v["切れた回数"], "0")
        XCTAssertNotEqual(kr?.v["続きから"]?.split(separator: ",").first, "0", "続きから送れている")

        // 送る側のアプリを終了して、開き直す
        await a().startManual(.killSender, peer: "b")
        try await wait("送信が進む", 20) { progress() >= 20 }
        let baseA = hub.locked { hub.bases["a"]! }
        await hub.remove("a")
        try await Task.sleep(nanoseconds: 800_000_000)
        try await hub.add("a", base: baseA)
        await hub.env(LinkEnv(infra: true, cell: false))
        try await wait("送る側の終了", 40) { await record(.killSender) != nil }
        let ks = await record(.killSender)
        XCTAssertEqual(ks?.ok, true, "\(String(describing: ks?.v))")
        XCTAssertNotEqual(ks?.v["開き直した回数"], "0")
        XCTAssertNotEqual(ks?.v["続きから"]?.split(separator: ",").first, "0", "続きから送れている")
        for id in ids { await hub.remove(id) }
    }
}
#endif
