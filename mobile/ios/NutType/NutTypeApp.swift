import SwiftUI
import UIKit
import AuthenticationServices

@main
struct NutTypeApp: App {
    @StateObject private var recorder = Recorder()
    var body: some Scene { WindowGroup { ContentView().environmentObject(recorder).tint(Color(red: 0.25, green: 0.42, blue: 0.22)) } }
}

struct ContentView: View {
    @EnvironmentObject var recorder: Recorder
    var body: some View {
        TabView {
            NavigationStack {
                Form {
                    Section { Text("Good ideas don’t wait for your fingers.").font(.title2).fontWeight(.medium);Text("Speak. No typing necessary.").foregroundStyle(.secondary) }
                    Section("Your words") { TextEditor(text: $recorder.draft).frame(minHeight: 160).accessibilityLabel("Dictation draft");Button(recorder.recording ? "Stop recording" : "Speak") { recorder.recording ? recorder.stop() : recorder.start() };Button("Cancel", role: .cancel) { recorder.cancel() };Button("Copy words") { UIPasteboard.general.string = recorder.draft };Button("Save as note") { recorder.addNote(recorder.draft) } }
                    Section("Use NutType keyboard") { Text("iOS keyboards cannot access microphone. Start a keyboard session here, then return to your writing app and use NutType keyboard.");Button(recorder.keyboardSession ? "End keyboard session" : "Enable keyboard session · 15 minutes") { recorder.keyboardSession ? recorder.endSession() : recorder.enableKeyboardSession() };Text("Session keeps microphone active with visible system indicator. Audio is discarded until you tap Speak.").font(.footnote).foregroundStyle(.secondary) }
                    Section { Text(recorder.status).font(.footnote);Button("Retry saved recording") { recorder.retry() } }
                }.navigationTitle("NutType")
            }.tabItem { Label("Home", systemImage: "waveform") }
            NavigationStack { List { ForEach(recorder.history) { item in VStack(alignment: .leading, spacing: 8) { Text(item.text);Text(item.date, style: .date).font(.caption).foregroundStyle(.secondary);Button("Copy") { UIPasteboard.general.string = item.text } } }.onDelete { recorder.history.remove(atOffsets: $0);recorder.persist() } }.navigationTitle("History") }.tabItem { Label("History", systemImage: "clock") }
            NavigationStack { List { ForEach(recorder.notes) { note in Text(note.text) }.onDelete { recorder.notes.remove(atOffsets: $0);recorder.persist() } }.navigationTitle("Notes") }.tabItem { Label("Notes", systemImage: "note.text") }
            NavigationStack { VocabularyView() }.tabItem { Label("Personalize", systemImage: "textformat.abc") }
            NavigationStack { SettingsView() }.tabItem { Label("Settings", systemImage: "gearshape") }
        }
    }
}

struct SettingsView: View {
    @EnvironmentObject var recorder: Recorder
    @State private var url = Shared.defaults.string(forKey: "relayURL") ?? ""
    @State private var token = ""
    @State private var message = ""
    @State private var language = "auto"
    @State private var cloudCode = ""
    @State private var cloudStatus = CloudRelay.state.status
    @State private var cloudActive = (try? CloudRelay.state.isActive()) ?? false
    @Environment(\.webAuthenticationSession) private var webAuthenticationSession
    var body: some View {
        Form {
            Section("Cloud relay") { Text("Reach NutType on your computer from anywhere, without Tailscale. Audio is sealed end to end: the relay passes only encrypted bytes. A Tailscale relay URL below (https://….ts.net) becomes its fallback.").font(.footnote);Text(cloudStatus).font(.footnote);SecureField("Pairing code · nuttype1:…", text: $cloudCode).textInputAutocapitalization(.never).autocorrectionDisabled();Button("Pair") { Task { await cloudPair() } };Button("Sign in again") { do { let ticket = try CloudRelay.state.ticket();Task { await cloudRun { try await signIn(ticket) } } } catch { message = error.localizedDescription } };Button(cloudActive ? "Pause cloud relay" : "Use cloud relay") { do { try CloudRelay.state.select(!cloudActive) } catch { message = error.localizedDescription };refreshCloud() };Button("Forget cloud relay", role: .destructive) { do { try CloudRelay.state.forget();message = "Cloud relay pairing removed. Revoke this device on the relay host too." } catch { message = error.localizedDescription };refreshCloud() } }
            Section("Your own relay") { TextField("Private HTTPS relay URL", text: $url).textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL);SecureField("Pairing token · leave empty to keep", text: $token);Button("Save pairing") { do { _ = try Relay.endpoint(url);if !token.isEmpty { guard token.count >= 32 else { throw RelayError.message("Pairing token is incomplete.") };try Pairing.saveToken(token);token = "" };Shared.defaults.set(url, forKey: "relayURL");message = "Pairing saved securely." } catch { message = error.localizedDescription } };Button("Test relay") { Task { do { _ = try await Relay.shared.request("v1/preferences");message = "Relay connected." } catch { message = error.localizedDescription } } };Text(message).font(.footnote) }
            Section("Language") { TextField("Dictation language code", text: $language).textInputAutocapitalization(.never);Button("Set language on relay") { Task { do { _ = try await Relay.shared.request("v1/preferences", body: JSONSerialization.data(withJSONObject: ["settings": ["language": language]]));message = "Language saved. Selected speech model must support it." } catch { message = error.localizedDescription } } } }
            Section("Enable keyboard") { Text("Open iPhone Settings, General, Keyboard, Keyboards, Add New Keyboard, then NutType. Enable Full Access for shared app data. Password fields use system keyboard.");Button("Open Settings") { if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) } } }
            Section("Privacy") { Text("Audio is processed by your paired local model. Recording failures preserve recovery audio in protected app storage. The phone reaches it through the cloud relay (sealed end to end) or your private relay.");Button("Delete saved audio", role: .destructive) { if let file = Shared.directory?.appendingPathComponent("pending-recording.f32") { try? FileManager.default.removeItem(at: file) } };Button("End microphone session") { recorder.endSession() };Button("Forget pairing", role: .destructive) { Pairing.forget();Shared.defaults.removeObject(forKey: "relayURL");url = "";recorder.endSession();message = "Pairing removed from this phone. Revoke device in desktop app to invalidate its token." } }
        }.navigationTitle("Settings")
    }
    func refreshCloud() { cloudStatus = CloudRelay.state.status;cloudActive = (try? CloudRelay.state.isActive()) ?? false }
    func cloudRun(_ work: () async throws -> String) async { do { message = try await work() } catch { message = error.localizedDescription };refreshCloud() }
    /// Saves the code and takes its sign-in ticket in one step; signs in only when no token for that relay is saved.
    func cloudPair() async {
        let text = cloudCode;cloudCode = ""
        await cloudRun { let ticket = try CloudRelay.state.pair(text);return ticket.needsSignIn ? try await signIn(ticket) : try await CloudRelay.state.bind(CloudRelay.bindOverRelay) }
    }
    /// Google sign-in in an authentication session: only this session receives the com.squarrel.nuttype:// return.
    func signIn(_ ticket: CloudState.Ticket) async throws -> String {
        guard !ticket.relay.isEmpty else { throw RelayError.message("Paste a pairing code first.") }
        let url = try CloudRelay.state.startSignIn(ticket, client: "ios")
        let callback = try await webAuthenticationSession.authenticate(using: url, callbackURLScheme: "com.squarrel.nuttype", preferredBrowserSession: .ephemeral)
        guard callback.host == "auth" else { throw RelayError.message("This sign-in link is not valid. Start sign-in again from Settings.") }
        let items = URLComponents(url: callback, resolvingAgainstBaseURL: false)?.queryItems ?? []
        return try await CloudRelay.state.finishSignIn(code: items.first { $0.name == "code" }?.value, state: items.first { $0.name == "state" }?.value,
            redeem: { try await CloudFlow.redeem(relay: $0, code: $1, verifier: $2) }, bind: CloudRelay.bindOverRelay)
    }
}

