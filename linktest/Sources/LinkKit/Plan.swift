import Foundation

/// 試験に出る端末。id はアプリを入れたときに 1 回だけ作る乱数（端末の番号や名前は使わない）
struct LinkDevice: Codable, Equatable {
    var id: String
    var model: String
    var os: String
}

/// 端末が自分で見た通信のようす。infra は Wi-Fi のルーターにつながっている、cell は携帯回線が使える
struct LinkEnv: Codable, Equatable {
    var infra: Bool
    var cell: Bool
}

/// 2 台の組の、通信の条件。mixed は 2 台の Wi-Fi の状態がそろっていない（試験を始めない）
enum LinkCond: String, Codable, CaseIterable {
    case infra, cell, none, mixed

    init(_ a: LinkEnv, _ b: LinkEnv) {
        if a.infra && b.infra { self = .infra }
        else if a.infra || b.infra { self = .mixed }
        else { self = a.cell || b.cell ? .cell : LinkCond.none }
    }

    var title: String {
        switch self {
        case .infra: return "家の Wi-Fi あり"
        case .cell: return "ルーターなし・携帯回線あり"
        case .none: return "ルーターなし・携帯回線なし"
        case .mixed: return "Wi-Fi の状態がそろっていない"
        }
    }
}

/// つなぎ方。standard は何も指定しない、noCell は携帯回線を使わない、direct は直接の道だけ、router はルーター経由だけ
enum LinkRoute: String, Codable, CaseIterable {
    case standard, noCell, direct, router
}

/// 試験 1 種類。count 回くり返す
struct LinkStep: Codable, Equatable {
    enum Kind: String, Codable {
        case connect    // つないで、確かめて、暗号の窓口が開くまで
        case send       // mb メガバイトを送る
        case cut        // 途中（percent %）で切って、続きから送る
        case refuse     // 続きを頼む相手が違う・中身が違うときに断られるか（variant で種類）
        case wrongKey   // 違う鍵では暗号の窓口が開かないか
        case mismatch   // 数字が合わないとき、1 バイトも送られないか
        case gate       // 当てずっぽうの申し込みが、決めた回数で止まるか
        case space      // 空きが足りないとき、始まる前に断るか
    }

    var kind: Kind
    var route: LinkRoute = .standard
    var count = 1
    var mb = 0
    var percent = 0
    var variant = ""

    var name: String { [kind.rawValue, route.rawValue, mb > 0 ? "\(mb)MB" : "", percent > 0 ? "\(percent)%" : "", variant].filter { !$0.isEmpty }.joined(separator: "-") }
}

/// 送る側 from・受け取る側 to・条件 cond の、ひとまとまりの試験
struct LinkBlock: Codable, Equatable, Hashable {
    var cond: LinkCond
    var from: String
    var to: String

    var key: String { "\(cond.rawValue)|\(from)>\(to)" }
}

enum LinkPlan {
    static let refuseVariants = ["peer", "record", "drawing", "stale"]

    /// 条件ごとの試験の並び。どの端末でも同じ並びになる
    static func steps(_ cond: LinkCond) -> [LinkStep] {
        switch cond {
        case .infra:
            return [
                LinkStep(kind: .connect, route: .router, count: 10),
                LinkStep(kind: .connect, route: .direct, count: 10),
                LinkStep(kind: .connect, route: .standard, count: 5),
                LinkStep(kind: .send, route: .direct, count: 3, mb: 100),
                LinkStep(kind: .send, route: .router, count: 1, mb: 100),
                LinkStep(kind: .send, route: .standard, count: 1, mb: 100),
                LinkStep(kind: .cut, route: .direct, mb: 100, percent: 10),
                LinkStep(kind: .cut, route: .direct, mb: 100, percent: 50),
                LinkStep(kind: .cut, route: .direct, mb: 100, percent: 95),
            ] + refuseVariants.map { LinkStep(kind: .refuse, variant: $0) } + [
                LinkStep(kind: .wrongKey),
                LinkStep(kind: .mismatch),
                LinkStep(kind: .gate),
                LinkStep(kind: .space),
                LinkStep(kind: .send, route: .direct, count: 1, mb: 190),
            ]
        case .cell:
            // ルーターが無く携帯回線が生きているとき、iPhone と iPad がつながらない報告がある。つなぎ方を 3 通りとも 10 回ずつ試す
            return [
                LinkStep(kind: .connect, route: .standard, count: 10),
                LinkStep(kind: .connect, route: .noCell, count: 10),
                LinkStep(kind: .connect, route: .direct, count: 10),
                LinkStep(kind: .send, route: .standard, count: 2, mb: 100),
                LinkStep(kind: .send, route: .direct, count: 1, mb: 100),
                LinkStep(kind: .cut, route: .standard, mb: 100, percent: 50),
            ]
        case .none:
            return [
                LinkStep(kind: .connect, route: .standard, count: 10),
                LinkStep(kind: .connect, route: .direct, count: 10),
                LinkStep(kind: .send, route: .standard, count: 2, mb: 100),
                LinkStep(kind: .cut, route: .standard, mb: 100, percent: 50),
            ]
        case .mixed:
            return []
        }
    }

