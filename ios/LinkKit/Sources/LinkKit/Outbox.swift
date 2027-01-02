import Foundation

/// 送りかけ 1 つのようす（画面に出すための値）
public struct LinkOut: Equatable {
    public var tid: Data
    /// 相手が名のった名前
    public var peer: String
    public var catalog: LinkCatalog
    /// 6 桁を確かめ終わっているか（続きから送れるか）
    public var paired: Bool
    /// 期限まであと何秒
    public var left: TimeInterval
}

/// 送る側の置き場。送るものの写しと、続きの鍵を残す。アプリが終了しても、開き直して続きから送れる。
/// 期限は受け取る側と同じ（6 桁を確かめたときから 24 時間）。過ぎたら、鍵も写しも消す
public final class LinkOutbox {
    struct Saved: Codable {
        var key: Data?
        var peer: String
        var stamp: LinkStamp
        var catalog: Data
    }

    public struct Item {
        public var kind: String
        public var name: String
        public var note: String
        public var file: URL
        public init(kind: String, name: String, note: String = "", file: URL) {
            self.kind = kind; self.name = name; self.note = note; self.file = file
        }
    }

    /// 区切りの大きさ（256KB）
    public static let chunk: UInt32 = 256 << 10

    public let base: URL
    private let fm = FileManager.default
    private let lock = NSRecursiveLock()

    public init(base: URL) throws {
        self.base = base
        try fm.createDirectory(at: base, withIntermediateDirectories: true)
        #if canImport(Darwin)
        var v = URLResourceValues()
        v.isExcludedFromBackup = true
        var b = base
        try? b.setResourceValues(v)
        #endif
    }

    private func sync<T>(_ f: () throws -> T) rethrows -> T {
        lock.lock(); defer { lock.unlock() }
        return try f()
    }

    private func dir(_ tid: Data) -> URL { base.appendingPathComponent(tid.hex, isDirectory: true) }
    private func jobFile(_ tid: Data) -> URL { dir(tid).appendingPathComponent("job.json") }
    func file(_ tid: Data, _ n: Int) -> URL { dir(tid).appendingPathComponent("item-\(n)") }

    private func read(_ tid: Data) -> Saved? {
        guard tid.count == 16, let d = try? Data(contentsOf: jobFile(tid)) else { return nil }
        return try? JSONDecoder().decode(Saved.self, from: d)
    }

    private func write(_ tid: Data, _ s: Saved) throws {
        try JSONEncoder().encode(s).write(to: jobFile(tid), options: .atomic)
    }

    private func load(_ tid: Data, wall: Date, mono: TimeInterval) -> Saved? {
        guard var s = read(tid) else { return nil }
        guard s.stamp.advance(wall: wall, mono: mono) else {
            remove(tid)
            return nil
        }
        try? write(tid, s)
        return s
    }

    /// 送るものを置き場に入れる。ファイルは写す（move が true なら移す）。名前は決まったものにして、相手や図面の名前を道に使わない
    public func add(_ items: [Item], move: Bool = false, wall: Date = Date(), mono: TimeInterval = LinkStamp.monoNow()) throws -> LinkOut {
        try sync {
            guard !items.isEmpty, items.count <= LinkCatalog.maxItems else { throw LinkError.malformed("品の数") }
            let tid = randomBytes(16)
            let d = dir(tid)
            try fm.createDirectory(at: d, withIntermediateDirectories: true)
            do {
                var list: [LinkItem] = []
                for (n, i) in items.enumerated() {
                    let to = file(tid, n)
                    if move { try fm.moveItem(at: i.file, to: to) } else { try fm.copyItem(at: i.file, to: to) }
                    let item = try LinkItem(kind: i.kind, name: i.name, note: i.note, file: to, chunk: LinkOutbox.chunk)
                    guard item.size <= LinkCatalog.maxItemSize, utf8(i.name).count <= LinkCatalog.maxName, utf8(i.note).count <= LinkCatalog.maxNote else { throw LinkError.malformed("大きすぎる") }
                    list.append(item)
                }
                let c = LinkCatalog(tid: tid, chunk: LinkOutbox.chunk, items: list)
                let s = Saved(key: nil, peer: "", stamp: LinkStamp(wall: wall, mono: mono), catalog: c.encoded())
                try write(tid, s)
                return LinkOut(tid: tid, peer: "", catalog: c, paired: false, left: s.stamp.left)
            } catch {
                try? fm.removeItem(at: d)
                throw error
            }
        }
    }

