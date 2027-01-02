import UIKit
import Capacitor

/// 「ファイル」アプリなどから元の場所のまま渡された図面を、アプリの中へ写して Web 側へ渡す（I-111、D-170 案 A＋B）。
///
/// - A：写す処理（クラウドからの取り寄せを含む NSFileCoordinator）は、画面の処理（メインスレッド）を止めずに裏で行う。
///   iOS の見張り役（画面の処理が 10 秒ほど止まると強制終了する）に当たらないように
/// - B：取り寄せに時間がかかるときは「図面を受け取っています」の案内と「やめる」を出す。時間切れ・失敗のときは案内を出して、
///   図面は開かない（アプリの中の図面・計測の記録・設定には触れない）
/// - 続けて別の図面を渡されたら、最後に渡された図面だけを開く（前の受け取りはやめ、あとから終わっても開かない）
/// - 写しは受け取りごとの別のフォルダに、書き終えてから正式な名前で置く（書きかけの写しを Web 側へ渡さない）
class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    /// Web 側の受け取り口ができたか（最初の画面が出たら true）。それまでに写し終えた図面は預かっておく
    private var webReady = false
    private var waitingForWeb: [URL] = []
    private var webReadyToken: NSObjectProtocol?
    /// 預かっている失敗の案内（画面が出てから出す）
    private var pendingAlert: String?

    /// いま受け取っている図面（無ければ nil）
    private var job: ReceiveJob?
    private var jobSeq = 0
    private var overlay: ReceivingOverlay?
    private var showTimer: Timer?
    private var tickTimer: Timer?
    private var timeoutTimer: Timer?
    /// 時間切れまでの残り（裏へ回っている間は数えない）
    private var timeoutLeft: TimeInterval = 0
    private var timeoutArmedAt: Date?

    /// 受け取り中の案内を出すまでの時間（すぐ写し終わる図面では出さない）
    private static let showAfter: TimeInterval = 0.3
    /// 時間切れ（アプリが前に出ている間だけ数える）
    private static let timeout: TimeInterval = 180
    /// 裏から戻ったときに残す、時間切れまでの最低の時間
    private static let resumeMin: TimeInterval = 15

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }

        window = UIWindow(windowScene: windowScene)
        // 近くへ送る機能の橋渡し（NearbyPlugin.swift）を組み込んだ入れ物
        window?.rootViewController = MainViewController()
        window?.makeKeyAndVisible()

        // 起動したばかりでは Web 側の受け取り口がまだないので、画面が出てから渡す（Capacitor と同じ）
        webReadyToken = NotificationCenter.default.addObserver(forName: .capacitorViewDidAppear, object: nil, queue: .main) { [weak self] _ in
            guard let self else { return }
            if let token = self.webReadyToken {
                NotificationCenter.default.removeObserver(token)
                self.webReadyToken = nil
            }
            self.webReady = true
            let urls = self.waitingForWeb
            self.waitingForWeb = []
            for url in urls {
                Self.deliver(url)
            }
            if let message = self.pendingAlert {
                self.pendingAlert = nil
                self.showFailure(message)
            }
        }

        // 「ファイル」アプリで図面を押して起動したときは、元の場所のまま渡されるので、アプリの中へ写してから Web 側へ渡す
        let contexts = connectionOptions.urlContexts
        guard contexts.contains(where: { $0.options.openInPlace }) else {
            SceneDelegateProxy.shared.scene(scene, willConnectTo: session, options: connectionOptions)
            return
        }
        for context in contexts where !context.options.openInPlace {
            deliverWhenReady(context.url)
        }
        if let last = contexts.filter({ $0.options.openInPlace }).last {
            startReceiving(last.url)
        }
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        let inPlace = URLContexts.filter { $0.options.openInPlace }
        let copied = URLContexts.subtracting(inPlace)
        if !copied.isEmpty {
            SceneDelegateProxy.shared.scene(scene, openURLContexts: copied)
        }
        // 一度に何枚も渡されることはまずないが、そのときも 1 枚だけ（続けて選んだときと同じく、最後の受け取りだけを開く）
        if let one = inPlace.first {
            startReceiving(one.url)
        }
    }

    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        SceneDelegateProxy.shared.scene(scene, continue: userActivity)
    }

    func sceneDidEnterBackground(_ scene: UIScene) {
        // 裏へ回っている間は時間切れを数えない（取り寄せは iOS が続けられるところまで続ける）
        pauseTimeout()
    }

    func sceneWillEnterForeground(_ scene: UIScene) {
        resumeTimeout()
    }

    // MARK: - 受け取り

    /// 受け取り 1 回分。coordinator は時間切れ・やめる・次の図面のときに止める
    private final class ReceiveJob {
        let id: Int
        let url: URL
        let coordinator = NSFileCoordinator()
        var access: Bool
        let started = Date()
        init(id: Int, url: URL, access: Bool) {
            self.id = id
            self.url = url
            self.access = access
        }
    }

    private enum EndReason {
        case timeout
        case userCancel
        case replaced
    }

    /// 元の場所の図面を裏で写し始める。前の受け取りがあれば、やめる（あとから終わっても開かない）
    private func startReceiving(_ url: URL) {
        if let old = job {
            endJob(old, .replaced)
        }
        jobSeq += 1
        // 元の場所を読む許可は、裏の写しが終わるまで持ち続ける（終わったら release で返す）
        let access = url.startAccessingSecurityScopedResource()
        let current = ReceiveJob(id: jobSeq, url: url, access: access)
        job = current
        showTimer?.invalidate()
        showTimer = Timer.scheduledTimer(withTimeInterval: Self.showAfter, repeats: false) { [weak self] _ in
            guard let self, self.job === current else { return }
            self.showOverlay(for: current)
        }
        timeoutLeft = Self.timeout
        armTimeout()

        let intent = NSFileAccessIntent.readingIntent(with: url, options: [])
        let queue = OperationQueue()
        queue.qualityOfService = .userInitiated
        queue.name = "jww-receive"
        // iCloud Drive・OneDrive などの図面は端末にまだ落ちていないことがあるので、ファイルの調整役を通して読む。
        // 調整役は取り寄せが済むまで待つので、画面の処理（メインスレッド）ではなく裏の列で待つ
        current.coordinator.coordinate(with: [intent], queue: queue) { [weak self] error in
            let result: Result<URL, Error>
            if let error {
                result = .failure(error)
            } else {
                do {
                    result = .success(try Self.copyIntoInbox(intent.url, job: current.id))
                } catch {
                    result = .failure(error)
                }
            }
            DispatchQueue.main.async {
                if let self {
                    self.finish(current, result)
                } else {
                    Self.release(current, result, stale: true)
                }
            }
        }
    }

    /// 裏の写しが終わった（成功・失敗・止めた）。いまの受け取りでなければ、写しを片付けて何もしない
    private func finish(_ done: ReceiveJob, _ result: Result<URL, Error>) {
        let stale = job !== done
        Self.release(done, result, stale: stale)
        if stale {
            return
        }
        job = nil
        stopTimers()
        hideOverlay()
        switch result {
        case .success(let dest):
            deliverWhenReady(dest)
        case .failure(let error):
            let ns = error as NSError
            if ns.domain == NSCocoaErrorDomain && ns.code == NSUserCancelledError {
                return
            }
            presentFailure("図面を受け取れませんでした。通信の状態を確かめてから、もう一度選んでください。クラウドの図面は、「ファイル」アプリで先にダウンロードしておくと確実に開けます。")
        }
    }

    /// 元の場所を読む許可を返し、いまの受け取りでなかった写しは消す（Web 側へは渡さない）
    private static func release(_ done: ReceiveJob, _ result: Result<URL, Error>, stale: Bool) {
        if done.access {
            done.url.stopAccessingSecurityScopedResource()
            done.access = false
        }
        if stale, case .success(let dest) = result {
            try? FileManager.default.removeItem(at: dest.deletingLastPathComponent())
        }
    }

    /// いまの受け取りをやめる。写しがあとから終わっても finish で片付けて開かない
    private func endJob(_ current: ReceiveJob, _ reason: EndReason) {
        guard job === current else { return }
        job = nil
        current.coordinator.cancel()
        stopTimers()
        hideOverlay()
        switch reason {
        case .timeout:
            presentFailure("図面の受け取りに時間がかかりすぎたため、やめました。通信の状態を確かめてから、もう一度選んでください。クラウドの図面は、「ファイル」アプリで先にダウンロードしておくと確実に開けます。")
        case .userCancel, .replaced:
            break
        }
    }

    /// 写しを tmp/<Bundle ID>-Inbox/<受け取りごとのフォルダ>/<元の名前> に置く。書き終えるまでは別の名前で書き、終わってから正式な名前にする。
    /// Web 側は読み終えた写しを消す（元のファイルには触れない）
    private static func copyIntoInbox(_ source: URL, job id: Int) throws -> URL {
        let fm = FileManager.default
        let inbox = fm.temporaryDirectory.appendingPathComponent("\(Bundle.main.bundleIdentifier ?? "app")-Inbox", isDirectory: true)
        try fm.createDirectory(at: inbox, withIntermediateDirectories: true)
        cleanEmptyFolders(inbox)
        let dir = inbox.appendingPathComponent("r\(id)-\(UUID().uuidString)", isDirectory: true)
        try fm.createDirectory(at: dir, withIntermediateDirectories: true)
        let partial = dir.appendingPathComponent(".partial")
        let dest = dir.appendingPathComponent(source.lastPathComponent)
        do {
            try fm.copyItem(at: source, to: partial)
            try fm.moveItem(at: partial, to: dest)
        } catch {
            try? fm.removeItem(at: dir)
            throw error
        }
        return dest
    }

    /// 前の受け取りで、Web 側が写しを読み終えて空になったフォルダを片付ける（中身のあるフォルダには触れない）
    private static func cleanEmptyFolders(_ inbox: URL) {
        let fm = FileManager.default
        guard let items = try? fm.contentsOfDirectory(at: inbox, includingPropertiesForKeys: [.isDirectoryKey]) else { return }
        for item in items where item.lastPathComponent.hasPrefix("r") {
            let isDir = (try? item.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) ?? false
            if isDir, let inside = try? fm.contentsOfDirectory(atPath: item.path), inside.isEmpty {
                try? fm.removeItem(at: item)
            }
        }
    }

    private func deliverWhenReady(_ url: URL) {
        if webReady {
            Self.deliver(url)
        } else {
            waitingForWeb.append(url)
        }
    }

    private static func deliver(_ url: URL) {
        _ = ApplicationDelegateProxy.shared.application(UIApplication.shared, open: url)
    }

    // MARK: - 時間切れ

    private func armTimeout() {
        timeoutTimer?.invalidate()
        timeoutArmedAt = Date()
        let current = job
        timeoutTimer = Timer.scheduledTimer(withTimeInterval: timeoutLeft, repeats: false) { [weak self] _ in
            guard let self, let current, self.job === current else { return }
            self.endJob(current, .timeout)
        }
    }

    private func pauseTimeout() {
        guard job != nil, let at = timeoutArmedAt else { return }
        timeoutTimer?.invalidate()
        timeoutTimer = nil
        timeoutLeft = max(0, timeoutLeft - Date().timeIntervalSince(at))
        timeoutArmedAt = nil
    }

    private func resumeTimeout() {
        guard job != nil, timeoutArmedAt == nil else { return }
        timeoutLeft = max(timeoutLeft, Self.resumeMin)
        armTimeout()
    }

    private func stopTimers() {
        showTimer?.invalidate()
        showTimer = nil
        tickTimer?.invalidate()
        tickTimer = nil
        timeoutTimer?.invalidate()
        timeoutTimer = nil
        timeoutArmedAt = nil
    }

    // MARK: - 案内

    private func showOverlay(for current: ReceiveJob) {
        guard let window, overlay == nil else { return }
        let view = ReceivingOverlay(frame: window.bounds)
        view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.onCancel = { [weak self] in
            guard let self, self.job === current else { return }
            self.endJob(current, .userCancel)
        }
        window.addSubview(view)
        overlay = view
        view.setElapsed(Date().timeIntervalSince(current.started))
        tickTimer?.invalidate()
        tickTimer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in
            guard let self, self.job === current else { return }
            self.overlay?.setElapsed(Date().timeIntervalSince(current.started))
        }
    }

    private func hideOverlay() {
        overlay?.removeFromSuperview()
        overlay = nil
    }

    /// 失敗の案内。画面がまだ出ていなければ、出てから出す
    private func presentFailure(_ message: String) {
        if webReady {
            showFailure(message)
        } else {
            pendingAlert = message
        }
    }

    private func showFailure(_ message: String) {
        guard var top = window?.rootViewController else { return }
        while let next = top.presentedViewController {
            top = next
        }
        let alert = UIAlertController(title: "図面を開けませんでした", message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: .default))
        top.present(alert, animated: true)
    }
}

