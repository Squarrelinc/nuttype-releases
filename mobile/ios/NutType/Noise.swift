import Foundation
#if canImport(CryptoKit)
import CryptoKit
#else
import Crypto // Linux test build only (swift-crypto: the same API)
#endif

/// Cloud relay crypto, device side, same profile as src/core/noise.mjs: Noise_IK_25519_ChaChaPoly_SHA256 (initiator) and
/// the sealed record codec. The relay only carries bytes.
enum Noise {
    static let protocolName = Data("Noise_IK_25519_ChaChaPoly_SHA256".utf8) // exactly 32 bytes: h = name, no hashing
    static let prologue = Data("nuttype-relay/1".utf8)
    static let headMax = 16384, requestBody = 20_000_000, requestWire = 20_100_000, responseBody = 2_000_000, responseWire = 2_100_000
    private static let dataMax = 65518 // body bytes per full record: 65,535-byte ciphertext minus type byte and tag

    struct Failure: LocalizedError { let what: String; var errorDescription: String? { "Noise: \(what)." } }

    static func generatePrivateKey() -> Data { Curve25519.KeyAgreement.PrivateKey().rawRepresentation }
    static func publicKey(_ privateKey: Data) throws -> Data { try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: privateKey).publicKey.rawRepresentation }

    static func dh(_ privateKey: Data, _ remote: Data) throws -> Data {
        guard privateKey.count == 32, remote.count == 32 else { throw Failure(what: "key must be 32 bytes") }
        let out: Data
        do {
            let secret = try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: privateKey).sharedSecretFromKeyAgreement(with: Curve25519.KeyAgreement.PublicKey(rawRepresentation: remote))
            out = secret.withUnsafeBytes { Data($0) }
        } catch { throw Failure(what: "key agreement failed") }
        var any: UInt8 = 0; for b in out { any |= b } // all-zero result refused (RFC 7748 section 6.1)
        guard out.count == 32, any != 0 else { throw Failure(what: "key agreement failed") }
        return out
    }

    final class CipherState {
        private let k: SymmetricKey?; private var n: UInt64 = 0
        init(_ k: Data?) { self.k = k.map { SymmetricKey(data: $0) } }
        private func nonce() throws -> ChaChaPoly.Nonce {
            var b = Data(count: 4); var le = n.littleEndian; b.append(Data(bytes: &le, count: 8))
            return try ChaChaPoly.Nonce(data: b)
        }
        func encrypt(_ ad: Data, _ plaintext: Data) throws -> Data {
            guard let k else { return plaintext }
            guard n != UInt64.max else { throw Failure(what: "nonce exhausted") }
            let box = try ChaChaPoly.seal(plaintext, using: k, nonce: try nonce(), authenticating: ad)
            n += 1; return box.ciphertext + box.tag
        }
        func decrypt(_ ad: Data, _ ciphertext: Data) throws -> Data {
            guard let k else { return ciphertext }
            guard n != UInt64.max else { throw Failure(what: "nonce exhausted") }
            guard ciphertext.count >= 16 else { throw Failure(what: "message too short") }
            let out: Data
            do { out = try ChaChaPoly.open(try ChaChaPoly.SealedBox(nonce: try nonce(), ciphertext: ciphertext.prefix(ciphertext.count - 16), tag: ciphertext.suffix(16)), using: k, authenticating: ad) }
            catch { throw Failure(what: "decryption failed") }
            n += 1; return out
        }
    }

    private static func sha256(_ parts: Data...) -> Data { var h = SHA256(); parts.forEach { h.update(data: $0) }; return Data(h.finalize()) }
    private static func hmac(_ key: Data, _ parts: Data...) -> Data { var m = HMAC<SHA256>(key: SymmetricKey(data: key)); parts.forEach { m.update(data: $0) }; return Data(m.finalize()) }
    private static func hkdf(_ ck: Data, _ ikm: Data) -> (Data, Data) { let t = hmac(ck, ikm), a = hmac(t, Data([1])); return (a, hmac(t, a, Data([2]))) }

    private final class Symmetric {
        var h = Noise.protocolName, ck = Noise.protocolName, cs = CipherState(nil)
        init(_ prologue: Data) { mixHash(prologue) }
        func mixHash(_ d: Data) { h = sha256(h, d) }
        func mixKey(_ ikm: Data) { let (c, k) = hkdf(ck, ikm); ck = c; cs = CipherState(k) }
        func encryptAndHash(_ p: Data) throws -> Data { let c = try cs.encrypt(h, p); mixHash(c); return c }
        func decryptAndHash(_ c: Data) throws -> Data { let p = try cs.decrypt(h, c); mixHash(c); return p }
        func split() -> (CipherState, CipherState) { let (a, b) = hkdf(ck, Data()); return (CipherState(a), CipherState(b)) }
    }

    /// App profile, device side: empty payloads, message 1 exactly 96 bytes, message 2 exactly 48. Single use.
    final class Client {
        let message1: Data
        private let ss: Symmetric, e: Data, s: Data
        private var done = false
        init(privateKey: Data, hostKey: Data, ephemeral: Data? = nil) throws {
            guard hostKey.count == 32 else { throw Failure(what: "host key must be 32 bytes") }
            s = privateKey; e = ephemeral ?? Noise.generatePrivateKey()
            ss = Symmetric(Noise.prologue); ss.mixHash(hostKey)
            let ePub = try Noise.publicKey(e)
            ss.mixHash(ePub); ss.mixKey(try Noise.dh(e, hostKey))
            let sealedStatic = try ss.encryptAndHash(try Noise.publicKey(s))
            ss.mixKey(try Noise.dh(s, hostKey))
            message1 = ePub + sealedStatic + (try ss.encryptAndHash(Data()))
        }
        func finish(_ message2: Data) throws -> (send: CipherState, recv: CipherState) {
            guard !done else { throw Failure(what: "handshake step out of order") }
            done = true
            guard message2.count == 48 else { throw Failure(what: "message 2 must be 48 bytes") }
            let re = message2.prefix(32)
            ss.mixHash(re); ss.mixKey(try Noise.dh(e, re)); ss.mixKey(try Noise.dh(s, re))
            guard try ss.decryptAndHash(message2.suffix(16)).isEmpty else { throw Failure(what: "unexpected payload") }
            let (send, recv) = ss.split()
            return (send, recv)
        }
    }

    static func seal(_ cs: CipherState, head: Data, body: Data, maxBody: Int, maxWire: Int) throws -> Data {
        guard head.count <= headMax else { throw Failure(what: "head too large") }
        guard body.count <= maxBody else { throw Failure(what: "body too large") }
        var wire = Data()
        func record(_ type: UInt8, _ data: Data) throws {
            let c = try cs.encrypt(Data(), Data([type]) + data)
            wire.append(UInt8(c.count >> 8)); wire.append(UInt8(c.count & 0xff)); wire.append(c)
        }
        try record(1, head)
        var i = body.startIndex
        while i < body.endIndex { let j = body.index(i, offsetBy: min(dataMax, body.endIndex - i)); try record(2, body[i..<j]); i = j }
        try record(3, Data())
        guard wire.count <= maxWire else { throw Failure(what: "message too large") }
        return wire
    }

    /// Complete only with one head first, one end last and nothing after end; the head must be strict UTF-8 and pass headOk.
    static func open(_ cs: CipherState, wire: Data, maxBody: Int, maxWire: Int, headOk: (String) -> Bool) throws -> (head: String, body: Data) {
        guard wire.count <= maxWire else { throw Failure(what: "message too large") }
        let bytes = [UInt8](wire)
        var offset = 0, ended = false, head: String?, body = Data()
        while offset < bytes.count {
            guard !ended else { throw Failure(what: "bytes after end") }
            guard offset + 2 <= bytes.count else { throw Failure(what: "truncated record") }
            let length = Int(bytes[offset]) << 8 | Int(bytes[offset + 1]); offset += 2
            guard length >= 17, offset + length <= bytes.count else { throw Failure(what: "truncated record") }
            let plain = try cs.decrypt(Data(), Data(bytes[offset..<offset + length])); offset += length
            let type = plain.first!, data = plain.dropFirst()
            switch type {
            case 1:
                // Apple's Foundation may drop a leading BOM while decoding, so it is refused on the bytes (noise.mjs refuses it
                // too). On Linux the BOM survives decoding and headOk refuses it, so only iOS needs this check.
                guard head == nil, data.count <= headMax, !data.starts(with: [0xEF, 0xBB, 0xBF]), let text = String(data: data, encoding: .utf8), headOk(text) else { throw Failure(what: "bad head") }
                head = text
            case 2:
                guard head != nil else { throw Failure(what: "body before head") }
                guard body.count + data.count <= maxBody else { throw Failure(what: "body too large") }
                body.append(data)
            case 3:
                guard head != nil, data.isEmpty else { throw Failure(what: "bad end") }
                ended = true
            default: throw Failure(what: "bad record type")
            }
        }
        guard ended, let head else { throw Failure(what: "incomplete message") }
        return (head, body)
    }
}
