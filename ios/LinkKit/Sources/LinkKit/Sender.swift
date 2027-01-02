#if canImport(Network)
import Foundation
import Network

/// 送る側のまとめ役。使うアプリは、これだけを相手にする（画面は持たない）。
/// 相手を探す・直接の道を先に試す・切れたら自動でつなぎ直して続きから送る、をまとめる
public final class LinkSender {
    public struct Config {
        /// 本人が入れた名前（相手の画面に出る）
        public var name: String
        /// 送りかけの置き場（アプリの中）
        public var base: URL
        public init(name: String, base: URL) {
            self.name = name; self.base = base
        }
    }

    /// 近くに見えている相手
    public struct Peer: Equatable {
        /// 相手が、開くたびにでたらめに決める名札
        public var id: String
        /// 相手が入れた名前
        public var name: String
        /// "phone" か "pad"
        public var kind: String
    }

    public enum Event {
        /// 近くに見えている相手が変わった
        case peers([Peer])
        /// 近くの端末を探す許可が無い（true）・ある（false）
        case denied(Bool)
        /// いま何をしているか。searching：相手を探している／connecting／digits：6 桁の答え待ち／answer：相手の 6 桁の答え待ち／
        /// offered：相手が「受け取る」を押すのを待っている／sending／closing／resting：自分が休んでいる／waitingAllow：相手が「続きを受け取る」を押すのを待っている／
        /// waitingTurn：相手がほかの人から受け取っている／switching：直接の道でつなぎ直している
        case state(tid: Data, String)
        case digits(tid: Data, digits: String, peer: String)
        /// 実際に通っている道が、直接の道か（暗号の窓口が開くたびに知らせる）
        case path(tid: Data, direct: Bool)
        /// rate は 1 秒あたりのバイト数、left は残りの秒数の見込み（測れるまでは nil）
        case progress(tid: Data, sent: UInt64, total: UInt64, rate: Double?, left: TimeInterval?)
        /// 遅いときの助言（近づけてください・ファイルにして渡す道もあります）
        case advice(tid: Data, LinkPace.Advice)
        /// 相手が「休みます」と知らせてから閉じた（相手の画面が閉じた、と言ってよいのはこのときだけ）。自動で探し直している
        case peerPaused(tid: Data)
        /// 通信が途切れた（理由は分からない）。自動でつなぎ直している
        case lost(tid: Data)
        /// 届いた。already は、前の回でもう届いていた（知らせだけが届いていなかった）
        case done(tid: Data, already: Bool)
        /// 相手の端末に続きが残っていない。最初から送り直すかを、人に聞く（黙って送り直さない）
        case needRestart(tid: Data)
        /// 止まった。why は LinkWhy の言葉か、"見つからない"・"つながらない"・"期限切れ"。resumable なら送りかけに残っていて、あとで続きから送れる
        case stopped(tid: Data, why: String, resumable: Bool)
    }

    /// 待つ秒数など（自動検査で短くできるように、まとめてある）
    struct Timing {
        /// はじめての相手を探す秒数
        var searchFirst: TimeInterval = 20
        /// 続きの相手が戻るのを待つ秒数（10 分。過ぎたら探すのをやめる。送りかけは残る）
        var searchResume: TimeInterval = 600
        /// 直接の道だけでつなぐのを待つ秒数
        var directWait: TimeInterval = 4
        var connectWait: TimeInterval = 20
        /// 相手がほかの人から受け取っているとき、試し直す間と回数
        var busyGap: TimeInterval = 3
        var busyTries = 3
        /// 相手が「続きを受け取る」を押すのを待つ秒数
        var allowWait: TimeInterval = 120
        var allowGap: TimeInterval = 3
        /// 途切れたあと、つなぎ直すまでの間
        var retryGap: TimeInterval = 1
        /// つなぎ直しても 1 バイトも進まないのが、この回数つづいたら止める
        var stuckTries = 8
        /// 6 桁の答えを待つ秒数
        var digitsWait: TimeInterval = 30
    }

    /// つなぐ先
    struct Target {
        var id: String
        var name: String
        var endpoint: NWEndpoint
        /// 直接の道のインターフェース（見えていなければ nil）
        var direct: NWInterface?
        var hasDirect: Bool
    }

    enum Want {
        /// はじめて：人が選んだ相手
        case peer(String)
        /// 続き：続きの鍵で見分ける。見分けられなければ、前と同じ名札の相手
        case key(Data, last: String?)
    }

