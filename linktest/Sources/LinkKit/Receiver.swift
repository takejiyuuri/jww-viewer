import Foundation
#if canImport(CryptoKit)
import CryptoKit
#else
import Crypto
#endif

/// 受け取り側の置き場。届いた区切りを確かめてからファイルに足し、全部そろったときだけ「受け取り済み」へまとめて移す。
/// 途中のものは transfers/<番号>/ に残り、アプリが強制終了しても、続きから受け取れる。
final class LinkReceiver {
    enum Put: Equatable { case ok, dup, order, bad }

    /// 途中のまま残してよい時間。過ぎたものは捨てる
    static let keepSeconds: TimeInterval = 24 * 3600

    private struct Saved: Codable {
        var bind: Data
        var key: Data
        var catalog: Data
        var created: Date
    }

    private final class Job {
        let catalog: LinkCatalog
        let dir: URL
        var have: [Int]
        var hashers: [SHA256]
        var handles: [FileHandle?]
        init(catalog: LinkCatalog, dir: URL) {
            self.catalog = catalog; self.dir = dir
            have = catalog.items.map { _ in 0 }
            hashers = catalog.items.map { _ in SHA256() }
            handles = catalog.items.map { _ in nil }
        }
    }

    let base: URL
    private var job: Job?
    private let fm = FileManager.default

    init(base: URL) throws {
        self.base = base
        try fm.createDirectory(at: transfers, withIntermediateDirectories: true)
        try fm.createDirectory(at: doneDir, withIntermediateDirectories: true)
    }

    private var transfers: URL { base.appendingPathComponent("transfers", isDirectory: true) }
    var doneDir: URL { base.appendingPathComponent("done", isDirectory: true) }
    private func dir(_ tid: Data) -> URL { transfers.appendingPathComponent(tid.hex, isDirectory: true) }
    private func part(_ dir: URL, _ n: Int) -> URL { dir.appendingPathComponent("item-\(n).part") }

    /// いま受け取っている区切りの数（品ごと）
    var have: [Int] { job?.have ?? [] }

    func knows(_ tid: Data) -> Bool { fm.fileExists(atPath: dir(tid).appendingPathComponent("job.json").path) }

    /// 途中のまま残っている転送の番号
    func kept() -> [Data] {
        ((try? fm.contentsOfDirectory(atPath: transfers.path)) ?? []).compactMap { Data(hex: $0) }.filter { knows($0) }
    }

    private func load(_ tid: Data) throws -> Saved {
        do { return try JSONDecoder().decode(Saved.self, from: Data(contentsOf: dir(tid).appendingPathComponent("job.json"))) }
        catch { throw LinkError.refused("知らない転送") }
    }

    /// 続きを頼まれたときに使う鍵（この転送を始めた相手しか持っていない）
    func resumeKey(_ tid: Data) throws -> Data { try load(tid).key }

    /// 新しい受け取りを始める。同じ番号がすでにあれば断る
    func start(_ c: LinkCatalog, key: Data, now: Date = Date()) throws {
        close()
        let d = dir(c.tid)
        guard !fm.fileExists(atPath: d.path), !fm.fileExists(atPath: doneDir.appendingPathComponent(c.tid.hex).path) else { throw LinkError.refused("同じ番号") }
        try fm.createDirectory(at: d, withIntermediateDirectories: true)
        let saved = Saved(bind: c.bind, key: key, catalog: c.encoded(), created: now)
        try JSONEncoder().encode(saved).write(to: d.appendingPathComponent("job.json"), options: .atomic)
        for n in c.items.indices { _ = fm.createFile(atPath: part(d, n).path, contents: nil) }
        job = Job(catalog: c, dir: d)
    }

