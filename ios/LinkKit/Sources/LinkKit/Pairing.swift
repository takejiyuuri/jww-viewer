import Foundation
#if canImport(CryptoKit)
import CryptoKit
#else
import Crypto
#endif

/// 1 回の受け渡しだけに使う鍵。使い回さない
struct LinkKey {
    let priv: Curve25519.KeyAgreement.PrivateKey
    var pub: Data { priv.publicKey.rawRepresentation }

    init() { priv = Curve25519.KeyAgreement.PrivateKey() }

    init(raw: Data) throws { priv = try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: raw) }
}

/// 2 台で同じになる値。digits は人が見比べる 6 桁、psk は暗号の窓口の鍵、resume は続きから送るときに同じ相手かを確かめる鍵
struct LinkSession: Equatable {
    let digits: String
    let psk: Data
    let resume: Data
    /// 暗号つきの窓口の名前（公開してよい値）
    let sid: String
}

enum Pairing {
    /// 送る側が先に出す「約束」。鍵を見せる前に出すので、相手の鍵を見てから数字を合わせにいくことができない
    static func commitment(pub: Data, nonce: Data) -> Data {
        sha(pack(utf8(LinkProto.label + " commit"), pub, nonce))
    }

    /// aPub は送る側、bPub は受け取る側の公開鍵。どちらの端末でも同じ順で渡す
    static func session(mine: LinkKey, their: Data, aPub: Data, bPub: Data, space: UInt64 = 1_000_000) throws -> LinkSession {
        guard their.count == 32, aPub.count == 32, bPub.count == 32 else { throw LinkError.malformed("鍵の長さ") }
        let theirKey = try Curve25519.KeyAgreement.PublicKey(rawRepresentation: their)
        let shared = try mine.priv.sharedSecretFromKeyAgreement(with: theirKey)
        // だれでも作れる特別な鍵を送られると、共有の値が全部 0 になる。そのときは進めない
        guard shared.withUnsafeBytes({ $0.contains { $0 != 0 } }) else { throw LinkError.refused("使えない鍵") }
        let salt = sha(pack(utf8(LinkProto.label + " salt"), aPub, bPub))
        func derive(_ name: String, _ n: Int) -> Data {
            shared.hkdfDerivedSymmetricKey(using: SHA256.self, salt: salt, sharedInfo: utf8(LinkProto.label + " " + name), outputByteCount: n)
                .withUnsafeBytes { Data($0) }
        }
        let v = derive("digits", 8).readU64(at: 0)! % space
        let width = String(space - 1).count
        let digits = String(repeating: "0", count: max(0, width - String(v).count)) + String(v)
        return LinkSession(digits: digits, psk: derive("psk", 32), resume: derive("resume", 32), sid: Data(derive("sid", 8)).hex)
    }

    /// 続きから送るときの暗号の鍵。前に確かめた相手しか作れない。数字の見比べはやり直さない
    static func resumeSession(resumeKey: Data, na: Data, nb: Data) -> LinkSession {
        let psk = hmac(resumeKey, pack(utf8(LinkProto.label + " resume-psk"), na, nb))
        let sid = Data(sha(pack(utf8(LinkProto.label + " resume-sid"), na, nb)).prefix(8)).hex
        return LinkSession(digits: "", psk: psk, resume: resumeKey, sid: sid)
    }
}

/// 続きの相手を見つけるための印。受け取る側は、周りに流す知らせにこの印を入れる。
/// 続きの鍵を持つ送る側だけが、同じ印を作って見分けられる。鍵を持たない人には、でたらめな文字にしか見えない。
/// 名札（id）は受け取る側が開くたびに変わるので、印も毎回変わる（あとをつけられない）
public enum LinkFind {
    public static func tag(key: Data, id: String) -> String {
        Data(hmac(key, pack(utf8(LinkProto.label + " find"), utf8(id))).prefix(4)).hex
    }

    /// 知らせに入れる印は、この数まで
    static let maxTags = 12
}