/// 「図面を受け取っています」の案内（画面全体を薄く覆い、真ん中に出す）。「やめる」で受け取りをやめる
private final class ReceivingOverlay: UIView {
    var onCancel: (() -> Void)?
    private let detail = UILabel()

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = UIColor.black.withAlphaComponent(0.45)
        accessibilityViewIsModal = true

        let box = UIView()
        box.backgroundColor = UIColor.secondarySystemBackground
        box.layer.cornerRadius = 14
        box.translatesAutoresizingMaskIntoConstraints = false
        addSubview(box)

        let spinner = UIActivityIndicatorView(style: .medium)
        spinner.startAnimating()

        let title = UILabel()
        title.text = "図面を受け取っています"
        title.font = UIFont.preferredFont(forTextStyle: .headline)
        title.textAlignment = .center
        title.numberOfLines = 0

        detail.font = UIFont.preferredFont(forTextStyle: .footnote)
        detail.textColor = UIColor.secondaryLabel
        detail.textAlignment = .center
        detail.numberOfLines = 0

        let cancel = UIButton(type: .system)
        cancel.setTitle("やめる", for: .normal)
        cancel.titleLabel?.font = UIFont.preferredFont(forTextStyle: .body)
        cancel.addTarget(self, action: #selector(cancelTapped), for: .touchUpInside)
        cancel.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
        cancel.widthAnchor.constraint(greaterThanOrEqualToConstant: 88).isActive = true

        let stack = UIStackView(arrangedSubviews: [spinner, title, detail, cancel])
        stack.axis = .vertical
        stack.spacing = 10
        stack.alignment = .center
        stack.translatesAutoresizingMaskIntoConstraints = false
        box.addSubview(stack)

        NSLayoutConstraint.activate([
            box.centerXAnchor.constraint(equalTo: centerXAnchor),
            box.centerYAnchor.constraint(equalTo: centerYAnchor),
            box.widthAnchor.constraint(lessThanOrEqualToConstant: 320),
            box.leadingAnchor.constraint(greaterThanOrEqualTo: leadingAnchor, constant: 24),
            box.trailingAnchor.constraint(lessThanOrEqualTo: trailingAnchor, constant: -24),
            stack.topAnchor.constraint(equalTo: box.topAnchor, constant: 20),
            stack.bottomAnchor.constraint(equalTo: box.bottomAnchor, constant: -12),
            stack.leadingAnchor.constraint(equalTo: box.leadingAnchor, constant: 20),
            stack.trailingAnchor.constraint(equalTo: box.trailingAnchor, constant: -20),
        ])
        setElapsed(0)
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    func setElapsed(_ seconds: TimeInterval) {
        detail.text = "クラウドから取り寄せています（\(Int(seconds)) 秒）。\n大きい図面は時間がかかります。"
    }

    @objc private func cancelTapped() {
        onCancel?()
    }
}