    /// 続きを受け取る。目録が前と 1 つでも違う・相手の印が合わないときは断り、途中のものには触らない。
    /// 残っている区切りは読み直して確かめ、こわれた所から後ろは捨てる。戻り値は、品ごとの「ここまで持っている」数
    func resume(_ c: LinkCatalog, na: Data, nb: Data, proof: Data) throws -> [Int] {
        close()
        let saved = try load(c.tid)
        guard sameBytes(saved.bind, c.bind) else { throw LinkError.refused("目録ちがい") }
        guard sameBytes(LinkCatalog.prove(key: saved.key, role: "send", na: na, nb: nb, catalog: c), proof) else { throw LinkError.refused("相手ちがい") }
        let j = Job(catalog: c, dir: dir(c.tid))
        for (n, item) in c.items.enumerated() {
            let url = part(j.dir, n)
            if !fm.fileExists(atPath: url.path) { _ = fm.createFile(atPath: url.path, contents: nil) }
            let h = try FileHandle(forReadingFrom: url)
            var good = 0
            var bytes: UInt64 = 0
            var hasher = SHA256()
            while good < item.sums.count {
                let want = Int(min(UInt64(c.chunk), item.size - UInt64(good) * UInt64(c.chunk)))
                // 空の品（0 バイト）は、受け取ったかどうかをファイルからは見分けられないので、受け取り直す
                if want == 0 { break }
                let fine: Bool = try pooled {
                    let data = try h.read(upToCount: want) ?? Data()
                    guard data.count == want, sameBytes(sha(data), item.sums[good]) else { return false }
                    hasher.update(data: data)
                    return true
                }
                if !fine { break }
                good += 1
                bytes += UInt64(want)
            }
            try h.close()
            let w = try FileHandle(forWritingTo: url)
            try w.truncate(atOffset: bytes)
            try w.close()
            j.have[n] = good
            j.hashers[n] = hasher
        }
        job = j
        return j.have
    }

    /// 区切りを 1 つ受け取る。順番どおりで、値が目録と合うものだけをファイルに足す
    func put(item n: Int, index i: Int, data: Data) throws -> Put {
        guard let j = job, j.catalog.items.indices.contains(n) else { throw LinkError.refused("受け取りを始めていない") }
        let item = j.catalog.items[n]
        if i != j.have[n] { return i < j.have[n] ? .dup : .order }
        guard i < item.sums.count, sameBytes(sha(data), item.sums[i]) else { return .bad }
        if j.handles[n] == nil {
            let h = try FileHandle(forWritingTo: part(j.dir, n))
            try h.seekToEnd()
            j.handles[n] = h
        }
        try j.handles[n]!.write(contentsOf: data)
        j.hashers[n].update(data: data)
        j.have[n] += 1
        return .ok
    }

    /// 全部そろっていれば、図面と記録をまとめて「受け取り済み」へ移す（片方だけが入ることはない）。
    /// 名前は相手が付けたものを使わず、決まった名前で置く
    func finish() throws -> URL {
        guard let j = job else { throw LinkError.refused("受け取りを始めていない") }
        for (n, item) in j.catalog.items.enumerated() {
            guard j.have[n] == item.sums.count else { throw LinkError.refused("そろっていない") }
            guard sameBytes(Data(j.hashers[n].finalize()), item.whole) else { throw LinkError.refused("全体の値が違う") }
        }
        close()
        let stage = j.dir.appendingPathComponent("stage", isDirectory: true)
        try? fm.removeItem(at: stage)
        try fm.createDirectory(at: stage, withIntermediateDirectories: true)
        var names: [[String: String]] = []
        for (n, item) in j.catalog.items.enumerated() {
            let size = (try fm.attributesOfItem(atPath: part(j.dir, n).path)[.size] as? NSNumber)?.uint64Value
            guard size == item.size else { throw LinkError.refused("大きさが違う") }
            try fm.moveItem(at: part(j.dir, n), to: stage.appendingPathComponent("\(n)"))
            names.append(["kind": item.kind, "name": item.name, "file": "\(n)"])
        }
        try JSONEncoder().encode(names).write(to: stage.appendingPathComponent("items.json"), options: .atomic)
        let out = doneDir.appendingPathComponent(j.catalog.tid.hex, isDirectory: true)
        try fm.moveItem(at: stage, to: out)
        try? fm.removeItem(at: j.dir)
        job = nil
        return out
    }

    /// 開いているファイルを閉じる（通信が切れたとき。途中のものは残す）
    func close() {
        guard let j = job else { return }
        for h in j.handles { try? h?.close() }
        j.handles = j.handles.map { _ in nil }
    }

    func discard(_ tid: Data) {
        if job?.catalog.tid == tid { close(); job = nil }
        try? fm.removeItem(at: dir(tid))
    }

    /// 古い途中のものを捨てる。戻り値は捨てた数
    @discardableResult
    func purge(now: Date = Date()) -> Int {
        var n = 0
        for tid in kept() where job?.catalog.tid != tid {
            if let s = try? load(tid), now.timeIntervalSince(s.created) > LinkReceiver.keepSeconds { discard(tid); n += 1 }
        }
        return n
    }
}
