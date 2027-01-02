#if canImport(Network)
import Foundation
import Network
import Security

/// 1 回だけ通す門（時間切れと本来の終わりが重なっても、片方だけが進むように）
final class LinkOnce {
    private let lock = NSLock()
    private var done = false
    func fire() -> Bool {
        lock.lock(); defer { lock.unlock() }
        if done { return false }
        done = true
        return true
    }
}

enum LinkNet {
    static let queue = DispatchQueue(label: "linkkit.net")
    /// 自動検査のときだけ：同じ計算機の中の通信に限る
    static var loopbackOnly = false

    /// つなぎ方の指定。direct は「直接の道」のインターフェース（awdl…）が要る
    static func tune(_ p: NWParameters, _ route: LinkRoute, _ interface: NWInterface?) {
        if loopbackOnly {
            p.requiredInterfaceType = .loopback
            return
        }
        switch route {
        case .standard:
            p.includePeerToPeer = true
        case .noCell:
            p.includePeerToPeer = true
            p.prohibitedInterfaceTypes = [.cellular]
        case .direct:
            p.includePeerToPeer = true
            p.requiredInterface = interface
        case .router:
            p.includePeerToPeer = false
            p.requiredInterfaceType = .wifi
        }
    }

    private static func tcp() -> NWProtocolTCP.Options {
        let t = NWProtocolTCP.Options()
        t.enableKeepalive = true
        t.keepaliveIdle = 5
        t.keepaliveInterval = 2
        t.keepaliveCount = 3
        t.noDelay = true
        return t
    }

    /// 相手探し・確かめの窓口（暗号なし）
    static func plain(_ route: LinkRoute, _ interface: NWInterface? = nil) -> NWParameters {
        let p = NWParameters(tls: nil, tcp: tcp())
        tune(p, route, interface)
        return p
    }

    /// 確かめたあとの窓口。2 台だけが持つ鍵（psk）でしかつながらない。TLS 1.2 の「前もって持ち合った鍵」方式
    static func secure(psk: Data, identity: Data, _ route: LinkRoute, _ interface: NWInterface? = nil) -> NWParameters {
        let tls = NWProtocolTLS.Options()
        let sec = tls.securityProtocolOptions
        let key = psk.withUnsafeBytes { DispatchData(bytes: $0) }
        let name = identity.withUnsafeBytes { DispatchData(bytes: $0) }
        sec_protocol_options_add_pre_shared_key(sec, key as __DispatchData, name as __DispatchData)
        sec_protocol_options_append_tls_ciphersuite(sec, tls_ciphersuite_t(rawValue: UInt16(TLS_PSK_WITH_AES_128_GCM_SHA256))!)
        sec_protocol_options_set_min_tls_protocol_version(sec, .TLSv12)
        sec_protocol_options_set_max_tls_protocol_version(sec, .TLSv12)
        let p = NWParameters(tls: tls, tcp: tcp())
        tune(p, route, interface)
        return p
    }

    static func nowMs() -> Double { ProcessInfo.processInfo.systemUptime * 1000 }
}

/// 1 本の通信。まとまり（LinkFrame）の単位で送り受けする。時間内に進まなければ切って、時間切れを知らせる
final class LinkChannel {
    let conn: NWConnection
    private var parser = LinkFrameParser()
    private var ready: [LinkFrame] = []
    private(set) var bytesIn = 0
    private(set) var bytesOut = 0
    private let seen = LinkBoxed(ProcessInfo.processInfo.systemUptime)
    /// 最後に相手から何かが届いたとき（戻らない時計の秒）。まとまりの途中でも進む
    var lastIn: TimeInterval { seen.value }

    init(_ conn: NWConnection) { self.conn = conn }

    private func wait<T>(_ what: String, _ timeout: TimeInterval, _ body: @escaping (@escaping (Result<T, Error>) -> Void) -> Void) async throws -> T {
        let conn = self.conn
        return try await withCheckedThrowingContinuation { (k: CheckedContinuation<T, Error>) in
            let once = LinkOnce()
            let timer = DispatchWorkItem {
                guard once.fire() else { return }
                conn.cancel()
                k.resume(throwing: LinkError.timeout(what))
            }
            LinkNet.queue.asyncAfter(deadline: .now() + timeout, execute: timer)
            body { r in
                guard once.fire() else { return }
                timer.cancel()
                k.resume(with: r)
            }
        }
    }

