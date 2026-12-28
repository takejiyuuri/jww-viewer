import Foundation

/// 機種の番号を、人に分かる名前に（試験に使う 3 台と、その近くの機種）
enum LinkModels {
    static let names: [String: String] = [
        "iPhone11,2": "iPhone XS", "iPhone11,4": "iPhone XS Max", "iPhone11,6": "iPhone XS Max", "iPhone11,8": "iPhone XR",
        "iPhone15,4": "iPhone 15", "iPhone15,5": "iPhone 15 Plus", "iPhone16,1": "iPhone 15 Pro", "iPhone16,2": "iPhone 15 Pro Max",
        "iPad11,1": "iPad mini（第5世代）", "iPad11,2": "iPad mini（第5世代）",
        "iPad14,1": "iPad mini（第6世代）", "iPad14,2": "iPad mini（第6世代）",
        "iPad16,1": "iPad mini（A17 Pro）", "iPad16,2": "iPad mini（A17 Pro）",
    ]

    static func name(_ model: String) -> String { names[model] ?? (model.isEmpty ? "端末" : model) }

    /// 最初の起動で「許可しない」を押してもらう端末（iPhone XS Max）
    static func denyFirst(_ model: String) -> Bool { model == "iPhone11,6" || model == "iPhone11,4" }
}

/// 人が操作する試験
enum LinkManual: String, CaseIterable, Codable {
    case digitsSame, digitsDiff, screenOff, otherApp, killSender, killReceiver, walkAway, wifiToggle

    var title: String {
        switch self {
        case .digitsSame: return "数字が同じとき"
        case .digitsDiff: return "数字がちがうとき"
        case .screenOff: return "画面を消す"
        case .otherApp: return "ほかのアプリに切り替える"
        case .killSender: return "送る側のアプリを終了する"
        case .killReceiver: return "受け取る側のアプリを終了する"
        case .walkAway: return "離れて、戻る"
        case .wifiToggle: return "Wi-Fi を切って、入れる"
        }
    }

    /// 送信を長引かせて、その間に人が操作する試験か
    var slow: Bool { self != .digitsSame && self != .digitsDiff }

    /// 始めたあと、この端末（送る側）の画面に出す案内
    var guide: String {
        switch self {
        case .digitsSame: return "2 台に同じ 6 桁が出ます。見比べて、両方で「同じ」を押してください。"
        case .digitsDiff: return "相手の端末には、わざと違う 6 桁が出ます。見比べて、どちらかで「ちがう」を押してください。"
        case .screenOff: return "いま、この端末の横のボタンを押して画面を消してください。10 秒数えたら、画面をつけてこのアプリに戻ってください。"
        case .otherApp: return "いま、ホーム画面に戻って、ほかのアプリ（時計など）を開いてください。10 秒数えたら、このアプリに戻ってください。"
        case .killSender: return "いま、この端末でこのアプリを終了してください（画面の下から上へなぞって、このアプリを上へはじく）。そのあと、もう一度このアプリを開いてください。"
        case .killReceiver: return "いま、相手の端末でこのアプリを終了してください（画面の下から上へなぞって、このアプリを上へはじく）。そのあと、相手の端末でもう一度このアプリを開いてください。"
        case .walkAway: return "いま、この端末を持って、相手の端末から離れてください（別の階や外まで）。この画面に「切れました」と出たら、戻ってきてください。"
        case .wifiToggle: return "いま、この端末の「設定」→「Wi-Fi」で Wi-Fi を切ってください。10 秒数えたら Wi-Fi を入れて、このアプリに戻ってください。"
        }
    }
}

enum LinkTexts {
    static func route(_ r: LinkRoute) -> String {
        switch r {
        case .standard: return "おまかせ"
        case .noCell: return "携帯回線を使わない"
        case .direct: return "直接の道だけ"
        case .router: return "ルーター経由だけ"
        }
    }

    static func step(_ s: LinkStep) -> String {
        switch s.kind {
        case .connect: return "つなぐ（\(route(s.route))）"
        case .send: return "\(s.mb)MB を送る（\(route(s.route))）"
        case .cut: return "\(s.mb)MB を \(s.percent)% で切って、続きから（\(route(s.route))）"
        case .refuse:
            switch s.variant {
            case "record": return "記録だけ変えた続きを断る"
            case "drawing": return "図面だけ変えた続きを断る"
            case "stale": return "知らない転送の続きを断る"
            default: return "別の相手からの続きを断る"
            }
        case .wrongKey: return "違う鍵ではつながらない"
        case .mismatch: return "数字が合わないときは送らない"
        case .gate: return "当てずっぽうを 10 回で止める"
        case .space: return "空きが足りないときは始める前に断る"
        }
    }

    static func thermal() -> String {
        #if canImport(Darwin)
        switch ProcessInfo.processInfo.thermalState {
        case .nominal: return "ふつう"
        case .fair: return "少し熱い"
        case .serious: return "熱い"
        case .critical: return "とても熱い"
        @unknown default: return "不明"
        }
        #else
        return "不明"
        #endif
    }

