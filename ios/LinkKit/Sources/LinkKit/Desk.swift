#if canImport(Network)
import Foundation
import Network

/// 受け取る側のまとめ役。使うアプリは、これだけを相手にする（画面は持たない）。
/// 窓口を開く・人の答えを取り次ぐ・休む・戻る・届いたものを渡す、をまとめる
public final class LinkDesk {
    public struct Config {
        /// 本人が入れた名前（周りに流れる）
        public var name: String
        /// "phone" か "pad"（周りに流れる）
        public var kind: String
        /// 置き場（アプリの中。ほかのアプリからも「ファイル」からも見えない所）
        public var base: URL
        /// 空いている容量（バイト）
        public var freeSpace: () -> UInt64
        /// 近くの端末に見えるようにするか（自動検査では出さない）
        var advertise = true

        public init(name: String, kind: String, base: URL, freeSpace: @escaping () -> UInt64) {
            self.name = name; self.kind = kind; self.base = base; self.freeSpace = freeSpace
        }
    }

    public enum Event {
        /// 窓口のようす。"open"：近くの相手から見える、"closed"：見えない、"denied"：近くの端末を探す許可が無い
        case desk(String)
        /// 6 桁を見せて、相手の画面と同じかを聞く
        case digits(tid: Data, digits: String, peer: String)
        /// 届くものを見せて、受け取るかを聞く
        case offer(tid: Data, peer: String, catalog: LinkCatalog)
        /// 出していた問い（6 桁・受け取るか）を下げる（相手がいなくなった・時間が過ぎた）
        case withdrawn(tid: Data)
        /// 受け取りが始まった（続きからのときは got が 0 より大きい）。direct は、実際に通っている道が直接の道か
        case receiving(tid: Data, got: UInt64, total: UInt64, direct: Bool)
        case progress(tid: Data, got: UInt64, total: UInt64)
        /// 相手が「休みます」と知らせてから閉じた（相手の画面が閉じた、と言ってよいのはこのときだけ）。
        /// switching は、道を選び直すための休み（すぐ戻ってくる）
        case peerPaused(tid: Data, switching: Bool)
        /// 通信が途切れた（理由は分からない）。届いた分は残っている
        case lost(tid: Data)
        /// 前に受け取りかけた相手が、続きを送ろうとしている（アプリを開き直したあと。人が「続きを受け取る」を押すまで受けない）
        case wantsResume(tid: Data, peer: String)
        /// 終わり（続けられない）。why は LinkWhy の言葉
        case ended(tid: Data, why: String)
        /// 全部そろって、確かめも済んだ。dir の中に、決まった名前のファイルと items.json がある
        case arrived(tid: Data, dir: URL)
    }

    public var onEvent: (Event) -> Void = { _ in }
    public let receiver: LinkReceiver
    private var config: Config
    private let lock = NSLock()
    private var host: LinkHost?
    private var id = ""
    private var opened = false
    private var resting = false
    /// このアプリを開いている間に 6 桁を確かめた転送（続きを、聞かずに受けてよい）
    private var mine: Set<Data> = []
    /// 人が「続きを受け取る」を押した転送
    private var allowed: Set<Data> = []
    private var digitsAsk: (tid: Data, box: LinkInbox<Bool>)?
    private var offerAsk: (tid: Data, box: LinkInbox<LinkConsent>)?

    public init(config: Config) throws {
        self.config = config
        receiver = try LinkReceiver(base: config.base)
        // 期限を過ぎた途中のものを片づける
        receiver.purge()
    }

    private func locked<T>(_ f: () -> T) -> T {
        lock.lock(); defer { lock.unlock() }
        return f()
    }

    /// 本人が入れた名前（周りに流れる）。変えると、次に窓口を開くときから使う
    public var name: String {
        get { locked { config.name } }
        set { locked { config.name = newValue } }
    }

    /// 自動検査用：いまの窓口の番号
    var port: UInt16 { locked { host?.port ?? 0 } }

    // MARK: 窓口

    /// 人が「近くから受け取る」を開いた。近くの相手から見えるようになる
    public func open() async throws {
        locked { opened = true; resting = false }
        try await startHost()
    }

    /// 人が「近くから受け取る」を閉じた。見えなくなる。受け取りかけは残る
    public func close() {
        let h: LinkHost? = locked {
            opened = false
            let h = host
            host = nil
            return h
        }
        h?.stop()
        onEvent(.desk("closed"))
    }

