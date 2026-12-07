import Foundation
import Security

enum RelayError: LocalizedError {
    case message(String)
    var errorDescription: String? { if case .message(let value) = self { return value }; return nil }
}

enum Pairing {
    static func forget() {
        let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "com.squarrel.nuttype.relay", kSecAttrAccount as String: "token"]
        SecItemDelete(query as CFDictionary)
    }
    static func saveToken(_ token: String) throws {
        let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "com.squarrel.nuttype.relay", kSecAttrAccount as String: "token"]
        let attributes: [String: Any] = [kSecValueData as String: Data(token.utf8), kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly]
        let updated = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
        if updated == errSecItemNotFound {
            var item = query
            attributes.forEach { item[$0.key] = $0.value }
            guard SecItemAdd(item as CFDictionary, nil) == errSecSuccess else { throw RelayError.message("Could not save pairing token securely.") }
        } else if updated != errSecSuccess { throw RelayError.message("Could not update pairing token. Existing token preserved.") }
    }
    static func token() throws -> String {
        let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "com.squarrel.nuttype.relay", kSecAttrAccount as String: "token", kSecReturnData as String: true, kSecMatchLimit as String: kSecMatchLimitOne]
        var output: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &output) == errSecSuccess, let data = output as? Data, let token = String(data: data, encoding: .utf8) else { throw RelayError.message("Pair this iPhone in Settings first.") }
        return token
    }
}

final class Relay: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    static let shared = Relay()
    static func endpoint(_ value: String) throws -> URL {
        guard let url = URL(string: value.trimmingCharacters(in: .whitespacesAndNewlines)), let host = url.host?.lowercased(), url.user == nil, url.password == nil, url.query == nil, url.fragment == nil else { throw RelayError.message("Enter a private relay URL.") }
        let octets = host.split(separator: ".").compactMap { Int($0) }
        let ipv4 = octets.count == 4 && octets.allSatisfy { (0...255).contains($0) }
        let privateIP = ipv4 && (octets[0] == 127 || octets[0] == 10 || octets[0] == 192 && octets[1] == 168 || octets[0] == 172 && (16...31).contains(octets[1]))
        guard host == "localhost" || host == "::1" || privateIP || host.hasSuffix(".ts.net"), url.scheme == "https" || url.scheme == "http" && (host == "localhost" || host == "127.0.0.1") else { throw RelayError.message("Use Tailscale or private HTTPS relay. Public cloud endpoints are rejected.") }
        return url
    }
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }
    /// Cloud relay first when paired and selected (CloudRelay); else the saved private URL, as before.
    func request(_ path: String, body: Data? = nil, type: String = "application/json") async throws -> [String: Any] {
        if try CloudRelay.state.isActive() { return try await CloudRelay.request(path, body: body, type: type) }
        let base = try Self.endpoint(Shared.defaults.string(forKey: "relayURL") ?? "")
        var request = URLRequest(url: base.appendingPathComponent(path))
        request.httpMethod = body == nil ? "GET" : "POST"
        request.httpBody = body
        request.timeoutInterval = 180
        request.setValue("Bearer \(try Pairing.token())", forHTTPHeaderField: "Authorization")
        request.setValue(type, forHTTPHeaderField: "Content-Type")
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieStorage = nil
        let session = URLSession(configuration: config, delegate: self, delegateQueue: nil)
        defer { session.finishTasksAndInvalidate() }
        let (data, response) = try await session.data(for: request)
        guard data.count < 2_000_000, let object = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { throw RelayError.message("Invalid relay response.") }
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw RelayError.message(object["error"] as? String ?? "Relay request failed.") }
        return object
    }
}

/// The cloud relay record in the Keychain: one item, this device only, readable while unlocked.
struct KeychainCloudStore: CloudStore {
    private let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "com.squarrel.nuttype.relay", kSecAttrAccount as String: "cloud"]
    func load() throws -> String? {
        var q = query; q[kSecReturnData as String] = true; q[kSecMatchLimit as String] = kSecMatchLimitOne
        var output: CFTypeRef?
        let status = SecItemCopyMatching(q as CFDictionary, &output)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = output as? Data, let text = String(data: data, encoding: .utf8) else { throw RelayError.message("The cloud relay record cannot be read. Use Forget cloud relay, then pair again.") }
        return text
    }
    func save(_ json: String) throws {
        let attributes: [String: Any] = [kSecValueData as String: Data(json.utf8), kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly]
        let updated = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
        if updated == errSecItemNotFound {
            var item = query; attributes.forEach { item[$0.key] = $0.value }
            guard SecItemAdd(item as CFDictionary, nil) == errSecSuccess else { throw RelayError.message("Could not save the cloud relay record securely.") }
        } else if updated != errSecSuccess { throw RelayError.message("Could not update the cloud relay record.") }
    }
    func clear() throws {
        let status = SecItemDelete(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw RelayError.message("Could not remove the cloud relay record (Keychain status \(status)).") }
    }
}

/// Cloud relay binding for the app: the Keychain record, sign-in bind, and the request entry point.
enum CloudRelay {
    static let state = CloudState(store: KeychainCloudStore())
    static func bindOverRelay(_ s: CloudFlow.Session, _ bindSecret: String) async throws -> [String: Any] {
        let r = try await CloudFlow.exchange(s, method: "POST", path: "/v1/bind", headers: ["content-type": "application/json"], body: Data(try CloudFlow.Json.write(["bindSecret": bindSecret]).utf8), state: CloudFlow.State())
        let answer = (try? CloudFlow.Json.parse(String(decoding: r.body, as: UTF8.self))) as? [String: Any]
        guard r.status == 200, let answer else { throw RelayError.message(answer?["error"] as? String ?? "Pairing failed (HTTP \(r.status)).") }
        return answer
    }
    /// Paired and selected: cloud relay, then the plain route only when it is a Tailscale https *.ts.net URL (only before sent).
    static func request(_ path: String, body: Data?, type: String) async throws -> [String: Any] {
        let s = try state.session(), method = body == nil ? "GET" : "POST", route = "/" + path
        var headers: [String: String] = [:]
        if body != nil { headers["content-type"] = type }
        // Fallback target and its credential are read and checked once; the fallback uses exactly this pair.
        let url = Shared.defaults.string(forKey: "relayURL") ?? ""
        var fallback: (() async throws -> CloudFlow.Reply)?
        if CloudFlow.tailscaleRoute(url), let base = try? Relay.endpoint(url), let token = try? Pairing.token(), token.count >= 32 {
            fallback = { try await CloudFlow.plain(base: base, token: token, path: route, body: body, type: type) }
        }
        let reply = try await CloudFlow.route({ st in
            do { return try await CloudFlow.exchange(s, method: method, path: route, headers: headers, body: body ?? Data(), state: st) }
            catch let e as CloudFlow.RelayError { if e.signIn { state.dropToken(e.relay, e.token) }; throw e }
        }, fallback: fallback, readOnly: CloudFlow.readOnly(method, route))
        guard let object = (try? JSONSerialization.jsonObject(with: reply.body)) as? [String: Any] else { throw RelayError.message("Relay HTTP \(reply.status)") }
        guard reply.status == 200 else { throw RelayError.message(object["error"] as? String ?? "Relay HTTP \(reply.status)") }
        return object
    }
}
