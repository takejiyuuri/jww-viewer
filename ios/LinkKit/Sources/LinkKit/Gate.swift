import Foundation

/// 6 桁の見比べを、当てずっぽうでくり返されないための決まり。
/// 数字が合わない・途中でやめた・時間内にこたえが無い、を 1 回の失敗と数える。相手の名前では数えない（名前はいくらでも変えられるため）
struct LinkGate {
    struct Rule {
        /// こたえを待つ秒数
        var wait: TimeInterval = 30
        /// この回数失敗するたびに休む
        var soft = 3
        var pause: TimeInterval = 60
        /// この回数失敗したら閉じる。人が「受け取る」を押し直すまで開かない
        var hard = 10
        /// 1 回開いている間に受ける申し込みの上限
        var ask = 20
    }

    enum Answer: String { case show = "表示", wait = "待", busy = "使用中", closed = "閉" }

    let rule: Rule
    private(set) var fails = 0
    private(set) var asks = 0
    private(set) var closed = false
    private var busySince: TimeInterval?
    private var until: TimeInterval = 0

    init(rule: Rule = Rule()) { self.rule = rule }

    /// 人が「受け取る」を押したとき
    mutating func open() { self = LinkGate(rule: rule) }

    /// 相手からの申し込み。t は秒（どこから数えてもよいが、戻らない時計を使う）
    mutating func ask(at t: TimeInterval) -> Answer {
        if closed { return .closed }
        if let b = busySince, t - b >= rule.wait { fail(at: t) }
        if closed { return .closed }
        if t < until { return .wait }
        if busySince != nil { return .busy }
        asks += 1
        if asks > rule.ask { closed = true; return .closed }
        busySince = t
        return .show
    }

    mutating func fail(at t: TimeInterval) {
        busySince = nil
        fails += 1
        if fails >= rule.hard { closed = true } else if fails % rule.soft == 0 { until = t + rule.pause }
    }

    /// 相手が決まった。ほかの申し込みはもう受けない
    mutating func ok() {
        busySince = nil
        closed = true
    }
}