struct VocabularyView: View {
    @State private var collection = "dictionary"
    @State private var word = ""
    @State private var expansion = ""
    @State private var editingID: String?
    @State private var entries: [[String: Any]] = []
    @State private var message = ""
    var body: some View {
        Form {
            Picker("Collection", selection: $collection) { Text("Dictionary").tag("dictionary");Text("Snippets").tag("snippets") }.pickerStyle(.segmented)
            Section(editingID == nil ? "Add entry" : "Edit entry") { TextField(collection == "dictionary" ? "Preferred spelling" : "Spoken trigger", text: $word);TextField(collection == "dictionary" ? "Recognized phrase" : "Exact expansion", text: $expansion, axis: .vertical);Button("Save to paired relay") { Task { do { var entry = collection == "dictionary" ? ["word": word, "alias": expansion] : ["trigger": word, "expansion": expansion];if let editingID { entry["id"] = editingID };let data = try JSONSerialization.data(withJSONObject: ["collection": collection, "entry": entry]);_ = try await Relay.shared.request("v1/preferences", body: data);message = "Saved.";clearEntry();await load() } catch { message = error.localizedDescription } } };if editingID != nil { Button("Cancel edit") { clearEntry() } } }
            Section("Your entries") { ForEach(Array(entries.enumerated()), id: \.offset) { _, item in VStack(alignment: .leading) { Text(item[collection == "dictionary" ? "word" : "trigger"] as? String ?? "");Text(item[collection == "dictionary" ? "alias" : "expansion"] as? String ?? "").font(.caption).foregroundStyle(.secondary);HStack { Button("Edit") { editingID = item["id"] as? String;word = item[collection == "dictionary" ? "word" : "trigger"] as? String ?? "";expansion = item[collection == "dictionary" ? "alias" : "expansion"] as? String ?? "" };Button("Delete", role: .destructive) { Task { do { guard let id = item["id"] as? String else { return };_ = try await Relay.shared.request("v1/preferences", body: JSONSerialization.data(withJSONObject: ["collection": collection, "op": "delete", "id": id]));if editingID == id { clearEntry() };await load() } catch { message = error.localizedDescription } } } }.buttonStyle(.borderless) } };Button("Refresh") { Task { await load() } } }
            Section("Writing style") { ForEach(["formal", "casual", "very casual", "excited"], id: \.self) { style in Button(style) { Task { do { let styles = Dictionary(uniqueKeysWithValues: ["personal", "work", "email", "other"].map { ($0, style) });_ = try await Relay.shared.request("v1/preferences", body: JSONSerialization.data(withJSONObject: ["settings": ["styles": styles]]));message = "Style saved." } catch { message = error.localizedDescription } } } } }
            Text(message).font(.footnote)
        }.navigationTitle("Personalize").task { await load() }.onChange(of: collection) { clearEntry();Task { await load() } }
    }
    func clearEntry() { editingID = nil;word = "";expansion = "" }
    func load() async { do { let value = try await Relay.shared.request("v1/preferences");entries = value[collection] as? [[String: Any]] ?? [] } catch { message = error.localizedDescription } }
}
