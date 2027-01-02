// 検査のための相手役。使い方：
//   linkpeer recv <置き場> [--hold 秒] [--name 名前]
//       近くから受け取る窓口を開く。6 桁には「同じ」、届くものには「受け取る」（--hold の秒数だけ待ってから）と答える。
//       前の回の受け取りかけがあれば「続きを受け取る」を押したことにする。届いたら、ファイルの大きさと SHA-256 を書いて終わる（0）
//   linkpeer send <置き場> (--from <受け取り済みのフォルダ> | --pattern <4MB の個数>) [--name 名前]
//       送りかけがあれば続きから。無ければ品を用意して、最初に見つかった相手へ送る。6 桁には「同じ」と答える。届いたら終わる（0）
//   linkpeer look <置き場> [--secs 秒]
//       近くに見えている相手の数を書き続けるだけ（何も送らない）
// 起きたことは、1 行ずつ JSON で標準出力に書く（{"t": 秒, "type": …}）。
import CryptoKit
import Foundation
import LinkKit

setvbuf(stdout, nil, _IOLBF, 0)
let began = Date()
let outLock = NSLock()
func say(_ d: [String: Any]) {
    var row = d
    row["t"] = (Date().timeIntervalSince(began) * 100).rounded() / 100
    outLock.lock(); defer { outLock.unlock() }
    if let j = try? JSONSerialization.data(withJSONObject: row, options: [.sortedKeys]), let s = String(data: j, encoding: .utf8) { print(s) }
}
func hx(_ d: Data) -> String { d.map { String(format: "%02x", $0) }.joined() }
func sha(_ url: URL) -> String {
    guard let h = try? FileHandle(forReadingFrom: url) else { return "" }
    defer { try? h.close() }
    var s = SHA256()
    while true {
        let part = h.readData(ofLength: 1 << 20)
        if part.isEmpty { break }
        s.update(data: part)
    }
    return s.finalize().map { String(format: "%02x", $0) }.joined()
}
func size(_ url: URL) -> Int {
    ((try? FileManager.default.attributesOfItem(atPath: url.path)[.size]) as? NSNumber)?.intValue ?? -1
}
func items(_ c: LinkCatalog) -> [[String: Any]] {
    c.items.map { ["kind": $0.kind, "name": $0.name, "note": $0.note, "size": Double($0.size)] }
}
func fail(_ why: String) -> Never {
    say(["type": "fail", "why": why])
    exit(2)
}

let args = Array(CommandLine.arguments.dropFirst())
guard args.count >= 2 else { fail("使い方: linkpeer recv|send|look <置き場> …") }
let mode = args[0]
let base = URL(fileURLWithPath: args[1], isDirectory: true)
func option(_ name: String) -> String? {
    guard let i = args.firstIndex(of: name), i + 1 < args.count else { return nil }
    return args[i + 1]
}
let myName = option("--name") ?? "Mac"
try? FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)

/// 進み具合は、0.5 秒に 1 度だけ書く
final class Pace {
    private var last = Date.distantPast
    private let lock = NSLock()
    func due() -> Bool {
        lock.lock(); defer { lock.unlock() }
        guard Date().timeIntervalSince(last) >= 0.5 else { return false }
        last = Date()
        return true
    }
}
let pace = Pace()
/// 送る側：どの転送を、もう送り始めたか
final class SendState {
    var tid: Data?
    var started = false
    let lock = NSLock()
}

