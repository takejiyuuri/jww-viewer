import SwiftUI
import UIKit

@main
struct LinkTestApp: App {
    @StateObject private var model = AppModel()
    @Environment(\.scenePhase) private var phase

    var body: some Scene {
        WindowGroup {
            RootView()
                .environmentObject(model)
                .onChange(of: phase) { model.phase($0) }
        }
    }
}

struct RootView: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        NavigationView {
            Group {
                if let t = model.selfTest {
                    ScrollView { Text(t).padding() }
                } else if model.started {
                    MainView()
                } else {
                    IntroView()
                }
            }
            .navigationTitle("通信テスト")
            .navigationBarTitleDisplayMode(.inline)
        }
        .navigationViewStyle(.stack)
        .sheet(isPresented: Binding(get: { model.snap.digits != nil }, set: { _ in })) {
            DigitsView(digits: model.snap.digits ?? "")
                .environmentObject(model)
                .interactiveDismissDisabled()
        }
    }
}

/// はじめの説明。ここで「始める」を押すまでは、近くの端末を探さない（iOS の許可の窓も出ない）
struct IntroView: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                Text("ミテハカール通信テスト").font(.title2).bold()
                Text("近くの iPhone・iPad どうしを直接つないで、図面のかわりの試験用の中身を送り合い、うまく届くかを調べるアプリです。実際の図面や記録は使いません。")
                Text("この端末：\(LinkModels.name(model.device.model))（\(model.device.os)）").foregroundColor(.secondary)
                Divider()
                Text("「始める」を押すと、次の窓が出ます。").bold()
                Text("“通信テスト”がローカルネットワーク上のデバイスの検索および接続を求めています").padding(10).background(Color(.secondarySystemBackground)).cornerRadius(8)
                if model.denyFirst {
                    Label("この端末では、まず「許可しない」を押してください。", systemImage: "hand.raised.fill").font(.headline).foregroundColor(.orange)
                    Text("許可しなかったときにアプリが正しく案内できるかを、この端末で試します。そのあと、画面の案内どおりに「設定」で許可を入れ直します。")
                } else {
                    Label("この端末では「許可」を押してください。", systemImage: "checkmark.circle.fill").font(.headline).foregroundColor(.green)
                }
                Button(action: { model.begin() }) {
                    Text("始める").font(.headline).frame(maxWidth: .infinity).padding(.vertical, 6)
                }
                .buttonStyle(.borderedProminent)
                .padding(.top, 8)
            }
            .padding()
        }
    }
}

struct MainView: View {
    @EnvironmentObject var model: AppModel
    @State private var share: [URL] = []
    @State private var showShare = false
    @State private var copied = false
    @State private var showLog = false

    var s: LinkRunner.Snapshot { model.snap }

