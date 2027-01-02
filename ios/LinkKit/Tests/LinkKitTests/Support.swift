import Foundation
@testable import LinkKit

/// 検査で送る中身。実際の図面は使わない。番号（seed）が同じなら、いつも同じ中身になる
enum LinkPayload {
    /// 暗号を通さずに流れたら見つかるように、1MB ごとに入れておく目印
    static let marker = "MITEHAKARU-NEARBY-PLAINTEXT-MARKER"

    static func write(to url: URL, bytes: Int, seed: UInt64) throws {
        _ = FileManager.default.createFile(atPath: url.path, contents: nil)
        let h = try FileHandle(forWritingTo: url)
        defer { try? h.close() }
        var s = (seed &+ 1) &* 0x9E37_79B9_7F4A_7C15 | 1
        let block = 1 << 20
        var words = [UInt64](repeating: 0, count: block / 8)
        let mark = utf8(marker)
        var left = bytes
        while left > 0 {
            words.withUnsafeMutableBufferPointer { w in
                for i in 0..<w.count {
                    s ^= s << 13; s ^= s >> 7; s ^= s << 17
                    w[i] = s
                }
            }
            var d = words.withUnsafeBytes { Data($0) }
            d.replaceSubrange(0..<mark.count, with: mark)
            let n = min(left, block)
            try h.write(contentsOf: d.prefix(n))
            left -= n
        }
    }

    /// 記録のかわりの小さな中身
    static func record(seed: UInt64, count: Int) -> Data {
        utf8("{\"試験\":\(seed),\"記録\":[" + (0..<count).map { "{\"番号\":\($0),\"値\":\(Double($0) * 1.5)}" }.joined(separator: ",") + "]}")
    }
}

/// 数える入れ物（別の流れから足しても、こわれない）
final class Count {
    private let lock = NSLock()
    private var n = 0
    func add() { lock.lock(); n += 1; lock.unlock() }
    var value: Int { lock.lock(); defer { lock.unlock() }; return n }
}
