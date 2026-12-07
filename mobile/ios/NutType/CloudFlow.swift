import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking // Linux test build only
#endif

/// Cloud relay, device side, mirroring src/core/cloud.mjs and Android's CloudFlow.java: one Noise exchange per request and
/// the plan's §6 request flow. Relay first; Tailscale fallback only for a §6 step 2 outcome and only before `sent`; after
/// `sent` a read-only route makes one relay-only retry and a write never retries. Cancel (Swift task cancellation) stops
/// everything and cancels the URLSession task at any stage, connection setup included. Any abandoned session with a usable
/// `ch` gets one best-effort DELETE with its own deadline.
enum CloudFlow {
    /// Per session-open attempt; per session from its open request; for the cleanup DELETE. Tests shorten them.
    nonisolated(unsafe) static var openSeconds: Double = 20, sessionSeconds: Double = 400, cleanupSeconds: Double = 5
    /// The plain route keeps its timeout as before: 180 s idle, no total limit (no session budget).
    nonisolated(unsafe) static var plainSeconds: Double = 180

    struct RelayError: LocalizedError {
        let message: String
        var retry = false, fallback = false, signIn = false, host = false
        var relay: String? = nil, token: String? = nil
        var errorDescription: String? { message }
        static func transport(_ m: String) -> RelayError { RelayError(message: m, retry: true, fallback: true) }
    }
    struct Reply { let status: Int; let body: Data }
    struct Session { let relay: String; let token: String; let hostKey: Data; let privateKey: Data }
    final class State { var sent = false }

    // MARK: pairing code, routes