    func open(timeout: TimeInterval = 20) async throws {
        let conn = self.conn
        let _: Bool = try await wait("接続", timeout) { done in
            conn.stateUpdateHandler = { state in
                switch state {
                case .ready:
                    done(.success(true))
                case .failed(let e):
                    done(.failure(LinkError.io("\(e)")))
                case .waiting(let e):
                    // 鍵が合わないときは、待っても直らない
                    if case .tls = e {
                        conn.cancel()
                        done(.failure(LinkError.io("\(e)")))
                    }
                case .cancelled:
                    done(.failure(LinkError.closed("接続")))
                default:
                    break
                }
            }
            conn.start(queue: LinkNet.queue)
        }
    }

    func send(_ f: LinkFrame, timeout: TimeInterval = 30) async throws {
        let d = f.encoded
        let conn = self.conn
        let _: Bool = try await wait("送信", timeout) { done in
            conn.send(content: d, completion: .contentProcessed { e in
                if let e { done(.failure(LinkError.closed("\(e)"))) } else { done(.success(true)) }
            })
        }
        bytesOut += d.count
    }

    func receive(timeout: TimeInterval = 20) async throws -> LinkFrame {
        let conn = self.conn
        while ready.isEmpty {
            let d: Data = try await wait("受信", timeout) { done in
                conn.receive(minimumIncompleteLength: 1, maximumLength: 1 << 20) { data, _, _, error in
                    if let data, !data.isEmpty {
                        done(.success(data))
                    } else if let error {
                        done(.failure(LinkError.closed("\(error)")))
                    } else {
                        done(.failure(LinkError.closed("相手が閉じた")))
                    }
                }
            }
            bytesIn += d.count
            seen.value = ProcessInfo.processInfo.systemUptime
            ready += try parser.feed(d)
        }
        return ready.removeFirst()
    }

    /// 決まった種類が来るのを待つ。相手が断ってきたら、その理由を知らせる
    func expect(_ kind: LinkFrame.Kind, timeout: TimeInterval = 20) async throws -> LinkFrame {
        let f = try await receive(timeout: timeout)
        if f.kind == .bye { throw LinkError.refused(String(data: f.payload, encoding: .utf8) ?? "") }
        guard f.kind == kind else { throw LinkError.malformed("順番（\(f.kind) が来た）") }
        return f
    }

    func cancel() { conn.cancel() }

    /// 通っている道。住所そのものは記録しない（種類と、どのインターフェースかだけ）
    var path: [String: String] {
        var v: [String: String] = [:]
        guard let p = conn.currentPath else { return v }
        v["道"] = p.availableInterfaces.map { "\($0.name)(\($0.type))" }.joined(separator: " ")
        v["直接"] = (p.availableInterfaces.first?.name.hasPrefix("awdl") ?? false) ? "はい" : "いいえ"
        if p.isExpensive { v["従量"] = "はい" }
        if case .hostPort(let host, _)? = p.remoteEndpoint {
            switch host {
            case .ipv4(let a): v["相手"] = "IPv4" + (a.isLinkLocal ? " 近く専用" : "") + (a.isLoopback ? " 自分" : "")
            case .ipv6(let a): v["相手"] = "IPv6" + (a.isLinkLocal ? " 近く専用" : "") + (a.isLoopback ? " 自分" : "") + (a.interface.map { " \($0.name)" } ?? "")
            default: v["相手"] = "名前"
            }
        }
        return v
    }

    /// 暗号のようす（実際に決まった方式）。暗号なしの通信では空
    var tls: [String: String] {
        guard let m = conn.metadata(definition: NWProtocolTLS.definition) as? NWProtocolTLS.Metadata else { return [:] }
        let s = m.securityProtocolMetadata
        return [
            "暗号の版": String(format: "%04x", sec_protocol_metadata_get_negotiated_tls_protocol_version(s).rawValue),
            "暗号の方式": String(format: "%04x", sec_protocol_metadata_get_negotiated_tls_ciphersuite(s).rawValue),
        ]
    }
}

/// 鍵のかかる入れ物（別の流れから、待たずに読み書きするため）
final class LinkBoxed<T> {
    private let lock = NSLock()
    private var v: T
    init(_ v: T) { self.v = v }
    var value: T {
        get { lock.lock(); defer { lock.unlock() }; return v }
        set { lock.lock(); v = newValue; lock.unlock() }
    }
}

/// 1 本の通信から届くものを、1 か所で読み続けて箱に入れる。
/// 読む所を 1 つにしておくと、送っている最中でも、相手の「やめます」「休みます」にすぐ気づける
final class LinkPump {
    let ch: LinkChannel
    private let box = LinkInbox<LinkFrame>()
    private let lock = NSLock()
    private var goneWith: Error?
    private var onGone: ((Error) -> Void)?

