import Foundation

/// 通信で流す 1 つのまとまり。[長さ 4 バイト][種類 1 バイト][中身]
struct LinkFrame: Equatable {
    enum Kind: UInt8 {
        case hello = 1      // 最初のあいさつ（JSON）
        case commit         // 送る側の約束
        case pubB           // 受け取る側の公開鍵
        case reveal         // 送る側の公開鍵と、約束に使った値
        case verdict        // 数字が同じだったか（1 バイト）
        case ready          // 暗号つきの窓口の用意ができた（JSON）
        case nonce          // 続きから送るときの、使い捨ての値
        case catalog        // 目録と印
        case have           // 受け取り側が持っている区切りの数と印
        case chunk          // 区切り 1 つ
        case done           // 終わり（JSON）
        case bye            // 断る・やめる（理由の文字）
        case ctl            // 使わない（確認用アプリの試験の進行だった番号。空けておく）
        case wait           // 人の答えを待っている（相手に「まだいます」と知らせる）
        case pause          // 休みます（画面が閉じた・ほかのアプリに切り替えた）。このあと通信を閉じる
        case ping           // まだいます（送るものが無いあいだの合図）
    }

    /// 区切りの最大（4MB）に、番号などの余白を足した大きさ。これを超える長さが来たら読まずに断る
    static let maxPayload = Int(LinkCatalog.maxChunk) + 64

    var kind: Kind
    var payload: Data

    init(_ kind: Kind, _ payload: Data = Data()) {
        self.kind = kind; self.payload = payload
    }

    init<T: Encodable>(_ kind: Kind, json: T) throws {
        self.init(kind, try JSONEncoder().encode(json))
    }

    func json<T: Decodable>(_ type: T.Type) throws -> T {
        do { return try JSONDecoder().decode(type, from: payload) } catch { throw LinkError.malformed("\(kind) の中身") }
    }

    var encoded: Data {
        var d = u32(UInt32(payload.count + 1))
        d.append(kind.rawValue)
        d.append(payload)
        return d
    }

    static func chunk(item: Int, index: Int, data: Data) -> LinkFrame {
        var p = Data([UInt8(item)])
        p.append(u32(UInt32(index)))
        p.append(data)
        return LinkFrame(.chunk, p)
    }

    /// 区切りの番号と中身を取り出す
    func chunkParts() throws -> (item: Int, index: Int, data: Data) {
        guard kind == .chunk, payload.count >= 5, let i = payload.readU32(at: 1) else { throw LinkError.malformed("区切り") }
        return (Int(payload[payload.startIndex]), Int(i), Data(payload.dropFirst(5)))
    }
}

/// 届いたバイトの流れを、まとまりに切り分ける
struct LinkFrameParser {
    private var buf = Data()

    mutating func feed(_ d: Data) throws -> [LinkFrame] {
        buf.append(d)
        var out: [LinkFrame] = []
        while let n = buf.readU32(at: 0) {
            guard n >= 1, Int(n) <= LinkFrame.maxPayload + 1 else { throw LinkError.malformed("長さ") }
            guard buf.count >= 4 + Int(n) else { break }
            let s = buf.startIndex + 4
            guard let kind = LinkFrame.Kind(rawValue: buf[s]) else { throw LinkError.malformed("種類") }
            out.append(LinkFrame(kind, Data(buf[s + 1..<s + Int(n)])))
            buf = Data(buf[(s + Int(n))...])
        }
        return out
    }
}
