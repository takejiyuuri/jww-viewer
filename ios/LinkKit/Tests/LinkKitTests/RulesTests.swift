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

    /// 別に書いた模型（Tools/model.mjs）が出した値と同じになること
    func testAnswersMatchModel() throws {
        let a = try LinkKey(raw: rep(1, 32)), b = try LinkKey(raw: rep(2, 32))
        XCTAssertEqual(a.pub.hex, "a4e09292b651c278b9772c569f5fa9bb13d906b46ab68c9df9dc2b4409f8a209")
        XCTAssertEqual(b.pub.hex, "ce8d3ad1ccb633ec7b70c17814a5c76ecd029685050d344745ba05870e587d59")
        XCTAssertEqual(Pairing.commitment(pub: a.pub, nonce: rep(3, 32)).hex, "c0c20d2963514e069256229bfa3f17c38da8697e0a6fe2b15aa2423676e823a5")
        let sa = try Pairing.session(mine: a, their: b.pub, aPub: a.pub, bPub: b.pub)
        let sb = try Pairing.session(mine: b, their: a.pub, aPub: a.pub, bPub: b.pub)
        XCTAssertEqual(sa, sb)
        XCTAssertEqual(sa.digits, "945321")
        XCTAssertEqual(sa.psk.hex, "f35af984270026ec9d4a3df4cce85c60b6abdc2b56c425bb3baf7120c35213c6")
        XCTAssertEqual(sa.resume.hex, "5c11392779bc583c5e4a3233c28da97ce8ba5cd6275136ca7582d263b45c3bfd")
        XCTAssertEqual(sa.sid, "1961916af849d319")
        let c = LinkCatalog(tid: rep(4, 16), chunk: 64, items: [
            LinkItem(kind: "drawing", name: "見本.jww", note: "fp:0123456789ab", data: rep(5, 200), chunk: 64),
            LinkItem(kind: "record", name: "記録", data: utf8(#"{"見本":1}"#), chunk: 64),
        ])
        XCTAssertEqual(c.bind.hex, "e9ec75bf42637df1025f3565d97e36779cb23704bc9fa4780aef281fa0663c98")
        XCTAssertEqual(LinkCatalog.prove(key: sa.resume, role: "send", na: rep(6, 32), nb: rep(7, 32), catalog: c).hex,
                       "008381b5db6fa2dbc71503f23e1222370414fb255e56c18aeed97dc5fb90e80e")
        XCTAssertEqual(LinkCatalog.prove(key: sa.resume, role: "recv", na: rep(6, 32), nb: rep(7, 32), catalog: c).hex,
                       "646ec1d515bf2c0c0b46fd622ee2ca14751840809b24ae5bcfeb90d1396373c8")
        let r = Pairing.resumeSession(resumeKey: sa.resume, na: rep(6, 32), nb: rep(7, 32))
        XCTAssertEqual(r.psk.hex, "744e0f491ca9ed1382a887044c01376230bbec1a248d6f991ade9c34e26fde23")
        XCTAssertEqual(r.sid, "9e6deda0022b866a")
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
            LinkItem(kind: "drawing", name: "図面.jww", note: "指紋 0123", data: d, chunk: 64),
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
        XCTAssertEqual(try LinkItem(kind: "drawing", name: "図面.jww", note: "指紋 0123", file: f, chunk: 64), c.items[0])
        // 覚え書き（図面の指紋など）が変われば、別の目録
        var other = c
        other.items[0].note = "指紋 9999"
        XCTAssertNotEqual(other.bind, c.bind)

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
        bad({ $0.items[0].note = String(repeating: "a", count: 1025) }, "覚え書きが長すぎる")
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

    /// 6 桁 → 目録 → 同意 → 受け取り、の順に進める
    func open(_ r: LinkReceiver, _ k: Case, skip: Set<Int> = []) throws -> [Int] {
        try r.pair(k.c.tid, key: k.key, peer: "送る人")
        _ = try r.offer(k.c)
        try r.accept(k.c.tid, skip: skip)
        return try r.begin(k.c)
    }

    func testReceiveResumeRefuse() throws {
        for i in 0..<60 {
            let k = make(i), base = tmp()
            var r = try LinkReceiver(base: base)
            XCTAssertEqual(try open(r, k), [0, 0])
            XCTAssertEqual(refusal { try r.pair(k.c.tid, key: k.key, peer: "") }, "同じ番号")
            _ = try open(r, make(i + 100)) // ほかの転送が途中にあっても混ざらない
            _ = try r.begin(k.c)

            let total = k.c.items.reduce(0) { $0 + $1.sums.count }
            let cut = [0, total / 2, k.c.items[0].sums.count, total - 1][i % 4]
            try feed(r, k, count: cut)
            XCTAssertEqual(refusal { _ = try r.finish() }, "そろっていない")

            // アプリが強制終了した：置き場を開き直す
            r.close()
            r = try LinkReceiver(base: base)
            XCTAssertTrue(r.knows(k.c.tid))
            XCTAssertEqual(r.saved(k.c.tid)?.key, k.key)
            XCTAssertEqual(r.saved(k.c.tid)?.consented, true)

            // 残っていた途中のファイルがこわれていた
            let broken = cut > 0 && i % 5 == 0
            if broken {
                let f = base.appendingPathComponent("transfers/\(k.c.tid.hex)/item-0.part")
                var d = try Data(contentsOf: f)
                d[d.count - 1] ^= 1
                try d.write(to: f)
            }

            func tryResume(_ c: LinkCatalog) throws -> [Int] {
                _ = try r.offer(c)
                return try r.begin(c)
            }
            func changed(_ m: (inout LinkCatalog) -> Void) -> LinkCatalog { var x = k.c; m(&x); return x }
            var rec2 = k.bufs[1]; rec2[rec2.count - 4] ^= 1
            var d2 = k.bufs[0]; d2[5] ^= 1
            let variants: [(String, LinkCatalog)] = [
                ("記録だけ変わった", changed { $0.items[1] = LinkItem(kind: "record", name: "記録", data: rec2, chunk: 64) }),
                ("記録が増えた", changed { $0.items[1] = LinkItem(kind: "record", name: "記録", data: k.bufs[1] + utf8(" "), chunk: 64) }),
                ("図面が変わった", changed { $0.items[0] = LinkItem(kind: "drawing", name: "図面.jww", data: d2, chunk: 64) }),
                ("名前", changed { $0.items[0].name = "別.jww" }),
                ("覚え書き", changed { $0.items[0].note = "別の指紋" }),
                ("種類", changed { $0.items[1].kind = "drawing" }),
                ("順番", changed { $0.items.reverse() }),
                ("記録を抜いた", changed { $0.items.removeLast() }),
            ]
            for (m, c) in variants { XCTAssertEqual(refusal { _ = try tryResume(c) }, "目録ちがい", m) }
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
            // 受け取っている途中のものは、受け取り済みの置き場には無い
            XCTAssertEqual(r.arrived().count, 0)
            let out = try r.finish()
            XCTAssertEqual(try Data(contentsOf: out.appendingPathComponent("0")), k.bufs[0])
            XCTAssertEqual(try Data(contentsOf: out.appendingPathComponent("1")), k.bufs[1])
            XCTAssertEqual(r.arrived().map { $0.lastPathComponent }, [k.c.tid.hex])
            XCTAssertEqual(refusal { _ = try tryResume(k.c) }, "知らない転送", "終わった転送")
            XCTAssertEqual(refusal { try r.pair(k.c.tid, key: k.key, peer: "") }, "同じ番号", "終わった番号の使い回し")
            // 置き場には、決めた名前のファイルしか無い（相手の付けた名前を道に使わない）
            XCTAssertEqual(Set(try FileManager.default.contentsOfDirectory(atPath: out.path)), ["0", "1", "items.json"])
            // 受け取り終わった控えが残る（「届きました」の知らせが相手に届かなかったときのため）
            XCTAssertEqual(r.finishedKey(k.c.tid)?.key, k.key)
            XCTAssertEqual(r.finishedKey(k.c.tid)?.bind, k.c.bind)
            // アプリが取り込んだら置き場は消える。控えは残り、同じ番号はもう使えない
            r.consumed(k.c.tid)
            XCTAssertEqual(r.arrived().count, 0)
            XCTAssertNotNil(r.finishedKey(k.c.tid))
            XCTAssertEqual(refusal { try r.pair(k.c.tid, key: k.key, peer: "") }, "同じ番号")
        }
    }

    // MARK: 6 桁の一致と、受け取ることへの同意は別

    func testConsentIsSeparateFromDigits() throws {
        let k = make(7), base = tmp()
        var r = try LinkReceiver(base: base)
        // 6 桁が同じだった。まだ目録も同意も無い
        try r.pair(k.c.tid, key: k.key, peer: "山田")
        XCTAssertEqual(r.saved(k.c.tid)?.consented, false)
        XCTAssertEqual(refusal { _ = try r.begin(k.c) }, "目録ちがい", "目録が届く前には始められない")
        XCTAssertEqual(refusal { try r.accept(k.c.tid, skip: []) }, "知らない転送", "目録が届く前には同意できない")
        XCTAssertEqual(r.kept().map { $0.catalog == nil }, [true])
        // 目録が届いた。同意はまだ
        XCTAssertEqual(try r.offer(k.c).consented, false)
        XCTAssertEqual(refusal { _ = try r.begin(k.c) }, "同意がまだ")
        XCTAssertEqual(refusal { _ = try r.put(item: 0, index: 0, data: piece(k, 0, 0)) }, "受け取りを始めていない")
        // ここで通信が切れ、アプリも終了した。続きでも同意は済んでいない
        r = try LinkReceiver(base: base)
        let s = try r.offer(k.c)
        XCTAssertEqual(s.consented, false)
        XCTAssertEqual(s.peer, "山田")
        XCTAssertEqual(refusal { _ = try r.begin(k.c) }, "同意がまだ")
        XCTAssertEqual(r.kept().first?.consented, false)
        XCTAssertEqual(r.kept().first?.catalog, k.c)
        // 同意の前に中身をすり替えても、通らない（同意は、書き留めた目録に対してだけ）
        var swapped = k.c
        swapped.items[0] = LinkItem(kind: "drawing", name: "図面.jww", data: randomBytes(500), chunk: 64)
        XCTAssertEqual(refusal { _ = try r.offer(swapped) }, "目録ちがい")
        XCTAssertEqual(refusal { try r.accept(k.c.tid, skip: [5]) }, "ほかの失敗 形が違う：品の番号")
        // 人が「受け取る」を押した
        try r.accept(k.c.tid, skip: [])
        XCTAssertEqual(try r.begin(k.c), [0, 0])
        // 同意のあとに切れたときは、続きでもう一度聞かない
        r = try LinkReceiver(base: base)
        XCTAssertEqual(try r.offer(k.c).consented, true)
        XCTAssertEqual(try r.begin(k.c), [0, 0])
        // やめたら、鍵も途中のデータも消える
        try feed(r, k, count: 2)
        r.discard(k.c.tid)
        XCTAssertFalse(r.knows(k.c.tid))
        XCTAssertFalse(FileManager.default.fileExists(atPath: base.appendingPathComponent("transfers/\(k.c.tid.hex)").path))
        XCTAssertEqual(refusal { _ = try r.offer(k.c) }, "知らない転送")
        XCTAssertEqual(refusal { _ = try r.put(item: 0, index: 2, data: piece(k, 0, 2)) }, "受け取りを始めていない")
    }

    // MARK: もう持っている図面は送ってもらわない

    func testSkipItemsReceiverAlreadyHas() throws {
        let k = make(3), base = tmp(), r = try LinkReceiver(base: base)
        let have = try open(r, k, skip: [0])
        XCTAssertEqual(have, [k.c.items[0].sums.count, 0])
        XCTAssertEqual(refusal { _ = try r.put(item: 0, index: 0, data: piece(k, 0, 0)) }, "受け取りを始めていない", "断った品は受け取らない")
        for n in 0..<k.c.items[1].sums.count { XCTAssertEqual(try r.put(item: 1, index: n, data: piece(k, 1, n)), .ok) }
        let out = try r.finish()
        XCTAssertEqual(Set(try FileManager.default.contentsOfDirectory(atPath: out.path)), ["1", "items.json"])
        let rows = try JSONDecoder().decode([[String: String]].self, from: Data(contentsOf: out.appendingPathComponent("items.json")))
        XCTAssertEqual(rows.map { $0["skipped"] }, ["1", nil])
        XCTAssertEqual(rows.map { $0["kind"] }, ["drawing", "record"])
        XCTAssertEqual(rows[0]["peer"], "送る人")
    }

    // MARK: 全体の値

    func testWholeMismatchDiscardsEverything() throws {
        let k = make(5), base = tmp(), r = try LinkReceiver(base: base)
        // 区切りごとの値は合っているのに、全体の値だけが違う目録
        var c = k.c
        c.items[1].whole = sha(utf8("別のもの"))
        let kk = Case(c: c, bufs: k.bufs, key: k.key)
        _ = try open(r, kk)
        try feed(r, kk, count: 1000)
        XCTAssertEqual(refusal { _ = try r.finish() }, "全体の値が違う")
        // 図面だけが入ることはない。途中のものも鍵も残さない
        XCTAssertEqual(r.arrived().count, 0)
        XCTAssertFalse(r.knows(c.tid))
        XCTAssertNil(r.finishedKey(c.tid))
    }

    func testNamesNeverBecomePaths() throws {
        let base = tmp(), r = try LinkReceiver(base: base)
        let d = randomBytes(100)
        let c = LinkCatalog(tid: randomBytes(16), chunk: 64, items: [LinkItem(kind: "drawing", name: "../../外へ.jww", data: d, chunk: 64)])
        _ = try open(r, Case(c: c, bufs: [d], key: randomBytes(32)))
        XCTAssertEqual(try r.put(item: 0, index: 0, data: d.prefix(64)), .ok)
        XCTAssertEqual(try r.put(item: 0, index: 1, data: d.suffix(36)), .ok)
        let out = try r.finish()
        XCTAssertTrue(out.path.hasPrefix(base.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: base.deletingLastPathComponent().appendingPathComponent("外へ.jww").path))
        XCTAssertEqual(try Data(contentsOf: out.appendingPathComponent("0")), d)
    }

    // MARK: 期限（24 時間）

    func testStampClock() {
        let w = Date(timeIntervalSince1970: 1_800_000_000), h = 3600.0
        // ふつうに時間がたつ
        var s = LinkStamp(wall: w, mono: 1000)
        XCTAssertTrue(s.advance(wall: w + 23 * h, mono: 1000 + 23 * h))
        XCTAssertEqual(s.left, h, accuracy: 1)
        XCTAssertTrue(s.advance(wall: w + 24 * h, mono: 1000 + 24 * h))
        XCTAssertFalse(s.advance(wall: w + 24 * h + 1, mono: 1000 + 24 * h + 1))
        XCTAssertEqual(s.left, 0)
        // 端末の時計を戻した：期限切れにする。あとで時計を元に戻しても、戻らない
        s = LinkStamp(wall: w, mono: 1000)
        XCTAssertTrue(s.advance(wall: w + 2 * h, mono: 1000 + 2 * h))
        XCTAssertFalse(s.advance(wall: w + 1 * h, mono: 1000 + 2 * h + 10))
        XCTAssertFalse(s.advance(wall: w + 3 * h, mono: 1000 + 3 * h))
        XCTAssertEqual(s.left, 0)
        // 時計を少しずつ戻して延ばすこともできない（戻らない時計のほうが長くたったと言う）
        s = LinkStamp(wall: w, mono: 1000)
        for n in 1...30 { _ = s.advance(wall: w + Double(n % 2) * 60, mono: 1000 + Double(n) * h) }
        XCTAssertFalse(s.advance(wall: w + 60, mono: 1000 + 31 * h))
        // 自動の時刻合わせの小さな戻り（2 分まで）は見のがす。たった時間は戻らない時計で数える
        s = LinkStamp(wall: w, mono: 1000)
        XCTAssertTrue(s.advance(wall: w - 90, mono: 1000 + h))
        XCTAssertEqual(s.left, 23 * h, accuracy: 1)
        // 端末の時計を進めた：長くたったと言うほうを信じる（延びることはない）
        s = LinkStamp(wall: w, mono: 1000)
        XCTAssertFalse(s.advance(wall: w + 25 * h, mono: 1010))
        // アプリが終了していた間も数える。端末を起動し直すと戻らない時計は小さくなるが、端末の時計で数える
        s = LinkStamp(wall: w, mono: 50_000)
        XCTAssertTrue(s.advance(wall: w + 10 * h, mono: 30))
        XCTAssertEqual(s.left, 14 * h, accuracy: 1)
        XCTAssertFalse(s.advance(wall: w + 25 * h, mono: 40))
        // 何度見ても、たった時間より多くは減らない・増えない
        s = LinkStamp(wall: w, mono: 1000)
        for n in 1...1000 { XCTAssertTrue(s.advance(wall: w + Double(n), mono: 1000 + Double(n))) }
        XCTAssertEqual(s.age, 1000, accuracy: 0.001)
    }

    func testExpiryRemovesKeyAndData() throws {
        let base = tmp(), w = Date(timeIntervalSince1970: 1_800_000_000), h = 3600.0
        var r = try LinkReceiver(base: base)
        let old = make(1), new = make(2), fin = make(3)
        // 起算点は「6 桁を両方が確かめたとき」
        try r.pair(old.c.tid, key: old.key, peer: "古い", wall: w, mono: 100)
        try r.pair(new.c.tid, key: new.key, peer: "新しい", wall: w + 2 * h, mono: 100 + 2 * h)
        try r.pair(fin.c.tid, key: fin.key, peer: "終わり", wall: w, mono: 100)
        for k in [old, new, fin] {
            _ = try r.offer(k.c, wall: w + 2 * h, mono: 100 + 2 * h)
            try r.accept(k.c.tid, skip: [])
            _ = try r.begin(k.c, wall: w + 2 * h, mono: 100 + 2 * h)
            try feed(r, k, count: k.c.tid == fin.c.tid ? 1000 : 3)
            if k.c.tid == fin.c.tid { _ = try r.finish() }
        }
        r.close()
        XCTAssertEqual(Set(r.kept(wall: w + 3 * h, mono: 100 + 3 * h).map { $0.tid }), [old.c.tid, new.c.tid])
        XCTAssertEqual(r.kept(wall: w + 3 * h, mono: 100 + 3 * h).first { $0.tid == old.c.tid }?.left ?? 0, 21 * h, accuracy: 1)
        // 続きから受け取っても、期限は延びない（アプリを開き直しても同じ）
        r = try LinkReceiver(base: base)
        _ = try r.offer(old.c, wall: w + 23 * h, mono: 100 + 23 * h)
        XCTAssertEqual(try r.begin(old.c, wall: w + 23 * h, mono: 100 + 23 * h), [3, 0])
        try feed2(r, old, from: 3, count: 1)
        r.close()
        // 24 時間を過ぎた：古いほうだけ、鍵も途中のデータも消える
        let t = w + 24 * h + 60, m = 100 + 24 * h + 60
        XCTAssertEqual(r.purge(wall: t, mono: m), 1)
        XCTAssertFalse(FileManager.default.fileExists(atPath: base.appendingPathComponent("transfers/\(old.c.tid.hex)").path))
        XCTAssertEqual(refusal { _ = try r.offer(old.c, wall: t, mono: m) }, "知らない転送")
        XCTAssertTrue(r.knows(new.c.tid, wall: t, mono: m))
        // 受け取り終わった控えも、同じ期限で消える。受け取った図面と記録そのものは消えない
        XCTAssertNil(r.finishedKey(fin.c.tid, wall: t, mono: m))
        XCTAssertEqual(r.arrived().map { $0.lastPathComponent }, [fin.c.tid.hex])
        // 掃除を呼ばなくても、期限を過ぎた転送は続きを受け付けない
        let t2 = w + 27 * h, m2 = 100 + 27 * h
        XCTAssertEqual(refusal { _ = try r.begin(new.c, wall: t2, mono: m2) }, "知らない転送")
        XCTAssertFalse(FileManager.default.fileExists(atPath: base.appendingPathComponent("transfers/\(new.c.tid.hex)").path))
        // 端末の時計を戻しても、延びない
        let back = make(4)
        try r.pair(back.c.tid, key: back.key, peer: "", wall: t2, mono: m2)
        XCTAssertFalse(r.knows(back.c.tid, wall: t2 - 5 * h, mono: m2 + 10))
        XCTAssertFalse(r.knows(back.c.tid, wall: t2 + 1, mono: m2 + 20))
    }

    /// 品 0 の from 番目から count 個だけ送る
    func feed2(_ r: LinkReceiver, _ k: Case, from: Int, count: Int) throws {
        for i in from..<(from + count) { XCTAssertEqual(try r.put(item: 0, index: i, data: piece(k, 0, i)), .ok) }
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
        let frames = [LinkFrame(.hello, utf8("{}")), LinkFrame(.verdict, Data([1])), LinkFrame.chunk(item: 1, index: 70000, data: randomBytes(5000)), LinkFrame(.bye), LinkFrame(.wait), LinkFrame(.pause), LinkFrame(.ping)]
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
}
