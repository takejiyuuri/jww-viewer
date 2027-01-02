import Foundation

/// 道の順番と、遅いときの助言を決める（計算だけ。通信はしない）。
/// 数字はどれも暫定で、実機で確かめてから決める
public struct LinkPace {
    public struct Rule {
        /// 直接の道だけでつなぐのを待つ秒数
        public var directWait: TimeInterval = 4
        /// 「遅い」とみなす速さ（1 秒あたりのバイト数）
        public var slowRate: Double = 1_048_576
        /// ルーター経由で、この秒数つづけて遅ければ、直接の道を試す
        public var routerSlowFor: TimeInterval = 10
        /// 直接の道で、この秒数つづけて遅ければ、近づくように案内する
        public var directSlowFor: TimeInterval = 20
        /// 残りがこの秒数ぶんより多いときだけ、道を選び直す
        public var minLeft: TimeInterval = 30
        /// 道の選び直しは、1 回の転送でこの回数まで
        public var maxSwitch = 2
        /// 残りがこの秒数より長いと分かったら、ファイルにして渡す道も見せる
        public var longLeft: TimeInterval = 180
        /// 速さを測る幅（秒）
        public var window: TimeInterval = 3
        public init() {}
    }

    public enum Advice: String, Equatable {
        case none
        /// いったん止めて、直接の道でつなぎ直す
        case tryDirect
        /// 電波が弱いようです。端末を近づけてください
        case comeCloser
        /// 「このまま待つ」と「ファイルにして渡す」を選べるようにする
        case offerFile
    }

    public let rule: Rule
    public let total: UInt64
    /// いま直接の道か
    public private(set) var direct = false
    /// 道を選び直した回数
    public private(set) var switches = 0
    private var samples: [(t: TimeInterval, sent: UInt64)] = []
    private var startedAt: TimeInterval = 0
    private var slowSince: TimeInterval?
    private var toldCloser = false
    private var toldFile = false

    public init(rule: Rule = Rule(), total: UInt64) {
        self.rule = rule
        self.total = total
    }

    /// つなぐ順番。直接の道だけ → おまかせ（携帯回線は使わない）
    public static let order: [LinkRoute] = [.direct, .noCell]

    /// つながった（つなぎ直した）。sent は、相手がもう持っている分
    public mutating func begin(direct: Bool, at t: TimeInterval, sent: UInt64) {
        self.direct = direct
        samples = [(t, sent)]
        startedAt = t
        slowSince = nil
        toldCloser = false
    }

    /// いまの速さ（1 秒あたりのバイト数）。測れるだけたっていなければ nil
    public func rate(at t: TimeInterval) -> Double? {
        guard let last = samples.last, let first = samples.first(where: { $0.t >= t - rule.window }) ?? samples.first, last.t - first.t >= min(1, rule.window / 2) else { return nil }
        return Double(last.sent - first.sent) / (last.t - first.t)
    }

    /// 残りの秒数の見込み
    public func left(at t: TimeInterval) -> TimeInterval? {
        guard let r = rate(at: t), let last = samples.last else { return nil }
        if last.sent >= total { return 0 }
        return r <= 0 ? .infinity : Double(total - last.sent) / r
    }

    /// 送った量を知らせる。何かすることがあれば返す（同じ助言は、くり返さない）
    public mutating func tick(sent: UInt64, at t: TimeInterval) -> Advice {
        samples.append((t, max(sent, samples.last?.sent ?? 0)))
        // 古い記録は捨てる（幅の 2 倍より前）
        while samples.count > 2, samples[1].t < t - rule.window * 2 { samples.removeFirst() }
        guard let r = rate(at: t), let left = left(at: t) else { return .none }
        if r < rule.slowRate {
            if slowSince == nil { slowSince = t }
        } else {
            slowSince = nil
            toldCloser = false
        }
        let slowFor = slowSince.map { t - $0 } ?? 0
        if !direct, slowFor >= rule.routerSlowFor, left > rule.minLeft, switches < rule.maxSwitch {
            switches += 1
            slowSince = nil
            return .tryDirect
        }
        // ルーター経由のうちは、先に直接の道を試す。それでも長くかかると分かったときに見せる
        let triedDirect = direct || switches >= rule.maxSwitch
        if !toldFile, triedDirect, t - startedAt >= rule.routerSlowFor, left > rule.longLeft {
            toldFile = true
            return .offerFile
        }
        if direct, !toldCloser, slowFor >= rule.directSlowFor {
            toldCloser = true
            return .comeCloser
        }
        return .none
    }
}