    /// アプリが前にいなくなる（画面が閉じた・ほかのアプリに切り替えた）。相手に「休みます」と知らせて閉じる
    public func rest() async {
        let h: LinkHost? = locked {
            resting = true
            let h = host
            host = nil
            return h
        }
        await h?.pause()
    }

    /// アプリが前に戻った。「近くから受け取る」を開いたままなら、窓口を開き直す（相手が自動で続きを送ってくる）
    public func comeBack() async throws {
        let again: Bool = locked {
            resting = false
            return opened && host == nil
        }
        if again { try await startHost() }
    }

    /// 自動検査用：いまの名札
    var deskID: String { locked { id } }

    func txt() -> [String: String] {
        let me = locked { id }
        return LinkBrowser.txt(name: name, kind: config.kind, tags: receiver.keys().map { LinkFind.tag(key: $0, id: me) })
    }

    private func startHost() async throws {
        let old: LinkHost? = locked {
            let h = host
            host = nil
            // 名札は、開くたびにでたらめに決める（端末に付けた名前は使わない）
            id = randomBytes(6).hex
            return h
        }
        old?.stop()
        var o = LinkHost.Options()
        o.advertise = config.advertise ? locked({ id }) : nil
        o.txt = txt()
        o.route = .noCell
        o.reopen = true
        o.freeSpace = config.freeSpace
        o.confirm = { [weak self] _, _ in await self?.askDigits() ?? false }
        o.consent = { [weak self] cat, peer in await self?.askOffer(cat, peer) ?? .decline }
        o.mayResume = { [weak self] tid in self?.mayResume(tid) ?? false }
        o.onEvent = { [weak self] name, v in self?.handle(name, v) }
        // この端末の設定で、近くの端末とのやり取りが許されていない（iOS が返す番号。-65570・-65555）
        o.onState = { [weak self] s in
            if ["-65570", "PolicyDenied", "-65555", "NoAuth"].contains(where: { s.contains($0) }) { self?.onEvent(.desk("denied")) }
        }
        let h = LinkHost(receiver: receiver, options: o)
        try await h.start()
        let keep: Bool = locked {
            // 開いている間に、閉じる・休むが先に来ていたら、使わない
            guard opened, !resting, host == nil else { return false }
            host = h
            return true
        }
        if keep { onEvent(.desk("open")) } else { h.stop() }
    }

    // MARK: 人の答え

    private func askDigits() async -> Bool {
        // 問いの入れ物は、6 桁を知らせる前に作ってある（知らせのすぐあとに答えが来ても、落とさない）
        let (found, wait): (LinkInbox<Bool>?, TimeInterval) = locked { (digitsAsk?.box, host?.options.gateRule.wait ?? 30) }
        guard let box = found else { return false }
        let same = (try? await box.take(timeout: wait)) ?? false
        let tid: Data? = locked {
            guard let a = digitsAsk, a.box === box else { return nil }
            digitsAsk = nil
            return a.tid
        }
        // 時間内に答えが無かった：問いを下げる
        if !same, let tid { onEvent(.withdrawn(tid: tid)) }
        return same
    }

    /// 人が、6 桁が同じか・ちがうかを答えた
    public func answerDigits(_ same: Bool) {
        // 入れ物は残す（待っている側が、答えを受け取ってから片づける）
        locked { digitsAsk?.box }?.offer(same)
    }

    private func askOffer(_ cat: LinkCatalog, _ peer: String) async -> LinkConsent {
        let box = LinkInbox<LinkConsent>()
        locked { offerAsk = (cat.tid, box) }
        onEvent(.offer(tid: cat.tid, peer: peer, catalog: cat))
        // 相手がいなくなると、この問いは取り消される
        while !Task.isCancelled {
            if let a = try? await box.take(timeout: 0.25) { return a }
        }
        let pending: Bool = locked {
            guard let a = offerAsk, a.box === box else { return false }
            offerAsk = nil
            return true
        }
        if pending { onEvent(.withdrawn(tid: cat.tid)) }
        return .decline
    }