    /// 6 桁を両方が確かめた。続きの鍵と相手の名前を書く。ここが期限の起算点
    public func paired(_ tid: Data, key: Data, peer: String, wall: Date = Date(), mono: TimeInterval = LinkStamp.monoNow()) throws {
        try sync {
            guard var s = read(tid), key.count == 32 else { throw LinkError.refused("知らない転送") }
            s.key = key
            s.peer = String(peer.prefix(64))
            s.stamp = LinkStamp(wall: wall, mono: mono)
            try write(tid, s)
        }
    }

    /// 相手の端末に続きが残っていなかった。同じ中身を、新しい転送として最初から送り直す（6 桁の見比べからやり直す）。
    /// 番号を変え、前の鍵は消す
    public func restart(_ tid: Data, wall: Date = Date(), mono: TimeInterval = LinkStamp.monoNow()) throws -> LinkOut {
        try sync {
            guard let s = read(tid), let old = try? LinkCatalog(decoding: s.catalog) else { throw LinkError.refused("知らない転送") }
            let fresh = randomBytes(16)
            let c = LinkCatalog(tid: fresh, chunk: old.chunk, items: old.items)
            // 先に前の鍵を消してから、入れ物の名前を替える
            try? fm.removeItem(at: jobFile(tid))
            try fm.moveItem(at: dir(tid), to: dir(fresh))
            let n = Saved(key: nil, peer: "", stamp: LinkStamp(wall: wall, mono: mono), catalog: c.encoded())
            try write(fresh, n)
            return LinkOut(tid: fresh, peer: "", catalog: c, paired: false, left: n.stamp.left)
        }
    }

    /// 送るときに使う値（目録・ファイルの場所・続きの鍵）。期限を過ぎていれば消して nil
    func open(_ tid: Data, wall: Date = Date(), mono: TimeInterval = LinkStamp.monoNow()) -> (catalog: LinkCatalog, files: [URL], key: Data?, peer: String)? {
        sync {
            guard let s = load(tid, wall: wall, mono: mono), let c = try? LinkCatalog(decoding: s.catalog) else { return nil }
            let files = c.items.indices.map { file(tid, $0) }
            guard files.allSatisfy({ fm.fileExists(atPath: $0.path) }) else {
                remove(tid)
                return nil
            }
            return (c, files, s.key, s.peer)
        }
    }

    /// 届いた・やめた・期限切れ。鍵と写しを消す
    public func remove(_ tid: Data) {
        sync {
            guard tid.count == 16 else { return }
            try? fm.removeItem(at: jobFile(tid))
            try? fm.removeItem(at: dir(tid))
        }
    }

    /// 送りかけの一覧（期限の内のものだけ。過ぎたもの・書きかけのものは、ここで消す）
    public func list(wall: Date = Date(), mono: TimeInterval = LinkStamp.monoNow()) -> [LinkOut] {
        sync {
            var out: [LinkOut] = []
            for name in ((try? fm.contentsOfDirectory(atPath: base.path)) ?? []).sorted() {
                guard let tid = Data(hex: name), tid.count == 16 else { continue }
                guard let s = load(tid, wall: wall, mono: mono), let c = try? LinkCatalog(decoding: s.catalog) else {
                    try? fm.removeItem(at: dir(tid))
                    continue
                }
                out.append(LinkOut(tid: tid, peer: s.peer, catalog: c, paired: s.key != nil, left: s.stamp.left))
            }
            return out
        }
    }
}