    static func key32(_ value: Any?) throws -> Data {
        guard let text = value as? String, text.count == 43, text.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") }), let d = base64url(text), d.count == 32 else { throw RelayError(message: "Invalid key.") }
        return d
    }
    static func base64url(_ s: String) -> Data? {
        var b = s.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        while b.count % 4 != 0 { b += "=" }
        return Data(base64Encoded: b)
    }
    static func b64u(_ d: Data) -> String { d.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "") }

    static func relayOrigin(_ value: Any?) throws -> String {
        let bad = RelayError(message: "Cloud relay address must be an https origin.")
        guard let text = value as? String, let c = URLComponents(string: text), c.scheme == "https", let host = c.host?.lowercased(), !host.isEmpty,
              c.user == nil, c.password == nil, c.query == nil, c.fragment == nil, c.path.isEmpty || c.path == "/" else { throw bad }
        return "https://\(host)" + (c.port.map { $0 == 443 ? "" : ":\($0)" } ?? "")
    }
    /// `nuttype1:<base64url {v:1, relay, hostKey, bindSecret}>` from `node src/relay.mjs pair <name>` on the relay host.
    static func parsePairingCode(_ text: String) throws -> (relay: String, hostKey: String, bindSecret: String) {
        let code = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let notCode = RelayError(message: "This is not a NutType pairing code. Create one with \"node src/relay.mjs pair <name>\" on the relay host.")
        guard code.hasPrefix("nuttype1:"), code.count <= 2009, let raw = base64url(String(code.dropFirst(9))), let json = String(data: raw, encoding: .utf8),
              let m = (try? Json.parse(json)) as? [String: Any], m["v"] as? Int == 1, (try? key32(m["hostKey"])) != nil, (try? key32(m["bindSecret"])) != nil else { throw notCode }
        return (try relayOrigin(m["relay"]), m["hostKey"] as! String, m["bindSecret"] as! String)
    }
    /// Tailscale fallback target: https on a *.ts.net name only. Never an IP literal, LAN or loopback.
    static func tailscaleRoute(_ url: String) -> Bool {
        guard let c = URLComponents(string: url.trimmingCharacters(in: .whitespacesAndNewlines)), c.scheme == "https", let host = c.host?.lowercased() else { return false }
        return host.range(of: #"^[a-z0-9-]+(\.[a-z0-9-]+)*\.ts\.net$"#, options: .regularExpression) != nil
    }
    /// Host-read-only routes may make the one relay-only retry after `sent`.
    static func readOnly(_ method: String, _ path: String) -> Bool { method == "GET" || path == "/v1/transcribe" || path == "/v1/rewrite" }

    // MARK: HTTP: one attempt, redirects refused, capped answers, real cancellation

    private final class Call: NSObject, URLSessionDataDelegate, @unchecked Sendable {
        let max: Int; var status = 0; var body = Data(); var tooLarge = false
        private let lock = NSLock()
        private var done: ((Result<(Int, Data), Error>) -> Void)?, early: Result<(Int, Data), Error>?
        private var settled = false, timedOut = false
        /// Our own deadline. Under the lock: if the call has not completed yet, it ends as a timeout (whatever the cancel
        /// it triggers reports), unless a non-200 status already arrived: that status stands, as for any broken error body.
        /// A completion that came first stands.
        func timeout(_ task: URLSessionTask) { lock.lock(); let fire = !settled; if fire { timedOut = true }; lock.unlock(); if fire { task.cancel() } }
        init(max: Int) { self.max = max }
        /// The continuation's resume. A completion that came first (a task cancelled before it started) is kept and handed
        /// over here, so the continuation is resumed exactly once either way.
        func onDone(_ f: @escaping (Result<(Int, Data), Error>) -> Void) {
            lock.lock(); if let r = early { early = nil; lock.unlock(); f(r); return }; done = f; lock.unlock()
        }
        private func finish(_ result: Result<(Int, Data), Error>) {
            lock.lock(); settled = true
            let r: Result<(Int, Data), Error> = timedOut && (status == 200 || status == 0) ? .failure(URLError(.timedOut)) : result
            if let f = done { done = nil; lock.unlock(); f(r); return }; if early == nil { early = r }; lock.unlock()
        }
        func urlSession(_ s: URLSession, task: URLSessionTask, willPerformHTTPRedirection r: HTTPURLResponse, newRequest: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }
        func urlSession(_ s: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse, completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
            status = (response as? HTTPURLResponse)?.statusCode ?? 0; completionHandler(.allow)
        }
        func urlSession(_ s: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
            // Error bodies are read only up to 4 KiB (the status is known); a 200 answer over the cap is refused.
            let limit = status == 200 ? max : 4096
            if body.count + data.count > limit { if status == 200 { tooLarge = true }; body.append(data.prefix(Swift.max(0, limit - body.count))); dataTask.cancel(); return }
            body.append(data)
        }
        func urlSession(_ s: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
            // A known non-200 status stands even when its (best-effort) error body breaks; a 200 must arrive whole.
            if tooLarge { finish(.failure(RelayError(message: "Answer too large."))) }
            else if let error, status == 200 || status == 0 { finish(.failure(error)) }
            else { finish(.success((status, body))) }
        }
    }
    /// One request on its own ephemeral session (fresh connection: nothing to resend). Task cancellation (also when it
    /// happened before this call) and the hard deadline both cancel the URLSession task, whatever stage it is in.
    /// `hard`: `seconds` bounds the whole call (cloud). Otherwise it is an idle timeout only (plain route, as before).
    static func call(_ url: URL, method: String, headers: [String: String], body: Data?, seconds: Double, max: Int, hard: Bool = true) async throws -> (Int, Data) {
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: seconds)
        request.httpMethod = method; request.httpBody = body
        headers.forEach { request.setValue($0.value, forHTTPHeaderField: $0.key) }
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieStorage = nil; config.urlCache = nil; config.timeoutIntervalForRequest = seconds; if hard { config.timeoutIntervalForResource = seconds }
        let delegate = Call(max: max)
        let session = URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        let task = session.dataTask(with: request)
        // Own hard deadline: a peer that trickles bytes keeps URLSession's idle timeout from firing, and the resource timeout
        // is not honoured everywhere. At the deadline the task is cancelled, whatever stage it is in.
        let deadline = Task { guard hard else { return }; try await Task.sleep(nanoseconds: UInt64(Swift.max(0, seconds) * 1_000_000_000)); delegate.timeout(task) }
        defer { deadline.cancel() }
        // onDone keeps a completion that arrives before the continuation is installed (cancel before start): no lost resume.
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<(Int, Data), Error>) in
                delegate.onDone { continuation.resume(with: $0) }
                task.resume()
            }
        } onCancel: { task.cancel() }
    }
    private static func auth(_ token: String, octets: Bool) -> [String: String] {
        var h = ["Authorization": "Bearer \(token)"]; if octets { h["Content-Type"] = "application/octet-stream" }; return h
    }
    private static func relayReason(_ code: Any?) -> String {
        switch code as? String {
        case "sign-in": return " (sign-in expired)"
        case "rejected": return " (the NutType host refused this device)"
        case "busy": return " (both relay slots are busy)"
        case "offline": return " (the NutType host is offline)"
        case "timeout": return " (the NutType host did not answer)"
        case "stale": return " (session expired)"
        default: return ""
        }
    }
    /// Retry and fallback flags are offered for every status; route() honours them only before `sent`.
    private static func relayFailure(_ status: Int, _ body: Data, _ s: Session) -> RelayError {
        let code = (try? Json.parse(String(decoding: body, as: UTF8.self)) as? [String: Any])?["error"]
        let signIn = status == 401, transient = status == 503 || status == 504
        return RelayError(message: "Cloud relay returns HTTP \(status)\(relayReason(code)).", retry: transient, fallback: transient || [401, 403, 429].contains(status), signIn: signIn, relay: s.relay, token: signIn ? s.token : nil)
    }

    // MARK: one exchange

    /// One Noise exchange through the relay. `state.sent` turns true right before the first sealed request byte goes to HTTP.
    static func exchange(_ s: Session, method: String, path: String, headers: [String: String], body: Data, state: State) async throws -> Reply {
        guard !s.token.isEmpty else { throw RelayError(message: "Sign in to the cloud relay again.", fallback: true, signIn: true, relay: s.relay) }
        let budget = Date().addingTimeInterval(sessionSeconds)
        let h = try Noise.Client(privateKey: s.privateKey, hostKey: s.hostKey)
        var ch: String?, done = false
        defer { if let ch, !done { cleanup(s, ch) } }
        let opened: (Int, Data)
        do { opened = try await call(URL(string: s.relay + "/v1/session")!, method: "POST", headers: auth(s.token, octets: true), body: h.message1, seconds: min(openSeconds, budget.timeIntervalSinceNow), max: 1024) }
        catch let e as RelayError { throw e }
        catch { if Task.isCancelled { throw error }; throw RelayError.transport("Cloud relay not reachable.") }
        guard opened.0 == 200 else { throw relayFailure(opened.0, opened.1, s) }
        let answer = (try? Json.parse(String(decoding: opened.1, as: UTF8.self))) as? [String: Any]
        if let c = answer?["ch"] as? String, c.range(of: "^[0-9a-f]{32}$", options: .regularExpression) != nil { ch = c }
        guard let channel = ch, let m2 = answer?["msg2"] as? String, m2.range(of: "^[A-Za-z0-9_-]{64}$", options: .regularExpression) != nil, let msg2 = base64url(m2) else { throw RelayError(message: "Cloud relay sent a bad session answer.") }
        let keys: (send: Noise.CipherState, recv: Noise.CipherState)
        do { keys = try h.finish(msg2) } catch { throw RelayError(message: "Cloud relay answer is not from the paired NutType host.") }
        let head = try Json.write(["v": 1, "method": method, "path": path, "headers": headers] as [String: Any])
        let wire = try Noise.seal(keys.send, head: Data(head.utf8), body: body, maxBody: Noise.requestBody, maxWire: Noise.requestWire)
        try Task.checkCancellation()
        state.sent = true
        let claimed = try await call(URL(string: s.relay + "/v1/session/" + channel)!, method: "POST", headers: auth(s.token, octets: true), body: wire, seconds: budget.timeIntervalSinceNow, max: Noise.responseWire)
        guard claimed.0 == 200 else { throw relayFailure(claimed.0, claimed.1, s) }
        let reply: (head: String, body: Data)
        do { reply = try Noise.open(keys.recv, wire: claimed.1, maxBody: Noise.responseBody, maxWire: Noise.responseWire, headOk: headOk) }
        catch { throw RelayError(message: "Cloud relay reply incomplete or altered.") }
        done = true
        let status = ((try? Json.parse(reply.head)) as? [String: Any])?["status"] as? Int ?? 0
        return Reply(status: status, body: reply.body)
    }
    private static func cleanup(_ s: Session, _ ch: String) {
        // Detached: a caller's cancel must not cancel its cleanup.
        Task.detached { _ = try? await call(URL(string: s.relay + "/v1/session/" + ch)!, method: "DELETE", headers: auth(s.token, octets: false), body: nil, seconds: cleanupSeconds, max: 4096) }
    }
    /// Reply head: a strict JSON object (no BOM, nothing after it) with v exactly the integer 1 and an integer status.
    static func headOk(_ head: String) -> Bool {
        guard let m = (try? Json.parse(head)) as? [String: Any], let v = m["v"] as? Int, v == 1, let status = m["status"] as? Int else { return false }
        return abs(status) < 1000
    }

    // MARK: §6 request flow

    static func route<T>(_ attempt: (State) async throws -> T, fallback: (() async throws -> T)?, readOnly: Bool) async throws -> T {
        // Cancel stops everything: no retry and no fallback once the caller's task is cancelled, whatever the error says
        // (a cancelled call can still return an error status that arrived first). A cancelled URLSession task also sends
        // nothing, so this is the policy point, not the only barrier.
        func stop(_ e: Error) -> Bool { Task.isCancelled || e is CancellationError || (e as? RelayError)?.host == true }
        var state = State()
        var error: Error
        do { return try await attempt(state) } catch let e { error = e }
        if stop(error) { throw error }
        if !state.sent, (error as? RelayError)?.retry == true {
            state = State()
            do { return try await attempt(state) } catch let e { error = e }
            if stop(error) { throw error }
        }
        if !state.sent { if let fallback, (error as? RelayError)?.fallback == true { return try await fallback() }; throw error }
        if !readOnly { throw error }
        return try await attempt(State())
    }

    /// The plain route to an already validated URL with its own token: one attempt, redirects refused, answer at most 2 MB.
    static func plain(base: URL, token: String, path: String, body: Data?, type: String) async throws -> Reply {
        var h = auth(token, octets: false); if body != nil { h["Content-Type"] = type }
        let r = try await call(base.appendingPathComponent(String(path.drop(while: { $0 == "/" }))), method: body == nil ? "GET" : "POST", headers: h, body: body, seconds: plainSeconds, max: 2_000_000, hard: false)
        return Reply(status: r.0, body: r.1)
    }
    /// Sign-in code to session token (PKCE verifier). One attempt, no redirects, answer at most 4 KiB.
    static func redeem(relay: String, code: String, verifier: String) async throws -> String {
        let r: (Int, Data)
        do { r = try await call(URL(string: relay + "/v1/token")!, method: "POST", headers: ["Content-Type": "application/json"], body: Data(try Json.write(["code": code, "verifier": verifier]).utf8), seconds: openSeconds, max: 4096) }
        catch { throw RelayError(message: "Cloud relay not reachable.") }
        guard r.0 == 200, let token = ((try? Json.parse(String(decoding: r.1, as: UTF8.self))) as? [String: Any])?["token"] as? String,
              token.range(of: "^[A-Za-z0-9_-]{1,1024}[.][A-Za-z0-9_-]{43}$", options: .regularExpression) != nil else {
            throw RelayError(message: "The cloud relay did not accept this sign-in. Check that this Google account is allowed.")
        }
        return token
    }

    // MARK: strict JSON (RFC 8259, like JSON.parse)

    /// Objects to [String: Any], arrays to [Any], integer literals to Int, other numbers to Double. Rejects a BOM, trailing
    /// text, depth over 32, control characters in strings and anything JSON.parse rejects.
    enum Json {
        struct Bad: Error {}
        static func parse(_ text: String) throws -> Any {
            var p = Parser(Array(text.unicodeScalars)); p.space(); let v = try p.value(0); p.space()
            guard p.i == p.s.count else { throw Bad() }
            return v
        }
        static func write(_ v: Any) throws -> String {
            switch v {
            case is NSNull: return "null"
            case let b as Bool: return b ? "true" : "false"
            case let n as Int: return String(n)
            case let s as String: return quote(s)
            case let m as [String: Any]: return "{" + (try m.keys.sorted().map { quote($0) + ":" + (try write(m[$0]!)) }.joined(separator: ",")) + "}"
            case let a as [Any]: return "[" + (try a.map { try write($0) }.joined(separator: ",")) + "]"
            default: throw Bad()
            }
        }
        static func quote(_ s: String) -> String {
            var out = "\""
            for u in s.unicodeScalars {
                switch u {
                case "\"": out += "\\\""
                case "\\": out += "\\\\"
                default: if u.value < 0x20 { out += String(format: "\\u%04x", u.value) } else { out.unicodeScalars.append(u) }
                }
            }
            return out + "\""
        }
        private struct Parser {
            let s: [Unicode.Scalar]; var i = 0
            init(_ s: [Unicode.Scalar]) { self.s = s }
            mutating func space() { while i < s.count, [" ", "\t", "\n", "\r"].contains(s[i]) { i += 1 } }
            mutating func take(_ w: String) -> Bool {
                let u = Array(w.unicodeScalars); guard i + u.count <= s.count, Array(s[i..<i + u.count]) == u else { return false }
                i += u.count; return true
            }
            mutating func value(_ depth: Int) throws -> Any {
                guard depth <= 32, i < s.count else { throw Bad() }
                switch s[i] {
                case "{":
                    i += 1; var m: [String: Any] = [:]; space()
                    if take("}") { return m }
                    while true {
                        space(); guard i < s.count, s[i] == "\"" else { throw Bad() }
                        let k = try string(); space(); guard take(":") else { throw Bad() }; space()
                        m[k] = try value(depth + 1); space()
                        if take("}") { return m }; guard take(",") else { throw Bad() }
                    }
                case "[":
                    i += 1; var a: [Any] = []; space()
                    if take("]") { return a }
                    while true { space(); a.append(try value(depth + 1)); space(); if take("]") { return a }; guard take(",") else { throw Bad() } }
                case "\"": return try string()
                default:
                    if take("true") { return true }; if take("false") { return false }; if take("null") { return NSNull() }
                    let start = i; var integer = true
                    if i < s.count, s[i] == "-" { i += 1 }
                    if i < s.count, s[i] == "0" { i += 1 } else { try digits() }
                    if i < s.count, s[i] == "." { i += 1; try digits(); integer = false }
                    if i < s.count, s[i] == "e" || s[i] == "E" { i += 1; if i < s.count, s[i] == "+" || s[i] == "-" { i += 1 }; try digits(); integer = false }
                    let n = String(String.UnicodeScalarView(s[start..<i]))
                    if integer, n.count <= 18, let v = Int(n) { return v }
                    guard let d = Double(n) else { throw Bad() }; return d
                }
            }
            mutating func digits() throws { let start = i; while i < s.count, ("0"..."9").contains(s[i]) { i += 1 }; guard i > start else { throw Bad() } }
            mutating func string() throws -> String {
                i += 1; var out = String.UnicodeScalarView()
                while true {
                    guard i < s.count else { throw Bad() }
                    let c = s[i]; i += 1
                    if c == "\"" { return String(out) }
                    guard c.value >= 0x20 else { throw Bad() }
                    guard c == "\\" else { out.append(c); continue }
                    guard i < s.count else { throw Bad() }
                    let e = s[i]; i += 1
                    switch e {
                    case "\"", "\\", "/": out.append(e)
                    case "b": out.append("\u{08}"); case "f": out.append("\u{0C}"); case "n": out.append("\n"); case "r": out.append("\r"); case "t": out.append("\t")
                    case "u":
                        guard i + 4 <= s.count else { throw Bad() }
                        var u: UInt32 = 0
                        for k in 0..<4 { guard let d = Int(String(s[i + k]), radix: 16), s[i + k].isASCII else { throw Bad() }; u = u * 16 + UInt32(d) }
                        i += 4
                        // Lone surrogates have no scalar; keep U+FFFD (the text is still refused nowhere it matters: keys and codes are ASCII).
                        out.append(Unicode.Scalar(u) ?? "\u{FFFD}")
                    default: throw Bad()
                    }
                }
            }
        }
    }
}
