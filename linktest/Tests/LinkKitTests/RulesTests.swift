import XCTest
@testable import LinkKit

/// 決まりの部分の検査。通信を使わないので、どの計算機でも流せる。
/// 「試験の答え」は PC の模型（検証の道具/verify-link.mjs）が出した値。iPhone 側が同じ答えになることを見る
final class RulesTests: XCTestCase {
    func rep(_ b: UInt8, _ n: Int) -> Data { Data(repeating: b, count: n) }

    func tmp() -> URL {
        let u = FileManager.default.temporaryDirectory.appendingPathComponent("linkkit-" + randomBytes(6).hex, isDirectory: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: u) }
        return u
    }

    // MARK: 模型と同じ答え

    func testAnswersMatchModel() throws {
        let a = try LinkKey(raw: rep(1, 32)), b = try LinkKey(raw: rep(2, 32))
        XCTAssertEqual(a.pub.hex, "a4e09292b651c278b9772c569f5fa9bb13d906b46ab68c9df9dc2b4409f8a209")
        XCTAssertEqual(b.pub.hex, "ce8d3ad1ccb633ec7b70c17814a5c76ecd029685050d344745ba05870e587d59")
        XCTAssertEqual(Pairing.commitment(pub: a.pub, nonce: rep(3, 32)).hex, "69bbcc43b0f8b2e53305336b5ac8f5b246507fae18b56c25a53620b9e6222e03")
        let sa = try Pairing.session(mine: a, their: b.pub, aPub: a.pub, bPub: b.pub)
        let sb = try Pairing.session(mine: b, their: a.pub, aPub: a.pub, bPub: b.pub)
        XCTAssertEqual(sa, sb)
        XCTAssertEqual(sa.digits, "861360")
        XCTAssertEqual(sa.psk.hex, "081cbf721afde96145bac918c960d25920a596caf74985f10263620afa9ce803")
        XCTAssertEqual(sa.resume.hex, "9700fa4d92dde98e0d81c75a11654e17230dc297cfa77879c7f474dd1a860a1e")
        XCTAssertEqual(sa.sid.count, 16)
        let c = LinkCatalog(tid: rep(4, 16), chunk: 64, items: [
            LinkItem(kind: "drawing", name: "見本.jww", data: rep(5, 200), chunk: 64),
            LinkItem(kind: "record", name: "記録", data: utf8(#"{"見本":1}"#), chunk: 64),
        ])
        XCTAssertEqual(c.bind.hex, "9be82a520ff76ce590781e86c365786b3e721667db6165d4e60ae82673ecf4a2")
        XCTAssertEqual(LinkCatalog.prove(key: sa.resume, role: "send", na: rep(6, 32), nb: rep(7, 32), catalog: c).hex,
                       "a00daf0ee4a8d8ffeb7548d11368a59f2cdf61f36721f7477ac3b42418879155")
    }

    func testPairing() throws {
        for _ in 0..<50 {
            let a = LinkKey(), b = LinkKey()
            let x = try Pairing.session(mine: a, their: b.pub, aPub: a.pub, bPub: b.pub)
            let y = try Pairing.session(mine: b, their: a.pub, aPub: a.pub, bPub: b.pub)
            XCTAssertEqual(x, y)
            XCTAssertEqual(x.digits.count, 6)
            XCTAssertTrue(x.digits.allSatisfy { $0.isNumber })
            XCTAssertNotEqual(x.psk, x.resume)
            // 送る側と受け取る側を入れ替えると、別の値になる
            XCTAssertNotEqual(try Pairing.session(mine: a, their: b.pub, aPub: b.pub, bPub: a.pub).psk, x.psk)
        }
        // だれでも作れる特別な鍵（全部 0）は断る
        XCTAssertThrowsError(try Pairing.session(mine: LinkKey(), their: rep(0, 32), aPub: rep(0, 32), bPub: rep(1, 32)))
        XCTAssertThrowsError(try Pairing.session(mine: LinkKey(), their: rep(1, 31), aPub: rep(1, 31), bPub: rep(1, 32)))
        // 続きからの鍵は、使い捨ての値が 1 つ変わると変わる
        let k = randomBytes(32), na = randomBytes(32), nb = randomBytes(32)
        let r = Pairing.resumeSession(resumeKey: k, na: na, nb: nb)
        XCTAssertEqual(r, Pairing.resumeSession(resumeKey: k, na: na, nb: nb))
        XCTAssertNotEqual(r.psk, Pairing.resumeSession(resumeKey: k, na: nb, nb: na).psk)
        XCTAssertNotEqual(r.psk, Pairing.resumeSession(resumeKey: randomBytes(32), na: na, nb: nb).psk)
        XCTAssertNotEqual(r.sid, Pairing.resumeSession(resumeKey: k, na: randomBytes(32), nb: nb).sid)
    }

    // MARK: 目録

    func testCatalogRoundTripAndLimits() throws {
        let d = randomBytes(1000)
        let c = LinkCatalog(tid: randomBytes(16), chunk: 64, items: [
            LinkItem(kind: "drawing", name: "図面.jww", data: d, chunk: 64),
            LinkItem(kind: "record", name: "記録", data: Data(), chunk: 64),
        ])
        XCTAssertEqual(c.items[0].sums.count, 16)
        XCTAssertEqual(c.items[1].sums.count, 1)
        let back = try LinkCatalog(decoding: c.encoded())
        XCTAssertEqual(back, c)
        XCTAssertEqual(back.bind, c.bind)

        // ファイルから作っても同じ
        let dir = tmp()
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let f = dir.appendingPathComponent("a")
        try d.write(to: f)
        XCTAssertEqual(try LinkItem(kind: "drawing", name: "図面.jww", file: f, chunk: 64), c.items[0])

        // 決まりを外れた目録は読まない
        func bad(_ m: (inout LinkCatalog) -> Void, _ msg: String) {
            var x = c
            m(&x)
            XCTAssertThrowsError(try LinkCatalog(decoding: x.encoded()), msg)
        }
        bad({ $0.tid = Data(repeating: 1, count: 15) }, "番号の長さ")
        bad({ $0.chunk = 8 }, "区切りが小さすぎる")
        bad({ $0.chunk = 8 << 20 }, "区切りが大きすぎる")
        bad({ $0.items = [] }, "品が無い")
        bad({ $0.items = Array(repeating: $0.items[0], count: 9) }, "品が多すぎる")
        bad({ $0.items[0].size = 2000 }, "大きさと区切りの数が合わない")
        bad({ $0.items[0].size = 600 << 20 }, "大きすぎる")
        bad({ $0.items[0].sums[3] = Data(repeating: 0, count: 31) }, "値の長さ")
        bad({ $0.items[0].name = String(repeating: "あ", count: 100) }, "名前が長すぎる")
        bad({ $0.items[0].kind = "" }, "種類が空")
        var cut = c.encoded()
        cut.removeLast(3)
        XCTAssertThrowsError(try LinkCatalog(decoding: cut))
        XCTAssertThrowsError(try LinkCatalog(decoding: c.encoded() + Data([0])))
        XCTAssertThrowsError(try LinkCatalog(decoding: Data()))
    }

    // MARK: 受け取りと再開

    struct Case {
        var c: LinkCatalog
        var bufs: [Data]
        var key: Data
    }

    func make(_ i: Int, chunk: UInt32 = 64) -> Case {
        let d = randomBytes(300 + i * 37)
        let rec = utf8("{\"n\":\(i),\"r\":[" + (0...(i % 50)).map { "{\"id\":\($0)}" }.joined(separator: ",") + "]}")
        let c = LinkCatalog(tid: randomBytes(16), chunk: chunk, items: [
            LinkItem(kind: "drawing", name: "図面.jww", data: d, chunk: chunk),
            LinkItem(kind: "record", name: "記録", data: rec, chunk: chunk),
        ])
        return Case(c: c, bufs: [d, rec], key: randomBytes(32))
    }

    func piece(_ k: Case, _ a: Int, _ i: Int) -> Data {
        let s = i * Int(k.c.chunk), e = min(s + Int(k.c.chunk), k.bufs[a].count)
        return k.bufs[a].subdata(in: s..<e)
    }

    /// 先頭から n 個の区切りだけ送る
    func feed(_ r: LinkReceiver, _ k: Case, count n: Int) throws {
        var left = n
        for (a, item) in k.c.items.enumerated() {
            for i in 0..<item.sums.count where left > 0 {
                XCTAssertEqual(try r.put(item: a, index: i, data: piece(k, a, i)), .ok)
                left -= 1
            }
        }
    }

    func refusal(_ f: () throws -> Void) -> String {
        do { try f() } catch LinkError.refused(let s) { return s } catch { return "ほかの失敗 \(error)" }
        return "通ってしまった"
    }

    func testReceiveResumeRefuse() throws {
        for i in 0..<60 {
            let k = make(i), base = tmp()
            var r = try LinkReceiver(base: base)
            try r.start(k.c, key: k.key)
            XCTAssertEqual(refusal { try r.start(k.c, key: k.key) }, "同じ番号")
            try r.start(make(i + 100).c, key: k.key) // ほかの転送が途中にあっても混ざらない
            _ = try r.resume(k.c, na: Data(), nb: Data(), proof: LinkCatalog.prove(key: k.key, role: "send", na: Data(), nb: Data(), catalog: k.c))

            let total = k.c.items.reduce(0) { $0 + $1.sums.count }
            let cut = [0, total / 2, k.c.items[0].sums.count, total - 1][i % 4]
            try feed(r, k, count: cut)
            XCTAssertEqual(refusal { _ = try r.finish() }, "そろっていない")

            // アプリが強制終了した：置き場を開き直す
            r.close()
            r = try LinkReceiver(base: base)
            XCTAssertTrue(r.knows(k.c.tid))
            XCTAssertEqual(try r.resumeKey(k.c.tid), k.key)

            // 残っていた途中のファイルがこわれていた
            let broken = cut > 0 && i % 5 == 0
            if broken {
                let f = base.appendingPathComponent("transfers/\(k.c.tid.hex)/item-0.part")
                var d = try Data(contentsOf: f)
                d[d.count - 1] ^= 1
                try d.write(to: f)
            }

            let na = randomBytes(32), nb = randomBytes(32)
            func tryResume(_ c: LinkCatalog, key: Data? = nil, a: Data? = nil) throws -> [Int] {
                try r.resume(c, na: na, nb: nb, proof: LinkCatalog.prove(key: key ?? k.key, role: "send", na: a ?? na, nb: nb, catalog: c))
            }
            func changed(_ m: (inout LinkCatalog) -> Void) -> LinkCatalog { var x = k.c; m(&x); return x }
            var rec2 = k.bufs[1]; rec2[rec2.count - 4] ^= 1
            var d2 = k.bufs[0]; d2[5] ^= 1
            let variants: [(String, LinkCatalog)] = [
                ("記録だけ変わった", changed { $0.items[1] = LinkItem(kind: "record", name: "記録", data: rec2, chunk: 64) }),
                ("記録が増えた", changed { $0.items[1] = LinkItem(kind: "record", name: "記録", data: k.bufs[1] + utf8(" "), chunk: 64) }),
                ("図面が変わった", changed { $0.items[0] = LinkItem(kind: "drawing", name: "図面.jww", data: d2, chunk: 64) }),
                ("名前", changed { $0.items[0].name = "別.jww" }),
                ("種類", changed { $0.items[1].kind = "drawing" }),
                ("順番", changed { $0.items.reverse() }),
                ("記録を抜いた", changed { $0.items.removeLast() }),
            ]
            for (m, c) in variants { XCTAssertEqual(refusal { _ = try tryResume(c) }, "目録ちがい", m) }
            XCTAssertEqual(refusal { _ = try tryResume(k.c, key: randomBytes(32)) }, "相手ちがい", "別の端末")
            XCTAssertEqual(refusal { _ = try tryResume(k.c, a: randomBytes(32)) }, "相手ちがい", "前の印の使い回し")
            XCTAssertEqual(refusal { _ = try tryResume(changed { $0.tid = randomBytes(16) }) }, "知らない転送", "別の転送")

            // 断ったあとも、途中のものは残っている
            let have = try tryResume(k.c)
            var want: [Int] = []
            var left = cut
            for item in k.c.items { let n = min(left, item.sums.count); want.append(n); left -= n }
            if broken { want[0] -= 1 }
            // 空でない品は、送った数だけ残る（こわれた所は 1 つ手前まで）
            XCTAssertEqual(have, want, "残っている数 \(i)")

            // まちがった区切りは足さない
            let a = have[0] < k.c.items[0].sums.count ? 0 : 1
            if have[a] < k.c.items[a].sums.count {
                var bad = piece(k, a, have[a]); bad[0] ^= 1
                XCTAssertEqual(try r.put(item: a, index: have[a], data: bad), .bad)
                XCTAssertEqual(try r.put(item: a, index: have[a] + 1, data: piece(k, a, have[a])), .order)
                if have[a] > 0 { XCTAssertEqual(try r.put(item: a, index: have[a] - 1, data: piece(k, a, have[a] - 1)), .dup) }
                XCTAssertEqual(r.have, have)
            }
            for (a, item) in k.c.items.enumerated() {
                for n in have[a]..<item.sums.count { XCTAssertEqual(try r.put(item: a, index: n, data: piece(k, a, n)), .ok) }
            }
            let out = try r.finish()
            XCTAssertEqual(try Data(contentsOf: out.appendingPathComponent("0")), k.bufs[0])
            XCTAssertEqual(try Data(contentsOf: out.appendingPathComponent("1")), k.bufs[1])
            XCTAssertEqual(refusal { _ = try tryResume(k.c) }, "知らない転送", "終わった転送")
            XCTAssertEqual(refusal { try r.start(k.c, key: k.key) }, "同じ番号", "終わった番号の使い回し")
            // 置き場には、決めた名前のファイルしか無い（相手の付けた名前を道に使わない）
            XCTAssertEqual(Set(try FileManager.default.contentsOfDirectory(atPath: out.path)), ["0", "1", "items.json"])
        }
    }

    func testNamesNeverBecomePaths() throws {
        let base = tmp(), r = try LinkReceiver(base: base)
        let d = randomBytes(100)
        let c = LinkCatalog(tid: randomBytes(16), chunk: 64, items: [LinkItem(kind: "drawing", name: "../../外へ.jww", data: d, chunk: 64)])
        try r.start(c, key: randomBytes(32))
        XCTAssertEqual(try r.put(item: 0, index: 0, data: d.prefix(64)), .ok)
        XCTAssertEqual(try r.put(item: 0, index: 1, data: d.suffix(36)), .ok)
        let out = try r.finish()
        XCTAssertTrue(out.path.hasPrefix(base.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: base.deletingLastPathComponent().appendingPathComponent("外へ.jww").path))
        XCTAssertEqual(try Data(contentsOf: out.appendingPathComponent("0")), d)
    }

    func testPurgeOldTransfers() throws {
        let r = try LinkReceiver(base: tmp())
        let old = make(1), new = make(2), now = Date()
        try r.start(old.c, key: old.key, now: now.addingTimeInterval(-25 * 3600))
        try r.start(new.c, key: new.key, now: now.addingTimeInterval(-23 * 3600))
        r.close()
        XCTAssertEqual(Set(r.kept()), [old.c.tid, new.c.tid])
        XCTAssertEqual(LinkReceiver(baseForPurge: r).purge(now: now), 1)
        XCTAssertFalse(r.knows(old.c.tid))
        XCTAssertTrue(r.knows(new.c.tid))
    }

    // MARK: 連続試行の制限

    func testGate() {
        // 攻め手が 24 時間、できるだけ速く申し込んで、毎回まちがえる
        var g = LinkGate(), shown = 0
        for t in 0..<86400 where g.ask(at: Double(t)) == .show { shown += 1; g.fail(at: Double(t)) }
        XCTAssertEqual(shown, 10)
        XCTAssertTrue(g.closed)
        // だまって待つ相手
        g = LinkGate(); shown = 0
        for t in 0..<3600 where g.ask(at: Double(t)) == .show { shown += 1 }
        XCTAssertEqual(shown, 10)
        XCTAssertTrue(g.closed)
        // 決まったあと・開き直し・同時に 2 つ・休み
        g = LinkGate()
        XCTAssertEqual(g.ask(at: 0), .show)
        g.ok()
        XCTAssertEqual(g.ask(at: 1), .closed)
        g.open()
        XCTAssertEqual(g.ask(at: 2), .show)
        XCTAssertEqual(g.ask(at: 3), .busy)
        g.fail(at: 4); _ = g.ask(at: 5); g.fail(at: 5); _ = g.ask(at: 6); g.fail(at: 6)
        XCTAssertEqual(g.ask(at: 7), .wait)
        XCTAssertEqual(g.ask(at: 65), .wait)
        XCTAssertEqual(g.ask(at: 66), .show)
    }

    // MARK: まとまりの切り分け

    func testFrames() throws {
        let frames = [LinkFrame(.hello, utf8("{}")), LinkFrame(.verdict, Data([1])), LinkFrame.chunk(item: 1, index: 70000, data: randomBytes(5000)), LinkFrame(.bye)]
        let stream = frames.reduce(Data()) { $0 + $1.encoded }
        // どこで切れて届いても、同じまとまりになる
        for step in [1, 3, 7, 1000, stream.count] {
            var p = LinkFrameParser(), out: [LinkFrame] = []
            var at = 0
            while at < stream.count {
                let e = min(at + step, stream.count)
                out += try p.feed(stream.subdata(in: at..<e))
                at = e
            }
            XCTAssertEqual(out, frames)
        }
        let part = try frames[2].chunkParts()
        XCTAssertEqual(part.item, 1)
        XCTAssertEqual(part.index, 70000)
        XCTAssertEqual(part.data.count, 5000)
        // 大きすぎる長さ・長さ 0・知らない種類は、読み進めずに断る
        var p = LinkFrameParser()
        XCTAssertThrowsError(try p.feed(u32(UInt32(LinkFrame.maxPayload + 2))))
        p = LinkFrameParser()
        XCTAssertThrowsError(try p.feed(u32(0)))
        p = LinkFrameParser()
        XCTAssertThrowsError(try p.feed(u32(1) + Data([200])))
        p = LinkFrameParser()
        XCTAssertEqual(try p.feed(u32(UInt32(LinkFrame.maxPayload + 1)).prefix(3)).count, 0)
        XCTAssertThrowsError(try LinkFrame(.chunk, Data([1, 2])).chunkParts())
    }

    // MARK: 予定と帳面

    func testPlanAndJournal() {
        let ids = ["c", "a", "b"]
        let order = LinkPlan.order(ids: ids)
        XCTAssertEqual(order.count, 18) // 3 条件 × 3 組 × 両方向
        XCTAssertEqual(Set(order).count, 18)
        XCTAssertEqual(order, LinkPlan.order(ids: ["b", "c", "a"]))
        // 2 台しか見えていない端末でも、同じまとまりは同じ順になる
        let two = LinkPlan.order(ids: ["a", "c"])
        XCTAssertEqual(two, order.filter { two.contains($0) })

        // 携帯回線あり・ルーターなしでは、つなぎ方を 3 通りとも 10 回ずつ
        let cell = LinkPlan.steps(.cell).filter { $0.kind == .connect }
        XCTAssertEqual(cell.map { $0.route }, [.standard, .noCell, .direct])
        XCTAssertTrue(cell.allSatisfy { $0.count == 10 })
        // 記録の名前は重ならない
        for cond in [LinkCond.infra, .cell, .none] {
            let b = LinkBlock(cond: cond, from: "a", to: "b")
            let names = LinkPlan.steps(cond).flatMap { s in (1...s.count).map { LinkPlan.recordID(b, s, $0) } }
            XCTAssertEqual(Set(names).count, names.count)
        }

        XCTAssertEqual(LinkCond(LinkEnv(infra: true, cell: true), LinkEnv(infra: true, cell: false)), .infra)
        XCTAssertEqual(LinkCond(LinkEnv(infra: false, cell: true), LinkEnv(infra: false, cell: false)), .cell)
        XCTAssertEqual(LinkCond(LinkEnv(infra: false, cell: false), LinkEnv(infra: false, cell: false)), LinkCond.none)
        XCTAssertEqual(LinkCond(LinkEnv(infra: true, cell: false), LinkEnv(infra: false, cell: true)), .mixed)

        // 帳面の足し合わせ：順番を変えても、何度やっても同じ
        func rec(_ id: String, _ ok: Bool, _ t: Double, _ v: String = "") -> LinkRecord { LinkRecord(id: id, ok: ok, at: Date(timeIntervalSince1970: t), v: ["x": v]) }
        var j1 = LinkJournal(), j2 = LinkJournal(), j3 = LinkJournal()
        j1.devices["a"] = LinkDevice(id: "a", model: "iPhone16,2", os: "26.2")
        j1.records["p"] = rec("p", true, 10); j1.records["q"] = rec("q", false, 10, "古い")
        j2.records["q"] = rec("q", true, 20, "新しい"); j2.records["r"] = rec("r", true, 5)
        j3.records["q"] = rec("q", false, 20, "同じ時刻"); j3.devices["c"] = LinkDevice(id: "c", model: "iPad14,1", os: "26.2")
        var x = j1; x.merge(j2); x.merge(j3)
        var y = j3; y.merge(j1); y.merge(j2); y.merge(j1)
        var z = j2; z.merge(j3); z.merge(j3); z.merge(j1)
        XCTAssertEqual(x, y); XCTAssertEqual(y, z)
        XCTAssertEqual(x.revision, z.revision)
        XCTAssertNotEqual(x.revision, j1.revision)
        XCTAssertEqual(x.records.count, 3)
        XCTAssertEqual(x.records["q"]?.at.timeIntervalSince1970, 20)
        XCTAssertEqual(x.devices.count, 2)
    }

    func testTurnTaking() {
        let wifi = LinkEnv(infra: true, cell: false)
        var j = LinkJournal()
        func ad(_ id: String, env: LinkEnv = wifi, busy: Bool = false, peers: [String]) -> LinkAd {
            let others = peers.filter { $0 != id }.map { LinkAd(id: $0, env: wifi, busy: false, next: nil, revision: "") }
            return LinkAd(id: id, env: env, busy: busy, next: LinkTurn.candidate(me: id, env: env, peers: others, journal: j)?.rank, revision: "")
        }
        let ids = ["a", "b", "c"]
        // 3 台がそろっているとき、始めてよいのはいつも 1 台だけ。全部終わるまで進む
        var started: [LinkBlock] = []
        for _ in 0..<40 {
            var go: [LinkBlock] = []
            for me in ids {
                let peers = ids.filter { $0 != me }.map { ad($0, peers: ids) }
                if let b = LinkTurn.candidate(me: me, env: wifi, peers: peers, journal: j), LinkTurn.mayStart(b, peers: peers) { go.append(b) }
            }
            if go.isEmpty { break }
            XCTAssertEqual(go.count, 1)
            let b = go[0]
            started.append(b)
            for s in LinkPlan.steps(b.cond) { for n in 1...s.count { let id = LinkPlan.recordID(b, s, n); j.records[id] = LinkRecord(id: id, ok: true, at: Date(), v: [:]) } }
            XCTAssertTrue(j.finished(b))
        }
        XCTAssertEqual(started, LinkPlan.order(ids: ids).filter { $0.cond == .infra })
        // だれかが試験中なら始めない
        j = LinkJournal()
        let peers = [ad("b", busy: true, peers: ids), ad("c", peers: ids)]
        let b = LinkTurn.candidate(me: "a", env: wifi, peers: peers, journal: j)!
        XCTAssertFalse(LinkTurn.mayStart(b, peers: peers))
        // Wi-Fi の状態がそろっていない相手とは始めない
        let off = LinkEnv(infra: false, cell: true)
        XCTAssertNil(LinkTurn.candidate(me: "a", env: wifi, peers: [ad("b", env: off, peers: ids)], journal: j))
        XCTAssertEqual(LinkTurn.candidate(me: "a", env: off, peers: [ad("b", env: off, peers: ids)], journal: j)?.cond, .cell)
        // 知らせの文字にしても同じ
        let a1 = ad("b", peers: ids)
        XCTAssertEqual(LinkAd(txt: a1.txt), a1)
    }
}

extension LinkReceiver {
    /// 同じ置き場を開き直す（アプリの起動し直しのかわり）
    convenience init(baseForPurge r: LinkReceiver) { try! self.init(base: r.base) }
}