    public var onEvent: (Event) -> Void = { _ in }
    public let outbox: LinkOutbox
    private var config: Config
    var timing = Timing()
    var paceRule = LinkPace.Rule()
    /// 自動検査用の差し替え（nil なら、近くの端末を本当に探す）
    var locate: ((Want, LinkRoute) -> Target?)?
    var dataEndpoint: ((String, UInt16) -> NWEndpoint)?
    var clientTweak: (inout LinkClient.Options) -> Void = { _ in }
    /// 自動検査用：試した道の順番
    var onTry: (LinkRoute) -> Void = { _ in }

    private let lock = NSLock()
    private var browser: LinkBrowser?
    private var seen: [LinkBrowser.Peer] = []
    private var job: Task<Void, Never>?
    private var running: Data?
    private var client: LinkClient?
    private var cancelled = false
    private var resting = false
    private var digitsBox: LinkInbox<Bool>?

    public init(config: Config) throws {
        self.config = config
        outbox = try LinkOutbox(base: config.base)
        // 期限を過ぎた送りかけを片づける
        _ = outbox.list()
    }

    private func locked<T>(_ f: () -> T) -> T {
        lock.lock(); defer { lock.unlock() }
        return f()
    }

    private func now() -> TimeInterval { ProcessInfo.processInfo.systemUptime }

    private func nap(_ s: TimeInterval) async {
        try? await Task.sleep(nanoseconds: UInt64(max(0, s) * 1_000_000_000))
    }

    /// 本人が入れた名前（相手の画面に出る）。変えると、次につなぐときから使う
    public var name: String {
        get { locked { config.name } }
        set { locked { config.name = newValue } }
    }

    // MARK: 相手を探す

    /// 近くの相手を探し始める（「近くのミテハカールへ」を開いたとき）
    public func browse() {
        let fresh: LinkBrowser? = locked {
            guard browser == nil else { return nil }
            let b = LinkBrowser()
            browser = b
            return b
        }
        guard let b = fresh else { return }
        b.onChange = { [weak self] peers in
            guard let self else { return }
            self.locked { self.seen = peers }
            self.onEvent(.peers(peers.map { Peer(id: $0.id, name: $0.name, kind: $0.kind) }))
        }
        b.onDenied = { [weak self] d in self?.onEvent(.denied(d)) }
        b.start()
    }

    /// 探すのをやめる（送っている最中は、つなぎ直しのために探し続ける）
    public func stopBrowse() {
        let b: LinkBrowser? = locked {
            guard running == nil else { return nil }
            let b = browser
            browser = nil
            seen = []
            return b
        }
        b?.cancel()
    }

    private func find(_ want: Want, _ route: LinkRoute) -> Target? {
        if let locate { return locate(want, route) }
        let peers = locked { seen }
        let p: LinkBrowser.Peer?
        switch want {
        case .peer(let id):
            p = peers.first { $0.id == id }
        case .key(let key, let last):
            p = peers.first { $0.tags.contains(LinkFind.tag(key: key, id: $0.id)) } ?? peers.first { $0.id == last }
        }
        return p.map { Target(id: $0.id, name: $0.name, endpoint: $0.endpoint, direct: $0.direct, hasDirect: $0.direct != nil) }
    }

    /// 相手が見えるまで待つ。やめた・休んだ・時間が過ぎた、なら nil
    private func search(_ want: Want, limit: TimeInterval) async -> Target? {
        let t0 = now()
        while now() - t0 < limit {
            if locked({ cancelled || resting }) { return nil }
            if let t = find(want, .noCell) { return t }
            await nap(0.25)
        }
        return nil
    }

    // MARK: 送る

    /// 送るものを置き場に入れる（まだ送らない）。move が true なら、ファイルを移す
    public func prepare(_ items: [LinkOutbox.Item], move: Bool = false) throws -> LinkOut {
        try outbox.add(items, move: move)
    }

    /// 送りかけの一覧
    public func pending() -> [LinkOut] { outbox.list() }

    /// いま送っている転送
    public var active: Data? { locked { running } }

    /// 送り始める・続きから送る。peer は、はじめてのときに人が選んだ相手の名札。1 度に 1 つだけ
    @discardableResult
    public func start(_ tid: Data, peer: String?) -> Bool {
        let ok: Bool = locked {
            guard running == nil else { return false }
            running = tid
            cancelled = false
            resting = false
            return true
        }
        guard ok else { return false }
        browse()
        let t = Task { [weak self] in
            guard let self else { return }
            await self.run(tid, peer: peer)
            self.locked {
                self.running = nil
                self.client = nil
                self.job = nil
            }
        }
        locked { job = t }
        return true
    }

