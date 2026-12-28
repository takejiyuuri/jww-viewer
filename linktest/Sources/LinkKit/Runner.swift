#if canImport(Network)
import Foundation
import Network

/// 試験の進行のやりとり（製品には無い。確認用アプリどうしが、順番と結果をそろえるために使う）
struct LinkCtl: Codable {
    /// sync＝帳面を足し合わせる、begin／end＝ひとまとまりの試験の始めと終わり、set＝次の 1 回だけの指定、manual＝人が操作する試験の知らせ
    var op: String
    var from: String
    var journal: LinkJournal?
    var block: String?
    var arg: [String: String]?
    var ok: Bool?
}

/// 3 台がそれぞれ動かす進行役。順番を決め、試験を流し、1 回ごとに帳面へ書く。アプリを閉じても続きから進む
actor LinkRunner {
    struct Config {
        var device: LinkDevice
        /// 帳面・受け取ったもの・送る中身を置くフォルダ
        var base: URL
        /// 近くの端末に名前を出す（自動検査では出さない）
        var advertise = true
        /// 自動の試験を、始めから進めるか
        var auto = true
        /// 送る量の倍率（自動検査では小さくする）
        var scale = 1.0
        var chunk: UInt32 = 256 << 10
        var tick: TimeInterval = 1
        var timeout: TimeInterval = 20
        /// 人が操作する試験で、区切り 1 つごとに待つ秒数
        var pace: TimeInterval = 0.3
        /// 連続試行の試験で使う「休み」の秒数
        var gatePause: TimeInterval = 1
        /// 相手が見えなくなったとき、あきらめるまでの秒数
        var patience: TimeInterval = 30
        /// 受け取る側が、何も起きないまま「試験中」でいられる秒数
        var staleBusy: TimeInterval = 120
        /// 人が操作する試験をあきらめるまでの秒数
        var manualLimit: TimeInterval = 600
        /// 1 回ごとの記録に足す、この端末のようす（電池など。アプリが渡す）
        var probe: () -> [String: String] = { [:] }
    }

    struct Peer {
        var ad: LinkAd
        var pair: NWEndpoint
        var direct: NWInterface?
        /// 暗号つきの窓口の場所（nil なら名前で探す）
        var data: ((String, UInt16) -> NWEndpoint)?
    }

    /// 画面に出すための写し
    struct Snapshot {
        struct PeerLine: Identifiable { var id: String; var model: String; var os: String; var busy: Bool; var env: LinkEnv; var direct: Bool }
        struct BlockLine: Identifiable { var id: String; var cond: LinkCond; var from: String; var to: String; var done: Int; var failed: Int; var all: Int }
        struct ManualLine: Identifiable { var id: String; var test: LinkManual; var peer: String; var ok: Bool? }
        var device = LinkDevice(id: "", model: "", os: "")
        var env = LinkEnv(infra: false, cell: false)
        var denied = false
        var auto = true
        var peers: [PeerLine] = []
        var blocks: [BlockLine] = []
        var manual: [ManualLine] = []
        /// いましていること
        var status = ""
        var detail = ""
        /// 人に見せている 6 桁（答えを待っている）
        var digits: String?
        /// 人が操作する試験の案内
        var guide: String?
        var running: String?
        /// 自分が送る側として進めているまとまり
        var sending: String?
        var log: [String] = []
    }

    /// 人が操作する試験の途中のようす。ファイルに置くので、アプリを終了しても続けられる
    struct Pending: Codable {
        var test: LinkManual
        var peer: String
        var started: Date
        var told = false
        var tid: String?
        var key: String?
        var relaunches = 0
        var interruptions = 0
        var background = 0
        var notes: [String] = []
    }

    let config: Config
    private var journal = LinkJournal()
    private var env = LinkEnv(infra: false, cell: false)
    private var peers: [String: Peer] = [:]
    private var receiver: LinkReceiver!
    private var host: LinkHost!
    private var loopTask: Task<Void, Never>?
    private var auto: Bool
    private var envKnown = false
    private var denied = false
    private var deniedOnce = false

    // 試験中のしるし。block は自分が送る側のまとまり、guest は相手が始めたまとまり
    private var block: LinkBlock?
    /// 相手が「始めてよい」と答えたあとだけ true（自分が送る側として、本当に試験を進めている）
    private var accepted = false
    private var guest: String?
    private var guestFrom: String?
    private var guestManual: LinkManual?
    /// アプリを開くたびに変わる値。相手が開き直されたことを見分ける
    private let boot = randomBytes(4).hex
    private var peerBoot: String?
    private var touched = Date()
    private var backoff = Date.distantPast
    private var synced: [String: Date] = [:]

    // 次の 1 回だけの指定（受け取る側）
    private var forcedVerdict: Bool?
    private let fakeFree = LinkBoxed<UInt64?>(nil)

    private var pending: Pending?
    private var askWaiter: CheckedContinuation<Bool, Never>?
    private var askToken: UUID?
    private var askDigits: String?
    private var status = "準備しています"
    private var detail = ""
    private var log: [String] = []
    private var items: [String: [LinkItem]] = [:]

    private var onUpdate: (Snapshot) -> Void = { _ in }
    private var onAd: (LinkAd) -> Void = { _ in }

    init(config: Config) {
        self.config = config
        auto = config.auto
    }

    var id: String { config.device.id }
    private var journalURL: URL { config.base.appendingPathComponent("journal.json") }
    private var pendingURL: URL { config.base.appendingPathComponent("pending.json") }
    private var payloadDir: URL { config.base.appendingPathComponent("payload", isDirectory: true) }

    // MARK: 始める・止める

    func setHandlers(onUpdate: @escaping (Snapshot) -> Void, onAd: @escaping (LinkAd) -> Void = { _ in }) {
        self.onUpdate = onUpdate
        self.onAd = onAd
    }

    func start() async throws {
        let fm = FileManager.default
        try fm.createDirectory(at: payloadDir, withIntermediateDirectories: true)
        journal = LinkJournal.load(journalURL)
        journal.devices[id] = config.device
        save()
        if let p = try? JSONDecoder().decode(Pending.self, from: Data(contentsOf: pendingURL)) {
            pending = p
            pending?.relaunches += 1
            pending?.notes.append("アプリを開き直した")
            savePending()
        }
        receiver = try LinkReceiver(base: config.base.appendingPathComponent("recv", isDirectory: true))
        receiver.purge()
        try await startHost()
        loopTask = Task { await self.loop() }
        note("始めました（\(config.device.model)・\(config.device.os)）")
    }

    private func startHost() async throws {
        var o = LinkHost.Options()
        o.advertise = config.advertise ? id : nil
        o.txt = ad().txt
        o.reopen = true
        o.timeout = config.timeout
        o.confirm = { [weak self] d in await self?.hostConfirm(d) ?? false }
        o.onCtl = { [weak self] d in await self?.ctl(d) ?? Data() }
        let free = fakeFree, base = config.base
        o.freeSpace = { free.value ?? LinkRunner.realFree(base) }
        o.onEvent = { [weak self] name, v in Task { await self?.hostEvent(name, v) } }
        let h = LinkHost(receiver: receiver, options: o)
        try await h.start()
        host = h
    }

    func stop() {
        loopTask?.cancel()
        loopTask = nil
        host?.stop()
        askWaiter?.resume(returning: false)
        askWaiter = nil
    }

    /// アプリが前面に戻ったとき：窓口を開き直す（「ローカルネットワーク」の許可を入れ直したあとにも効く）
    func restartHost() async {
        guard block == nil, guest == nil, !(host?.isBusy ?? false) else { return }
        host?.stop()
        try? await startHost()
    }

    var port: UInt16 { host?.port ?? 0 }

    static func realFree(_ base: URL) -> UInt64 {
        #if os(iOS)
        if let n = try? base.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]).volumeAvailableCapacityForImportantUsage { return UInt64(max(0, n)) }
        #endif
        if let n = try? base.resourceValues(forKeys: [.volumeAvailableCapacityKey]).volumeAvailableCapacity { return UInt64(max(0, n)) }
        return .max
    }

    // MARK: まわりのようす（アプリや検査から知らせる）

    func setEnv(_ e: LinkEnv) {
        guard e != env || !envKnown else { return }
        envKnown = true
        env = e
        note("通信のようす：Wi-Fi のルーター \(e.infra ? "あり" : "なし")・携帯回線 \(e.cell ? "あり" : "なし")")
        refresh()
    }

    func setPeers(_ list: [Peer]) {
        var next: [String: Peer] = [:]
        for p in list where p.ad.id != id {
            // 同じ端末が 2 つの道で見えているときは、直接の道が分かるほうを残す
            if let old = next[p.ad.id], old.direct != nil, p.direct == nil { continue }
            next[p.ad.id] = p
            if !p.ad.model.isEmpty { journal.devices[p.ad.id] = LinkDevice(id: p.ad.id, model: p.ad.model, os: p.ad.os) }
        }
        let was = Set(peers.keys), now = Set(next.keys)
        peers = next
        if was != now {
            note("近くの端末：\(now.count) 台")
            if !now.isEmpty { permission("granted", "近くの端末が見えた") }
            if deniedOnce, !now.isEmpty { permission("regranted", "許可を入れ直したあと、近くの端末が見えた") }
        }
        refresh()
    }

    func setDenied(_ d: Bool) {
        guard d != denied else { return }
        denied = d
        if d {
            deniedOnce = true
            permission("denied", "許可しなかったとき：近くの端末は見えない。アプリは止まらず、設定の案内を出した")
            note("「ローカルネットワーク」が許可されていません")
        }
        publish()
    }

    private func permission(_ name: String, _ what: String) {
        let key = "permission|\(id)|\(name)"
        guard journal.records[key] == nil else { return }
        journal.records[key] = LinkRecord(id: key, ok: true, at: Date(), v: ["ようす": what])
        save()
    }

    func setAuto(_ on: Bool) {
        auto = on
        refresh()
    }

    /// アプリが裏に回った・前に戻った
    func setPhase(_ name: String) {
        guard pending != nil else { return }
        if name == "裏" { pending?.background += 1 }
        pending?.notes.append("画面：\(name)")
        savePending()
    }

    // MARK: 進行

    private func loop() async {
        while !Task.isCancelled {
            await step()
            try? await Task.sleep(nanoseconds: UInt64(config.tick * 1_000_000_000))
        }
    }

    private var visible: [LinkAd] { peers.values.map { $0.ad } }

    private func step() async {
        if guest != nil, Date().timeIntervalSince(touched) > config.staleBusy {
            note("相手からの知らせが止まったので、試験中のしるしを外しました")
            endGuest()
        }
        if denied { set("近くの端末を探すことが許可されていません", ""); return }
        guard envKnown else { set("通信のようすを調べています", ""); return }
        if pending != nil { await manualStep(); return }
        if guest != nil { return }
        if Date() < backoff { return }
        if let p = syncTarget() { await sync(p); return }
        guard auto else { set("自動の試験は止めてあります", ""); return }
        guard let b = LinkTurn.candidate(me: id, env: env, peers: visible, journal: journal) else {
            set(peers.isEmpty ? "近くの端末を探しています" : "この端末から始める試験は、いまの条件ではありません", waiting())
            return
        }
        guard LinkTurn.mayStart(b, peers: visible) else {
            set("ほかの端末の試験が終わるのを待っています", "")
            return
        }
        await run(b)
    }

    /// まだ終わっていない条件を、人に分かる言葉で
    private func waiting() -> String {
        let all = LinkPlan.order(ids: Array(journal.devices.keys))
        let left = Set(all.filter { !journal.finished($0) }.map { $0.cond })
        if left.isEmpty { return all.isEmpty ? "" : "自動の試験は全部終わりました" }
        return "残り：" + [LinkCond.infra, .cell, .none].filter { left.contains($0) }.map { $0.title }.joined(separator: "／")
    }

    private func ad() -> LinkAd {
        let next = (auto && envKnown && pending == nil && !denied) ? LinkTurn.candidate(me: id, env: env, peers: visible, journal: journal)?.rank : nil
        return LinkAd(id: id, env: env, busy: block != nil || guest != nil || pending != nil, next: next, revision: journal.revision, model: config.device.model, os: config.device.os, boot: boot)
    }

    private var lastAd: LinkAd?

    /// 近くの端末への知らせと、画面を新しくする
    private func refresh() {
        let a = ad()
        if a != lastAd {
            lastAd = a
            host?.setTXT(a.txt)
            onAd(a)
        }
        publish()
    }

    private func set(_ s: String, _ d: String) {
        guard s != status || d != detail else { refresh(); return }
        status = s
        detail = d
        refresh()
    }

    private func note(_ s: String) {
        let f = DateFormatter()
        f.dateFormat = "HH:mm:ss"
        log.append("\(f.string(from: Date())) \(s)")
        if log.count > 200 { log.removeFirst(log.count - 200) }
        publish()
    }

    private func save() { try? journal.save(journalURL) }

    private func savePending() {
        if let p = pending, let d = try? JSONEncoder().encode(p) { try? d.write(to: pendingURL, options: .atomic) } else { try? FileManager.default.removeItem(at: pendingURL) }
    }

    private func name(_ pid: String) -> String {
        let d = pid == id ? config.device : journal.devices[pid]
        return d.map { LinkModels.name($0.model) } ?? "端末 \(pid.prefix(4))"
    }

    private func publish() {
        var s = Snapshot()
        s.device = config.device
        s.env = env
        s.denied = denied
        s.auto = auto
        s.peers = peers.values.sorted { $0.ad.id < $1.ad.id }.map { Snapshot.PeerLine(id: $0.ad.id, model: $0.ad.model, os: $0.ad.os, busy: $0.ad.busy, env: $0.ad.env, direct: $0.direct != nil) }
        s.blocks = LinkPlan.order(ids: Array(journal.devices.keys)).map { b in
            let p = journal.progress(b)
            return Snapshot.BlockLine(id: b.key, cond: b.cond, from: b.from, to: b.to, done: p.done, failed: p.failed, all: p.all)
        }
        for t in LinkManual.allCases {
            for pid in journal.devices.keys.sorted() where pid != id {
                s.manual.append(Snapshot.ManualLine(id: "\(t.rawValue)|\(pid)", test: t, peer: pid, ok: journal.records[manualID(t, id, pid)]?.ok))
            }
        }
        s.status = status
        s.detail = detail
        s.digits = askDigits
        s.guide = pending.map { $0.test.guide }
        s.running = block?.key ?? guest ?? pending.map { "manual|\($0.test.rawValue)" }
        s.sending = accepted ? block?.key : nil
        s.log = log
        onUpdate(s)
    }

    // MARK: 帳面の足し合わせ

    private func syncTarget() -> Peer? {
        let mine = journal.revision
        return peers.values.sorted { $0.ad.id < $1.ad.id }.first { p in
            !p.ad.busy && p.ad.revision != mine && id < p.ad.id && Date().timeIntervalSince(synced[p.ad.id] ?? .distantPast) > 15
        }
    }

    private func sync(_ p: Peer) async {
        synced[p.ad.id] = Date()
        var c = LinkCtl(op: "sync", from: id)
        c.journal = journal
        if let r = try? await send(p, c), let j = r.journal {
            journal.merge(j)
            save()
            refresh()
        }
    }

    private func send(_ p: Peer, _ c: LinkCtl) async throws -> LinkCtl {
        let d = try await LinkClient.ctl(to: p.pair, try JSONEncoder().encode(c), timeout: config.timeout)
        return try JSONDecoder().decode(LinkCtl.self, from: d)
    }

    private func tell(_ pid: String, _ arg: [String: String]) async throws {
        guard let p = peers[pid] else { throw LinkError.io("相手が見えない") }
        var c = LinkCtl(op: "set", from: id)
        c.arg = arg
        guard try await send(p, c).ok == true else { throw LinkError.refused("相手が指定を受け付けない") }
    }

    /// 相手からの知らせ（受け取る側として）
    private func ctl(_ d: Data) async -> Data {
        guard let c = try? JSONDecoder().decode(LinkCtl.self, from: d) else { return Data() }
        var reply = LinkCtl(op: c.op, from: id)
        reply.ok = false
        reply.arg = ["boot": boot]
        touched = Date()
        switch c.op {
        case "ping":
            reply.ok = true
        case "sync":
            if let j = c.journal { journal.merge(j); save() }
            reply.journal = journal
            reply.ok = true
        case "begin":
            // 同じ相手がアプリを開き直して、もう一度始めてきたときも受ける
            if block == nil, guest == nil || guestFrom == c.from, pending == nil {
                guest = c.block ?? "?"
                guestFrom = c.from
                guestManual = nil
                reply.ok = true
                set("\(name(c.from)) からの試験を受けています", "何もしなくて大丈夫です")
                note("試験を受け始めた：\(name(c.from)) から")
            }
        case "manual":
            if block == nil, guest == nil || guestFrom == c.from, pending == nil, let t = c.arg?["test"].flatMap(LinkManual.init(rawValue:)) {
                guest = "manual|\(t.rawValue)"
                guestFrom = c.from
                guestManual = t
                reply.ok = true
                set("\(name(c.from)) と「\(t.title)」の試験をしています", t.slow ? "この端末は、このままにしておいてください" : "")
            }
        case "end":
            if let j = c.journal { journal.merge(j); save() }
            reply.journal = journal
            // 遅れて届いた前の試験の「終わり」で、いまの試験のしるしを外さない
            if guestFrom == c.from, c.block == nil || c.block == guest { endGuest() }
            reply.ok = true
        case "set":
            if guestFrom == c.from, let a = c.arg {
                if let v = a["verdict"] { forcedVerdict = v == "clear" ? nil : v == "same" }
                if let v = a["free"] { fakeFree.value = v == "clear" ? nil : UInt64(v) }
                if let v = a["gate"] {
                    if v == "test" {
                        var r = LinkGate.Rule()
                        r.pause = Double(a["pause"] ?? "") ?? 1
                        host.setReopen(false)
                        host.openGate(rule: r)
                    } else {
                        host.setReopen(true)
                        host.openGate(rule: LinkGate.Rule())
                    }
                }
                reply.ok = true
            }
        default:
            break
        }
        refresh()
        return (try? JSONEncoder().encode(reply)) ?? Data()
    }

    private func endGuest() {
        guest = nil
        guestFrom = nil
        guestManual = nil
        forcedVerdict = nil
        fakeFree.value = nil
        host?.setReopen(true)
        host?.openGate(rule: LinkGate.Rule())
        set("待っています", "")
    }

    private func hostEvent(_ name: String, _ v: [String: String]) {
        touched = Date()
        // 受け取ったものは、確かめ終わったらすぐ消す（試験用の中身なので残さない）
        if let d = v["置き場"] { try? FileManager.default.removeItem(at: receiver.doneDir.appendingPathComponent(d)) }
        if name == "進み", let got = v["受け取った"], let all = v["全部"], let g = Double(got), let a = Double(all), a > 0 {
            detail = "受け取り \(Int(g / a * 100))%"
            publish()
        }
    }

    /// 受け取る側として、6 桁が同じかを答える
    private func hostConfirm(_ digits: String) async -> Bool {
        if let v = forcedVerdict { return v }
        if guest != nil, guestManual == nil || guestManual!.slow { return true }
        // 「数字がちがうとき」の試験では、間に入られたときと同じ見え方にする（わざと違う数字を出す）
        let shown = guestManual == .digitsDiff ? String(format: "%06d", ((Int(digits) ?? 0) + 111_111) % 1_000_000) : digits
        return await ask(shown)
    }

    private func ask(_ digits: String) async -> Bool {
        askWaiter?.resume(returning: false)
        let token = UUID()
        askToken = token
        askDigits = digits
        publish()
        Task { [weak self] in
            try? await Task.sleep(nanoseconds: 30_000_000_000)
            await self?.answer(false, token: token)
        }
        return await withCheckedContinuation { askWaiter = $0 }
    }

    /// 人が「同じ」「ちがう」を押した
    func answer(_ same: Bool, token: UUID? = nil) {
        if let token, token != askToken { return }
        guard let w = askWaiter else { return }
        askWaiter = nil
        askToken = nil
        askDigits = nil
        publish()
        w.resume(returning: same)
    }

    // MARK: ひとまとまりの試験（送る側）

    private func run(_ b: LinkBlock) async {
        guard let peer = peers[b.to] else { return }
        block = b
        refresh()
        defer {
            block = nil
            accepted = false
            set("待っています", "")
        }
        var c = LinkCtl(op: "begin", from: id)
        c.block = b.key
        guard let r = try? await send(peer, c), r.ok == true else {
            // 相手も始めようとしていた。少し待ってやり直す（端末ごとに待つ長さを変える）
            backoff = Date().addingTimeInterval(1 + Double(id.unicodeScalars.reduce(0) { ($0 + Int($1.value)) % 7 }))
            return
        }
        peerBoot = r.arg?["boot"]
        accepted = true
        note("試験を始めた：\(b.cond.title)・\(name(b.to)) へ")
        var stopped = false
        outer: for s in LinkPlan.steps(b.cond) {
            var fails = 0
            for n in 1...s.count {
                let rid = LinkPlan.recordID(b, s, n)
                if let old = journal.current(b, rid) {
                    fails = old.ok ? 0 : fails + 1
                    continue
                }
                var rec: LinkRecord
                if fails >= LinkPlan.giveUpAfter {
                    rec = LinkRecord(id: rid, ok: false, at: Date(), v: ["省略": "続けて \(fails) 回失敗したので試していない"])
                } else {
                    guard pending == nil, await still(b) else { stopped = true; break outer }
                    let p = journal.progress(b)
                    set("\(name(b.to)) へ送る試験をしています（\(b.cond.title)）", "\(p.done + 1)／\(p.all)：\(LinkTexts.step(s))")
                    rec = await stepRecord(b, s, rid)
                    // 相手のアプリが閉じられた・離れたせいなら、失敗とは数えない。続きはあとで
                    if !rec.ok, !(await reachable(b.to)) { stopped = true; break outer }
                    fails = rec.ok ? 0 : fails + 1
                    if !rec.ok { note("うまくいかなかった：\(LinkTexts.step(s)) \(n) 回目（\(rec.v["理由"] ?? "")）") }
                }
                journal.records[rid] = rec
                save()
                publish()
            }
        }
        // 先に自分のしるしを外してから、相手に終わりを知らせる（相手がすぐ次を始めても受けられるように）
        block = nil
        accepted = false
        refresh()
        var e = LinkCtl(op: "end", from: id)
        e.block = b.key
        e.journal = journal
        if let p = peers[b.to], let r = try? await send(p, e), let j = r.journal {
            journal.merge(j)
            save()
        }
        note(stopped ? "試験を中断した（続きはあとで自動で進みます）" : "試験が終わった：\(b.cond.title)・\(name(b.to)) へ")
    }

    /// 相手のアプリが、この試験を始めたときのまま動いているか（閉じられた・開き直されたときは false）
    private func reachable(_ pid: String) async -> Bool {
        guard let p = peers[pid] else { return false }
        for _ in 0..<3 {
            if let r = try? await send(p, LinkCtl(op: "ping", from: id)) { return r.arg?["boot"] == peerBoot }
            try? await Task.sleep(nanoseconds: 500_000_000)
        }
        return false
    }

    /// 相手が見えていて、条件が変わっていないあいだ true。見えなくなったら少し待つ
    private func still(_ b: LinkBlock) async -> Bool {
        let until = Date().addingTimeInterval(config.patience)
        while Date() < until {
            if Task.isCancelled { return false }
            // 相手のアプリが開き直されていたら、いったんやめて、始めの知らせからやり直す
            if let p = peers[b.to], !p.ad.boot.isEmpty, p.ad.boot != peerBoot { return false }
            if let p = peers[b.to], LinkCond(env, p.ad.env) == b.cond { return true }
            if let p = peers[b.to], LinkCond(env, p.ad.env) != b.cond, LinkCond(env, p.ad.env) != .mixed { return false }
            set("\(name(b.to)) が見えなくなりました。待っています", "")
            try? await Task.sleep(nanoseconds: 500_000_000)
        }
        return false
    }

    private func client(_ peer: Peer, _ route: LinkRoute, _ m: (inout LinkClient.Options) -> Void = { _ in }) -> LinkClient {
        var o = LinkClient.Options()
        o.route = route
        o.interface = route == .direct ? peer.direct : nil
        o.timeout = config.timeout
        if let d = peer.data { o.dataEndpoint = d }
        m(&o)
        return LinkClient(options: o)
    }

    /// 相手が前の 1 件を片づけている間は、少し待ってやり直す
    private func go(_ c: LinkClient, _ peer: Peer, _ offer: LinkOffer?, key: Data? = nil) async throws -> LinkClient.Outcome {
        var last: Error = LinkError.refused("使用中")
        for _ in 0..<60 {
            do {
                return try await c.run(to: peer.pair, offer: offer, resumeKey: key)
            } catch LinkError.refused(let why) where why == "使用中" || why == "待" {
                last = LinkError.refused(why)
                try? await Task.sleep(nanoseconds: 500_000_000)
            }
        }
        throw last
    }

    private func refusal(_ f: () async throws -> LinkClient.Outcome) async -> String {
        do { _ = try await f() } catch LinkError.refused(let s) { return s } catch { return "ほかの失敗：\(error)" }
        return "通ってしまった"
    }

    /// 試験で送る中身を用意する（同じ大きさ・同じ番号なら、作ってあるものを使う）
    private func offer(mb: Double, seed: UInt64 = 1, recordSeed: UInt64 = 1, tid: Data? = nil) throws -> LinkOffer {
        let bytes = max(1, Int(mb * config.scale * 1_048_576))
        let f = payloadDir.appendingPathComponent("d-\(bytes)-\(seed).bin"), r = payloadDir.appendingPathComponent("r-\(recordSeed).json")
        let fm = FileManager.default
        if (try? fm.attributesOfItem(atPath: f.path)[.size] as? NSNumber)?.intValue != bytes {
            try LinkPayload.write(to: f, bytes: bytes, seed: seed)
            items[f.lastPathComponent] = nil
        }
        if !fm.fileExists(atPath: r.path) { try LinkPayload.record(seed: recordSeed, count: 50).write(to: r) }
        var list: [LinkItem] = []
        for (u, kind, nm) in [(f, "drawing", "見本.jww"), (r, "record", "記録")] {
            if let it = items[u.lastPathComponent]?.first { list.append(it); continue }
            let it = try LinkItem(kind: kind, name: nm, file: u, chunk: config.chunk)
            items[u.lastPathComponent] = [it]
            list.append(it)
        }
        return LinkOffer(catalog: LinkCatalog(tid: tid ?? randomBytes(16), chunk: config.chunk, items: list), files: [f, r])
    }

    /// 通った道が、頼んだとおりか
    private func routeNote(_ route: LinkRoute, _ cond: LinkCond, _ v: inout [String: String]) -> Bool {
        if LinkNet.loopbackOnly { v["道の確かめ"] = "なし（同じ計算機の中）"; return true }
        let direct = v["直接"] == "はい"
        switch route {
        case .direct:
            v["道の確かめ"] = direct ? "直接の道を通った" : "直接の道を頼んだのに、別の道を通った"
            return direct
        case .router:
            v["道の確かめ"] = direct ? "ルーター経由を頼んだのに、直接の道を通った" : "ルーター経由の道を通った"
            return !direct
        case .standard, .noCell:
            if cond == .infra {
                v["道の確かめ"] = direct ? "おまかせで、直接の道が選ばれた" : "おまかせで、ルーター経由の道が選ばれた"
                return true
            }
            v["道の確かめ"] = direct ? "ルーターなしで、直接の道を通った" : "ルーターなしなのに、直接でない道を通った"
            return direct
        }
    }

    private func stepRecord(_ b: LinkBlock, _ s: LinkStep, _ rid: String) async -> LinkRecord {
        var v: [String: String] = [:]
        var ok = false
        do {
            guard let peer = peers[b.to] else { throw LinkError.io("相手が見えない") }
            if s.route == .direct, peer.direct == nil, !LinkNet.loopbackOnly { throw LinkError.io("直接の道が見えていない") }
            switch s.kind {
            case .connect:
                let r = try await go(client(peer, s.route) { $0.connectOnly = true }, peer, nil)
                v = r.v
                ok = routeNote(s.route, b.cond, &v) && r.finished
            case .send:
                let r = try await go(client(peer, s.route), peer, try offer(mb: Double(s.mb)))
                v = r.v
                ok = routeNote(s.route, b.cond, &v) && r.finished
            case .cut:
                let o = try offer(mb: Double(s.mb))
                let total = o.catalog.items.reduce(0) { $0 + $1.sums.count }
                let first = try await go(client(peer, s.route) { $0.cutAfter = max(1, total * s.percent / 100) }, peer, o)
                guard first.cut, let key = first.resumeKey else { throw LinkError.io("途中で切れなかった") }
                let second = try await go(client(peer, s.route), peer, o, key: key)
                v = second.v
                v["全部の区切り"] = String(total)
                v["1 回目に送った区切り"] = String(first.sent)
                v["2 回目に送った区切り"] = String(second.sent)
                ok = routeNote(s.route, b.cond, &v) && second.finished && second.sent < total
            case .refuse:
                let o = try offer(mb: 10)
                let total = o.catalog.items.reduce(0) { $0 + $1.sums.count }
                let first = try await go(client(peer, .standard) { $0.cutAfter = max(1, total / 2) }, peer, o)
                guard first.cut, let key = first.resumeKey else { throw LinkError.io("途中で切れなかった") }
                var bad = o, badKey = key, want = "目録ちがい"
                switch s.variant {
                case "record": bad = try offer(mb: 10, recordSeed: 2, tid: o.catalog.tid)
                case "drawing": bad = try offer(mb: 10, seed: 2, tid: o.catalog.tid)
                case "stale": bad = try offer(mb: 10); want = "知らない転送"
                default: badKey = randomBytes(32); want = ""
                }
                let got = await refusal { try await self.go(self.client(peer, .standard) { $0.timeout = 8 }, peer, bad, key: badKey) }
                v["断った理由"] = got
                let refused = want.isEmpty ? got != "通ってしまった" : got == want
                let second = try await go(client(peer, .standard), peer, o, key: key)
                v["断ったあとの続き"] = second.finished ? "送れた" : "送れなかった"
                v["続きから"] = second.v["続きから"] ?? ""
                ok = refused && second.finished && second.sent < total
            case .wrongKey:
                let got = await refusal { try await self.go(self.client(peer, .standard) { $0.wrongKey = true; $0.timeout = 8 }, peer, try self.offer(mb: 1)) }
                v["違う鍵でつないだ結果"] = got
                ok = got != "通ってしまった"
            case .mismatch:
                let o = try offer(mb: 1)
                let a = await refusal { try await self.go(self.client(peer, .standard) { $0.confirm = { _ in false } }, peer, o) }
                try await tell(b.to, ["verdict": "differ"])
                let c = await refusal { try await self.go(self.client(peer, .standard), peer, o) }
                try await tell(b.to, ["verdict": "clear"])
                v["送る側が「ちがう」"] = a
                v["受け取る側が「ちがう」"] = c
                ok = a == "数字が合わない" && c == "数字が合わない"
            case .gate:
                try await tell(b.to, ["gate": "test", "pause": String(config.gatePause)])
                var shown = 0, last = ""
                let until = Date().addingTimeInterval(40 + config.gatePause * 4)
                while Date() < until, last != "閉" {
                    var saw = false
                    last = await refusal { try await self.client(peer, .standard) { $0.confirm = { _ in saw = true; return false } }.run(to: peer.pair, offer: nil) }
                    if saw { shown += 1 }
                    try? await Task.sleep(nanoseconds: 100_000_000)
                }
                try await tell(b.to, ["gate": "clear"])
                v["数字が出た回数"] = String(shown)
                v["最後の答え"] = last
                ok = shown == LinkGate.Rule().hard && last == "閉"
            case .space:
                try await tell(b.to, ["free": "1048576"])
                let got = await refusal { try await self.go(self.client(peer, .standard), peer, try self.offer(mb: 1)) }
                try await tell(b.to, ["free": "clear"])
                v["空きが足りないとき"] = got
                ok = got == "空きが足りない"
            }
        } catch {
            v["理由"] = "\(error)"
        }
        v["熱"] = LinkTexts.thermal()
        for (k, x) in config.probe() { v[k] = x }
        return LinkRecord(id: rid, ok: ok, at: Date(), v: v)
    }

    // MARK: 人が操作する試験（送る側）

    private func manualID(_ t: LinkManual, _ from: String, _ to: String) -> String { "manual|\(t.rawValue)|\(from)>\(to)" }

    func startManual(_ t: LinkManual, peer: String) {
        guard pending == nil else { return }
        pending = Pending(test: t, peer: peer, started: Date())
        savePending()
        status = "「\(t.title)」を始めます"
        detail = ""
        note("「\(t.title)」を始めた：\(name(peer)) と")
        refresh()
    }

    func cancelManual() async {
        guard let p = pending else { return }
        await finishManual(p, ok: nil, ["理由": "やめた"])
    }

    /// 終わらせる。ok が nil のときは記録しない（やり直してもらう）
    private func finishManual(_ p: Pending, ok: Bool?, _ v: [String: String]) async {
        if let ok {
            let rid = manualID(p.test, id, p.peer)
            var v = v
            v["かかった秒"] = String(Int(Date().timeIntervalSince(p.started)))
            v["切れた回数"] = String(p.interruptions)
            v["開き直した回数"] = String(p.relaunches)
            v["裏に回った回数"] = String(p.background)
            if !p.notes.isEmpty { v["経過"] = p.notes.suffix(12).joined(separator: " → ") }
            journal.records[rid] = LinkRecord(id: rid, ok: ok, at: Date(), v: v)
            save()
            note("「\(p.test.title)」：\(ok ? "できました" : "うまくいきませんでした")（\(v["理由"] ?? v["結果"] ?? "")）")
        } else {
            note("「\(p.test.title)」：\(v["理由"] ?? "")")
        }
        pending = nil
        savePending()
        set(ok == nil ? (v["理由"] ?? "") : (ok! ? "「\(p.test.title)」ができました" : "「\(p.test.title)」はうまくいきませんでした"), "")
        var e = LinkCtl(op: "end", from: id)
        e.block = "manual|\(p.test.rawValue)"
        e.journal = journal
        if let peer = peers[p.peer], let r = try? await send(peer, e), let j = r.journal { journal.merge(j); save() }
        refresh()
    }

    private func manualStep() async {
        guard var p = pending else { return }
        if Date().timeIntervalSince(p.started) > config.manualLimit {
            await finishManual(p, ok: false, ["理由": "時間内に終わらなかった"])
            return
        }
        guard let peer = peers[p.peer] else {
            set("「\(p.test.title)」：\(name(p.peer)) が見えるのを待っています", p.interruptions > 0 ? "切れました。近くに戻ると、続きから送ります" : "")
            return
        }
        if !p.told || p.interruptions > 0 || p.relaunches > 0 {
            // 相手に、これから何の試験をするかを知らせる（相手のアプリが開き直されたあとも、もう一度）
            var c = LinkCtl(op: "manual", from: id)
            c.arg = ["test": p.test.rawValue]
            guard let r = try? await send(peer, c), r.ok == true else {
                set("「\(p.test.title)」：\(name(p.peer)) の準備を待っています", "")
                return
            }
            p.told = true
            pending = p
            savePending()
        }
        set("「\(p.test.title)」の試験中です", p.test.guide)
        do {
            switch p.test {
            case .digitsSame:
                let r = try await go(client(peer, .standard) { $0.confirm = { [weak self] d in await self?.ask(d) ?? false } }, peer, try offer(mb: 1))
                await finishManual(p, ok: r.finished, ["結果": "両方で「同じ」を押して、送れた"])
            case .digitsDiff:
                let got = await refusal { try await self.go(self.client(peer, .standard) { $0.confirm = { [weak self] d in await self?.ask(d) ?? false } }, peer, try self.offer(mb: 1)) }
                await finishManual(p, ok: got == "数字が合わない", ["結果": got == "数字が合わない" ? "「ちがう」を押して、何も送られなかった" : got])
            default:
                var key = p.key.flatMap { Data(hex: $0) }
                if key == nil { p.tid = randomBytes(16).hex; pending = p; savePending() }
                let o = try offer(mb: 100, tid: Data(hex: p.tid ?? "") ?? randomBytes(16))
                // この回の知らせだけを受ける（前の試験の遅れた知らせを、次の試験に混ぜない）
                let mark = p.started
                let c = client(peer, .standard) {
                    $0.pace = config.pace
                    $0.onKey = { [weak self] k in Task { await self?.keep(mark, k) } }
                    $0.onProgress = { [weak self] a, n in Task { await self?.progress(mark, a, n) } }
                }
                do {
                    let r = try await c.run(to: peer.pair, offer: o, resumeKey: key)
                    p = pending ?? p
                    guard r.finished else { throw LinkError.io("そろわなかった") }
                    var seen = true
                    switch p.test {
                    case .screenOff, .otherApp: seen = p.background > 0
                    case .killSender: seen = p.relaunches > 0
                    default: seen = p.interruptions > 0
                    }
                    if seen {
                        await finishManual(p, ok: true, ["結果": "途中で止まっても、続きから最後まで送れた", "続きから": r.v["続きから"] ?? ""])
                    } else {
                        await finishManual(p, ok: nil, ["理由": "操作の前に送り終わりました。もう一度「始める」を押してください"])
                    }
                } catch {
                    p = pending ?? p
                    key = p.key.flatMap { Data(hex: $0) }
                    p.interruptions += 1
                    p.notes.append("切れた：\(error)")
                    if case LinkError.refused(let why) = error, why == "知らない転送" || why == "目録ちがい" || why == "同じ番号" {
                        // 受け取る側に途中のものが残っていない。最初から送り直す
                        p.key = nil
                        p.tid = nil
                    }
                    pending = p
                    savePending()
                    set("「\(p.test.title)」：切れました", "つながり直したら、続きから送ります")
                }
            }
        } catch {
            await finishManual(p, ok: false, ["理由": "\(error)"])
        }
    }

    private func keep(_ mark: Date, _ key: Data) {
        guard pending?.started == mark else { return }
        pending?.key = key.hex
        savePending()
    }

    private func progress(_ mark: Date, _ a: Int, _ n: Int) {
        guard let p = pending, p.started == mark, n > 0 else { return }
        detail = "\(p.test.guide)\n（送信 \(a * 100 / n)%）"
        publish()
    }

    // MARK: やり直し・書き出し

    /// 失敗が残っているまとまりを、もう一度試す
    func redo(_ key: String) {
        journal.redo[key] = Date()
        save()
        refresh()
    }

    func snapshotJournal() -> LinkJournal { journal }

    /// 人が読める結果のまとめ
    func summary() -> String { LinkTexts.summary(journal) }

    func exportJSON() -> Data {
        let e = JSONEncoder()
        e.outputFormatting = [.prettyPrinted, .sortedKeys]
        e.dateEncodingStrategy = .iso8601
        return (try? e.encode(journal)) ?? Data()
    }
}

/// 鍵のかかる入れ物（進行役の外から、待たずに読むため）
final class LinkBoxed<T> {
    private let lock = NSLock()
    private var v: T
    init(_ v: T) { self.v = v }
    var value: T {
        get { lock.lock(); defer { lock.unlock() }; return v }
        set { lock.lock(); v = newValue; lock.unlock() }
    }
}
#endif
