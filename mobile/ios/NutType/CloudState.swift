import Foundation
#if canImport(CryptoKit)
import CryptoKit
#else
import Crypto // Linux test build only
#endif

/// The iPhone's cloud relay record (same rules as Android's CloudState.java): pairing, pending pairing, session tokens per
/// relay origin, pending login, selected flag, and an epoch that Forget ends. Every change runs under one lock. Network work
/// runs outside it, and its result is kept only while the exact operation that started it is current: the epoch captured when
/// the user asked (Pair or Sign in again) for a sign-in, the same pending key for a bind. Stored in the Keychain on iOS.
/// `load` returns nil only when no record exists; a present record (even an empty one) is returned as stored.
protocol CloudStore { func load() throws -> String?; func save(_ json: String) throws; func clear() throws }

final class CloudState: @unchecked Sendable {
    static let loginSeconds: Double = 600
    struct Ticket { let relay: String; let epoch: String; var needsSignIn = true }
    typealias Bind = (CloudFlow.Session, String) async throws -> [String: Any]
    typealias Redeem = (String, String, String) async throws -> String

    private let store: CloudStore
    private let lock = NSLock()
    var now: () -> Double = { Date().timeIntervalSince1970 * 1000 }
    init(store: CloudStore) { self.store = store }

    private static func random() -> String { CloudFlow.b64u(Data(SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) })) }
    private static func str(_ m: [String: Any]?, _ k: String) -> String { m?[k] as? String ?? "" }

    /// Absent record: empty. A record that cannot be read or decoded throws: it is never taken for "not paired" (which
    /// would route around the cloud relay) and never overwritten.
    func read() throws -> [String: Any] { lock.lock(); defer { lock.unlock() }; return try unlockedRead() }
    private func unlockedRead() throws -> [String: Any] {
        guard let raw = try store.load() else { return [:] } // absent: not paired
        guard let v = (try? CloudFlow.Json.parse(raw)) as? [String: Any] else { throw CloudFlow.RelayError(message: "The cloud relay record cannot be read. Use Forget cloud relay, then pair again.") }
        return v
    }
    @discardableResult func update(_ change: (inout [String: Any]) throws -> Void) throws -> [String: Any] {
        lock.lock(); defer { lock.unlock() }
        var v = try unlockedRead()
        if Self.str(v, "epoch").isEmpty { v["epoch"] = Self.random() }
        try change(&v); try store.save(try CloudFlow.Json.write(v)); return v
    }
    func forget() throws { lock.lock(); defer { lock.unlock() }; try store.clear() }

    func isActive() throws -> Bool { let v = try read(); return v["pairing"] is [String: Any] && v["selected"] as? Bool == true }
    private func token(_ v: [String: Any], _ relay: String) -> String { (v["tokens"] as? [String: Any])?[relay] as? String ?? "" }
    var status: String {
        guard let v = try? read() else { return "The cloud relay record cannot be read. Use Forget cloud relay, then pair again." }
        let p = v["pairing"] as? [String: Any], pending = v["pending"] as? [String: Any]
        let relay = p != nil ? Self.str(p, "relay") : Self.str(pending, "relay"), host = URLComponents(string: relay)?.host ?? ""
        let signedIn = !relay.isEmpty && !token(v, relay).isEmpty
        if let p { return "Paired with \(host) as \(Self.str(p, "name").isEmpty ? "this iPhone" : Self.str(p, "name")). " + (v["selected"] as? Bool == true ? "In use." : "Paused.") + (signedIn ? " Signed in." : " Signed out: use Sign in again.") }
        if pending != nil { return "Pairing with \(host) not finished." + (signedIn ? "" : " Sign in to continue.") }
        return "Not paired."
    }
    /// Taken when the user asks to sign in: the relay and the record's epoch at that moment. Empty relay: nothing to sign in to.
    func ticket() throws -> Ticket {
        lock.lock(); defer { lock.unlock() }
        let v = try unlockedRead(), pending = v["pending"] as? [String: Any], p = v["pairing"] as? [String: Any]
        return Ticket(relay: pending != nil ? Self.str(pending, "relay") : Self.str(p, "relay"), epoch: Self.str(v, "epoch"))
    }
    func session() throws -> CloudFlow.Session {
        let v = try read()
        guard let p = v["pairing"] as? [String: Any] else { throw CloudFlow.RelayError(message: "Pair the cloud relay first.") }
        let relay = Self.str(p, "relay")
        return CloudFlow.Session(relay: relay, token: token(v, relay), hostKey: try CloudFlow.key32(p["hostKey"]), privateKey: try CloudFlow.key32(p["privateKey"]))
    }
    func select(_ selected: Bool) throws { try update { v in guard v["pairing"] is [String: Any] else { throw CloudFlow.RelayError(message: "Pair the cloud relay first.") }; v["selected"] = selected } }
    /// Drops a refused token only for the relay that refused it, and only while it is still the saved one.
    func dropToken(_ relay: String?, _ refused: String?) {
        guard let relay, let refused else { return }
        _ = try? update { v in if var t = v["tokens"] as? [String: Any], t[relay] as? String == refused { t[relay] = nil; v["tokens"] = t } }
    }

    /// Saves the pending pairing (the same code again keeps its key: the host's lost-reply retry) and returns, from the same
    /// locked step, the ticket for its sign-in; `needsSignIn` is false when a token for that relay is already saved.
    func pair(_ text: String) throws -> Ticket {
        let code = try CloudFlow.parsePairingCode(text)
        let v = try update { v in
            let old = v["pending"] as? [String: Any]
            if old == nil || Self.str(old, "bindSecret") != code.bindSecret || Self.str(old, "relay") != code.relay || Self.str(old, "hostKey") != code.hostKey {
                v["pending"] = ["relay": code.relay, "hostKey": code.hostKey, "bindSecret": code.bindSecret, "privateKey": CloudFlow.b64u(Noise.generatePrivateKey())] as [String: Any]
            }
        }
        return Ticket(relay: code.relay, epoch: Self.str(v, "epoch"), needsSignIn: token(v, code.relay).isEmpty)
    }
    /// Saves the pending login (10 minutes) and returns the relay's sign-in URL for the browser.
    func startSignIn(_ ticket: Ticket, client: String) throws -> URL {
        let verifier = Self.random(), state = Self.random()
        let challenge = CloudFlow.b64u(Data(SHA256.hash(data: Data(verifier.utf8))))
        try update { v in
            let pending = v["pending"] as? [String: Any], p = v["pairing"] as? [String: Any]
            guard Self.str(pending, "relay") == ticket.relay && pending != nil || Self.str(p, "relay") == ticket.relay && p != nil else { throw CloudFlow.RelayError(message: "Paste a pairing code first.") }
            // Same record as when the user asked: after Forget (even with the same relay paired again) a queued sign-in starts nothing.
            guard Self.str(v, "epoch") == ticket.epoch else { throw CloudFlow.RelayError(message: "The cloud relay changed. Start sign-in again.") }
            let seq = (v["loginSeq"] as? Int ?? 0) + 1
            v["loginSeq"] = seq
            v["login"] = ["relay": ticket.relay, "verifier": verifier, "state": state, "expires": Int(now() + Self.loginSeconds * 1000), "seq": seq] as [String: Any]
        }
        var c = URLComponents(string: ticket.relay + "/login")!
        c.queryItems = [URLQueryItem(name: "client", value: client), URLQueryItem(name: "challenge", value: challenge), URLQueryItem(name: "state", value: state)]
        return c.url!
    }
    /// The sign-in callback: taken only while this app's own login is pending, its state matches and it has not expired.
    func finishSignIn(code: String?, state: String?, redeem: Redeem, bind: Bind) async throws -> String {
        var taken: [String: Any]?, epoch = ""
        // Checked and consumed in one locked step: of two racing callbacks, only one finds the login.
        try update { v in
            guard let login = v["login"] as? [String: Any], let expires = login["expires"] as? Int, Double(expires) > now(), let state, let code,
                  code.range(of: "^[A-Za-z0-9_-]{43}$", options: .regularExpression) != nil, Data(state.utf8) == Data(Self.str(login, "state").utf8) else { return }
            taken = login; epoch = Self.str(v, "epoch"); v["login"] = nil
        }
        guard let taken, let code else { throw CloudFlow.RelayError(message: "This sign-in link is not valid. Start sign-in again from Settings.") }
        let relay = Self.str(taken, "relay"), seq = taken["seq"] as? Int ?? 0
        let token = try await redeem(relay, code, Self.str(taken, "verifier"))
        // Kept only within the same epoch and only if no newer sign-in already stored its token.
        var kept = false
        try update { v in
            guard Self.str(v, "epoch") == epoch else { return }
            var seqs = v["tokenSeq"] as? [String: Any] ?? [:]
            if let stored = seqs[relay] as? Int, stored > seq { return }
            var t = v["tokens"] as? [String: Any] ?? [:]
            t[relay] = token; seqs[relay] = seq; v["tokens"] = t; v["tokenSeq"] = seqs; kept = true
        }
        guard kept else { throw CloudFlow.RelayError(message: "This sign-in was replaced or the cloud relay was forgotten. Nothing was saved.") }
        let pending = try read()["pending"] as? [String: Any]
        return Self.str(pending, "relay") == relay && pending != nil ? try await self.bind(bind) : "Signed in to the cloud relay."
    }
    /// Binds the pending key, relay only. Kept only while that same pending key is current; a working pairing stays until then.
    func bind(_ bind: Bind) async throws -> String {
        let v = try read()
        guard let pending = v["pending"] as? [String: Any] else { throw CloudFlow.RelayError(message: "Paste a pairing code first.") }
        let relay = Self.str(pending, "relay"), key = Self.str(pending, "privateKey")
        let s = CloudFlow.Session(relay: relay, token: token(v, relay), hostKey: try CloudFlow.key32(pending["hostKey"]), privateKey: try CloudFlow.key32(key))
        let answer: [String: Any]
        do { answer = try await bind(s, Self.str(pending, "bindSecret")) }
        catch let e as CloudFlow.RelayError { if e.signIn { dropToken(e.relay, e.token) }; throw e }
        guard let deviceId = answer["deviceId"] as? String, !deviceId.isEmpty else { throw CloudFlow.RelayError(message: "Pairing failed.") }
        var kept = false
        try update { value in
            guard let current = value["pending"] as? [String: Any], Self.str(current, "privateKey") == key else { return }
            value["pairing"] = ["relay": relay, "hostKey": Self.str(current, "hostKey"), "privateKey": key, "deviceId": deviceId, "name": answer["name"] as? String ?? ""] as [String: Any]
            value["selected"] = true; value["pending"] = nil
            if let t = value["tokens"] as? [String: Any] { value["tokens"] = t.filter { $0.key == relay } }
            kept = true
        }
        guard kept else { throw CloudFlow.RelayError(message: "Pairing was cancelled. Revoke this device on the relay host.") }
        return "Cloud relay paired."
    }
}
