import Foundation
#if canImport(CryptoKit)
import CryptoKit
#else
import Crypto
#endif

/// 受け取りかけ 1 つのようす（画面に出すための値）
public struct LinkKept: Equatable {
    public var tid: Data
    /// 相手が名のった名前
    public var peer: String
    /// 目録が届いていれば、その中身
    public var catalog: LinkCatalog?
    /// 受け取ることに同意したか
    public var consented: Bool
    /// 届いているバイト数
    public var have: UInt64
    /// 期限まであと何秒
    public var left: TimeInterval
}

/// 受け取り側の置き場。届いた区切りを確かめてからファイルに足し、全部そろったときだけ「受け取り済み」へまとめて移す。
/// 途中のものは transfers/<番号>/ に残り、アプリが強制終了しても、続きから受け取れる。
///
/// 1 つの転送は、次の順に進む。前の段が済んでいなければ、次へは進めない。
///   1. pair    6 桁を両方が確かめた（続きの鍵を書く。期限の起算点）
///   2. offer   目録が届いた（中身を書き留める。あとで 1 つでも違えば断る）
///   3. accept  人が「受け取る」を押した（同意を書き留める）
///   4. begin → put … → finish
public final class LinkReceiver {
    enum Put: Equatable { case ok, dup, order, bad }

    struct Saved: Codable {
        var key: Data
        var peer: String
        var stamp: LinkStamp
        var catalog: Data?
        var bind: Data?
        var consented = false
        /// 受け取る側がもう持っているので、送ってもらわない品の番号
        var skip: [Int] = []
    }

    /// 受け取り終わった転送の控え。「届きました」の知らせが相手に届かなかったとき、同じものをもう一度受け取らないために残す
    private struct Finished: Codable {
        var key: Data
        var bind: Data
        var stamp: LinkStamp
    }

    private final class Job {
        let catalog: LinkCatalog
        let dir: URL
        let skip: Set<Int>
        var have: [Int]
        var hashers: [SHA256]
        var handles: [FileHandle?]
        init(catalog: LinkCatalog, dir: URL, skip: Set<Int>) {
            self.catalog = catalog; self.dir = dir; self.skip = skip
            have = catalog.items.map { _ in 0 }
            hashers = catalog.items.map { _ in SHA256() }
            handles = catalog.items.map { _ in nil }
        }
    }

    public let base: URL
    private var job: Job?
    private let fm = FileManager.default
    private let lock = NSRecursiveLock()

    public init(base: URL) throws {
        self.base = base
        for d in [transfers, doneDir, finishedDir] { try fm.createDirectory(at: d, withIntermediateDirectories: true) }
        // 途中のデータは、端末のバックアップに入れない
        #if canImport(Darwin)
        var v = URLResourceValues()
        v.isExcludedFromBackup = true
        var b = base
        try? b.setResourceValues(v)
        #endif
    }

    private var transfers: URL { base.appendingPathComponent("transfers", isDirectory: true) }
    public var doneDir: URL { base.appendingPathComponent("done", isDirectory: true) }
    private var finishedDir: URL { base.appendingPathComponent("finished", isDirectory: true) }
    private func dir(_ tid: Data) -> URL { transfers.appendingPathComponent(tid.hex, isDirectory: true) }
    private func part(_ dir: URL, _ n: Int) -> URL { dir.appendingPathComponent("item-\(n).part") }
    private func jobFile(_ tid: Data) -> URL { dir(tid).appendingPathComponent("job.json") }
    private func finishedFile(_ tid: Data) -> URL { finishedDir.appendingPathComponent(tid.hex + ".json") }

    private func sync<T>(_ f: () throws -> T) rethrows -> T {
        lock.lock(); defer { lock.unlock() }
        return try f()
    }

    /// いま受け取っている区切りの数（品ごと）
    var have: [Int] { sync { job?.have ?? [] } }