    private static func median(_ xs: [Double]) -> Double? {
        guard !xs.isEmpty else { return nil }
        let s = xs.sorted()
        return s.count % 2 == 1 ? s[s.count / 2] : (s[s.count / 2 - 1] + s[s.count / 2]) / 2
    }

    /// 人が読める結果のまとめ（端末の名前や住所は入らない。機種・OS・道の種類・時間だけ）
    static func summary(_ j: LinkJournal) -> String {
        func dev(_ id: String) -> String { j.devices[id].map { "\(LinkModels.name($0.model))（\($0.os)）" } ?? id }
        var out: [String] = ["ミテハカール通信テスト 結果のまとめ", ""]
        out.append("■ 端末")
        for d in j.devices.values.sorted(by: { $0.id < $1.id }) { out.append("・\(LinkModels.name(d.model))　機種番号 \(d.model)　OS \(d.os)") }
        out.append("")
        out.append("■ 自動の試験")
        for b in LinkPlan.order(ids: Array(j.devices.keys)) {
            let p = j.progress(b)
            guard p.done > 0 else {
                out.append("【\(b.cond.title)】\(dev(b.from)) → \(dev(b.to))：まだ")
                continue
            }
            out.append("【\(b.cond.title)】\(dev(b.from)) → \(dev(b.to))：\(p.done)／\(p.all) 済み・うまくいかなかった \(p.failed)")
            for s in LinkPlan.steps(b.cond) {
                let recs = (1...s.count).compactMap { j.current(b, LinkPlan.recordID(b, s, $0)) }
                guard !recs.isEmpty else { continue }
                let good = recs.filter { $0.ok }
                var line = "　\(step(s))：\(good.count)／\(recs.count)"
                func med(_ k: String, _ unit: String, _ label: String) {
                    if let m = median(good.compactMap { $0.v[k].flatMap(Double.init) }) { line += "　\(label) \(m < 10 ? String(format: "%.1f", m) : String(Int(m)))\(unit)" }
                }
                switch s.kind {
                case .connect:
                    med("つながるまで ms", "ms", "つながるまで")
                    med("確かめまで ms", "ms", "確かめ")
                    med("暗号の窓口まで ms", "ms", "暗号の窓口")
                case .send:
                    med("速さ MB/秒", "MB/秒", "速さ")
                    med("メモリの増え MB", "MB", "送る側のメモリ")
                    med("受・メモリの増え MB", "MB", "受け取る側のメモリ")
                case .cut:
                    med("2 回目に送った区切り", "", "続きで送った区切り")
                    med("全部の区切り", "", "全部")
                default:
                    break
                }
                let ways = Set(good.compactMap { $0.v["道の確かめ"] })
                if !ways.isEmpty { line += "　［\(ways.sorted().joined(separator: "／"))］" }
                let tls = Set(good.compactMap { r in r.v["暗号の版"].map { "\($0)/\(r.v["暗号の方式"] ?? "")" } })
                if !tls.isEmpty, s.kind == .connect { line += "　暗号 \(tls.sorted().joined(separator: ","))" }
                if s.kind == .send, let a = recs.compactMap({ $0.v["電池 %"].flatMap(Int.init) }).max(), let z = recs.compactMap({ $0.v["電池 %"].flatMap(Int.init) }).min(), a >= 0 { line += "　電池 \(a)→\(z)%" }
                let heat = Set(recs.compactMap { $0.v["熱"] }).subtracting(["ふつう"])
                if !heat.isEmpty { line += "　熱：\(heat.sorted().joined(separator: "・"))" }
                out.append(line)
                for r in recs where !r.ok {
                    out.append("　　× \(r.v["理由"] ?? r.v["省略"] ?? r.v["道の確かめ"] ?? r.v.sorted { $0.key < $1.key }.map { "\($0.key)=\($0.value)" }.joined(separator: "、"))")
                }
            }
        }
        out.append("")
        out.append("■ 人が操作する試験")
        let manual = j.records.values.filter { $0.id.hasPrefix("manual|") }.sorted { $0.id < $1.id }
        if manual.isEmpty { out.append("まだ") }
        for r in manual {
            let p = r.id.split(separator: "|").map(String.init)
            let ends = p.count > 2 ? p[2].split(separator: ">").map(String.init) : []
            let t = p.count > 1 ? (LinkManual(rawValue: p[1])?.title ?? p[1]) : r.id
            out.append("・\(t)　\(ends.first.map(dev) ?? "") → \(ends.last.map(dev) ?? "")：\(r.ok ? "○" : "×")　" + r.v.sorted { $0.key < $1.key }.map { "\($0.key) \($0.value)" }.joined(separator: "・"))
        }
        out.append("")
        out.append("■ 近くの端末を探す許可")
        let perm = j.records.values.filter { $0.id.hasPrefix("permission|") }.sorted { $0.id < $1.id }
        if perm.isEmpty { out.append("まだ") }
        for r in perm {
            let p = r.id.split(separator: "|").map(String.init)
            out.append("・\(p.count > 1 ? dev(p[1]) : "")：\(r.v["ようす"] ?? "")")
        }
        return out.joined(separator: "\n")
    }
}