    /// 人が、受け取る・受け取らないを答えた。skip は、もう持っているので送ってもらわない品の番号
    public func answerOffer(_ c: LinkConsent) {
        let a = locked { () -> LinkInbox<LinkConsent>? in
            let b = offerAsk?.box
            offerAsk = nil
            return b
        }
        a?.offer(c)
    }

    private func mayResume(_ tid: Data) -> Bool {
        if locked({ mine.contains(tid) || allowed.contains(tid) }) { return true }
        guard let s = receiver.saved(tid) else { return false }
        // まだ「受け取る」と答えていない転送は、ここでは止めない。つながったあと、届くものを見せて同意を聞くまでは
        // 1 バイトも受け取らない（同意は省かれない）。ここで止めると、人には押すものが無い（受け取りかけの一覧に出るのは、同意したものだけ）
        if !s.consented { return true }
        onEvent(.wantsResume(tid: tid, peer: s.peer))
        return false
    }

    /// 人が「続きを受け取る」を押した（アプリを開き直したあとの受け取りかけ）
    public func allowResume(_ tid: Data) {
        locked { _ = allowed.insert(tid) }
    }

    /// やめて消す。相手にも知らせる。続きの鍵と途中のデータは残らない
    public func cancel(_ tid: Data) async {
        if let h = locked({ host }) { await h.cancel(tid) } else { receiver.discard(tid) }
        locked { _ = mine.remove(tid); _ = allowed.remove(tid) }
        refreshTXT()
    }

    // MARK: 置き場

    /// 受け取りかけ（目録まで届いているものだけ）
    public func kept() -> [LinkKept] { receiver.kept().filter { $0.catalog != nil } }

    /// 受け取り済みで、まだアプリが取り込んでいないもの
    public func arrived() -> [URL] { receiver.arrived() }

    /// アプリが取り込み終わった
    public func consumed(_ tid: Data) { receiver.consumed(tid) }

    // MARK: 通信からの知らせ

    private func refreshTXT() {
        if let h = locked({ host }) { h.setTXT(txt()) }
    }

    private func handle(_ name: String, _ v: [String: String]) {
        let tid = Data(hex: v["番号"] ?? "") ?? Data()
        switch name {
        case "数字":
            locked { digitsAsk = (tid, LinkInbox<Bool>()); _ = mine.insert(tid) }
            onEvent(.digits(tid: tid, digits: v["数字"] ?? "", peer: v["相手"] ?? ""))
        case "始まり":
            refreshTXT()
            onEvent(.receiving(tid: tid, got: UInt64(v["受け取った"] ?? "") ?? 0, total: UInt64(v["全部"] ?? "") ?? 0, direct: v["直接"] == "はい"))
        case "進み":
            onEvent(.progress(tid: tid, got: UInt64(v["受け取った"] ?? "") ?? 0, total: UInt64(v["全部"] ?? "") ?? 0))
        case "終わり":
            refreshTXT()
            if v["受け取り"] == "完了", v["前に受け取り済み"] == nil {
                onEvent(.arrived(tid: tid, dir: receiver.doneDir.appendingPathComponent(tid.hex, isDirectory: true)))
            }
        case "失敗":
            refreshTXT()
            guard tid.count == 16 else { return }
            // 出したままの問いがあれば下げる
            let ask: LinkInbox<Bool>? = locked {
                guard let a = digitsAsk, a.tid == tid else { return nil }
                digitsAsk = nil
                return a.box
            }
            if let ask {
                ask.offer(false)
                onEvent(.withdrawn(tid: tid))
            }
            let why = v["わけ"] ?? ""
            switch v["種類"] ?? "" {
            case "休み":
                // 自分が休んだときは、知らせない
                if !locked({ resting }) { onEvent(.peerPaused(tid: tid, switching: why.hasSuffix("道"))) }
            case "断り":
                // ほかの申し込みを断っただけのとき（受け取っている最中・続きを待たせている）は、いまの受け取りに関わらない
                let quiet = [LinkWhy.busy, LinkWhy.unknown, LinkWhy.notNow, LinkGate.Answer.wait.rawValue, LinkGate.Answer.busy.rawValue, LinkGate.Answer.closed.rawValue]
                if !quiet.contains(why) { onEvent(.ended(tid: tid, why: why)) }
            default:
                if !locked({ resting }) { onEvent(.lost(tid: tid)) }
            }
        default:
            break
        }
    }
}
#endif
