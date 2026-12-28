import Foundation
#if canImport(CryptoKit)
import CryptoKit
#else
import Crypto
#endif

/// 決まりの名前。鍵や値を作るときの見出しに必ず入れる（ほかの用途の値と取り違えないように）
enum LinkProto {
    static let label = "mitehakaru-link-1"
    /// 相手を探す・確かめるための窓口（暗号なし。公開してよい値しか流さない）
    static let pairService = "_mhk-lt._tcp"
    /// 確かめたあとの、暗号つきの窓口
    static let dataService = "_mhk-lt2._tcp"
}

enum LinkError: Error, Equatable, CustomStringConvertible {
    case malformed(String)
    case refused(String)
    case timeout(String)
    case closed(String)
    case io(String)

    var description: String {
        switch self {
        case .malformed(let s): return "形が違う：\(s)"
        case .refused(let s): return "断られた：\(s)"
        case .timeout(let s): return "時間切れ：\(s)"
        case .closed(let s): return "切れた：\(s)"
        case .io(let s): return "読み書き：\(s)"
        }
    }
}

func u32(_ n: UInt32) -> Data { withUnsafeBytes(of: n.bigEndian) { Data($0) } }
func u64(_ n: UInt64) -> Data { withUnsafeBytes(of: n.bigEndian) { Data($0) } }

extension Data {
    init?(hex: String) {
        guard hex.count % 2 == 0 else { return nil }
        var out = Data(capacity: hex.count / 2)
        var i = hex.startIndex
        while i < hex.endIndex {
            let j = hex.index(i, offsetBy: 2)
            guard let b = UInt8(hex[i..<j], radix: 16) else { return nil }
            out.append(b)
            i = j
        }
        self = out
    }

    var hex: String { map { String(format: "%02x", $0) }.joined() }

    /// 先頭から 4 バイトを大きい桁から読む（足りなければ nil）
    func readU32(at offset: Int) -> UInt32? {
        guard offset >= 0, offset + 4 <= count else { return nil }
        let s = startIndex + offset
        return self[s..<s + 4].reduce(UInt32(0)) { $0 << 8 | UInt32($1) }
    }

    func readU64(at offset: Int) -> UInt64? {
        guard offset >= 0, offset + 8 <= count else { return nil }
        let s = startIndex + offset
        return self[s..<s + 8].reduce(UInt64(0)) { $0 << 8 | UInt64($1) }
    }
}

/// 長さを前に付けてつなぐ（つなぎ目をずらして同じ値にされないように）
func pack(_ parts: [Data]) -> Data {
    var out = Data()
    for p in parts {
        out.append(u32(UInt32(p.count)))
        out.append(p)
    }
    return out
}

func pack(_ parts: Data...) -> Data { pack(parts) }

func utf8(_ s: String) -> Data { Data(s.utf8) }

func sha(_ d: Data) -> Data { Data(SHA256.hash(data: d)) }

func hmac(_ key: Data, _ d: Data) -> Data {
    Data(HMAC<SHA256>.authenticationCode(for: d, using: SymmetricKey(data: key)))
}

/// 長さと中身を、かかる時間が中身によらない形で比べる
func sameBytes(_ a: Data, _ b: Data) -> Bool {
    guard a.count == b.count else { return false }
    var diff: UInt8 = 0
    for (x, y) in zip(a, b) { diff |= x ^ y }
    return diff == 0
}

func randomBytes(_ n: Int) -> Data {
    var g = SystemRandomNumberGenerator()
    return Data((0..<n).map { _ in UInt8.random(in: 0...255, using: &g) })
}

/// pack の逆。長さが合わない・余りがあるときは nil
func unpack(_ d: Data) -> [Data]? {
    var out: [Data] = []
    var at = 0
    while at < d.count {
        guard let n = d.readU32(at: at), at + 4 + Int(n) <= d.count else { return nil }
        let s = d.startIndex + at + 4
        out.append(Data(d[s..<s + Int(n)]))
        at += 4 + Int(n)
    }
    return out
}

/// 大きいファイルを少しずつ読むとき、読んだ分のメモリをその場で返す
func pooled<T>(_ body: () throws -> T) rethrows -> T {
    #if canImport(ObjectiveC)
    return try autoreleasepool(invoking: body)
    #else
    return try body()
    #endif
}
