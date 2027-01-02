import Capacitor
import Foundation
import LinkKit
import UIKit

/// 近くのミテハカールへ直接送る機能（1.7.0 段階 D、D-255）の橋渡し。
/// 画面（Web の部分、src/share/near.ts）から「探す・つなぐ・送る・受け取る・やめる」を呼び、進み具合を知らせる。
/// 通信そのものは、独立した部品 LinkKit（ios/LinkKit）がする。ここは取り次ぐだけで、図面や記録の中身は見ない。
///
/// 守ること（D-255 の 5）：
/// - アプリが前にいなくなったら、相手に「休みます」と知らせて通信を閉じる。戻ったら、開いていた窓口を開き直す
/// - 画面が消えないようにするのは、送っている・受け取っている間だけ。終わり・やめた・失敗・休みで必ず戻す
@objc(NearbyPlugin)
public class NearbyPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "NearbyPlugin"
    public let jsName = "Nearby"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "status", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setName", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "recvOpen", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "recvClose", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "recvDigits", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "recvOffer", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "recvAllow", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "recvCancel", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "recvConsumed", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "sendBrowse", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "sendStopBrowse", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "sendPrepare", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "sendStart", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "sendRestart", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "sendDigits", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "sendCancel", returnType: CAPPluginReturnPromise)
    ]

    private var desk: LinkDesk?
    private var sender: LinkSender?
    private var tokens: [NSObjectProtocol] = []
    private let lock = NSLock()

    /// 画面が消えないようにしている理由（メインスレッドだけで触る）
    private var sending = false
    private var receiving = false
    private var front = true
    private var recvRelease: DispatchWorkItem?
    /// 途切れたあと、相手が戻るのを画面を点けたまま待つ長さ（送る側が相手を探し続ける長さと同じ 10 分）
    private static let waitAwake: TimeInterval = 600

    override public func load() {
        let nc = NotificationCenter.default
        tokens.append(nc.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in self?.wentBack() })
        tokens.append(nc.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main) { [weak self] _ in self?.cameFront() })
    }

    /// 部品と置き場は、画面の側がはじめて呼んだときに作る（機能を「切」にした版では呼ばれないので、何も作らない）
    private func ready() -> Bool {
        lock.lock(); defer { lock.unlock() }
        if desk != nil, sender != nil { return true }
        let kind = UIDevice.current.userInterfaceIdiom == .pad ? "pad" : "phone"
        // 置き場は、アプリの中の Library（「ファイル」アプリからも、ほかのアプリからも見えない）。バックアップには入れない
        let fm = FileManager.default
        guard var base = fm.urls(for: .libraryDirectory, in: .userDomainMask).first?.appendingPathComponent("Nearby", isDirectory: true) else { return false }
        try? fm.createDirectory(at: base, withIntermediateDirectories: true)
        var v = URLResourceValues()
        v.isExcludedFromBackup = true
        try? base.setResourceValues(v)
        let root = base
        guard let d = try? LinkDesk(config: .init(name: "", kind: kind, base: root.appendingPathComponent("in", isDirectory: true), freeSpace: { Self.free(root) })),
              let s = try? LinkSender(config: .init(name: "", base: root.appendingPathComponent("out", isDirectory: true))) else { return false }
        d.onEvent = { [weak self] e in self?.fromDesk(e) }
        s.onEvent = { [weak self] e in self?.fromSender(e) }
        desk = d
        sender = s
        return true
    }

    /// 空いている容量（バイト）
    private static func free(_ at: URL) -> UInt64 {
        let r = try? at.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey])
        return UInt64(max(0, r?.volumeAvailableCapacityForImportantUsage ?? 0))
    }

    deinit {
        tokens.forEach { NotificationCenter.default.removeObserver($0) }
    }

    // MARK: 前にいる・いない

    private func wentBack() {
        front = false
        applyAwake()
        guard desk != nil || sender != nil else { return }
        // iOS はすぐにアプリを止めるので、「休みます」の知らせが出ていくまでの時間をもらう
        let app = UIApplication.shared
        var task = UIBackgroundTaskIdentifier.invalid
        let end = {
            guard task != .invalid else { return }
            app.endBackgroundTask(task)
            task = .invalid
        }
        task = app.beginBackgroundTask(withName: "nearby-rest", expirationHandler: end)
        let d = desk, s = sender
        s?.rest()
        // 「開く」「閉じる」と同じ列に並べる（戻った知らせが先に走って、前にいるのに窓口が閉じたまま、を起こさない）
        inOrder {
            await d?.rest()
            try? await Task.sleep(nanoseconds: 800_000_000)
            await MainActor.run { end() }
        }
        send(["side": "app", "type": "rest"])
    }

    private func cameFront() {
        front = true
        applyAwake()
        guard desk != nil || sender != nil else { return }
        sender?.comeBack()
        let d = desk
        inOrder { try? await d?.comeBack() }
        send(["side": "app", "type": "back"])
    }

    // MARK: 画面が消えないようにする

    private func applyAwake() {
        UIApplication.shared.isIdleTimerDisabled = front && (sending || receiving)
    }

    private func setSending(_ on: Bool) {
        DispatchQueue.main.async {
            self.sending = on
            self.applyAwake()
        }
    }

    /// on：受け取っている。wait：途切れて相手を待っている（決めた時間だけ点けておく）。どちらでもなければ戻す
    private func setReceiving(_ on: Bool, wait: Bool = false) {
        DispatchQueue.main.async {
            self.recvRelease?.cancel()
            self.recvRelease = nil
            self.receiving = on || wait
            if wait {
                let w = DispatchWorkItem { [weak self] in
                    self?.receiving = false
                    self?.applyAwake()
                }
                self.recvRelease = w
                DispatchQueue.main.asyncAfter(deadline: .now() + Self.waitAwake, execute: w)
            }
            self.applyAwake()
        }
    }

    // MARK: 知らせ

    private func send(_ data: [String: Any]) {
        notifyListeners("nearby", data: data)
    }

    private func items(_ c: LinkCatalog) -> [[String: Any]] {
        c.items.map { ["kind": $0.kind, "name": $0.name, "note": $0.note, "size": Double($0.size)] }
    }

    private func fromDesk(_ e: LinkDesk.Event) {
        var d: [String: Any] = ["side": "recv"]
        switch e {
        case .desk(let s):
            d["type"] = "desk"; d["state"] = s
            if s == "closed" { setReceiving(false) }
        case .digits(let tid, let digits, let peer):
            d["type"] = "digits"; d["tid"] = tid.hexText; d["digits"] = digits; d["peer"] = peer
        case .offer(let tid, let peer, let catalog):
            d["type"] = "offer"; d["tid"] = tid.hexText; d["peer"] = peer; d["items"] = items(catalog); d["total"] = Double(catalog.totalSize)
            d["free"] = Double(Self.free(FileManager.default.urls(for: .libraryDirectory, in: .userDomainMask)[0]))
        case .withdrawn(let tid):
            d["type"] = "withdrawn"; d["tid"] = tid.hexText
        case .receiving(let tid, let got, let total, let direct):
            d["type"] = "receiving"; d["tid"] = tid.hexText; d["got"] = Double(got); d["total"] = Double(total); d["direct"] = direct
            setReceiving(true)
        case .progress(let tid, let got, let total):
            d["type"] = "progress"; d["tid"] = tid.hexText; d["got"] = Double(got); d["total"] = Double(total)
        case .peerPaused(let tid, let switching):
            d["type"] = "peerPaused"; d["tid"] = tid.hexText; d["switching"] = switching
            setReceiving(false, wait: true)
        case .lost(let tid):
            d["type"] = "lost"; d["tid"] = tid.hexText
            setReceiving(false, wait: true)
        case .wantsResume(let tid, let peer):
            d["type"] = "wantsResume"; d["tid"] = tid.hexText; d["peer"] = peer
        case .ended(let tid, let why):
            d["type"] = "ended"; d["tid"] = tid.hexText; d["why"] = why
            setReceiving(false)
        case .arrived(let tid, let dir):
            d["type"] = "arrived"; d["tid"] = tid.hexText; d["dir"] = dir.absoluteString
            setReceiving(false)
        }
        send(d)
    }

    private func fromSender(_ e: LinkSender.Event) {
        var d: [String: Any] = ["side": "send"]
        switch e {
        case .peers(let list):
            d["type"] = "peers"; d["peers"] = list.map { ["id": $0.id, "name": $0.name, "kind": $0.kind] }
        case .denied(let on):
            d["type"] = "denied"; d["denied"] = on
        case .state(let tid, let s):
            d["type"] = "state"; d["tid"] = tid.hexText; d["state"] = s
        case .digits(let tid, let digits, let peer):
            d["type"] = "digits"; d["tid"] = tid.hexText; d["digits"] = digits; d["peer"] = peer
        case .path(let tid, let direct):
            d["type"] = "path"; d["tid"] = tid.hexText; d["direct"] = direct
        case .progress(let tid, let sent, let total, let rate, let left):
            d["type"] = "progress"; d["tid"] = tid.hexText; d["sent"] = Double(sent); d["total"] = Double(total)
            if let rate { d["rate"] = rate }
            if let left { d["left"] = left }
        case .advice(let tid, let a):
            d["type"] = "advice"; d["tid"] = tid.hexText; d["advice"] = a.rawValue
        case .peerPaused(let tid):
            d["type"] = "peerPaused"; d["tid"] = tid.hexText
        case .lost(let tid):
            d["type"] = "lost"; d["tid"] = tid.hexText
        case .done(let tid, let already):
            d["type"] = "done"; d["tid"] = tid.hexText; d["already"] = already
            setSending(false)
        case .needRestart(let tid):
            d["type"] = "needRestart"; d["tid"] = tid.hexText
            setSending(false)
        case .stopped(let tid, let why, let resumable):
            d["type"] = "stopped"; d["tid"] = tid.hexText; d["why"] = why; d["resumable"] = resumable
            setSending(false)
        }
        send(d)
    }

    // MARK: 画面からの呼び出し

    private func tid(_ call: CAPPluginCall) -> Data? {
        guard let t = Data(hexText: call.getString("tid") ?? ""), t.count == 16 else {
            call.reject("番号")
            return nil
        }
        return t
    }

    private func out(_ o: LinkOut) -> [String: Any] {
        ["tid": o.tid.hexText, "peer": o.peer, "paired": o.paired, "left": o.left, "items": items(o.catalog), "total": Double(o.catalog.totalSize)]
    }

    private func arrivedRow(_ dir: URL) -> [String: Any] {
        ["tid": dir.lastPathComponent, "dir": dir.absoluteString]
    }

    /// いまのようす。送りかけ・受け取りかけ・受け取り済みでまだ取り込んでいないもの
    @objc func status(_ call: CAPPluginCall) {
        guard ready(), let desk, let sender else {
            call.resolve(["available": false])
            return
        }
        let kept: [[String: Any]] = desk.kept().map { k in
            ["tid": k.tid.hexText, "peer": k.peer, "consented": k.consented, "have": Double(k.have), "left": k.left,
             "items": k.catalog.map(items) ?? [], "total": Double(k.catalog?.totalSize ?? 0)]
        }
        call.resolve([
            "available": true,
            "active": sender.active?.hexText ?? "",
            "pending": sender.pending().map(out),
            "kept": kept,
            "arrived": desk.arrived().map(arrivedRow)
        ])
    }

    /// 相手の画面に出る名前（本人が入れたもの。入れていなければ「iPhone」「iPad」）
    @objc func setName(_ call: CAPPluginCall) {
        guard ready() else { return call.reject("使えません") }
        let n = call.getString("name") ?? ""
        desk?.name = n
        sender?.name = n
        call.resolve()
    }

    /// 「開く」と「閉じる」が続けて来ても、来た順に 1 つずつ行う（閉じている途中で開くと、窓口が残らない）
    private var chain: Task<Void, Never> = Task {}
    private func inOrder(_ work: @escaping () async -> Void) {
        lock.lock()
        let before = chain
        chain = Task {
            await before.value
            await work()
        }
        lock.unlock()
    }

    @objc func recvOpen(_ call: CAPPluginCall) {
        guard ready() else { return call.reject("使えません") }
        guard let desk else { return call.reject("使えません") }
        inOrder {
            do {
                try await desk.open()
                // 開く操作と、ほかのアプリへの切り替えが重なったとき：前にいないなら、近くから見えるままにしない（戻れば開き直す）
                if await MainActor.run(body: { !self.front }) { await desk.rest() }
                call.resolve()
            } catch {
                call.reject("\(error)")
            }
        }
    }

    /// 人が受け取る画面を閉じた。受け取っている途中なら、相手に「休みます」と知らせてから閉じる
    /// （知らせずに閉じると、送る側には「通信が途切れた」としか分からない）
    @objc func recvClose(_ call: CAPPluginCall) {
        guard ready() else { return call.reject("使えません") }
        guard let desk else { return call.reject("使えません") }
        setReceiving(false)
        inOrder {
            await desk.rest()
            desk.close()
            call.resolve()
        }
    }

    @objc func recvDigits(_ call: CAPPluginCall) {
        guard ready() else { return call.reject("使えません") }
        desk?.answerDigits(call.getBool("same") ?? false)
        call.resolve()
    }

    @objc func recvOffer(_ call: CAPPluginCall) {
        guard ready() else { return call.reject("使えません") }
        if call.getBool("accept") ?? false {
            let skip = (call.getArray("skip") ?? []).compactMap { ($0 as? NSNumber)?.intValue }
            desk?.answerOffer(.accept(skip: Set(skip)))
        } else {
            desk?.answerOffer(.decline)
        }
        call.resolve()
    }

    @objc func recvAllow(_ call: CAPPluginCall) {
        guard ready() else { return call.reject("使えません") }
        guard let t = tid(call) else { return }
        desk?.allowResume(t)
        call.resolve()
    }

    @objc func recvCancel(_ call: CAPPluginCall) {
        guard ready() else { return call.reject("使えません") }
        guard let t = tid(call), let desk else { return }
        setReceiving(false)
        Task {
            await desk.cancel(t)
            call.resolve()
        }
    }

    @objc func recvConsumed(_ call: CAPPluginCall) {
        guard ready() else { return call.reject("使えません") }
        guard let t = tid(call) else { return }
        desk?.consumed(t)
        call.resolve()
    }

    @objc func sendBrowse(_ call: CAPPluginCall) {
        guard ready() else { return call.reject("使えません") }
        sender?.browse()
        call.resolve()
    }

    @objc func sendStopBrowse(_ call: CAPPluginCall) {
        guard ready() else { return call.reject("使えません") }
        sender?.stopBrowse()
        call.resolve()
    }

    /// 送るものを置き場に入れる。画面の側が一時の置き場に書いたファイルを、ここへ移す
    @objc func sendPrepare(_ call: CAPPluginCall) {
        guard ready() else { return call.reject("使えません") }
        guard let sender else { return call.reject("使えません") }
        var list: [LinkOutbox.Item] = []
        for row in call.getArray("items") ?? [] {
            guard let r = row as? [String: Any], let kind = r["kind"] as? String, let name = r["name"] as? String,
                  let path = r["path"] as? String, let url = URL(string: path), url.isFileURL else { return call.reject("品") }
            list.append(.init(kind: kind, name: name, note: r["note"] as? String ?? "", file: url))
        }
        DispatchQueue.global(qos: .userInitiated).async {
            do {
                // 全体の確かめの数を計算するので、大きい図面では少しかかる（画面の処理は止めない）
                call.resolve(self.out(try sender.prepare(list, move: true)))
            } catch {
                call.reject("\(error)")
            }
        }
    }

    @objc func sendStart(_ call: CAPPluginCall) {
        guard ready() else { return call.reject("使えません") }
        guard let t = tid(call), let sender else { return }
        let peer = call.getString("peer")
        guard sender.start(t, peer: (peer ?? "").isEmpty ? nil : peer) else { return call.reject("使用中") }
        setSending(true)
        call.resolve()
    }

    @objc func sendRestart(_ call: CAPPluginCall) {
        guard ready() else { return call.reject("使えません") }
        guard let t = tid(call), let sender else { return }
        do {
            call.resolve(out(try sender.restart(t)))
        } catch {
            call.reject("\(error)")
        }
    }

    @objc func sendDigits(_ call: CAPPluginCall) {
        guard ready() else { return call.reject("使えません") }
        sender?.answerDigits(call.getBool("same") ?? false)
        call.resolve()
    }

    @objc func sendCancel(_ call: CAPPluginCall) {
        guard ready() else { return call.reject("使えません") }
        guard let t = tid(call) else { return }
        sender?.cancel(t)
        // 送っている最中なら、止まった知らせ（stopped）でも戻すが、ここでも戻しておく
        setSending(false)
        call.resolve()
    }
}

private extension Data {
    var hexText: String { map { String(format: "%02x", $0) }.joined() }

    init?(hexText s: String) {
        guard s.count % 2 == 0 else { return nil }
        var d = Data(capacity: s.count / 2)
        var i = s.startIndex
        while i < s.endIndex {
            let j = s.index(i, offsetBy: 2)
            guard let b = UInt8(s[i..<j], radix: 16) else { return nil }
            d.append(b)
            i = j
        }
        self = d
    }
}

/// 画面の入れ物。近くへ送る機能の橋渡しを、ここで組み込む（アプリの中の自作の部品は、自動では見つからないため）
class MainViewController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        bridge?.registerPluginInstance(NearbyPlugin())
    }
}
