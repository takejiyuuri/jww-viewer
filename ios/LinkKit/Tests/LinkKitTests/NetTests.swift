#if canImport(Network)
import XCTest
import Network
@testable import LinkKit

/// 通信の部分の検査。同じ計算機の中で、受け取る側と送る側を本物の通信でつなぐ（クラウドの Mac で流す）。
/// ここで見られるのは「暗号・続き・断り方・同意・引き継ぎが決めたとおりか」まで。端末どうしの直接の道（Wi-Fi）は実機でしか見られない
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
        o.name = "送る人"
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
        return try LinkOffer(tid: tid ?? randomBytes(16), chunk: NetTests.chunk, files: [f, r], kinds: ["drawing", "record"], names: ["見本.jww", "記録"], notes: ["指紋 \(seed)", ""])
    }

    /// 受け取る側が前の 1 件を片づけ終わるのを待つ
    func idle(_ h: LinkHost) async throws {
        for _ in 0..<150 {
            if !h.isBusy { return }
            try await Task.sleep(nanoseconds: 100_000_000)
        }
        XCTFail("受け取る側が片づかない")
    }

    /// 条件がそろうまで待つ
    func eventually(_ what: String, seconds: Double = 15, _ cond: @escaping () -> Bool) async throws {
        let until = Date().addingTimeInterval(seconds)
        while Date() < until {
            if cond() { return }
            try await Task.sleep(nanoseconds: 20_000_000)
        }
        XCTFail("待っても起きない：" + what)
    }

    func same(_ a: URL, _ b: URL) -> Bool { FileManager.default.contentsEqual(atPath: a.path, andPath: b.path) }

    func arrived(_ base: URL, _ o: LinkOffer) -> Bool {
        let out = base.appendingPathComponent("done/\(o.catalog.tid.hex)")
        return same(out.appendingPathComponent("0"), o.files[0]) && same(out.appendingPathComponent("1"), o.files[1])
    }

    /// 受け取り済みの置き場にある転送の数（同じものが 2 つ入っていないこと）
    func arrivedCount(_ base: URL) -> Int {
        ((try? FileManager.default.contentsOfDirectory(atPath: base.appendingPathComponent("done").path)) ?? []).count
    }

    func refusal(_ f: () async throws -> Void) async -> String {
        do { try await f() } catch LinkError.refused(let s) { return s } catch { return "ほかの失敗 \(error)" }
        return "通ってしまった"
    }

    func failed(_ f: () async throws -> Void) async -> Bool {
        do { try await f() } catch { return true }
        return false
    }

    func chunks(_ o: LinkOffer) -> Int { o.catalog.items.reduce(0) { $0 + $1.sums.count } }

    // MARK: ふつうに送る

    func testSendSmall() async throws {
        let digits = Count(), asked = Count()
        var seenPeer = ""
        let base = tmp(), o = try offer(tmp(), mb: 3)
        let h = try await host(base) {
            $0.confirm = { _, peer in digits.add(); seenPeer = peer; return true }
            $0.consent = { cat, _ in asked.add(); return cat.items.count == 2 ? .accept(skip: []) : .decline }
        }
        let r = try await client().run(to: endpoint(h.port), offer: o)
        XCTAssertTrue(r.finished)
        XCTAssertFalse(r.already)
        XCTAssertEqual(r.digits.count, 6)
        XCTAssertTrue(arrived(base, o))
        XCTAssertEqual(digits.value, 1)
        XCTAssertEqual(asked.value, 1)
        XCTAssertEqual(seenPeer, "送る人")
        // 実際に決まった暗号：TLS 1.2（0303）、前もって持ち合った鍵＋AES-128-GCM（00a8）
        XCTAssertEqual(r.v["暗号の版"], "0303")
        XCTAssertEqual(r.v["暗号の方式"], "00a8")
        XCTAssertEqual(r.v["受・暗号の版"], "0303")
        XCTAssertEqual(r.v["続きから"], "0,0")
        // 受け取った品の覚え書き（図面の指紋）と相手の名前が、置き場に書いてある
        let rows = try JSONDecoder().decode([[String: String]].self, from: Data(contentsOf: base.appendingPathComponent("done/\(o.catalog.tid.hex)/items.json")))
        XCTAssertEqual(rows.map { $0["note"] }, ["指紋 1", ""])
        XCTAssertEqual(rows.map { $0["peer"] }, ["送る人", "送る人"])
        try await idle(h)
        XCTAssertEqual(h.receiver.kept().count, 0)
        print("小さい送信", r.v)
    }

    func testConnectOnlyTenTimes() async throws {
        let base = tmp(), h = try await host(base)
        for _ in 0..<10 {
            let r = try await client { $0.connectOnly = true }.run(to: endpoint(h.port), offer: nil)
            XCTAssertTrue(r.finished)
            XCTAssertEqual(r.v["暗号の版"], "0303")
            try await idle(h)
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
            let total = chunks(o)
            let first = try await client { $0.cut = .chunks(total * percent / 100) }.run(to: endpoint(h.port), offer: o)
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

    // MARK: I-150：アプリが急に終了したあとの続き（終了のタイミングを変える・両方向）

    static let stages: [LinkCut] = [.paired, .secure, .offered, .accepted, .chunks(1), .chunks(30), .allSent, .finished]

    /// 送る側のアプリが急に終了 → 開き直して、すぐ続きを申し込む（前の通信の片づけを待たない）
    func testSenderKilledAtEveryStage() async throws {
        for cut in NetTests.stages {
            let base = tmp(), digits = Count(), asked = Count(), o = try offer(tmp(), mb: 12)
            let h = try await host(base) {
                $0.confirm = { _, _ in digits.add(); return true }
                $0.consent = { _, _ in asked.add(); return .accept(skip: []) }
            }
            var key: Data?
            let first = try await client { $0.cut = cut; $0.onKey = { key = $0 } }.run(to: endpoint(h.port), offer: o)
            XCTAssertTrue(first.cut, "\(cut)")
            // 送る側は、6 桁を両方が確かめた直後に鍵を残している
            XCTAssertNotNil(key, "\(cut)")
            let t0 = Date()
            let second = try await client { $0.confirm = { _ in digits.add(); return true } }.run(to: endpoint(h.port), offer: o, resumeKey: key)
            XCTAssertTrue(second.finished, "\(cut)")
            XCTAssertTrue(arrived(base, o), "\(cut)")
            XCTAssertEqual(arrivedCount(base), 1, "\(cut)")
            // 6 桁は最初の 1 回だけ。受け取ることへの同意は省かれない（切れる前に押していなければ、続きで聞く）
            XCTAssertEqual(digits.value, 1, "\(cut)")
            if cut == .offered { XCTAssertTrue((1...2).contains(asked.value), "\(cut)") } else { XCTAssertEqual(asked.value, 1, "\(cut)") }
            try await idle(h)
            XCTAssertEqual(h.receiver.kept().count, 0, "\(cut)")
            print("送る側が終了 \(cut)：続きから \(second.v["続きから"] ?? "")・送り直し \(second.sent)／\(chunks(o))・前に受け取り済み \(second.already)・かかった秒 \(String(format: "%.2f", Date().timeIntervalSince(t0)))")
        }
    }

    /// 送る側が最後の区切りを送った直後に終了して、すぐ続きを申し込んだ。受け取る側の前の通信は、まだ受け取り終える途中。
    /// 引き継ぎを待つ間に受け取り終わるので、「知らない転送」と断らずに「もう届いています」と答える
    /// （2027-01-02 の Mac の検査で、testSenderKilledAtEveryStage がまれに落ちた順番を、必ず起きるようにしたもの）
    func testResumeWhilePreviousSessionIsFinishing() async throws {
        let base = tmp(), digits = Count(), asked = Count(), o = try offer(tmp(), mb: 6)
        let h = try await host(base) {
            $0.confirm = { _, _ in digits.add(); return true }
            $0.consent = { _, _ in asked.add(); return .accept(skip: []) }
            $0.beforeFinish = { _ = try? await Task.sleep(nanoseconds: 500_000_000) }
        }
        var key: Data?
        let first = try await client { $0.cut = .finished; $0.onKey = { key = $0 } }.run(to: endpoint(h.port), offer: o)
        XCTAssertTrue(first.cut)
        XCTAssertNotNil(key)
        // 受け取る側は、まだ受け取り終えていない（途中のものが残っている）
        XCTAssertEqual(arrivedCount(base), 0)
        let second = try await client { $0.confirm = { _ in digits.add(); return true } }.run(to: endpoint(h.port), offer: o, resumeKey: key)
        XCTAssertTrue(second.finished)
        XCTAssertTrue(second.already, "前の通信が受け取り終えたので、送り直さない")
        XCTAssertEqual(second.sent, 0)
        XCTAssertTrue(arrived(base, o))
        XCTAssertEqual(arrivedCount(base), 1)
        XCTAssertEqual(digits.value, 1)
        XCTAssertEqual(asked.value, 1)
        try await idle(h)
        XCTAssertEqual(h.receiver.kept().count, 0)
        print("受け取り終える途中に続きを申し込む：前に受け取り済み \(second.already)・送り直し \(second.sent)／\(chunks(o))")
    }

    /// 受け取る側のアプリが急に終了 → 開き直す → 送る側が続きを申し込む
    func testReceiverKilledAtEveryStage() async throws {
        for cut in NetTests.stages {
            let base = tmp(), digits = Count(), asked = Count(), o = try offer(tmp(), mb: 12)
            let setup: (inout LinkHost.Options) -> Void = {
                $0.confirm = { _, _ in digits.add(); return true }
                $0.consent = { _, _ in asked.add(); return .accept(skip: []) }
            }
            var h = try await host(base) { setup(&$0); $0.cut = cut }
            var key: Data?
            let died = await failed { _ = try await self.client { $0.onKey = { key = $0 }; $0.timeout = 6; $0.idle = 3 }.run(to: self.endpoint(h.port), offer: o) }
            XCTAssertTrue(died, "\(cut)")
            XCTAssertNotNil(key, "\(cut)")
            // 受け取る側のアプリを開き直した
            h = try await host(base, setup)
            let second = try await client { $0.confirm = { _ in digits.add(); return true } }.run(to: endpoint(h.port), offer: o, resumeKey: key)
            XCTAssertTrue(second.finished, "\(cut)")
            XCTAssertTrue(arrived(base, o), "\(cut)")
            XCTAssertEqual(arrivedCount(base), 1, "\(cut)")
            XCTAssertEqual(digits.value, 1, "\(cut)")
            XCTAssertEqual(asked.value, 1, "\(cut)")
            // 受け取り終わったあと「届きました」を返す前に終了したときは、もう一度受け取らずに「もう届いています」と答える
            XCTAssertEqual(second.already, cut == .finished, "\(cut)")
            if cut == .finished { XCTAssertEqual(second.sent, 0) }
            try await idle(h)
            XCTAssertEqual(h.receiver.kept().count, 0, "\(cut)")
            print("受け取る側が終了 \(cut)：続きから \(second.v["続きから"] ?? "")・送り直し \(second.sent)／\(chunks(o))・前に受け取り済み \(second.already)")
        }
    }

    /// 送る側と受け取る側の終了を、交互に 12 回くり返す
    func testRepeatedInterruptionsBothSides() async throws {
        let base = tmp(), digits = Count(), asked = Count(), o = try offer(tmp(), mb: 40)
        let setup: (inout LinkHost.Options) -> Void = {
            $0.confirm = { _, _ in digits.add(); return true }
            $0.consent = { _, _ in asked.add(); return .accept(skip: []) }
        }
        var key: Data?
        var h = try await host(base, setup)
        var sent = 0
        for n in 0..<12 {
            if n % 2 == 0 {
                // 送る側が終了
                let r = try await client { $0.cut = .chunks(5 + n); $0.onKey = { key = $0 } }.run(to: endpoint(h.port), offer: o, resumeKey: key)
                XCTAssertTrue(r.cut, "\(n)")
                sent += r.sent
            } else {
                // 受け取る側が終了（前の通信の片づけを待たずに、開き直す）
                h.stop()
                h = try await host(base) { setup(&$0); $0.cut = .chunks(7 + n) }
                let died = await failed { _ = try await self.client { $0.timeout = 6; $0.idle = 3 }.run(to: self.endpoint(h.port), offer: o, resumeKey: key) }
                XCTAssertTrue(died, "\(n)")
                h = try await host(base, setup)
            }
            XCTAssertFalse(arrived(base, o))
        }
        let last = try await client().run(to: endpoint(h.port), offer: o, resumeKey: key)
        XCTAssertTrue(last.finished)
        XCTAssertFalse(last.already)
        XCTAssertTrue(arrived(base, o))
        XCTAssertEqual(arrivedCount(base), 1)
        XCTAssertEqual(digits.value, 1)
        XCTAssertEqual(asked.value, 1)
        XCTAssertLessThan(last.sent, chunks(o))
        print("12 回の中断のあと：続きから \(last.v["続きから"] ?? "")・最後に送った \(last.sent)／\(chunks(o))")
    }

    // MARK: I-150：実機で起きた順番そのまま

    /// だれも待っていない番号（つないでも、つながらない）
    func deadPort() async throws -> UInt16 {
        let l = try LinkListener(params: LinkNet.plain(.noCell), service: nil) { $0.cancel() }
        try await l.start()
        let p = l.port
        l.cancel()
        try await Task.sleep(nanoseconds: 200_000_000)
        return p
    }

    /// 1 つ目：6 桁は確かめたのに、暗号の窓口につながらず「時間切れ：接続」→ 開き直して続き。
    /// 前の作りでは、受け取る側が何も書いていなかったので「知らない転送」で断られた
    func testFieldCaseKeyOnBothSidesAfterDigits() async throws {
        let base = tmp(), asked = Count(), o = try offer(tmp(), mb: 2)
        let h = try await host(base) { $0.timeout = 4; $0.consent = { _, _ in asked.add(); return .accept(skip: []) } }
        let dead = try await deadPort()
        var key: Data?
        var first = ""
        do {
            _ = try await client { $0.timeout = 3; $0.onKey = { key = $0 }; $0.dataEndpoint = { [unowned self] _, _ in self.endpoint(dead) } }.run(to: endpoint(h.port), offer: o)
        } catch { first = "\(error)" }
        XCTAssertEqual(first, "時間切れ：接続")
        XCTAssertNotNil(key)
        // 受け取る側も、同じ時点で続きの鍵を書いている。目録も同意もまだ
        XCTAssertTrue(h.receiver.knows(o.catalog.tid))
        XCTAssertEqual(h.receiver.saved(o.catalog.tid)?.consented, false)
        XCTAssertEqual(asked.value, 0)
        // 開き直して、すぐ続きを申し込む
        let second = try await client().run(to: endpoint(h.port), offer: o, resumeKey: key)
        XCTAssertTrue(second.finished)
        XCTAssertEqual(asked.value, 1)
        XCTAssertTrue(arrived(base, o))
        print("実機の順番 1：", first, "→ 続きから", second.v["続きから"] ?? "", "→ 完了")
    }

    /// 2 つ目：送っている途中でアプリが消え、切れたことが受け取る側に伝わらない → 開き直して、すぐ続き。
    /// 前の作りでは、受け取る側が時間切れ（20 秒）に気づくまで「使用中」で断られた
    func testFieldCaseResumeWhileOldConnectionLingers() async throws {
        let base = tmp(), o = try offer(tmp(), mb: 8)
        let h = try await host(base) { $0.idle = 60; $0.timeout = 60 }
        var key: Data?
        let relay = LinkBoxed<FreezeRelay?>(nil)
        let c = client {
            $0.pace = 0.05
            $0.onKey = { key = $0 }
            $0.dataEndpoint = { [unowned self] _, port in
                relay.value = try! FreezeRelay(target: port)
                return self.endpoint(relay.value!.port)
            }
            $0.onProgress = { got, _ in if got >= 2 << 20 { relay.value?.freeze() } }
        }
        let port = h.port
        let t = Task { _ = try? await c.run(to: self.endpoint(port), offer: o) }
        try await eventually("流れが止まる") { relay.value?.frozen == true }
        try await Task.sleep(nanoseconds: 500_000_000)
        let got = h.receiver.have.first ?? 0
        XCTAssertGreaterThan(got, 0)
        XCTAssertTrue(h.isBusy)
        // 開き直して、すぐ続きを申し込む。3 回続けて「使用中」だった所
        let t0 = Date()
        let second = try await client().run(to: endpoint(h.port), offer: o, resumeKey: key)
        let took = Date().timeIntervalSince(t0)
        XCTAssertTrue(second.finished)
        XCTAssertLessThan(took, 10)
        XCTAssertTrue(arrived(base, o))
        XCTAssertEqual(arrivedCount(base), 1)
        c.drop()
        t.cancel()
        relay.value?.stop()
        print("実機の順番 2：前の通信が残ったまま続きを申し込んで", String(format: "%.2f", took), "秒で完了・続きから", second.v["続きから"] ?? "")
    }

    // MARK: 前の通信が残っているとき

    /// 区切りを n 個送った所で、切らずに黙る送る側（急に消えたのに、切れたことが伝わらないとき）
    func stalled(_ h: LinkHost, _ o: LinkOffer, after n: Int, key: @escaping (Data) -> Void) async throws -> Task<Void, Never> {
        let c = client { $0.stall = .chunks(n); $0.onKey = key }
        let port = h.port
        let t = Task { _ = try? await c.run(to: self.endpoint(port), offer: o) }
        try await eventually("区切りが \(n) 個届く") { h.receiver.have.first == n }
        return t
    }

    /// 相手がだまって消えたら、決めた秒数で片づける。届いた分は残る
    func testSilentSenderIsCleanedUp() async throws {
        let base = tmp(), h = try await host(base) { $0.idle = 2 }, o = try offer(tmp(), mb: 8)
        var key: Data?
        let t = try await stalled(h, o, after: 6) { key = $0 }
        let t0 = Date()
        try await idle(h)
        XCTAssertLessThan(Date().timeIntervalSince(t0), 7)
        XCTAssertEqual(h.receiver.kept().first?.have, UInt64(6) * UInt64(NetTests.chunk))
        t.cancel()
        let second = try await client().run(to: endpoint(h.port), offer: o, resumeKey: key)
        XCTAssertTrue(second.finished)
        XCTAssertEqual(second.v["続きから"], "6,0")
        XCTAssertTrue(arrived(base, o))
    }

    /// 同じ転送の続きは、前の通信の片づけを待たずに引き継ぐ。鍵を持たない相手には、前の通信を止められない
    func testSameTransferTakesOverAtOnce() async throws {
        let base = tmp(), h = try await host(base) { $0.idle = 60 }, o = try offer(tmp(), mb: 8)
        var key: Data?
        let t = try await stalled(h, o, after: 6) { key = $0 }
        // 別の相手の、はじめての申し込みは断る（受け取っている最中）
        let other = try offer(tmp(), mb: 1, seed: 9)
        let r1 = await refusal { _ = try await self.client().run(to: self.endpoint(h.port), offer: other) }
        XCTAssertEqual(r1, "使用中")
        // 別の転送の続きも断る
        let r2 = await refusal { _ = try await self.client().run(to: self.endpoint(h.port), offer: other, resumeKey: randomBytes(32)) }
        XCTAssertEqual(r2, "使用中")
        // 転送の番号を知っているだけの相手（鍵を持たない）：暗号の窓口が開かないので、前の通信はそのまま
        let stranger = await failed { _ = try await self.client { $0.timeout = 4 }.run(to: self.endpoint(h.port), offer: o, resumeKey: randomBytes(32)) }
        XCTAssertTrue(stranger)
        XCTAssertTrue(h.isBusy)
        XCTAssertEqual(h.receiver.have.first, 6)
        // 鍵を持つ相手の続き：待たずに引き継ぐ
        let t0 = Date()
        let second = try await client().run(to: endpoint(h.port), offer: o, resumeKey: key)
        let took = Date().timeIntervalSince(t0)
        XCTAssertTrue(second.finished)
        XCTAssertEqual(second.v["続きから"], "6,0")
        XCTAssertLessThan(took, 10, "前の通信の時間切れ（60 秒）を待っていない")
        XCTAssertTrue(arrived(base, o))
        XCTAssertEqual(arrivedCount(base), 1)
        t.cancel()
        print("引き継ぎにかかった秒", String(format: "%.2f", took))
    }

    // MARK: 受け取ることへの同意

    /// 6 桁が同じでも、人が「受け取る」を押す前に切れたら、続きでもう一度聞く
    func testConsentAskedAgainWhenCutBeforeAnswer() async throws {
        let base = tmp(), digits = Count(), asked = Count(), withdrawn = Count(), o = try offer(tmp(), mb: 4)
        let h = try await host(base) {
            $0.confirm = { _, _ in digits.add(); return true }
            $0.consent = { _, _ in
                asked.add()
                if asked.value >= 2 { return .accept(skip: []) }
                // 1 回目：人がまだ押していない。相手がいなくなると、問いは取り消される
                while !Task.isCancelled { try? await Task.sleep(nanoseconds: 20_000_000) }
                withdrawn.add()
                // 取り消されたあとに出た答えは、使われない
                return .accept(skip: [])
            }
        }
        var key: Data?
        let c1 = client { $0.onKey = { key = $0 } }
        let port = h.port
        let t = Task { _ = try? await c1.run(to: self.endpoint(port), offer: o) }
        try await eventually("同意の問いが出る") { asked.value == 1 }
        XCTAssertEqual(h.receiver.kept().first?.consented, false)
        c1.drop() // 送る側のアプリが終了した
        try await eventually("問いが取り消される") { withdrawn.value == 1 }
        try await idle(h)
        _ = await t.value
        // 6 桁は済んでいるが、同意は済んでいない。1 バイトも受け取っていない
        let kept = h.receiver.kept()
        XCTAssertEqual(kept.count, 1)
        XCTAssertEqual(kept.first?.consented, false)
        XCTAssertEqual(kept.first?.have, 0)
        XCTAssertEqual(kept.first?.peer, "送る人")
        XCTAssertFalse(arrived(base, o))
        // 続き：6 桁は聞かない。同意は、もう一度聞く
        let second = try await client().run(to: endpoint(h.port), offer: o, resumeKey: key)
        XCTAssertTrue(second.finished)
        XCTAssertEqual(digits.value, 1)
        XCTAssertEqual(asked.value, 2)
        XCTAssertTrue(arrived(base, o))
    }

    /// 同意のあとに切れたときは、続きでもう一度は聞かない。中身が変わっていたら断る
    func testConsentHoldsOnlyForSameContents() async throws {
        let base = tmp(), asked = Count(), dir = tmp(), o = try offer(dir, mb: 6)
        let h = try await host(base) { $0.consent = { _, _ in asked.add(); return .accept(skip: []) } }
        let first = try await client { $0.cut = .chunks(5) }.run(to: endpoint(h.port), offer: o)
        try await idle(h)
        XCTAssertEqual(asked.value, 1)
        // 同じ番号・同じ鍵で、中身だけを差し替えた
        let swapped = try offer(dir, mb: 6, seed: 2, tid: o.catalog.tid)
        let r = await refusal { _ = try await self.client().run(to: self.endpoint(h.port), offer: swapped, resumeKey: first.resumeKey) }
        XCTAssertEqual(r, "目録ちがい")
        try await idle(h)
        XCTAssertEqual(asked.value, 1, "差し替えたものについて、同意の問いは出ない")
        let second = try await client().run(to: endpoint(h.port), offer: o, resumeKey: first.resumeKey)
        XCTAssertTrue(second.finished)
        XCTAssertEqual(asked.value, 1)
        XCTAssertTrue(arrived(base, o))
    }

    func testDeclineKeepsNothing() async throws {
        let base = tmp(), o = try offer(tmp(), mb: 4)
        let h = try await host(base) { $0.consent = { _, _ in .decline } }
        var key: Data?
        let r = await refusal { _ = try await self.client { $0.onKey = { key = $0 } }.run(to: self.endpoint(h.port), offer: o) }
        XCTAssertEqual(r, "受け取らない")
        try await idle(h)
        XCTAssertEqual(h.receiver.kept().count, 0)
        XCTAssertEqual(arrivedCount(base), 0)
        // 断ったあとは、同じ鍵でも続けられない
        let again = await refusal { _ = try await self.client().run(to: self.endpoint(h.port), offer: o, resumeKey: key) }
        XCTAssertEqual(again, "知らない転送")
    }

    func testNoAnswerIsNotConsent() async throws {
        let base = tmp(), asked = Count(), o = try offer(tmp(), mb: 4)
        let h = try await host(base) {
            $0.consentWait = 1.5
            $0.consent = { _, _ in
                asked.add()
                if asked.value >= 2 { return .accept(skip: []) }
                while !Task.isCancelled { try? await Task.sleep(nanoseconds: 20_000_000) }
                return .accept(skip: [])
            }
        }
        var key: Data?
        let r = await refusal { _ = try await self.client { $0.onKey = { key = $0 } }.run(to: self.endpoint(h.port), offer: o) }
        XCTAssertEqual(r, "答えがなかった")
        try await idle(h)
        XCTAssertEqual(h.receiver.kept().first?.consented, false)
        XCTAssertEqual(arrivedCount(base), 0)
        let second = try await client().run(to: endpoint(h.port), offer: o, resumeKey: key)
        XCTAssertTrue(second.finished)
        XCTAssertEqual(asked.value, 2)
    }

    /// 相手の人が答えるまで、送る側は待てる（待っている間「まだいます」が届く）
    func testSenderWaitsForSlowAnswer() async throws {
        let base = tmp(), o = try offer(tmp(), mb: 2)
        let h = try await host(base) { $0.consent = { _, _ in
            try? await Task.sleep(nanoseconds: 6_000_000_000)
            return .accept(skip: [])
        } }
        // 送る側は 3 秒なにも届かなければ切れたとみなす設定。合図が届くので、6 秒待てる
        let r = try await client { $0.idle = 3 }.run(to: endpoint(h.port), offer: o)
        XCTAssertTrue(r.finished)
        XCTAssertTrue(arrived(base, o))
    }

    /// もう持っている図面は、送ってもらわない（記録だけが届く）
    func testSkipDrawingReceiverAlreadyHas() async throws {
        let base = tmp(), o = try offer(tmp(), mb: 10)
        let h = try await host(base) { $0.consent = { cat, _ in
            // 名前ではなく、覚え書き（図面の指紋）で見分ける
            .accept(skip: cat.items[0].note == "指紋 1" ? [0] : [])
        } }
        let r = try await client().run(to: endpoint(h.port), offer: o)
        XCTAssertTrue(r.finished)
        XCTAssertEqual(r.sent, 1)
        XCTAssertEqual(r.v["続きから"], "\(o.catalog.items[0].sums.count),0")
        let out = base.appendingPathComponent("done/\(o.catalog.tid.hex)")
        XCTAssertEqual(Set(try FileManager.default.contentsOfDirectory(atPath: out.path)), ["1", "items.json"])
        XCTAssertTrue(same(out.appendingPathComponent("1"), o.files[1]))
    }

    // MARK: 休む・やめる

    func testSenderPausesThenResumes() async throws {
        let base = tmp(), o = try offer(tmp(), mb: 16)
        var kinds: [String] = []
        let h = try await host(base) { $0.onEvent = { name, v in if name == "失敗" { kinds.append(v["種類"] ?? "") } } }
        var key: Data?
        let me = LinkBoxed<LinkClient?>(nil)
        let c = client { $0.pace = 0.01; $0.onKey = { key = $0 }; $0.onProgress = { got, _ in if got >= 2 << 20 { me.value?.pause() } } }
        me.value = c
        do {
            _ = try await c.run(to: endpoint(h.port), offer: o)
            XCTFail("休まなかった")
        } catch LinkError.paused(let who) {
            XCTAssertEqual(who, "自分")
        }
        let t0 = Date()
        try await idle(h)
        // 受け取る側は「切れた」ではなく「相手が休んだ」と分かる。時間切れを待たない
        XCTAssertLessThan(Date().timeIntervalSince(t0), 3)
        XCTAssertEqual(kinds, ["休み"])
        let second = try await client().run(to: endpoint(h.port), offer: o, resumeKey: key)
        XCTAssertTrue(second.finished)
        XCTAssertNotEqual(second.v["続きから"], "0,0")
        XCTAssertTrue(arrived(base, o))
    }

    func testReceiverPausesThenResumes() async throws {
        let base = tmp(), o = try offer(tmp(), mb: 16)
        let me = LinkBoxed<LinkHost?>(nil), fired = Count()
        var h = try await host(base) { $0.onEvent = { name, v in
            if name == "進み", fired.value == 0, (UInt64(v["受け取った"] ?? "") ?? 0) >= 2 << 20 {
                fired.add()
                Task { await me.value?.pause() }
            }
        } }
        me.value = h
        var key: Data?
        do {
            _ = try await client { $0.pace = 0.01; $0.onKey = { key = $0 } }.run(to: endpoint(h.port), offer: o)
            XCTFail("休まなかった")
        } catch LinkError.paused(let who) {
            // 送る側は「切れた」ではなく「相手が休んだ」と分かる
            XCTAssertEqual(who, "相手")
        }
        // 受け取る側が戻ってきた
        h = try await host(base)
        let second = try await client().run(to: endpoint(h.port), offer: o, resumeKey: key)
        XCTAssertTrue(second.finished)
        XCTAssertNotEqual(second.v["続きから"], "0,0")
        XCTAssertTrue(arrived(base, o))
    }

    func testSenderCancelRemovesEverything() async throws {
        let base = tmp(), o = try offer(tmp(), mb: 16), h = try await host(base)
        var key: Data?
        let me = LinkBoxed<LinkClient?>(nil)
        let c = client { $0.pace = 0.01; $0.onKey = { key = $0 }; $0.onProgress = { got, _ in if got >= 2 << 20 { me.value?.cancel() } } }
        me.value = c
        let r = await refusal { _ = try await c.run(to: self.endpoint(h.port), offer: o) }
        XCTAssertEqual(r, "やめた（自分）")
        try await idle(h)
        // 受け取る側に、続きの鍵も途中のデータも残らない
        XCTAssertEqual(h.receiver.kept().count, 0)
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: base.appendingPathComponent("transfers").path), [])
        let again = await refusal { _ = try await self.client().run(to: self.endpoint(h.port), offer: o, resumeKey: key) }
        XCTAssertEqual(again, "知らない転送")
        XCTAssertEqual(arrivedCount(base), 0)
    }

    func testReceiverCancelRemovesEverything() async throws {
        let base = tmp(), o = try offer(tmp(), mb: 16)
        let me = LinkBoxed<LinkHost?>(nil), fired = Count(), tid = o.catalog.tid
        let h = try await host(base) { $0.onEvent = { name, v in
            if name == "進み", fired.value == 0, (UInt64(v["受け取った"] ?? "") ?? 0) >= 2 << 20 {
                fired.add()
                Task { await me.value?.cancel(tid) }
            }
        } }
        me.value = h
        var key: Data?
        let r = await refusal { _ = try await self.client { $0.pace = 0.01; $0.onKey = { key = $0 } }.run(to: self.endpoint(h.port), offer: o) }
        XCTAssertEqual(r, "やめた")
        try await idle(h)
        try await eventually("途中のものが消える") { h.receiver.kept().isEmpty }
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: base.appendingPathComponent("transfers").path), [])
        let again = await refusal { _ = try await self.client().run(to: self.endpoint(h.port), offer: o, resumeKey: key) }
        XCTAssertEqual(again, "知らない転送")
        XCTAssertEqual(arrivedCount(base), 0)
    }

    /// アプリを開き直したあとは、人が「続きを受け取る」を押すまで、続きを受けない
    func testResumeWaitsForReceiverToAllow() async throws {
        let base = tmp(), o = try offer(tmp(), mb: 6), allow = LinkBoxed(false)
        var h = try await host(base)
        let first = try await client { $0.cut = .chunks(8) }.run(to: endpoint(h.port), offer: o)
        try await idle(h)
        h.stop()
        h = try await host(base) { $0.mayResume = { _ in allow.value } }
        let r = await refusal { _ = try await self.client().run(to: self.endpoint(h.port), offer: o, resumeKey: first.resumeKey) }
        XCTAssertEqual(r, "いまは受けない")
        try await idle(h)
        XCTAssertEqual(h.receiver.kept().count, 1)
        allow.value = true
        let second = try await client().run(to: endpoint(h.port), offer: o, resumeKey: first.resumeKey)
        XCTAssertTrue(second.finished)
        XCTAssertTrue(arrived(base, o))
    }

    func testResumeRefusals() async throws {
        let base = tmp(), h = try await host(base), dir = tmp(), o = try offer(dir, mb: 10)
        let first = try await client { $0.cut = .chunks(20) }.run(to: endpoint(h.port), offer: o)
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
        rec = try LinkOffer(tid: o.catalog.tid, chunk: NetTests.chunk, files: rec.files, kinds: ["drawing", "record"], names: ["見本.jww", "記録"], notes: ["指紋 1", ""])
        let r1 = await attempt(rec, key)
        XCTAssertEqual(r1, "目録ちがい")
        let dr = try offer(dir, mb: 10, seed: 2, tid: o.catalog.tid)
        let r2 = await attempt(dr, key)
        XCTAssertEqual(r2, "目録ちがい")
        // 中身は同じで、覚え書き（図面の指紋）だけが違う
        let noted = try LinkOffer(tid: o.catalog.tid, chunk: NetTests.chunk, files: o.files, kinds: ["drawing", "record"], names: ["見本.jww", "記録"], notes: ["指紋 別", ""])
        let r2b = await attempt(noted, key)
        XCTAssertEqual(r2b, "目録ちがい")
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
        try await idle(h)
        // 終わった転送をもう一度申し込むと、受け取り直さずに「もう届いています」と答える（二重に入らない）
        let again = try await client().run(to: endpoint(h.port), offer: o, resumeKey: key)
        XCTAssertTrue(again.finished)
        XCTAssertTrue(again.already)
        XCTAssertEqual(again.sent, 0)
        XCTAssertEqual(arrivedCount(base), 1)
        try await idle(h)
        // 終わった番号で、中身を変えたものは断る。鍵を持たない相手には何も答えない
        let r4 = await attempt(dr, key)
        XCTAssertEqual(r4, "目録ちがい")
        let r5 = await failed { _ = try await self.client { $0.timeout = 6 }.run(to: self.endpoint(h.port), offer: o, resumeKey: randomBytes(32)) }
        XCTAssertTrue(r5)
        try await idle(h)
        // アプリが取り込んだあとでも、同じ
        h.receiver.consumed(o.catalog.tid)
        let again2 = try await client().run(to: endpoint(h.port), offer: o, resumeKey: key)
        XCTAssertTrue(again2.already)
        XCTAssertEqual(arrivedCount(base), 0)
    }

    // MARK: 相手の確かめ

    func testWrongKeyCannotOpen() async throws {
        let base = tmp(), asked = Count(), h = try await host(base) { $0.consent = { _, _ in asked.add(); return .accept(skip: []) } }, o = try offer(tmp(), mb: 1)
        let bad = await failed { _ = try await self.client { $0.wrongKey = true; $0.timeout = 6 }.run(to: self.endpoint(h.port), offer: o) }
        XCTAssertTrue(bad)
        try await idle(h)
        // 目録は 1 つも届いていない。同意の問いも出ない
        XCTAssertTrue(h.receiver.kept().allSatisfy { $0.catalog == nil && $0.have == 0 })
        XCTAssertEqual(asked.value, 0)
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
        h = try await host(base) { $0.reopen = false; $0.confirm = { _, _ in false } }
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
        let asked = Count()
        let base = tmp(), h = try await host(base) { $0.freeSpace = { 20 << 20 }; $0.consent = { _, _ in asked.add(); return .accept(skip: []) } }, o = try offer(tmp(), mb: 5)
        let r = await refusal { _ = try await self.client().run(to: self.endpoint(h.port), offer: o) }
        // 相手には「受け取れない」とだけ伝わる（空きの量から分かったことは、端末の外へ出さない）
        XCTAssertEqual(r, "受け取れない")
        try await idle(h)
        // 入らないものについて、人に聞かない。何も残さない
        XCTAssertEqual(asked.value, 0)
        XCTAssertEqual(h.receiver.kept().count, 0)
    }

    // MARK: 通信を写し取る

    func testWireIsEncrypted() async throws {
        let mark = utf8(LinkPayload.marker)
        // 写し取りの道具が働いていることの確かめ：暗号なしで流すと、目印が見つかる
        let plainGot = LinkInbox<Data>()
        let l = try LinkListener(params: LinkNet.plain(.noCell), service: nil) { c in
            let ch = LinkChannel(c)
            Task { try? await ch.open(); if let f = try? await ch.receive() { plainGot.offer(f.payload) } }
        }
        try await l.start()
        let tap0 = try await LinkRelay.start(target: l.port)
        let ch = LinkChannel(NWConnection(to: endpoint(tap0.port), using: LinkNet.plain(.noCell)))
        try await ch.open()
        try await ch.send(LinkFrame(.ping, mark + randomBytes(1000)))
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
        XCTAssertNil(wire.range(of: utf8("指紋 1")), "図面の指紋が見える")
        // 確かめの窓口（暗号なし）には、公開してよい値しか流れない
        let pairWire = pairTap.seen()
        XCTAssertNil(pairWire.range(of: mark))
        XCTAssertNil(pairWire.range(of: r.resumeKey!))
        XCTAssertNil(pairWire.range(of: utf8(r.digits)))
        XCTAssertNil(pairWire.range(of: utf8("見本.jww")))
        XCTAssertNil(pairWire.range(of: utf8("指紋 1")))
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