    /// 記録の名前。同じ試験の n 回目は、どの端末でも同じ名前になる
    static func recordID(_ b: LinkBlock, _ s: LinkStep, _ n: Int) -> String { "\(b.key)|\(s.name)|\(n)" }

    /// 続けて失敗したら、残りの回は試さずに「省略」と記録する回数
    static let giveUpAfter = 3

    /// 全部の組・両方向の並び（始める順）
    static func order(ids: [String]) -> [LinkBlock] {
        let s = ids.sorted()
        var out: [LinkBlock] = []
        for cond in [LinkCond.infra, .cell, .none] {
            for i in s.indices { for j in s.indices where j > i {
                out.append(LinkBlock(cond: cond, from: s[i], to: s[j]))
                out.append(LinkBlock(cond: cond, from: s[j], to: s[i]))
            } }
        }
        return out.sorted { $0.rank < $1.rank }
    }
}

extension LinkBlock {
    /// 始める順を決める値。まとまりだけから決まるので、見えている端末の数が端末ごとに違っても、同じ順になる
    var rank: String {
        let c = [LinkCond.infra, .cell, .none, .mixed].firstIndex(of: cond)!
        return "\(c)|\(min(from, to))|\(max(from, to))|\(from < to ? 0 : 1)"
    }
}

/// 試験 1 回の結果。v には測った値を文字で入れる（時間・速さ・通った道・メモリ・熱など）
struct LinkRecord: Codable, Equatable {
    var id: String
    var ok: Bool
    var at: Date
    var v: [String: String]
}

/// 結果の帳面。1 回終わるたびにファイルへ書き、アプリを閉じても続きから進められる。ほかの端末の帳面と足し合わせられる
struct LinkJournal: Codable, Equatable {
    var devices: [String: LinkDevice] = [:]
    var records: [String: LinkRecord] = [:]
    /// 「やり直す」を押した時刻（まとまりごと）。これより前の記録は、終わった数に入れない
    var redo: [String: Date] = [:]

    /// 足し合わせ。同じ名前の記録は新しいほうを残す。順番を変えても、何度やっても同じ結果になる
    mutating func merge(_ other: LinkJournal) {
        for (k, d) in other.devices { devices[k] = d }
        for (k, t) in other.redo { redo[k] = max(redo[k] ?? t, t) }
        for (k, r) in other.records {
            if let mine = records[k], (mine.at, tie(mine)) >= (r.at, tie(r)) { continue }
            records[k] = r
        }
    }

    private func tie(_ r: LinkRecord) -> String { (r.ok ? "1" : "0") + r.v.sorted { $0.key < $1.key }.map { "\($0.key)=\($0.value)" }.joined(separator: ";") }