    init(_ ch: LinkChannel) {
        self.ch = ch
        Task { [weak self, ch, box] in
            do {
                while true {
                    // 読む時間は区切らない（切れたかどうかは next の中で、届いた時刻から決める）
                    let f = try await ch.receive(timeout: 24 * 3600)
                    if f.kind == .bye || f.kind == .pause { self?.signal(LinkPump.meaning(f)) }
                    box.offer(f)
                }
            } catch {
                self?.signal(error)
                box.fail(error)
            }
        }
    }

    static func meaning(_ f: LinkFrame) -> LinkError {
        let why = String(data: f.payload, encoding: .utf8) ?? ""
        // 「休みます」の中身が switch なら、道の選び直しのための休み（すぐ戻ってくる）
        return f.kind == .pause ? .paused(why == "switch" ? "相手・道" : "相手") : .refused(why)
    }

    private func signal(_ e: Error) {
        lock.lock()
        if goneWith == nil { goneWith = e }
        let cb = onGone
        onGone = nil
        lock.unlock()
        cb?(e)
    }

    /// 相手が「やめます」「休みます」と言ってきた・切れた、のどれかが起きていれば、その中身
    var gone: Error? { lock.lock(); defer { lock.unlock() }; return goneWith }

    /// 相手がいなくなったら 1 回だけ呼ぶ（もういなければ、すぐ呼ぶ）
    func watch(_ cb: @escaping (Error) -> Void) {
        lock.lock()
        if let e = goneWith {
            lock.unlock()
            cb(e)
        } else {
            onGone = cb
            lock.unlock()
        }
    }

    func unwatch() {
        lock.lock(); defer { lock.unlock() }
        onGone = nil
    }

    /// 次のまとまり。idle 秒のあいだ相手から 1 バイトも届かなければ、切れたとみなして通信を閉じる。
    /// limit は全体の待ち時間（人の答えを待つときなど）
    func next(idle: TimeInterval, limit: TimeInterval = 24 * 3600) async throws -> LinkFrame {
        let t0 = ProcessInfo.processInfo.systemUptime
        while true {
            do {
                return try await box.take(timeout: min(idle, 2))
            } catch LinkError.timeout {
                let now = ProcessInfo.processInfo.systemUptime
                if now - ch.lastIn >= idle || now - t0 >= limit {
                    ch.cancel()
                    throw LinkError.timeout(now - t0 >= limit ? "相手の答え" : "相手の合図")
                }
            }
        }
    }

    /// 決まった種類が来るのを待つ。合図（wait・ping）は読み飛ばす。相手が断ってきたら、その理由を知らせる
    func expect(_ kind: LinkFrame.Kind, idle: TimeInterval, limit: TimeInterval = 24 * 3600) async throws -> LinkFrame {
        let t0 = ProcessInfo.processInfo.systemUptime
        while true {
            let f = try await next(idle: idle, limit: max(0.1, limit - (ProcessInfo.processInfo.systemUptime - t0)))
            switch f.kind {
            case .wait, .ping: continue
            case .bye, .pause: throw LinkPump.meaning(f)
            default:
                guard f.kind == kind else { throw LinkError.malformed("順番（\(f.kind) が来た）") }
                return f
            }
        }
    }
}

/// 届いたものを順に渡す箱。待つ人は 1 人だけ。
/// 「時間切れ」と「届いた」が同時に起きても、届いたものを落とさない（待つ人を外すのは、鍵の中でどちらか片方だけ）
final class LinkInbox<T> {
    private let lock = NSLock()
    private var items: [T] = []
    private var waiter: (id: Int, resume: (Result<T, Error>) -> Void)?
    private var nextID = 0
    private var failure: Error?

    /// もう届かないと分かったとき（待っている人を起こす）
    func fail(_ e: Error) {
        lock.lock()
        if failure == nil { failure = e }
        let w = waiter
        waiter = nil
        lock.unlock()
        w?.resume(.failure(e))
    }

    func offer(_ v: T) {
        lock.lock()
        if let w = waiter {
            waiter = nil
            lock.unlock()
            w.resume(.success(v))
        } else {
            items.append(v)
            lock.unlock()
        }
    }

    func take(timeout: TimeInterval) async throws -> T {
        try await withCheckedThrowingContinuation { (k: CheckedContinuation<T, Error>) in
            lock.lock()
            if !items.isEmpty {
                let v = items.removeFirst()
                lock.unlock()
                k.resume(returning: v)
                return
            }
            if let failure {
                lock.unlock()
                k.resume(throwing: failure)
                return
            }
            nextID += 1
            let id = nextID
            waiter = (id, { k.resume(with: $0) })
            lock.unlock()
            LinkNet.queue.asyncAfter(deadline: .now() + timeout) {
                self.lock.lock()
                guard let w = self.waiter, w.id == id else {
                    self.lock.unlock()
                    return
                }
                self.waiter = nil
                self.lock.unlock()
                w.resume(.failure(LinkError.timeout("相手の接続")))
            }
        }
    }
}

