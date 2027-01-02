#if canImport(Network)
import Foundation
import Network

/// 間に入って通信を中継し、合図で流れを止める（検査のためだけの道具）。
/// 止めても通信は閉じない。アプリが急に消えて、切れたことが相手に伝わらないときのかわり
final class FreezeRelay {
    private let lock = NSLock()
    private var stopped = false
    private var listener: NWListener!
    private var conns: [NWConnection] = []
    private let target: UInt16
    private let q = DispatchQueue(label: "linkkit.freeze")

    var port: UInt16 { listener.port?.rawValue ?? 0 }
    var frozen: Bool { lock.lock(); defer { lock.unlock() }; return stopped }

    init(target: UInt16) throws {
        self.target = target
        let p = NWParameters.tcp
        p.requiredInterfaceType = .loopback
        listener = try NWListener(using: p)
        let ready = DispatchSemaphore(value: 0)
        listener.stateUpdateHandler = { if case .ready = $0 { ready.signal() } }
        listener.newConnectionHandler = { [unowned self] a in
            let p = NWParameters.tcp
            p.requiredInterfaceType = .loopback
            let b = NWConnection(to: .hostPort(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: self.target)!), using: p)
            self.lock.lock()
            self.conns += [a, b]
            self.lock.unlock()
            a.start(queue: self.q); b.start(queue: self.q)
            self.pump(a, b)
            self.pump(b, a)
        }
        listener.start(queue: q)
        guard ready.wait(timeout: .now() + 5) == .success else { throw NSError(domain: "FreezeRelay", code: 1) }
    }

    private func pump(_ from: NWConnection, _ to: NWConnection) {
        from.receive(minimumIncompleteLength: 1, maximumLength: 1 << 16) { [weak self] data, _, complete, error in
            guard let self, !self.frozen else { return }
            if let d = data, !d.isEmpty {
                to.send(content: d, completion: .contentProcessed { _ in self.pump(from, to) })
            } else if complete || error != nil {
                to.cancel()
            } else {
                self.pump(from, to)
            }
        }
    }

    /// 流れを止める（閉じない）
    func freeze() {
        lock.lock()
        stopped = true
        lock.unlock()
    }

    func stop() {
        freeze()
        listener.cancel()
        lock.lock()
        let all = conns
        lock.unlock()
        all.forEach { $0.cancel() }
    }
}
#endif