    /// 相手の端末に続きが残っていなかったとき、同じ中身を最初から送り直す用意をする（番号が変わる。6 桁の見比べからやり直す）
    public func restart(_ tid: Data) throws -> LinkOut { try outbox.restart(tid) }

    /// 人が、6 桁が同じか・ちがうかを答えた
    public func answerDigits(_ same: Bool) {
        locked { digitsBox }?.offer(same)
    }

    /// アプリが前にいなくなる。相手に「休みます」と知らせて閉じる。送りかけは残る
    public func rest() {
        let c: LinkClient? = locked {
            resting = true
            return client
        }
        c?.pause()
    }

    /// アプリが前に戻った。自動で相手を探して、続きから送る
    public func comeBack() {
        locked { resting = false }
    }

    /// やめて消す。相手にも知らせる。送りかけは残らない
    public func cancel(_ tid: Data) {
        let c: LinkClient? = locked {
            guard running == tid else { return nil }
            cancelled = true
            return client
        }
        if let c { c.cancel() } else if locked({ running }) != tid { outbox.remove(tid) }
        locked { digitsBox }?.offer(false)
    }

    private func askDigits(_ tid: Data, _ digits: String, _ peer: String) async -> Bool {
        let box = LinkInbox<Bool>()
        locked { digitsBox = box }
        onEvent(.digits(tid: tid, digits: digits, peer: peer))
        let same = (try? await box.take(timeout: timing.digitsWait)) ?? false
        locked { if digitsBox === box { digitsBox = nil } }
        return same
    }

    private func stop(_ tid: Data, _ why: String, keep: Bool) {
        if !keep { outbox.remove(tid) }
        onEvent(.stopped(tid: tid, why: why, resumable: keep))
    }