    private func read(_ tid: Data) -> Saved? {
        guard tid.count == 16, let d = try? Data(contentsOf: jobFile(tid)) else { return nil }
        return try? JSONDecoder().decode(Saved.self, from: d)
    }

    private func write(_ tid: Data, _ s: Saved) throws {
        try JSONEncoder().encode(s).write(to: jobFile(tid), options: .atomic)
    }

    /// 期限を確かめて読む。過ぎていたら、鍵と途中のデータを消して nil を返す
    private func load(_ tid: Data, wall: Date, mono: TimeInterval) -> Saved? {
        guard var s = read(tid) else { return nil }
        guard s.stamp.advance(wall: wall, mono: mono) else {
            discard(tid)
            return nil
        }
        try? write(tid, s)
        return s
    }

    /// 途中のものが残っているか（期限を過ぎていれば、消してから「無い」と答える）
    func knows(_ tid: Data, wall: Date = Date(), mono: TimeInterval = LinkStamp.monoNow()) -> Bool {
        sync { load(tid, wall: wall, mono: mono) != nil }
    }

    func saved(_ tid: Data, wall: Date = Date(), mono: TimeInterval = LinkStamp.monoNow()) -> Saved? {
        sync { load(tid, wall: wall, mono: mono) }
    }

    /// 受け取り終わった転送の鍵（期限の内だけ）
    func finishedKey(_ tid: Data, wall: Date = Date(), mono: TimeInterval = LinkStamp.monoNow()) -> (key: Data, bind: Data)? {
        sync {
            guard tid.count == 16, let d = try? Data(contentsOf: finishedFile(tid)), var f = try? JSONDecoder().decode(Finished.self, from: d) else { return nil }
            guard f.stamp.advance(wall: wall, mono: mono) else {
                try? fm.removeItem(at: finishedFile(tid))
                return nil
            }
            try? JSONEncoder().encode(f).write(to: finishedFile(tid), options: .atomic)
            return (f.key, f.bind)
        }
    }

    /// 1. 6 桁を両方が確かめた。続きの鍵を書く。ここが期限の起算点。同じ番号がすでにあれば断る
    func pair(_ tid: Data, key: Data, peer: String, wall: Date = Date(), mono: TimeInterval = LinkStamp.monoNow()) throws {
        try sync {
            guard tid.count == 16, key.count == 32 else { throw LinkError.malformed("番号") }
            let d = dir(tid)
            guard !fm.fileExists(atPath: d.path), !fm.fileExists(atPath: finishedFile(tid).path), !fm.fileExists(atPath: doneDir.appendingPathComponent(tid.hex).path) else { throw LinkError.refused("同じ番号") }
            try fm.createDirectory(at: d, withIntermediateDirectories: true)
            try write(tid, Saved(key: key, peer: String(peer.prefix(64)), stamp: LinkStamp(wall: wall, mono: mono)))
        }
    }

    /// 2. 目録が届いた。はじめてなら書き留め、2 回目からは前と 1 つでも違えば断る（途中のものには触らない）。
    /// 戻り値は、書き留めてあるようす（同意が済んでいるかを、呼んだ側が見る）
    func offer(_ c: LinkCatalog, wall: Date = Date(), mono: TimeInterval = LinkStamp.monoNow()) throws -> Saved {
        try sync {
            guard var s = load(c.tid, wall: wall, mono: mono) else { throw LinkError.refused("知らない転送") }
            if let b = s.bind {
                guard sameBytes(b, c.bind) else { throw LinkError.refused("目録ちがい") }
                return s
            }
            s.catalog = c.encoded()
            s.bind = c.bind
            s.consented = false
            try write(c.tid, s)
            return s
        }
    }

    /// 3. 人が「受け取る」を押した。skip は、もう持っているので送ってもらわない品
    func accept(_ tid: Data, skip: Set<Int>) throws {
        try sync {
            guard var s = read(tid), let raw = s.catalog, let c = try? LinkCatalog(decoding: raw) else { throw LinkError.refused("知らない転送") }
            guard skip.allSatisfy({ c.items.indices.contains($0) }) else { throw LinkError.malformed("品の番号") }
            s.consented = true
            s.skip = skip.sorted()
            try write(tid, s)
        }
    }

