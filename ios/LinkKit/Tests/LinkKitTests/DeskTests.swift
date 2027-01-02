#if canImport(Network)
import XCTest
import Network
@testable import LinkKit

/// まとめ役（受け取る側 LinkDesk・送る側 LinkSender）の検査。使うアプリが見るのと同じ知らせだけを見て確かめる。
/// 同じ計算機の中でつなぐ（クラウドの Mac）。相手を探す所だけは、検査用の差し替えを使う
final class DeskTests: XCTestCase {
    /// 受け取る側と送る側の 1 組。人のかわりに、6 桁と「受け取る」に答える
    final class Rig {
        let desk: LinkDesk
        let sender: LinkSender
        let deskBase: URL, outBase: URL
        private let lock = NSLock()
        private var dLog: [String] = [], sLog: [String] = []
        private var got: UInt64 = 0
        /// 人の答え（nil なら答えない）
        var sameDigits: Bool? = true
        var consent: LinkConsent? = .accept(skip: [])
        var hasDirect = false
        /// 直接の道だけを、つながらない番号に向ける
        var deadDirect: UInt16?
        var onDeskProgress: (UInt64) -> Void = { _ in }
        var onSendProgress: (UInt64) -> Void = { _ in }

        init(deskBase: URL, outBase: URL, name: String = "送る人") throws {
            self.deskBase = deskBase; self.outBase = outBase
            var c = LinkDesk.Config(name: "受け取る人", kind: "pad", base: deskBase) { .max }
            c.advertise = false
            desk = try LinkDesk(config: c)
            sender = try LinkSender(config: .init(name: name, base: outBase))
            sender.timing.retryGap = 0.2
            sender.timing.busyGap = 0.4
            sender.timing.allowGap = 0.3
            sender.timing.directWait = 1.5
            sender.timing.searchFirst = 5
            sender.timing.searchResume = 20
            sender.dataEndpoint = { _, port in .hostPort(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: port)!) }
            wire(desk)
            sender.locate = { [unowned self] _, route in
                let port = route == .direct ? (self.deadDirect ?? self.current.port) : self.current.port
                guard port != 0 else { return nil }
                return LinkSender.Target(id: "desk", name: "受け取る人", endpoint: .hostPort(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: port)!), direct: nil, hasDirect: self.hasDirect)
            }
            sender.onEvent = { [unowned self] e in
                switch e {
                case .peers, .denied: break
                case .state(_, let s): self.addS("state:" + s)
                case .digits:
                    self.addS("digits")
                    if let a = self.sameDigits { self.sender.answerDigits(a) }
                case .path(_, let d): self.addS(d ? "path:direct" : "path:router")
                case .progress(_, let sent, _, _, _): self.onSendProgress(sent)
                case .advice(_, let a): self.addS("advice:" + a.rawValue)
                case .peerPaused: self.addS("peerPaused")
                case .lost: self.addS("lost")
                case .done(_, let already): self.addS(already ? "done:already" : "done")
                case .needRestart: self.addS("needRestart")
                case .stopped(_, let why, let keep): self.addS("stopped:\(why):\(keep)")
                }
            }
        }

        /// いまの受け取る側（開き直したら入れ替える）
        private var other: LinkDesk?
        var current: LinkDesk { lock.lock(); defer { lock.unlock() }; return other ?? desk }

        /// 受け取る側のアプリを開き直した（同じ置き場で、新しいまとめ役）
        func reopenDesk() async throws -> LinkDesk {
            current.close()
            var c = LinkDesk.Config(name: "受け取る人", kind: "pad", base: deskBase) { .max }
            c.advertise = false
            let d = try LinkDesk(config: c)
            wire(d)
            lock.lock(); other = d; lock.unlock()
            try await d.open()
            return d
        }

        private func wire(_ d: LinkDesk) {
            d.onEvent = { [unowned self, unowned d] e in
                switch e {
                case .desk(let s): self.addD("desk:" + s)
                case .digits:
                    self.addD("digits")
                    if let a = self.sameDigits { d.answerDigits(a) }
                case .offer:
                    self.addD("offer")
                    if let c = self.consent { d.answerOffer(c) }
                case .withdrawn: self.addD("withdrawn")
                case .receiving(_, let got, _, let direct): self.addD("receiving:\(got > 0 ? "続き" : "最初"):\(direct ? "direct" : "router")")
                case .progress(_, let got, _):
                    self.lock.lock(); self.got = got; self.lock.unlock()
                    self.onDeskProgress(got)
                case .peerPaused(_, let sw): self.addD(sw ? "peerPaused:switch" : "peerPaused")
                case .lost: self.addD("lost")
                case .wantsResume: self.addD("wantsResume")
                case .ended(_, let why): self.addD("ended:" + why)
                case .arrived: self.addD("arrived")
                }
            }
        }

        private func addD(_ s: String) { lock.lock(); dLog.append(s); lock.unlock() }
        private func addS(_ s: String) { lock.lock(); sLog.append(s); lock.unlock() }

        var deskLog: [String] { lock.lock(); defer { lock.unlock() }; return dLog }
        var sendLog: [String] { lock.lock(); defer { lock.unlock() }; return sLog }
        func count(_ log: [String], _ s: String) -> Int { log.filter { $0 == s }.count }
    }

    override func setUp() {
        LinkNet.loopbackOnly = true
        continueAfterFailure = false
    }

    func tmp() -> URL {
        let u = FileManager.default.temporaryDirectory.appendingPathComponent("linkdesk-" + randomBytes(6).hex, isDirectory: true)
        try! FileManager.default.createDirectory(at: u, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: u) }
        return u
    }

    func rig() async throws -> Rig {
        let r = try Rig(deskBase: tmp(), outBase: tmp())
        try await r.desk.open()
        addTeardownBlock { r.current.close() }
        return r
    }

    /// 送るもの（図面のかわりと、記録のかわり）を用意して、置き場に入れる
    func prepare(_ r: Rig, mb: Double, seed: UInt64 = 1) throws -> (out: LinkOut, files: [URL]) {
        let dir = tmp()
        let f = dir.appendingPathComponent("d"), rec = dir.appendingPathComponent("r")
        try LinkPayload.write(to: f, bytes: Int(mb * 1_048_576), seed: seed)
        try LinkPayload.record(seed: seed, count: 50).write(to: rec)
        let out = try r.sender.prepare([
            LinkOutbox.Item(kind: "drawing", name: "見本.jww", note: "指紋 \(seed)", file: f),
            LinkOutbox.Item(kind: "record", name: "記録", file: rec),
        ])
        return (out, [f, rec])
    }

    func eventually(_ what: String, seconds: Double = 30, _ cond: @escaping () -> Bool) async throws {
        let until = Date().addingTimeInterval(seconds)
        while Date() < until {
            if cond() { return }
            try await Task.sleep(nanoseconds: 20_000_000)
        }
        XCTFail("待っても起きない：" + what)
    }

    func arrived(_ r: Rig, _ tid: Data, _ files: [URL]) -> Bool {
        let out = r.deskBase.appendingPathComponent("done/\(tid.hex)")
        return files.enumerated().allSatisfy { FileManager.default.contentsEqual(atPath: out.appendingPathComponent("\($0.offset)").path, andPath: $0.element.path) }
    }

    func arrivedCount(_ r: Rig) -> Int { r.current.arrived().count }

    /// 区切りを 1 つ送るごとに少し待たせて、途中で何かを起こせるようにする
    func slow(_ r: Rig, _ pace: TimeInterval = 0.01) { r.sender.clientTweak = { $0.pace = pace } }

    // MARK: ふつうに送る

    func testSendAndReceive() async throws {
        let r = try await rig(), p = try prepare(r, mb: 6)
        XCTAssertEqual(r.sender.pending().map { $0.paired }, [false])
        XCTAssertTrue(r.sender.start(p.out.tid, peer: "desk"))
        XCTAssertFalse(r.sender.start(p.out.tid, peer: "desk"), "同じものを 2 回始めても、転送は 1 つだけ")
        try await eventually("届く") { r.sendLog.contains("done") }
        try await eventually("受け取る側に知らせ") { r.deskLog.contains("arrived") }
        XCTAssertTrue(arrived(r, p.out.tid, p.files))
        XCTAssertEqual(arrivedCount(r), 1)
        // 6 桁と「受け取る」は、どちらも 1 回ずつ
        XCTAssertEqual(r.count(r.sendLog, "digits"), 1)
        XCTAssertEqual(r.count(r.deskLog, "digits"), 1)
        XCTAssertEqual(r.count(r.deskLog, "offer"), 1)
        XCTAssertEqual(r.count(r.deskLog, "receiving:最初:router"), 1)
        XCTAssertTrue(r.sendLog.contains("path:router"), "道は、実際に通っている道から出す（同じ計算機の中は直接の道ではない）")
        // 届いたら、送りかけは残らない。受け取りかけも残らない
        XCTAssertEqual(r.sender.pending().count, 0)
        XCTAssertEqual(r.desk.kept().count, 0)
        try await eventually("送る側の仕事が終わる") { r.sender.active == nil }
        // アプリが取り込んだら、置き場は空になる
        r.desk.consumed(p.out.tid)
        XCTAssertEqual(arrivedCount(r), 0)
        print("まとめ役：送る側", r.sendLog, "受け取る側", r.deskLog)
    }

    // MARK: 休む・戻る（自動で続きから）

    /// 受け取る側が、ほかのアプリに切り替えて戻る
    func testReceiverRestsAndComesBack() async throws {
        let r = try await rig(), p = try prepare(r, mb: 16)
        slow(r)
        let once = Count()
        r.onDeskProgress = { got in
            guard got >= 3 << 20, once.value == 0 else { return }
            once.add()
            Task {
                await r.desk.rest()
                try? await Task.sleep(nanoseconds: 800_000_000)
                try? await r.desk.comeBack()
            }
        }
        r.sender.start(p.out.tid, peer: "desk")
        try await eventually("届く") { r.sendLog.contains("done") }
        XCTAssertTrue(arrived(r, p.out.tid, p.files))
        // 送る側には「相手が休んだ」と出る（「途切れた」ではない）。何も押さずに続きから届く
        XCTAssertEqual(r.count(r.sendLog, "peerPaused"), 1)
        XCTAssertEqual(r.count(r.sendLog, "lost"), 0)
        XCTAssertEqual(r.count(r.sendLog, "digits"), 1)
        XCTAssertEqual(r.count(r.deskLog, "offer"), 1)
        XCTAssertTrue(r.deskLog.contains("receiving:続き:router"))
        // 自分が休んだ側には、「相手が休んだ」「途切れた」は出ない
        XCTAssertEqual(r.count(r.deskLog, "peerPaused"), 0)
        XCTAssertEqual(r.count(r.deskLog, "lost"), 0)
    }

    /// 送る側が、ほかのアプリに切り替えて戻る
    func testSenderRestsAndComesBack() async throws {
        let r = try await rig(), p = try prepare(r, mb: 16)
        slow(r)
        let once = Count()
        r.onSendProgress = { sent in
            guard sent >= 3 << 20, once.value == 0 else { return }
            once.add()
            r.sender.rest()
            Task {
                try? await Task.sleep(nanoseconds: 800_000_000)
                r.sender.comeBack()
            }
        }
        r.sender.start(p.out.tid, peer: "desk")
        try await eventually("届く") { r.sendLog.contains("done") }
        XCTAssertTrue(arrived(r, p.out.tid, p.files))
        // 受け取る側には「相手が休んだ」と出る（「途切れた」ではない）
        XCTAssertEqual(r.count(r.deskLog, "peerPaused"), 1)
        XCTAssertEqual(r.count(r.deskLog, "lost"), 0)
        XCTAssertTrue(r.sendLog.contains("state:resting"))
        XCTAssertEqual(r.count(r.sendLog, "digits"), 1)
        XCTAssertEqual(r.count(r.deskLog, "offer"), 1)
        XCTAssertEqual(r.count(r.sendLog, "lost"), 0)
    }

    /// 両方が、かわるがわる 6 回休む
    func testRepeatedRestsBothSides() async throws {
        let r = try await rig(), p = try prepare(r, mb: 40)
        slow(r)
        let step = Count()
        // 送った量が 4MB 進むごとに、どちらかが 0.5 秒休む
        r.onSendProgress = { sent in
            let n = step.value
            guard n < 6, sent >= UInt64(n + 1) * (4 << 20) else { return }
            step.add()
            if n % 2 == 0 {
                r.sender.rest()
                Task {
                    try? await Task.sleep(nanoseconds: 500_000_000)
                    r.sender.comeBack()
                }
            } else {
                Task {
                    await r.desk.rest()
                    try? await Task.sleep(nanoseconds: 500_000_000)
                    try? await r.desk.comeBack()
                }
            }
        }
        r.sender.start(p.out.tid, peer: "desk")
        try await eventually("届く", seconds: 60) { r.sendLog.contains("done") }
        XCTAssertEqual(step.value, 6)
        XCTAssertTrue(arrived(r, p.out.tid, p.files))
        XCTAssertEqual(arrivedCount(r), 1)
        XCTAssertEqual(r.count(r.sendLog, "digits"), 1)
        XCTAssertEqual(r.count(r.deskLog, "offer"), 1)
        XCTAssertEqual(r.count(r.deskLog, "peerPaused"), 3)
        XCTAssertEqual(r.count(r.sendLog, "peerPaused"), 3)
        XCTAssertEqual(r.sender.pending().count, 0)
        XCTAssertEqual(r.desk.kept().count, 0)
        print("6 回の休みのあと：送る側", r.sendLog.filter { !$0.hasPrefix("state:") }, "受け取る側", r.deskLog)
    }

    // MARK: 道

    /// 直接の道だけを先に試し、つながらなければ、おまかせでつなぐ
    func testDirectFirstThenFallback() async throws {
        let r = try await rig(), p = try prepare(r, mb: 4)
        // だれも待っていない番号
        let l = try LinkListener(params: LinkNet.plain(.noCell), service: nil) { $0.cancel() }
        try await l.start()
        r.deadDirect = l.port
        l.cancel()
        try await Task.sleep(nanoseconds: 200_000_000)
        r.hasDirect = true
        var tried: [LinkRoute] = []
        r.sender.onTry = { tried.append($0) }
        let t0 = Date()
        r.sender.start(p.out.tid, peer: "desk")
        try await eventually("届く") { r.sendLog.contains("done") }
        XCTAssertEqual(tried, [.direct, .noCell])
        XCTAssertGreaterThan(Date().timeIntervalSince(t0), 1.4, "直接の道を、決めた秒数だけ待った")
        XCTAssertLessThan(Date().timeIntervalSince(t0), 6)
        XCTAssertTrue(arrived(r, p.out.tid, p.files))
        XCTAssertEqual(r.count(r.sendLog, "digits"), 1)
        // 直接の道が見えていない相手には、はじめから、おまかせでつなぐ
        let r2 = try await rig(), p2 = try prepare(r2, mb: 1)
        var tried2: [LinkRoute] = []
        r2.sender.onTry = { tried2.append($0) }
        r2.sender.start(p2.out.tid, peer: "desk")
        try await eventually("届く") { r2.sendLog.contains("done") }
        XCTAssertEqual(tried2, [.noCell])
        // 携帯回線を使う道は、どこにも無い
        XCTAssertFalse(LinkPace.order.contains(.standard))
    }

    /// ルーター経由で遅いとき、区切りの境目でいったん閉じて、直接の道でつなぎ直す（2 回まで）。届いた分は失わない
    func testSwitchRouteWhenSlow() async throws {
        let r = try await rig(), p = try prepare(r, mb: 40)
        slow(r, 0.05)
        r.hasDirect = true
        // 検査のための決まり：いつでも「遅い」とみなし、1 秒つづいたら選び直す
        r.sender.paceRule.slowRate = 1e12
        r.sender.paceRule.routerSlowFor = 1
        r.sender.paceRule.minLeft = 0
        r.sender.paceRule.window = 2
        r.sender.paceRule.longLeft = 1e9
        var tried: [LinkRoute] = []
        r.sender.onTry = { tried.append($0) }
        r.sender.start(p.out.tid, peer: "desk")
        try await eventually("届く", seconds: 60) { r.sendLog.contains("done") }
        XCTAssertTrue(arrived(r, p.out.tid, p.files))
        // 選び直しは 2 回まで。行ったり来たりしない
        XCTAssertEqual(r.count(r.sendLog, "state:switching"), 2)
        XCTAssertEqual(tried, [.direct, .direct, .direct])
        // 受け取る側には「道の選び直し」と伝わる（相手の画面が閉じた、とは出さない）。途切れた、とも出さない
        XCTAssertEqual(r.count(r.deskLog, "peerPaused:switch"), 2)
        XCTAssertEqual(r.count(r.deskLog, "peerPaused"), 0)
        XCTAssertEqual(r.count(r.deskLog, "lost"), 0)
        XCTAssertEqual(r.count(r.sendLog, "lost"), 0)
        XCTAssertEqual(r.count(r.sendLog, "digits"), 1)
        XCTAssertEqual(r.count(r.deskLog, "offer"), 1)
        XCTAssertEqual(r.count(r.deskLog, "receiving:続き:router"), 2)
    }

    // MARK: アプリを開き直したあと

    /// 両方のアプリを開き直したあとは、受け取る側が「続きを受け取る」を押すまで、続きを受けない
    func testAfterRestartReceiverMustAllow() async throws {
        let r = try await rig(), p = try prepare(r, mb: 12)
        slow(r)
        let once = Count()
        r.onSendProgress = { sent in
            guard sent >= 3 << 20, once.value == 0 else { return }
            once.add()
            r.sender.rest()
        }
        r.sender.start(p.out.tid, peer: "desk")
        try await eventually("休む") { r.sendLog.contains("state:resting") }
        // 送る側：送りかけが残っている（6 桁は済んでいる）。受け取る側：受け取りかけが残っている
        XCTAssertEqual(r.sender.pending().map { $0.paired }, [true])
        XCTAssertEqual(r.desk.kept().map { $0.consented }, [true])
        XCTAssertGreaterThan(r.desk.kept().first?.have ?? 0, 0)
        // 受け取る側のアプリを開き直した
        let d2 = try await r.reopenDesk()
        XCTAssertEqual(d2.kept().count, 1)
        // 送る側が戻って、続きを申し込む
        r.sender.comeBack()
        try await eventually("続きを待つ") { r.sendLog.contains("state:waitingAllow") }
        try await eventually("受け取る側に知らせ") { r.deskLog.contains("wantsResume") }
        XCTAssertFalse(r.sendLog.contains("done"))
        // 人が「続きを受け取る」を押した
        d2.allowResume(p.out.tid)
        try await eventually("届く") { r.sendLog.contains("done") }
        XCTAssertTrue(arrived(r, p.out.tid, p.files))
        // 6 桁も「受け取る」も、やり直していない
        XCTAssertEqual(r.count(r.sendLog, "digits"), 1)
        XCTAssertEqual(r.count(r.deskLog, "digits"), 1)
        XCTAssertEqual(r.count(r.deskLog, "offer"), 1)
    }

    /// 相手の端末に続きが残っていないとき、黙って最初から送り直さない
    func testReceiverForgotAsksBeforeStartingOver() async throws {
        let r = try await rig(), p = try prepare(r, mb: 12)
        slow(r)
        let once = Count()
        r.onSendProgress = { sent in
            guard sent >= 3 << 20, once.value == 0 else { return }
            once.add()
            r.sender.rest()
        }
        r.sender.start(p.out.tid, peer: "desk")
        try await eventually("休む") { r.sendLog.contains("state:resting") }
        try await eventually("受け取る側が片づく") { r.deskLog.contains("peerPaused") }
        // 受け取る側が、受け取りかけを消した
        r.desk.receiver.discard(p.out.tid)
        r.sender.comeBack()
        try await eventually("聞かれる") { r.sendLog.contains("needRestart") }
        XCTAssertFalse(r.sendLog.contains("done"))
        XCTAssertEqual(r.count(r.sendLog, "digits"), 1, "聞く前に、6 桁を出し直していない")
        // 人が「最初から送り直す」を選んだ：番号が変わり、6 桁の見比べからやり直す
        try await eventually("前の仕事が終わる") { r.sender.active == nil }
        let again = try r.sender.restart(p.out.tid)
        XCTAssertNotEqual(again.tid, p.out.tid)
        r.sender.start(again.tid, peer: "desk")
        try await eventually("届く") { r.sendLog.contains("done") }
        XCTAssertEqual(r.count(r.sendLog, "digits"), 2)
        XCTAssertEqual(r.count(r.deskLog, "offer"), 2)
        XCTAssertTrue(arrived(r, again.tid, p.files))
        XCTAssertEqual(arrivedCount(r), 1)
    }

    // MARK: 相手がほかの人から受け取っている

    func testSecondSenderWaitsForTurn() async throws {
        let r = try await rig(), p = try prepare(r, mb: 10)
        slow(r, 0.05)
        // もう 1 人の送る人（同じ受け取る側へ）
        let other = try Rig(deskBase: tmp(), outBase: tmp(), name: "別の人")
        other.sender.locate = { _, _ in
            LinkSender.Target(id: "desk", name: "受け取る人", endpoint: .hostPort(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: r.desk.port)!), direct: nil, hasDirect: false)
        }
        other.sender.timing.busyTries = 20
        let p2 = try prepare(other, mb: 2, seed: 7)
        r.sender.start(p.out.tid, peer: "desk")
        try await eventually("1 人目が送り始める") { r.sendLog.contains("state:sending") }
        other.sender.start(p2.out.tid, peer: "desk")
        try await eventually("2 人目が待つ") { other.sendLog.contains("state:waitingTurn") }
        XCTAssertFalse(other.sendLog.contains("digits"), "待っている間、6 桁は出ない")
        try await eventually("1 人目が届く") { r.sendLog.contains("done") }
        try await eventually("2 人目も届く") { other.sendLog.contains("done") }
        XCTAssertEqual(arrivedCount(r), 2)
        XCTAssertTrue(arrived(r, p.out.tid, p.files))
        XCTAssertTrue(arrived(r, p2.out.tid, p2.files))
        // 受け取る側には、2 人目を待たせたことで「終わり」「途切れた」は出ない
        XCTAssertFalse(r.deskLog.contains { $0.hasPrefix("ended") || $0 == "lost" })
        XCTAssertEqual(r.count(r.deskLog, "offer"), 2)
    }

    // MARK: やめる・断る

    func testSenderCancels() async throws {
        let r = try await rig(), p = try prepare(r, mb: 16)
        slow(r)
        let once = Count()
        r.onSendProgress = { sent in
            guard sent >= 3 << 20, once.value == 0 else { return }
            once.add()
            r.sender.cancel(p.out.tid)
        }
        r.sender.start(p.out.tid, peer: "desk")
        try await eventually("止まる") { r.sendLog.contains("stopped:やめた:false") }
        try await eventually("相手にも伝わる") { r.deskLog.contains("ended:やめた") }
        // どちらにも、続きの鍵・写し・途中のデータが残らない
        XCTAssertEqual(r.sender.pending().count, 0)
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: r.outBase.path), [])
        try await eventually("受け取りかけが消える") { r.desk.kept().isEmpty }
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: r.deskBase.appendingPathComponent("transfers").path), [])
        XCTAssertEqual(arrivedCount(r), 0)
    }

    func testReceiverCancels() async throws {
        let r = try await rig(), p = try prepare(r, mb: 16)
        slow(r)
        let once = Count()
        r.onDeskProgress = { got in
            guard got >= 3 << 20, once.value == 0 else { return }
            once.add()
            Task { await r.desk.cancel(p.out.tid) }
        }
        r.sender.start(p.out.tid, peer: "desk")
        try await eventually("送る側にも伝わる") { r.sendLog.contains("stopped:やめた:false") }
        XCTAssertEqual(r.sender.pending().count, 0)
        try await eventually("受け取りかけが消える") { r.desk.kept().isEmpty }
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: r.deskBase.appendingPathComponent("transfers").path), [])
        XCTAssertEqual(arrivedCount(r), 0)
        XCTAssertFalse(r.sendLog.contains("lost"))
    }

    func testDeclinedAndWrongDigits() async throws {
        // 受け取る側の人が「受け取らない」を押した
        let r = try await rig(), p = try prepare(r, mb: 2)
        r.consent = .decline
        r.sender.start(p.out.tid, peer: "desk")
        try await eventually("止まる") { r.sendLog.contains("stopped:受け取らない:false") }
        XCTAssertEqual(r.sender.pending().count, 0)
        XCTAssertEqual(r.desk.kept().count, 0)
        XCTAssertEqual(arrivedCount(r), 0)
        XCTAssertTrue(r.deskLog.contains("ended:受け取らない"))
        // 送る側の人が、6 桁は「ちがう」と答えた：目録も出ない
        let r2 = try await rig(), p2 = try prepare(r2, mb: 2)
        r2.sameDigits = false
        r2.sender.start(p2.out.tid, peer: "desk")
        try await eventually("止まる") { r2.sendLog.contains("stopped:数字が合わない:false") }
        try await eventually("受け取る側も終わる") { r2.deskLog.contains("ended:数字が合わない") }
        XCTAssertFalse(r2.deskLog.contains("offer"))
        XCTAssertEqual(r2.sender.pending().count, 0)
        XCTAssertEqual(r2.desk.kept().count, 0)
    }

    /// 受け取る側の人が答える前に、送る側がいなくなった：出していた問いを下げる。あとで続きが来たら、もう一度聞く
    func testOfferWithdrawnWhenSenderLeaves() async throws {
        let r = try await rig(), p = try prepare(r, mb: 4)
        r.consent = nil // 人がまだ押していない
        r.sender.start(p.out.tid, peer: "desk")
        try await eventually("問いが出る") { r.deskLog.contains("offer") }
        r.sender.rest()
        try await eventually("問いが下がる") { r.deskLog.contains("withdrawn") }
        XCTAssertEqual(r.desk.kept().map { $0.consented }, [false])
        XCTAssertEqual(r.desk.kept().first?.have, 0)
        // 送る側が戻った：6 桁は聞かない。「受け取る」は、もう一度聞く
        r.consent = .accept(skip: [])
        r.sender.comeBack()
        try await eventually("届く") { r.sendLog.contains("done") }
        XCTAssertEqual(r.count(r.deskLog, "offer"), 2)
        XCTAssertEqual(r.count(r.sendLog, "digits"), 1)
        XCTAssertTrue(arrived(r, p.out.tid, p.files))
    }

    /// 6 桁のあと・「受け取る」の前に、受け取る側のアプリが終わった。開き直すと、押すものなしでつながるが、
    /// 「受け取る」はもう一度聞く（同意は省かれない）。答えるまで 1 バイトも受け取らない
    func testRestartBeforeConsentAsksAgain() async throws {
        let r = try await rig(), p = try prepare(r, mb: 4)
        r.consent = nil // 人がまだ押していない
        r.sender.start(p.out.tid, peer: "desk")
        try await eventually("問いが出る") { r.deskLog.contains("offer") }
        XCTAssertEqual(r.desk.kept().map { $0.consented }, [false])
        // 受け取る側のアプリを開き直した（答えないまま）
        let d2 = try await r.reopenDesk()
        try await eventually("もう一度聞かれる") { r.count(r.deskLog, "offer") == 2 }
        XCTAssertFalse(r.deskLog.contains("wantsResume"), "同意の前なので、「続きを受け取る」は要らない")
        XCTAssertFalse(r.sendLog.contains("state:waitingAllow"))
        XCTAssertFalse(r.deskLog.contains { $0.hasPrefix("receiving") }, "答えるまで受け取らない")
        XCTAssertEqual(d2.kept().first?.have ?? 0, 0)
        XCTAssertFalse(r.sendLog.contains("done"))
        // 人が「受け取る」を押した
        d2.answerOffer(.accept(skip: []))
        try await eventually("届く") { r.sendLog.contains("done") }
        XCTAssertEqual(r.count(r.sendLog, "digits"), 1)
        XCTAssertEqual(r.count(r.deskLog, "digits"), 1)
        XCTAssertTrue(arrived(r, p.out.tid, p.files))
    }

    // MARK: 続きの相手を見つける印

    func testResumeTagInAdvertisement() async throws {
        let r = try await rig(), p = try prepare(r, mb: 12)
        slow(r)
        let once = Count()
        r.onSendProgress = { sent in
            guard sent >= 3 << 20, once.value == 0 else { return }
            once.add()
            r.sender.rest()
        }
        XCTAssertEqual(r.desk.txt()["r"], "", "受け取りかけが無いときは、印も無い")
        r.sender.start(p.out.tid, peer: "desk")
        try await eventually("休む") { r.sendLog.contains("state:resting") }
        try await eventually("受け取る側が片づく") { r.deskLog.contains("peerPaused") }
        // 周りに流す知らせ：名前・種類・印だけ。図面の名前や転送の番号は入っていない
        let txt = r.desk.txt()
        XCTAssertEqual(Set(txt.keys), ["n", "k", "v", "r"])
        XCTAssertEqual(txt["n"], "受け取る人")
        XCTAssertFalse(txt.values.contains { $0.contains("見本") || $0.contains(p.out.tid.hex) })
        // 続きの鍵を持つ送る側だけが、同じ印を作れる
        let key = r.sender.outbox.open(p.out.tid)!.key!
        XCTAssertEqual(txt["r"], LinkFind.tag(key: key, id: r.desk.deskID))
        XCTAssertNotEqual(txt["r"], LinkFind.tag(key: randomBytes(32), id: r.desk.deskID))
        // 名札が変われば、印も変わる（あとをつけられない）
        XCTAssertNotEqual(LinkFind.tag(key: key, id: "a"), LinkFind.tag(key: key, id: "b"))
        r.sender.comeBack()
        try await eventually("届く") { r.sendLog.contains("done") }
    }
}
#endif
