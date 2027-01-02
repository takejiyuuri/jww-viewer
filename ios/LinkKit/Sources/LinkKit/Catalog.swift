import Foundation
#if canImport(CryptoKit)
import CryptoKit
#else
import Crypto
#endif

/// 送るもの 1 つ（図面、または記録）。区切りごとの値と全体の値を持つ
public struct LinkItem: Equatable {
    public var kind: String
    public var name: String
    /// 使うアプリが決める短い覚え書き（図面の指紋など）。通信の部品は中身を見ない
    public var note: String
    public var size: UInt64
    var sums: [Data]
    /// 全体の SHA-256
    public var whole: Data

    static func chunkCount(size: UInt64, chunk: UInt32) -> Int {
        size == 0 ? 1 : Int((size + UInt64(chunk) - 1) / UInt64(chunk))
    }

    init(kind: String, name: String, note: String = "", size: UInt64, sums: [Data], whole: Data) {
        self.kind = kind; self.name = name; self.note = note; self.size = size; self.sums = sums; self.whole = whole
    }

    init(kind: String, name: String, note: String = "", data: Data, chunk: UInt32) {
        var sums: [Data] = []
        var at = 0
        repeat {
            let end = min(at + Int(chunk), data.count)
            sums.append(sha(data.subdata(in: data.startIndex + at..<data.startIndex + end)))
            at = end
        } while at < data.count
        self.init(kind: kind, name: name, note: note, size: UInt64(data.count), sums: sums, whole: sha(data))
    }

    /// 大きいファイルは全部を一度に読まず、区切りごとに読んで値を作る
    init(kind: String, name: String, note: String = "", file: URL, chunk: UInt32) throws {
        let h = try FileHandle(forReadingFrom: file)
        defer { try? h.close() }
        var sums: [Data] = []
        var whole = SHA256()
        var size: UInt64 = 0
        while true {
            let n: Int = try pooled {
                let part = try h.read(upToCount: Int(chunk)) ?? Data()
                if part.isEmpty { return 0 }
                sums.append(sha(part))
                whole.update(data: part)
                return part.count
            }
            if n == 0 { break }
            size += UInt64(n)
        }
        if sums.isEmpty { sums.append(sha(Data())) }
        self.init(kind: kind, name: name, note: note, size: size, sums: sums, whole: Data(whole.finalize()))
    }
}

/// 目録。図面と記録を 1 つの束として扱う（片方だけが先に入ることはない）
public struct LinkCatalog: Equatable {
    static let maxItems = 8
    static let maxName = 255
    static let maxNote = 1024
    static let minChunk: UInt32 = 64
    static let maxChunk: UInt32 = 4 << 20
    static let maxItemSize: UInt64 = 512 << 20

    public var tid: Data
    var chunk: UInt32
    public var items: [LinkItem]

    public var totalSize: UInt64 { items.reduce(0) { $0 + $1.size } }

    /// 目録の中身を 1 つの値にまとめる。続きから送るとき、これが前と同じでなければ断る
    var bind: Data {
        var parts: [Data] = [utf8(LinkProto.label + " catalog"), tid, u32(chunk), u32(UInt32(items.count))]
        for i in items {
            parts.append(pack([utf8(i.kind), utf8(i.name), utf8(i.note), u64(i.size), i.whole] + i.sums))
        }
        return sha(pack(parts))
    }

    /// role は "send"（送る側の印）か "recv"（受け取る側の印）
    static func prove(key: Data, role: String, na: Data, nb: Data, catalog: LinkCatalog) -> Data {
        hmac(key, pack(utf8(LinkProto.label + " " + role), na, nb, catalog.bind))
    }

    func encoded() -> Data {
        var parts: [Data] = [tid, u32(chunk), u32(UInt32(items.count))]
        for i in items {
            parts.append(pack([utf8(i.kind), utf8(i.name), utf8(i.note), u64(i.size), i.whole] + i.sums))
        }
        return pack(parts)
    }

    /// 相手から届いた目録を読む。数や大きさが決まりを外れていれば断る
    init(decoding d: Data) throws {
        guard let p = unpack(d), p.count >= 3, p[0].count == 16, p[1].count == 4, p[2].count == 4 else { throw LinkError.malformed("目録") }
        let chunk = p[1].readU32(at: 0)!, n = Int(p[2].readU32(at: 0)!)
        guard chunk >= LinkCatalog.minChunk, chunk <= LinkCatalog.maxChunk else { throw LinkError.malformed("区切りの大きさ") }
        guard n >= 1, n <= LinkCatalog.maxItems, p.count == 3 + n else { throw LinkError.malformed("品の数") }
        var items: [LinkItem] = []
        for raw in p[3...] {
            guard let f = unpack(raw), f.count >= 6, f[3].count == 8, f[4].count == 32,
                  let kind = String(data: f[0], encoding: .utf8), let name = String(data: f[1], encoding: .utf8), let note = String(data: f[2], encoding: .utf8),
                  !kind.isEmpty, f[0].count <= 32, f[1].count <= LinkCatalog.maxName, f[2].count <= LinkCatalog.maxNote else { throw LinkError.malformed("品") }
            let size = f[3].readU64(at: 0)!
            guard size <= LinkCatalog.maxItemSize else { throw LinkError.malformed("大きすぎる") }
            let sums = Array(f[5...])
            guard sums.count == LinkItem.chunkCount(size: size, chunk: chunk), sums.allSatisfy({ $0.count == 32 }) else { throw LinkError.malformed("区切りの数") }
            items.append(LinkItem(kind: kind, name: name, note: note, size: size, sums: sums, whole: f[4]))
        }
        self.init(tid: p[0], chunk: chunk, items: items)
    }

    init(tid: Data, chunk: UInt32, items: [LinkItem]) {
        self.tid = tid; self.chunk = chunk; self.items = items
    }
}