    /// 帳面の中身が同じなら同じ値（端末どうしで「足し合わせが要るか」を見るため）
    var revision: String {
        let lines = records.values.sorted { $0.id < $1.id }.map { "\($0.id)|\($0.ok)|\($0.at.timeIntervalSince1970)|\(tie($0))" }
            + devices.values.sorted { $0.id < $1.id }.map { "\($0.id)|\($0.model)|\($0.os)" }
            + redo.sorted { $0.key < $1.key }.map { "\($0.key)|\($0.value.timeIntervalSince1970)" }
        return Data(sha(utf8(lines.joined(separator: "\n"))).prefix(6)).hex
    }

    /// その回の記録（「やり直す」より前のものは無いものとして扱う）
    func current(_ b: LinkBlock, _ id: String) -> LinkRecord? {
        guard let r = records[id] else { return nil }
        if let t = redo[b.key], r.at <= t { return nil }
        return r
    }

    /// そのまとまりの試験が、全部の回について記録ずみか
    func finished(_ b: LinkBlock) -> Bool {
        LinkPlan.steps(b.cond).allSatisfy { s in (1...s.count).allSatisfy { current(b, LinkPlan.recordID(b, s, $0)) != nil } }
    }

    func progress(_ b: LinkBlock) -> (done: Int, failed: Int, all: Int) {
        var done = 0, failed = 0, all = 0
        for s in LinkPlan.steps(b.cond) {
            for n in 1...s.count {
                all += 1
                if let r = current(b, LinkPlan.recordID(b, s, n)) { done += 1; if !r.ok { failed += 1 } }
            }
        }
        return (done, failed, all)
    }

    static func load(_ url: URL) -> LinkJournal {
        (try? JSONDecoder().decode(LinkJournal.self, from: Data(contentsOf: url))) ?? LinkJournal()
    }

    func save(_ url: URL) throws { try JSONEncoder().encode(self).write(to: url, options: .atomic) }
}

/// 近くの端末が知らせている状態
struct LinkAd: Equatable {
    var id: String
    var env: LinkEnv
    var busy: Bool
    /// その端末が次に始めたいまとまりの順番の値（無ければ nil）
    var next: String?
    var revision: String
    var model = ""
    var os = ""
    /// アプリを開くたびに変わる値（相手が開き直されたことを見分ける）
    var boot = ""

    var txt: [String: String] {
        ["boot": boot, "model": model, "os": os, "id": id, "infra": env.infra ? "1" : "0", "cell": env.cell ? "1" : "0", "busy": busy ? "1" : "0", "next": next ?? "", "rev": revision]
    }

    init(id: String, env: LinkEnv, busy: Bool, next: String?, revision: String, model: String = "", os: String = "", boot: String = "") {
        self.id = id; self.env = env; self.busy = busy; self.next = next; self.revision = revision; self.model = model; self.os = os; self.boot = boot
    }

    init?(txt: [String: String]) {
        guard let id = txt["id"], !id.isEmpty else { return nil }
        self.init(id: id, env: LinkEnv(infra: txt["infra"] == "1", cell: txt["cell"] == "1"), busy: txt["busy"] == "1", next: txt["next"].flatMap { $0.isEmpty ? nil : $0 }, revision: txt["rev"] ?? "", model: txt["model"] ?? "", os: txt["os"] ?? "", boot: txt["boot"] ?? "")
    }
}

/// だれが次の試験を始めるかの決まり。試験は 1 度に 1 組だけ（ほかの通信で速さが変わらないように）
enum LinkTurn {
    /// 自分が送る側で、相手が見えていて、条件が合っていて、まだ終わっていない最初のまとまり
    static func candidate(me: String, env: LinkEnv, peers: [LinkAd], journal: LinkJournal) -> LinkBlock? {
        LinkPlan.order(ids: peers.map { $0.id } + [me]).first { b in
            guard b.from == me, let p = peers.first(where: { $0.id == b.to }) else { return false }
            return LinkCond(env, p.env) == b.cond && !journal.finished(b)
        }
    }

    /// いま自分が始めてよいか。だれかが試験中なら待つ。始めたい端末が複数なら、順番の早いほうが先
    static func mayStart(_ mine: LinkBlock, peers: [LinkAd]) -> Bool {
        peers.allSatisfy { !$0.busy && ($0.next.map { $0 > mine.rank } ?? true) }
    }
}