    private func run(_ tid: Data, peer: String?) async {
        guard let first = outbox.open(tid) else {
            onEvent(.stopped(tid: tid, why: "期限切れ", resumable: false))
            return
        }
        let offer = LinkOffer(catalog: first.catalog, files: first.files)
        let total = offer.catalog.totalSize
        var key = first.key
        var last = peer
        var pace = LinkPace(rule: paceRule, total: total)
        var busy = 0, stuck = 0
        var allowSince: TimeInterval?
        var best: UInt64 = 0

        while true {
            if locked({ cancelled }) { return stop(tid, LinkWhy.cancelled, keep: false) }
            if locked({ resting }) {
                onEvent(.state(tid: tid, "resting"))
                while locked({ resting && !cancelled }) { await nap(0.2) }
                continue
            }
            // 期限（6 桁を確かめてから 24 時間）を過ぎていたら、鍵も写しも消えている
            guard outbox.open(tid) != nil else {
                onEvent(.stopped(tid: tid, why: "期限切れ", resumable: false))
                return
            }

            // 1. 相手を探す
            onEvent(.state(tid: tid, "searching"))
            let want: Want
            if let key { want = .key(key, last: last) } else if let last { want = .peer(last) } else { return stop(tid, "見つからない", keep: false) }
            guard let target = await search(want, limit: key == nil ? timing.searchFirst : timing.searchResume) else {
                if locked({ cancelled || resting }) { continue }
                return stop(tid, "見つからない", keep: key != nil)
            }
            last = target.id

            // 2. 直接の道だけで先につなぐ。だめなら、おまかせ（携帯回線は使わない）
            let routes: [LinkRoute] = target.hasDirect ? LinkPace.order : [.noCell]
            var outcome: LinkClient.Outcome?
            var failure: Error?
            var state = ""
            var direct = false
            var begun = false
            var handing = false
            for route in routes {
                let aim = find(want, route) ?? target
                var o = LinkClient.Options()
                o.name = name
                o.route = route
                o.interface = route == .direct ? aim.direct : nil
                o.timeout = timing.connectWait
                o.openTimeout = route == .direct ? timing.directWait : timing.connectWait
                if let dataEndpoint { o.dataEndpoint = dataEndpoint }
                o.confirm = { [weak self] digits in await self?.askDigits(tid, digits, aim.name) ?? false }
                o.onKey = { [weak self] k in
                    // 6 桁を両方が確かめた。アプリが終了しても続けられるように、すぐ書く
                    key = k
                    try? self?.outbox.paired(tid, key: k, peer: aim.name)
                }
                o.onState = { [weak self] s in
                    state = s
                    self?.onEvent(.state(tid: tid, s))
                }
                o.onPath = { [weak self] v in
                    direct = v["直接"] == "はい"
                    begun = false
                    self?.onEvent(.path(tid: tid, direct: direct))
                }
                let me = LinkBoxed<LinkClient?>(nil)
                o.onProgress = { [weak self] sent, all in
                    guard let self else { return }
                    let t = self.now()
                    var advice = LinkPace.Advice.none
                    if begun { advice = pace.tick(sent: sent, at: t) } else {
                        pace.begin(direct: direct, at: t, sent: sent)
                        begun = true
                    }
                    if sent > best {
                        // 進んだ。途切れの数えを戻す
                        best = sent
                        stuck = 0
                        busy = 0
                    }
                    self.onEvent(.progress(tid: tid, sent: sent, total: all, rate: pace.rate(at: t), left: pace.left(at: t)))
                    switch advice {
                    case .none:
                        break
                    case .tryDirect:
                        // 直接の道が見えているときだけ、区切りの境目でいったん閉じて、つなぎ直す
                        if aim.hasDirect, !direct {
                            handing = true
                            me.value?.handover()
                        }
                    case .comeCloser, .offerFile:
                        self.onEvent(.advice(tid: tid, advice))
                    }
                }
                clientTweak(&o)
                let c = LinkClient(options: o)
                me.value = c
                let go: Bool = locked {
                    guard !cancelled, !resting else { return false }
                    client = c
                    return true
                }
                guard go else { break }
                onTry(route)
                do {
                    outcome = try await c.run(to: aim.endpoint, offer: offer, resumeKey: key)
                    failure = nil
                } catch {
                    failure = error
                }
                locked { client = nil }
                // 直接の道でつながらなかっただけなら、次の道を試す（つながったあとの失敗は、ここではやり直さない）
                if failure != nil, route == .direct, state == "connecting", !locked({ cancelled || resting }) { continue }
                break
            }

            // 3. 結果
            if let r = outcome {
                if r.finished {
                    outbox.remove(tid)
                    onEvent(.done(tid: tid, already: r.already))
                    return
                }
                return stop(tid, "届かなかった", keep: key != nil)
            }
            guard let failure else { continue }
            switch failure as? LinkError {
            case .paused(let who)?:
                // 自分が閉じた。道の選び直しなら、すぐつなぎ直す。休んだのなら、戻るまで待つ（どちらもループの頭で決まる）
                if who.hasPrefix("自分") {
                    if handing { onEvent(.state(tid: tid, "switching")) }
                    continue
                }
                // 相手が休んだ。戻ってくるのを探して待つ
                onEvent(.peerPaused(tid: tid))
                await nap(timing.retryGap)
            case .refused(let why)?:
                switch why {
                case LinkWhy.busy:
                    busy += 1
                    if busy > timing.busyTries { return stop(tid, why, keep: key != nil) }
                    onEvent(.state(tid: tid, "waitingTurn"))
                    await nap(timing.busyGap)
                case LinkWhy.notNow:
                    let t = now()
                    if allowSince == nil { allowSince = t }
                    if t - (allowSince ?? t) > timing.allowWait { return stop(tid, why, keep: true) }
                    onEvent(.state(tid: tid, "waitingAllow"))
                    await nap(timing.allowGap)
                case LinkWhy.unknown, LinkWhy.changed, LinkWhy.stranger:
                    // 相手の端末に続きが残っていない。黙って最初から送り直さない
                    if key != nil {
                        onEvent(.needRestart(tid: tid))
                        return
                    }
                    return stop(tid, why, keep: false)
                case LinkWhy.noAnswer:
                    return stop(tid, why, keep: key != nil)
                case LinkWhy.cancelled + "（自分）":
                    return stop(tid, LinkWhy.cancelled, keep: false)
                default:
                    // 数字が合わない・受け取らない・空きが足りない・相手がやめた・中身が合わない など。続きからは送れない
                    return stop(tid, why, keep: false)
                }
            default:
                if locked({ cancelled }) { continue }
                // 6 桁の前につながらなかった
                guard key != nil else { return stop(tid, "つながらない", keep: false) }
                // 途切れた。自動でつなぎ直す
                stuck += 1
                if stuck > timing.stuckTries { return stop(tid, "つながらない", keep: true) }
                onEvent(.lost(tid: tid))
                await nap(timing.retryGap)
            }
        }
    }
}
#endif
