import Foundation
#if canImport(CryptoKit)
import CryptoKit
#else
import Crypto
#endif

/// 決まりの名前。鍵や値を作るときの見出しに必ず入れる（ほかの用途の値と取り違えないように）
public enum LinkProto {
    static let label = "mitehakaru-link-2"
    /// 相手を探す・確かめるための窓口（暗号なし。公開してよい値しか流さない）。使うアプリが、始める前に 1 回だけ決める
    public static var pairService = "_mhk-near._tcp"
    /// 確かめたあとの、暗号つきの窓口
    public static var dataService = "_mhk-near2._tcp"
}

public enum LinkError: Error, Equatable, CustomStringConvertible {
    case malformed(String)
    case refused(String)
    case timeout(String)
    case closed(String)
    case io(String)
    /// 相手（または自分）が「休みます」と知らせてから通信を閉じた。切れたのとは区別する
    case paused(String)

    public var description: String {
        switch self {
        case .malformed(let s): return "形が違う：\(s)"
        case .refused(let s): return "断られた：\(s)"
        case .timeout(let s): return "時間切れ：\(s)"
        case .closed(let s): return "切れた：\(s)"
        case .io(let s): return "読み書き：\(s)"
        case .paused(let s): return "休み：\(s)"
        }
    }
}

/// つなぎ方。standard は何も指定しない、noCell は携帯回線を使わない、direct は直接の道だけ、router はルーター経由だけ
public enum LinkRoute: String, Codable, CaseIterable {
    case standard, noCell, direct, router
}

/// 途中のものを残しておく期限のための時計。
/// 起算点は「6 桁を両方が確かめたとき」。続きから送っても延びない。
/// たった時間は、端末を起動してからの秒数（眠っている間も進む。端末の時計を変えても変わらない）だけで数える。
/// ただしこの時計は、端末を起動し直すと 0 に戻る。起動し直したあとは、たった時間を確かめる手だてが無い
/// （端末の時計は人が変えられる）。だから、起動し直した・端末の時計が変えられた、のどちらかが
/// 分かったら、期限切れにする（安全に判断できないときは、続きを許さない）。
/// 見分け方：「端末の時計 − 起動してからの秒数」（＝起動した時刻）が、前に見たときと同じか。
/// 起動し直しても、時計を変えても、この値が動く（Apple の技術サポートが勧めている見分け方と同じ考え）。
/// 見分けられないのは、起動し直したうえで、端末の時計を「前の起動の時刻に合う」ように 2 分以内の正確さで
/// 戻したときだけ（端末の中だけで起動のし直しを確実に見分ける、公開された方法は無い）
public struct LinkStamp: Codable, Equatable {
    /// 途中のまま残してよい秒数（24 時間）
    public static let keep: TimeInterval = 24 * 3600
    /// 時計の小さなずれ（自動の時刻合わせ）として見のがす秒数
    static let slack: TimeInterval = 120

    /// 起算点から、たったと分かっている秒数
    public private(set) var age: TimeInterval
    /// 最後に見た端末の時計
    private(set) var wall: Date
    /// 最後に見た、戻らない時計（端末を起動してからの秒数）
    private(set) var mono: TimeInterval
    /// 起動し直した・端末の時計が変えられた、と分かった（たった時間を安全に判断できない）
    private(set) var broken = false

    public init(wall: Date = Date(), mono: TimeInterval = LinkStamp.monoNow()) {
        age = 0; self.wall = wall; self.mono = mono
    }

    /// 端末を起動してからの秒数（眠っている間も進む）。端末の時計を変えても変わらない
    public static func monoNow() -> TimeInterval {
        var t = timespec()
        #if canImport(Darwin)
        clock_gettime(CLOCK_MONOTONIC_RAW, &t)
        #else
        clock_gettime(CLOCK_BOOTTIME, &t)
        #endif
        return TimeInterval(t.tv_sec) + TimeInterval(t.tv_nsec) / 1_000_000_000
    }

    /// いまの時刻を見て、たった時間を足す。期限の内なら true。
    /// 起動し直した・端末の時計が変えられた、と分かったら期限切れにする（そのあと時計を元に戻しても、戻らない）
    public mutating func advance(wall now: Date = Date(), mono m: TimeInterval = LinkStamp.monoNow()) -> Bool {
        if broken { return false }
        let dWall = now.timeIntervalSince(wall)
        let dMono = m - mono
        // 起動してからの秒数が戻った＝起動し直した。2 つの時計の進み方が違う＝端末の時計が変えられたか、起動し直した
        if dMono < 0 || abs(dWall - dMono) > LinkStamp.slack {
            broken = true
            return false
        }
        age += dMono
        wall = now
        mono = m
        return age <= LinkStamp.keep
    }

    /// あと何秒残っているか（いまの時刻では進めない）
    public var left: TimeInterval { broken ? 0 : max(0, LinkStamp.keep - age) }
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