    var body: some View {
        List {
            if let p = model.problem { Section { Text(p).foregroundColor(.red) } }

            Section(header: Text("次にすること")) {
                Text(model.next).font(.headline)
                if s.denied {
                    Text("「設定」→「プライバシーとセキュリティ」→「ローカルネットワーク」→「通信テスト」を入にして、このアプリに戻ってください。")
                    Button("「設定」を開く") {
                        if let u = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(u) }
                    }
                }
            }

            Section(header: Text("いましていること")) {
                HStack(spacing: 10) {
                    if s.running != nil { ProgressView() }
                    Text(s.status)
                }
                if !s.detail.isEmpty { Text(s.detail).font(.subheadline).foregroundColor(.secondary) }
                if s.guide != nil { Button("この試験をやめる", role: .destructive) { model.cancelManual() } }
            }

            Section(header: Text("この端末と、近くの端末")) {
                row(LinkModels.name(s.device.model) + "（この端末）", "OS \(s.device.os)・Wi-Fi のルーター \(s.env.infra ? "あり" : "なし")・携帯回線 \(s.env.cell ? "あり" : "なし")")
                ForEach(s.peers) { p in
                    row(LinkModels.name(p.model), "OS \(p.os)・Wi-Fi のルーター \(p.env.infra ? "あり" : "なし")・携帯回線 \(p.env.cell ? "あり" : "なし")\(p.direct ? "・直接の道あり" : "")\(p.busy ? "・試験中" : "")")
                }
                if s.peers.isEmpty { Text("まだ見えていません").foregroundColor(.secondary) }
            }

            Section(header: Text("自動の試験"), footer: Text("3 台ともこの画面のまま、近くに置いておくと進みます。アプリを閉じても、開き直せば続きから進みます。")) {
                Toggle("自動で進める", isOn: Binding(get: { s.auto }, set: { model.setAuto($0) }))
                ForEach([LinkCond.infra, .cell, .none], id: \.self) { c in
                    let list = s.blocks.filter { $0.cond == c }
                    let done = list.reduce(0) { $0 + $1.done }, all = list.reduce(0) { $0 + $1.all }, failed = list.reduce(0) { $0 + $1.failed }
                    DisclosureGroup {
                        ForEach(list) { b in
                            HStack {
                                VStack(alignment: .leading) {
                                    Text("\(model.name(b.from)) → \(model.name(b.to))").font(.subheadline)
                                    Text("\(b.done)／\(b.all)" + (b.failed > 0 ? "・うまくいかなかった \(b.failed)" : "")).font(.caption).foregroundColor(b.failed > 0 ? .orange : .secondary)
                                }
                                Spacer()
                                if b.failed > 0, b.done == b.all, b.from == s.device.id {
                                    Button("やり直す") { model.redo(b.id) }.buttonStyle(.bordered)
                                }
                            }
                        }
                    } label: {
                        HStack {
                            Image(systemName: all > 0 && done == all ? (failed == 0 ? "checkmark.circle.fill" : "exclamationmark.circle.fill") : "circle")
                                .foregroundColor(all > 0 && done == all ? (failed == 0 ? .green : .orange) : .secondary)
                            VStack(alignment: .leading) {
                                Text(c.title)
                                Text(all == 0 ? "相手が見えると数が出ます" : "\(done)／\(all)" + (failed > 0 ? "・うまくいかなかった \(failed)" : "")).font(.caption).foregroundColor(.secondary)
                            }
                        }
                    }
                }
            }

            Section(header: Text("人が操作する試験"), footer: Text("送る側にする端末で「始める」を押します。出てくる案内のとおりに操作してください。")) {
                ForEach(LinkManual.allCases, id: \.self) { t in
                    VStack(alignment: .leading, spacing: 6) {
                        Text(t.title)
                        ForEach(s.manual.filter { $0.test == t }) { m in
                            HStack {
                                Image(systemName: m.ok == nil ? "circle" : (m.ok! ? "checkmark.circle.fill" : "xmark.circle.fill"))
                                    .foregroundColor(m.ok == nil ? .secondary : (m.ok! ? .green : .red))
                                Text("\(model.name(m.peer)) へ").font(.subheadline)
                                Spacer()
                                Button(m.ok == nil ? "始める" : "もう一度") { model.startManual(t, m.peer) }
                                    .buttonStyle(.bordered)
                                    .disabled(s.running != nil || !s.peers.contains { $0.id == m.peer && !$0.busy })
                            }
                        }
                        if s.manual.filter({ $0.test == t }).isEmpty { Text("相手が見えると始められます").font(.caption).foregroundColor(.secondary) }
                    }
                    .padding(.vertical, 2)
                }
            }

            Section(header: Text("結果"), footer: Text("3 台の結果は自動で 1 つにまとまるので、どれか 1 台から書き出せば足ります。")) {
                Button(copied ? "コピーしました" : "結果のまとめをコピーする") {
                    Task {
                        UIPasteboard.general.string = await model.summary()
                        copied = true
                    }
                }
                Button("結果をファイルに書き出す") {
                    Task {
                        share = await model.exportFiles()
                        showShare = !share.isEmpty
                    }
                }
            }

            Section {
                DisclosureGroup("こまかい動きの記録", isExpanded: $showLog) {
                    ForEach(Array(s.log.suffix(60).reversed().enumerated()), id: \.offset) { _, line in
                        Text(line).font(.caption2).foregroundColor(.secondary)
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .sheet(isPresented: $showShare) { ShareSheet(items: share) }
    }

    func row(_ a: String, _ b: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(a)
            Text(b).font(.caption).foregroundColor(.secondary)
        }
    }
}

/// 6 桁の見比べ
struct DigitsView: View {
    @EnvironmentObject var model: AppModel
    let digits: String

    var body: some View {
        VStack(spacing: 24) {
            Text("相手の端末と、同じ数字ですか").font(.title3).bold()
            Text(digits.prefix(3) + " " + digits.suffix(3))
                .font(.system(size: 56, weight: .bold, design: .monospaced))
                .minimumScaleFactor(0.5)
                .lineLimit(1)
            Text("2 台の画面を見比べてください。30 秒たつと、自動で「ちがう」になります。").font(.subheadline).foregroundColor(.secondary).multilineTextAlignment(.center)
            HStack(spacing: 16) {
                Button(action: { model.answer(false) }) { Text("ちがう").font(.headline).frame(maxWidth: .infinity).padding(.vertical, 8) }
                    .buttonStyle(.bordered)
                Button(action: { model.answer(true) }) { Text("同じ").font(.headline).frame(maxWidth: .infinity).padding(.vertical, 8) }
                    .buttonStyle(.borderedProminent)
            }
        }
        .padding(24)
    }
}

struct ShareSheet: UIViewControllerRepresentable {
    let items: [URL]
    func makeUIViewController(context: Context) -> UIActivityViewController { UIActivityViewController(activityItems: items, applicationActivities: nil) }
    func updateUIViewController(_ c: UIActivityViewController, context: Context) {}
}