/// 窓口。service を渡すと、近くの端末から見えるように名前を出す
final class LinkListener {
    let listener: NWListener
    var onState: (String) -> Void = { _ in }
    private let handler: @Sendable (NWConnection) -> Void

    var port: UInt16 { listener.port?.rawValue ?? 0 }

    init(params: NWParameters, service: NWListener.Service?, handler: @escaping @Sendable (NWConnection) -> Void) throws {
        listener = try NWListener(using: params)
        listener.service = service
        self.handler = handler
    }

    func start(timeout: TimeInterval = 10) async throws {
        let listener = self.listener
        try await withCheckedThrowingContinuation { (k: CheckedContinuation<Void, Error>) in
            let once = LinkOnce()
            listener.stateUpdateHandler = { [weak self] s in
                self?.onState("\(s)")
                switch s {
                case .ready:
                    if once.fire() { k.resume() }
                case .failed(let e):
                    if once.fire() { k.resume(throwing: LinkError.io("\(e)")) }
                case .cancelled:
                    if once.fire() { k.resume(throwing: LinkError.closed("窓口")) }
                default:
                    break
                }
            }
            LinkNet.queue.asyncAfter(deadline: .now() + timeout) {
                guard once.fire() else { return }
                listener.cancel()
                k.resume(throwing: LinkError.timeout("窓口"))
            }
            listener.newConnectionHandler = handler
            listener.start(queue: LinkNet.queue)
        }
    }

    func setService(_ s: NWListener.Service?) { listener.service = s }

    func cancel() { listener.cancel() }
}

/// 近くの端末を探す
final class LinkBrowser {
    struct Peer {
        /// 受け取る側が、開くたびにでたらめに決める名札（端末に付けた名前ではない）
        let id: String
        /// 本人が入れた名前
        let name: String
        /// "phone" か "pad"
        let kind: String
        /// 続きの相手が見分けるための印（LinkFind）
        let tags: [String]
        let endpoint: NWEndpoint
        let interfaces: [NWInterface]
        /// 直接の道（ルーターを通らない）のインターフェース。見えていなければ nil
        var direct: NWInterface? { interfaces.first { $0.name.hasPrefix("awdl") } }
    }

    /// 周りに流す知らせ。本人が入れた名前と、iPhone か iPad かだけ
    static func txt(name: String, kind: String, tags: [String] = []) -> [String: String] {
        ["n": String(name.prefix(24)), "k": kind, "v": "2", "r": tags.suffix(LinkFind.maxTags).joined(separator: ",")]
    }

    private var browser: NWBrowser?
    var onChange: ([Peer]) -> Void = { _ in }
    var onState: (String) -> Void = { _ in }
    /// 「ローカルネットワーク」の許可が無いと分かったとき true、探せるようになったとき false
    var onDenied: (Bool) -> Void = { _ in }

    func start() {
        let p = NWParameters()
        p.includePeerToPeer = true
        let b = NWBrowser(for: .bonjourWithTXTRecord(type: LinkProto.pairService, domain: nil), using: p)
        b.stateUpdateHandler = { [weak self] s in
            self?.onState("\(s)")
            switch s {
            case .waiting(let e), .failed(let e):
                // -65570：この端末の設定で、近くの端末を探すことが許されていない
                if case .dns(let code) = e, code == -65570 { self?.onDenied(true) }
            case .ready:
                self?.onDenied(false)
            default:
                break
            }
        }
        b.browseResultsChangedHandler = { [weak self] results, _ in
            var peers: [Peer] = []
            for r in results {
                guard case .bonjour(let txt) = r.metadata, case .service(let id, _, _, _) = r.endpoint else { continue }
                let d = txt.dictionary
                guard d["v"] == "2" else { continue }
                let tags = (d["r"] ?? "").split(separator: ",").map(String.init)
                peers.append(Peer(id: id, name: d["n"] ?? "", kind: d["k"] ?? "", tags: tags, endpoint: r.endpoint, interfaces: r.interfaces))
            }
            self?.onChange(peers)
        }
        b.start(queue: LinkNet.queue)
        browser = b
    }

    func cancel() {
        browser?.cancel()
        browser = nil
    }
}

enum LinkMemory {
    /// このアプリが使っているメモリ（iOS が「使いすぎ」を決めるときに見る値）
    static func footprint() -> UInt64 {
        var info = task_vm_info_data_t()
        var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<integer_t>.size)
        let kr = withUnsafeMutablePointer(to: &info) {
            $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
                task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count)
            }
        }
        return kr == KERN_SUCCESS ? UInt64(info.phys_footprint) : 0
    }
}
#endif
