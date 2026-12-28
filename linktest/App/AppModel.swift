import Foundation
import Network
import SwiftUI
import UIKit

/// 画面と進行役（LinkRunner）のあいだ
@MainActor
final class AppModel: ObservableObject {
    @Published var snap = LinkRunner.Snapshot()
    @Published var started = false
    @Published var problem: String?
    @Published var selfTest: String?

    let device: LinkDevice
    private var runner: LinkRunner?
    private var browser: LinkBrowser?
    private let wifi = NWPathMonitor(requiredInterfaceType: .wifi)
    private let cell = NWPathMonitor(requiredInterfaceType: .cellular)
    private var hasWifi = false
    private var hasCell = false
    private var active = true

    init() {
        let d = UserDefaults.standard
        // 端末の名前や固有の番号は使わない。入れたときに 1 回だけ作る乱数で見分ける
        var id = d.string(forKey: "linktest.id") ?? ""
        if id.isEmpty {
            id = randomBytes(4).hex
            d.set(id, forKey: "linktest.id")
        }
        device = LinkDevice(id: id, model: AppModel.modelCode(), os: UIDevice.current.systemVersion)
        snap.device = device
        let args = ProcessInfo.processInfo.arguments
        if args.contains("-selftest") {
            started = true
            Task { await runSelfTest() }
        } else if d.bool(forKey: "linktest.intro") || args.contains("-demo") {
            begin()
        }
    }

    nonisolated static func modelCode() -> String {
        if let sim = ProcessInfo.processInfo.environment["SIMULATOR_MODEL_IDENTIFIER"] { return sim }
        var u = utsname()
        uname(&u)
        return withUnsafeBytes(of: &u.machine) { String(decoding: $0.prefix { $0 != 0 }, as: UTF8.self) }
    }

    /// この端末は、最初に「許可しない」を押してもらう端末か
    var denyFirst: Bool { LinkModels.denyFirst(device.model) }

    /// はじめの説明を読んで「始める」を押した。ここで初めて近くの端末を探す（iOS が許可を聞いてくる）
    func begin() {
        guard runner == nil else { return }
        UserDefaults.standard.set(true, forKey: "linktest.intro")
        started = true
        UIApplication.shared.isIdleTimerDisabled = true
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("linktest", isDirectory: true)
        try? FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)
        UIDevice.current.isBatteryMonitoringEnabled = true
        var config = LinkRunner.Config(device: device, base: base)
        config.probe = { ["電池 %": String(Int(UIDevice.current.batteryLevel * 100))] }
        let r = LinkRunner(config: config)
        runner = r
        Task {
            await r.setHandlers(onUpdate: { [weak self] s in Task { @MainActor in self?.snap = s } })
            do { try await r.start() } catch { problem = "始められませんでした：\(error)" }
            startBrowser()
            startMonitors()
        }
    }

    private func startBrowser() {
        browser?.cancel()
        let b = LinkBrowser()
        b.onChange = { [weak self] peers in
            let list = peers.map { LinkRunner.Peer(ad: $0.ad, pair: $0.endpoint, direct: $0.direct, data: nil) }
            Task { await self?.runner?.setPeers(list) }
        }
        b.onDenied = { [weak self] d in Task { await self?.runner?.setDenied(d) } }
        b.start()
        browser = b
    }

    private func startMonitors() {
        wifi.pathUpdateHandler = { [weak self] p in Task { @MainActor in self?.hasWifi = p.status == .satisfied; self?.pushEnv() } }
        cell.pathUpdateHandler = { [weak self] p in Task { @MainActor in self?.hasCell = p.status == .satisfied; self?.pushEnv() } }
        wifi.start(queue: LinkNet.queue)
        cell.start(queue: LinkNet.queue)
        pushEnv()
    }

    private func pushEnv() {
        let e = LinkEnv(infra: hasWifi, cell: hasCell)
        Task { await runner?.setEnv(e) }
    }

    func phase(_ p: ScenePhase) {
        guard let r = runner else { return }
        if p == .active, !active {
            active = true
            Task {
                await r.setPhase("前")
                await r.restartHost()
                startBrowser()
            }
        } else if p == .background, active {
            active = false
            Task { await r.setPhase("裏") }
        }
    }

    func answer(_ same: Bool) { Task { await runner?.answer(same) } }
    func setAuto(_ on: Bool) { Task { await runner?.setAuto(on) } }
    func startManual(_ t: LinkManual, _ peer: String) { Task { await runner?.startManual(t, peer: peer) } }
    func cancelManual() { Task { await runner?.cancelManual() } }
    func redo(_ key: String) { Task { await runner?.redo(key) } }

    func summary() async -> String { await runner?.summary() ?? "" }

    /// 書き出すファイル（まとめの文と、全部の記録）
    func exportFiles() async -> [URL] {
        guard let r = runner else { return [] }
        let dir = FileManager.default.temporaryDirectory
        let a = dir.appendingPathComponent("通信テスト_結果のまとめ.txt"), b = dir.appendingPathComponent("通信テスト_全部の記録.json")
        try? Data(await r.summary().utf8).write(to: a)
        try? await r.exportJSON().write(to: b)
        return [a, b]
    }

    func name(_ id: String) -> String {
        if id == device.id { return LinkModels.name(device.model) + "（この端末）" }
        if let p = snap.peers.first(where: { $0.id == id }) { return LinkModels.name(p.model) }
        return "端末 \(id.prefix(4))"
    }

    /// いまの 3 台の通信のようすで、その条件の試験を進められるか
    private func runnable(_ c: LinkCond) -> Bool {
        var envs = [device.id: snap.env]
        for p in snap.peers { envs[p.id] = p.env }
        return snap.blocks.contains { b in
            guard b.cond == c, b.done < b.all, let x = envs[b.from], let y = envs[b.to] else { return false }
            return LinkCond(x, y) == c
        }
    }

    /// 次に人がすること
    var next: String {
        if snap.denied { return "この端末の「設定」で、近くの端末を探すことを許可してください（下のボタン）。" }
        if snap.peers.count < 2 { return "3 台ともこのアプリを開いて、近くに置いてください。いま見えている相手：\(snap.peers.count) 台" }
        if let c = [LinkCond.infra, .cell, .none].first(where: { runnable($0) }) {
            return "このまま置いておいてください。自動で進みます。（いまの条件：\(c.title)）"
        }
        let left: (LinkCond) -> Bool = { c in self.snap.blocks.contains { $0.cond == c && $0.done < $0.all } }
        let anyInfra = snap.env.infra || snap.peers.contains { $0.env.infra }
        let anyCell = snap.env.cell || snap.peers.contains { $0.env.cell }
        if left(.infra) { return "3 台とも、家の Wi-Fi につないでください。" }
        if left(.cell) || left(.none), anyInfra {
            return "次は、3 台とも Wi-Fi のルーターから切ってください（手順書の「2回目」）。"
        }
        if left(.none), anyCell {
            return "次は、iPhone の「モバイルデータ通信」も切ってください（手順書の「3回目」）。"
        }
        if left(.infra) || left(.cell) || left(.none) {
            return "いまの 3 台でできる自動の試験は終わりました。下の「人が操作する試験」と「結果」へ進んでください。"
        }
        return "自動の試験は全部終わりました。下の「人が操作する試験」と「結果」へ進んでください。"
    }

    // MARK: 自動の通し検査（シミュレーターで、アプリそのものが動くことを見る）

    private func runSelfTest() async {
        let text = await SelfTest.run()
        selfTest = text
        print(text)
        fflush(stdout)
        try? await Task.sleep(nanoseconds: 500_000_000)
        exit(text.contains("SELFTEST OK") ? 0 : 1)
    }
}