    /// 4. 受け取りを始める（はじめても、続きも同じ）。同意が済んでいなければ始めない。
    /// 残っている区切りは読み直して確かめ、こわれた所から後ろは捨てる。戻り値は、品ごとの「ここまで持っている」数
    func begin(_ c: LinkCatalog, wall: Date = Date(), mono: TimeInterval = LinkStamp.monoNow()) throws -> [Int] {
        try sync {
            close()
            guard let s = load(c.tid, wall: wall, mono: mono) else { throw LinkError.refused("知らない転送") }
            guard let b = s.bind, sameBytes(b, c.bind) else { throw LinkError.refused("目録ちがい") }
            guard s.consented else { throw LinkError.refused("同意がまだ") }
            let j = Job(catalog: c, dir: dir(c.tid), skip: Set(s.skip))
            for (n, item) in c.items.enumerated() {
                if j.skip.contains(n) {
                    j.have[n] = item.sums.count
                    continue
                }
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
    }

    /// 区切りを 1 つ受け取る。順番どおりで、値が目録と合うものだけをファイルに足す
    func put(item n: Int, index i: Int, data: Data) throws -> Put {
        try sync {
            guard let j = job, j.catalog.items.indices.contains(n), !j.skip.contains(n) else { throw LinkError.refused("受け取りを始めていない") }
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
    }

    /// 全部そろっていれば、図面と記録をまとめて「受け取り済み」へ移す（片方だけが入ることはない）。
    /// 名前は相手が付けたものを使わず、決まった名前で置く。全体の値（SHA-256）が合わなければ、全部捨てる
    func finish() throws -> URL {
        try sync {
            guard let j = job else { throw LinkError.refused("受け取りを始めていない") }
            let tid = j.catalog.tid
            guard let s = read(tid) else { throw LinkError.refused("知らない転送") }
            for (n, item) in j.catalog.items.enumerated() where !j.skip.contains(n) {
                guard j.have[n] == item.sums.count else { throw LinkError.refused("そろっていない") }
                guard sameBytes(Data(j.hashers[n].finalize()), item.whole) else {
                    discard(tid)
                    throw LinkError.refused("全体の値が違う")
                }
            }
            close()
            let stage = j.dir.appendingPathComponent("stage", isDirectory: true)
            try? fm.removeItem(at: stage)
            try fm.createDirectory(at: stage, withIntermediateDirectories: true)
            var names: [[String: String]] = []
            for (n, item) in j.catalog.items.enumerated() {
                var row = ["kind": item.kind, "name": item.name, "note": item.note, "file": "\(n)", "peer": s.peer]
                if j.skip.contains(n) {
                    row["skipped"] = "1"
                } else {
                    let size = (try fm.attributesOfItem(atPath: part(j.dir, n).path)[.size] as? NSNumber)?.uint64Value
                    guard size == item.size else {
                        discard(tid)
                        throw LinkError.refused("大きさが違う")
                    }
                    try fm.moveItem(at: part(j.dir, n), to: stage.appendingPathComponent("\(n)"))
                }
                names.append(row)
            }
            try JSONEncoder().encode(names).write(to: stage.appendingPathComponent("items.json"), options: .atomic)
            // 先に控えを書く。ここから先で止まっても、同じ転送をもう一度最初から受け取ることはない
            try JSONEncoder().encode(Finished(key: s.key, bind: j.catalog.bind, stamp: s.stamp)).write(to: finishedFile(tid), options: .atomic)
            let out = doneDir.appendingPathComponent(tid.hex, isDirectory: true)
            try? fm.removeItem(at: out)
            try fm.moveItem(at: stage, to: out)
            try? fm.removeItem(at: j.dir)
            job = nil
            return out
        }
    }

    /// 開いているファイルを閉じる（通信が切れたとき。途中のものは残す）
    func close() {
        sync {
            guard let j = job else { return }
            for h in j.handles { try? h?.close() }
            j.handles = j.handles.map { _ in nil }
        }
    }

    /// 取り消し・期限切れ。続きの鍵と途中のデータを消す（同じ番号では、もう続けられない）
    public func discard(_ tid: Data) {
        sync {
            if job?.catalog.tid == tid { close(); job = nil }
            // 先に鍵を消す。途中で止まっても、鍵だけが残ることはない
            try? fm.removeItem(at: jobFile(tid))
            try? fm.removeItem(at: dir(tid))
        }
    }

    /// 受け取り済みの置き場（まだアプリが取り込んでいないもの）
    public func arrived() -> [URL] {
        sync {
            ((try? fm.contentsOfDirectory(atPath: doneDir.path)) ?? []).filter { Data(hex: $0)?.count == 16 }.sorted()
                .map { doneDir.appendingPathComponent($0, isDirectory: true) }
        }
    }

    /// アプリが取り込み終わった。受け取り済みの置き場を消す（控えは期限まで残す）
    public func consumed(_ tid: Data) {
        sync { try? fm.removeItem(at: doneDir.appendingPathComponent(tid.hex, isDirectory: true)) }
    }

    /// 途中のまま残っている転送（期限の内のものだけ。過ぎたものはここで消す）
    public func kept(wall: Date = Date(), mono: TimeInterval = LinkStamp.monoNow()) -> [LinkKept] {
        sync {
            var out: [LinkKept] = []
            for name in ((try? fm.contentsOfDirectory(atPath: transfers.path)) ?? []).sorted() {
                guard let tid = Data(hex: name), tid.count == 16 else { continue }
                guard let s = load(tid, wall: wall, mono: mono) else {
                    // 鍵の無い入れ物（書きかけ・期限切れ）は残さない
                    try? fm.removeItem(at: dir(tid))
                    continue
                }
                let c = s.catalog.flatMap { try? LinkCatalog(decoding: $0) }
                var have: UInt64 = 0
                for n in (c?.items.indices ?? 0..<0) {
                    have += ((try? fm.attributesOfItem(atPath: part(dir(tid), n).path)[.size]) as? NSNumber)?.uint64Value ?? 0
                }
                out.append(LinkKept(tid: tid, peer: s.peer, catalog: c, consented: s.consented, have: have, left: s.stamp.left))
            }
            return out
        }
    }

    /// 続きの相手がこの端末を見つけるための印の元（途中のものと、受け取り終わった控えの鍵）
    func keys() -> [Data] {
        sync {
            var out: [Data] = []
            for name in ((try? fm.contentsOfDirectory(atPath: transfers.path)) ?? []).sorted() {
                if let tid = Data(hex: name), let s = read(tid) { out.append(s.key) }
            }
            for name in ((try? fm.contentsOfDirectory(atPath: finishedDir.path)) ?? []).sorted() {
                if let d = try? Data(contentsOf: finishedDir.appendingPathComponent(name)), let f = try? JSONDecoder().decode(Finished.self, from: d) { out.append(f.key) }
            }
            return out
        }
    }

    /// 期限を過ぎた途中のものと控えを消す。戻り値は消した途中のものの数
    @discardableResult
    public func purge(wall: Date = Date(), mono: TimeInterval = LinkStamp.monoNow()) -> Int {
        sync {
            let before = ((try? fm.contentsOfDirectory(atPath: transfers.path)) ?? []).filter { Data(hex: $0)?.count == 16 }.count
            let after = kept(wall: wall, mono: mono).count
            for name in (try? fm.contentsOfDirectory(atPath: finishedDir.path)) ?? [] {
                if let tid = Data(hex: String(name.dropLast(5))) { _ = finishedKey(tid, wall: wall, mono: mono) }
            }
            return before - after
        }
    }
}