if mode == "recv" {
    let hold = Double(option("--hold") ?? "0") ?? 0
    guard let desk = try? LinkDesk(config: .init(name: myName, kind: "pad", base: base.appendingPathComponent("in", isDirectory: true), freeSpace: { UInt64(50) << 30 })) else { fail("窓口を作れない") }
    desk.onEvent = { e in
        switch e {
        case .desk(let s):
            say(["type": "desk", "state": s])
        case .digits(let tid, let digits, let peer):
            say(["type": "digits", "tid": hx(tid), "digits": digits, "peer": peer])
            desk.answerDigits(true)
        case .offer(let tid, let peer, let catalog):
            say(["type": "offer", "tid": hx(tid), "peer": peer, "items": items(catalog), "total": Double(catalog.totalSize), "hold": hold])
            DispatchQueue.global().asyncAfter(deadline: .now() + hold) {
                say(["type": "consent", "tid": hx(tid)])
                desk.answerOffer(.accept(skip: []))
            }
        case .withdrawn(let tid):
            say(["type": "withdrawn", "tid": hx(tid)])
        case .receiving(let tid, let got, let total, let direct):
            say(["type": "receiving", "tid": hx(tid), "got": Double(got), "total": Double(total), "direct": direct])
        case .progress(let tid, let got, let total):
            if pace.due() { say(["type": "progress", "tid": hx(tid), "got": Double(got), "total": Double(total)]) }
        case .peerPaused(let tid, let switching):
            say(["type": "peerPaused", "tid": hx(tid), "switching": switching])
        case .lost(let tid):
            say(["type": "lost", "tid": hx(tid)])
        case .wantsResume(let tid, let peer):
            say(["type": "wantsResume", "tid": hx(tid), "peer": peer])
            desk.allowResume(tid)
        case .ended(let tid, let why):
            say(["type": "ended", "tid": hx(tid), "why": why])
            exit(3)
        case .arrived(let tid, let dir):
            var files: [[String: Any]] = []
            for n in ["0", "1"] {
                let f = dir.appendingPathComponent(n)
                if FileManager.default.fileExists(atPath: f.path) { files.append(["file": n, "size": size(f), "sha": sha(f)]) }
            }
            let rows = (try? JSONSerialization.jsonObject(with: Data(contentsOf: dir.appendingPathComponent("items.json")))) ?? NSNull()
            say(["type": "arrived", "tid": hx(tid), "dir": dir.path, "files": files, "rows": rows])
            exit(0)
        }
    }
    let kept = desk.kept()
    say(["type": "start", "mode": "recv", "kept": kept.map { ["tid": hx($0.tid), "consented": $0.consented, "have": Double($0.have)] as [String: Any] }, "arrived": desk.arrived().map { $0.lastPathComponent }])
    Task {
        do {
            try await desk.open()
            say(["type": "opened"])
            // 開き直したあとの続きは、人が「続きを受け取る」を押したことにする
            for k in kept where k.consented { desk.allowResume(k.tid) }
        } catch {
            fail("窓口を開けない \(error)")
        }
    }
    dispatchMain()
} else if mode == "send" {
    guard let sender = try? LinkSender(config: .init(name: myName, base: base.appendingPathComponent("out", isDirectory: true))) else { fail("送る用意ができない") }
    let st = SendState()
    sender.onEvent = { e in
        switch e {
        case .peers(let list):
            say(["type": "peers", "peers": list.map { ["id": $0.id, "name": $0.name, "kind": $0.kind] }])
            st.lock.lock()
            let go = !st.started && st.tid != nil && !list.isEmpty
            if go { st.started = true }
            let tid = st.tid
            st.lock.unlock()
            if go, let tid, let first = list.first {
                say(["type": "startTo", "peer": first.id, "ok": sender.start(tid, peer: first.id)])
            }
        case .denied(let on):
            say(["type": "denied", "denied": on])
        case .state(let tid, let s):
            say(["type": "state", "tid": hx(tid), "state": s])
        case .digits(let tid, let digits, let peer):
            say(["type": "digits", "tid": hx(tid), "digits": digits, "peer": peer])
            sender.answerDigits(true)
        case .path(let tid, let direct):
            say(["type": "path", "tid": hx(tid), "direct": direct])
        case .progress(let tid, let sent, let total, _, _):
            if pace.due() { say(["type": "progress", "tid": hx(tid), "sent": Double(sent), "total": Double(total)]) }
        case .advice(let tid, let a):
            say(["type": "advice", "tid": hx(tid), "advice": "\(a)"])
        case .peerPaused(let tid):
            say(["type": "peerPaused", "tid": hx(tid)])
        case .lost(let tid):
            say(["type": "lost", "tid": hx(tid)])
        case .done(let tid, let already):
            say(["type": "done", "tid": hx(tid), "already": already, "pending": sender.pending().count])
            exit(0)
        case .needRestart(let tid):
            say(["type": "needRestart", "tid": hx(tid)])
            exit(4)
        case .stopped(let tid, let why, let resumable):
            say(["type": "stopped", "tid": hx(tid), "why": why, "resumable": resumable])
            exit(3)
        }
    }
    let pending = sender.pending()
    say(["type": "start", "mode": "send", "pending": pending.map { ["tid": hx($0.tid), "paired": $0.paired, "left": $0.left] as [String: Any] }])
    if let kept = pending.first(where: { $0.paired }) {
        // 送りかけがある：続きから（相手は、続きの鍵で見分ける）
        st.lock.lock(); st.tid = kept.tid; st.started = true; st.lock.unlock()
        say(["type": "resume", "tid": hx(kept.tid), "ok": sender.start(kept.tid, peer: nil)])
    } else {
        var list: [LinkOutbox.Item] = []
        if let from = option("--from") {
            // 前に受け取ったもの（アプリが送ってきた図面と記録）を、そのまま送り返す
            let dir = URL(fileURLWithPath: from, isDirectory: true)
            guard let data = try? Data(contentsOf: dir.appendingPathComponent("items.json")),
                  let rows = try? JSONSerialization.jsonObject(with: data) as? [[String: String]] else { fail("items.json が読めない") }
            for r in rows where r["skipped"] == nil {
                list.append(.init(kind: r["kind"] ?? "", name: r["name"] ?? "", note: r["note"] ?? "", file: dir.appendingPathComponent(r["file"] ?? "")))
            }
        } else if let n = Int(option("--pattern") ?? "") {
            // 決まった模様の 4MB × n を 2 つ（アプリの側の検査と同じ模様）
            var one = Data(count: 4 << 20)
            one.withUnsafeMutableBytes { (p: UnsafeMutableRawBufferPointer) in
                for i in 0..<p.count { p[i] = UInt8(truncatingIfNeeded: i &* 31 &+ (i >> 8) &* 17 &+ 7) }
            }
            let tmp = base.appendingPathComponent("tmp", isDirectory: true)
            try? FileManager.default.createDirectory(at: tmp, withIntermediateDirectories: true)
            for (i, kind) in ["drawing", "records"].enumerated() {
                let f = tmp.appendingPathComponent("item\(i)")
                FileManager.default.createFile(atPath: f.path, contents: nil)
                guard let h = try? FileHandle(forWritingTo: f) else { fail("書けない") }
                for _ in 0..<n { h.write(one) }
                try? h.close()
                list.append(.init(kind: kind, name: i == 0 ? "big.jww" : "big.zip", note: "sim", file: f))
            }
        } else {
            fail("--from か --pattern が要る")
        }
        guard !list.isEmpty else { fail("送る品が無い") }
        do {
            let o = try sender.prepare(list, move: false)
            st.lock.lock(); st.tid = o.tid; st.lock.unlock()
            say(["type": "prepared", "tid": hx(o.tid), "items": items(o.catalog), "total": Double(o.catalog.totalSize)])
        } catch {
            fail("用意できない \(error)")
        }
        sender.browse()
    }
    dispatchMain()
} else if mode == "look" {
    // 近くに見えている相手の数を書き続けるだけ（何も送らない）。--secs 秒で終わる
    guard let sender = try? LinkSender(config: .init(name: myName, base: base.appendingPathComponent("out", isDirectory: true))) else { fail("探す用意ができない") }
    sender.onEvent = { e in
        if case .peers(let list) = e { say(["type": "peers", "n": list.count, "names": list.map { $0.name }]) }
        if case .denied = e { say(["type": "denied"]) }
    }
    say(["type": "start", "mode": "look"])
    sender.browse()
    DispatchQueue.main.asyncAfter(deadline: .now() + (Double(option("--secs") ?? "") ?? 60)) { exit(0) }
    dispatchMain()
} else {
    fail("知らない手順 \(mode)")
}