/// 同じアプリの中に 2 台ぶんの進行役を立てて、家の Wi-Fi の条件の予定を最後まで流す（送る量は小さくしてある）
enum SelfTest {
    final class Wire {
        let lock = NSLock()
        var ads: [String: LinkAd] = [:]
        var ports: [String: UInt16] = [:]
        var runners: [String: LinkRunner] = [:]

        func push() {
            lock.lock()
            let (rs, ads, ports) = (runners, self.ads, self.ports)
            lock.unlock()
            for (id, r) in rs {
                var list: [LinkRunner.Peer] = []
                for (other, ad) in ads where other != id {
                    guard let port = ports[other], let p = NWEndpoint.Port(rawValue: port) else { continue }
                    list.append(LinkRunner.Peer(ad: ad, pair: .hostPort(host: "127.0.0.1", port: p), direct: nil,
                                                data: { _, q in .hostPort(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: q)!) }))
                }
                let peers = list
                Task { await r.setPeers(peers) }
            }
        }
    }

    static func run() async -> String {
        LinkNet.loopbackOnly = true
        let os = await MainActor.run { UIDevice.current.systemVersion }
        let wire = Wire()
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("selftest-\(randomBytes(4).hex)", isDirectory: true)
        do {
            for id in ["a", "b"] {
                let base = root.appendingPathComponent(id, isDirectory: true)
                try FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)
                var c = LinkRunner.Config(device: LinkDevice(id: id, model: AppModel.modelCode(), os: os), base: base)
                c.advertise = false
                c.scale = 0.02
                c.chunk = 16 << 10
                c.tick = 0.05
                c.timeout = 8
                c.gatePause = 0.3
                let r = LinkRunner(config: c)
                await r.setHandlers(onUpdate: { _ in }, onAd: { a in
                    wire.lock.lock(); wire.ads[id] = a; wire.lock.unlock()
                    wire.push()
                })
                try await r.start()
                let port = await r.port
                wire.lock.lock(); wire.runners[id] = r; wire.ports[id] = port; wire.lock.unlock()
            }
            wire.push()
            for r in wire.runners.values { await r.setEnv(LinkEnv(infra: true, cell: false)) }
            let blocks = LinkPlan.order(ids: ["a", "b"]).filter { $0.cond == .infra }
            let until = Date().addingTimeInterval(150)
            var all = LinkJournal()
            while Date() < until {
                all = LinkJournal()
                for r in wire.runners.values { all.merge(await r.snapshotJournal()) }
                if blocks.allSatisfy({ all.finished($0) }) { break }
                try await Task.sleep(nanoseconds: 300_000_000)
            }
            var done = 0, failed: [String] = []
            for b in blocks {
                let p = all.progress(b)
                done += p.done
                for s in LinkPlan.steps(b.cond) { for n in 1...s.count {
                    let id = LinkPlan.recordID(b, s, n)
                    if let r = all.current(b, id) { if !r.ok { failed.append("\(id) \(r.v)") } } else { failed.append("まだ \(id)") }
                } }
            }
            let tls = Set(all.records.values.compactMap { r in r.v["暗号の版"].map { "\($0)/\(r.v["暗号の方式"] ?? "")" } })
            for r in wire.runners.values { await r.stop() }
            try? FileManager.default.removeItem(at: root)
            if failed.isEmpty { return "SELFTEST OK \(done) 回・暗号 \(tls.sorted().joined(separator: ","))・\(AppModel.modelCode())・iOS \(os)" }
            return "SELFTEST NG \(failed.count) 件\n" + failed.prefix(10).joined(separator: "\n")
        } catch {
            return "SELFTEST NG \(error)"
        }
    }
}
