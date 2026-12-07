import Foundation
import AVFoundation
import Combine

private final class AudioCapture: @unchecked Sendable {
    private let lock = NSLock()
    private var samples = Data()
    private var accepting = false
    func begin() { lock.lock();defer { lock.unlock() };samples = Data();accepting = true }
    func stop() -> Data { lock.lock();defer { lock.unlock() };accepting = false;let data = samples;samples = Data();return data }
    func isActive() -> Bool { lock.lock();defer { lock.unlock() };return accepting }
    func append(_ data: Data) { lock.lock();defer { lock.unlock() };if accepting && samples.count + data.count <= 16000 * 4 * 300 { samples.append(data) } }
}

@MainActor
final class Recorder: ObservableObject {
    @Published var status = "Your voice, on your own model."
    @Published var recording = false
    @Published var keyboardSession = false
    @Published var draft = ""
    @Published var history: [Dictation] = []
    @Published var notes: [Note] = []
    private let engine = AVAudioEngine()
    private let capture = AudioCapture()
    private var busy = false
    private var lastRequestID = ""
    private var sessionTimer: Timer?
    private var limitTimer: Timer?
    private var observerInstalled = false
    private var fromKeyboard = false
    private var work: Task<Void, Never>? // the transcription in flight: Cancel cancels it and its network request
    private var generation = 0

    init() {
        history = decode("history", as: [Dictation].self) ?? []
        notes = decode("notes", as: [Note].self) ?? []
        installObserver()
    }
    func decode<T: Decodable>(_ key: String, as type: T.Type) -> T? {
        guard let data = Shared.defaults.data(forKey: key) else { return nil }
        return try? JSONDecoder().decode(type, from: data)
    }
    func persist() {
        if let data = try? JSONEncoder().encode(Array(history.prefix(500))) { Shared.defaults.set(data, forKey: "history") }
        if let data = try? JSONEncoder().encode(notes) { Shared.defaults.set(data, forKey: "notes") }
    }
    func installObserver() {
        guard !observerInstalled else { return }
        observerInstalled = true
        CFNotificationCenterAddObserver(CFNotificationCenterGetDarwinNotifyCenter(), Unmanaged.passUnretained(self).toOpaque(), { _, observer, _, _, _ in
            guard let observer else { return }
            let recorder = Unmanaged<Recorder>.fromOpaque(observer).takeUnretainedValue()
            Task { @MainActor in recorder.keyboardRequest() }
        }, Shared.requestNotification, nil, .deliverImmediately)
    }
    func keyboardRequest() {
        let id = Shared.defaults.string(forKey: "requestID") ?? ""
        guard id != lastRequestID, !id.isEmpty else { return }
        lastRequestID = id
        switch Shared.defaults.string(forKey: "request") {
        case "start": if keyboardSession { start(fromKeyboard: true) } else { Shared.defaults.set("Open NutType and enable keyboard session first.", forKey: "error") }
        case "stop": stop()
        case "cancel": cancel()
        default: break
        }
    }
    func prepareEngine(generation current: Int) async throws {
        let granted = await AVAudioApplication.requestRecordPermission()
        guard current == generation else { throw CancellationError() }
        guard granted else { throw RelayError.message("Allow microphone access in iPhone Settings.") }
        if engine.isRunning { return }
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.record, mode: .measurement, options: [.allowBluetooth])
        try session.setActive(true)
        let input = engine.inputNode
        let sourceFormat = input.outputFormat(forBus: 0)
        guard let targetFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16000, channels: 1, interleaved: false), let converter = AVAudioConverter(from: sourceFormat, to: targetFormat) else { throw RelayError.message("Microphone format is unavailable.") }
        let capture = self.capture
        input.installTap(onBus: 0, bufferSize: 4096, format: sourceFormat) { buffer, _ in
            guard capture.isActive() else { return }
            let capacity = AVAudioFrameCount(Double(buffer.frameLength) * 16000 / sourceFormat.sampleRate) + 16
            guard let output = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: capacity) else { return }
            var supplied = false
            var error: NSError?
            converter.convert(to: output, error: &error) { _, state in
                if supplied { state.pointee = .noDataNow; return nil }
                supplied = true; state.pointee = .haveData; return buffer
            }
            guard error == nil, let channel = output.floatChannelData?[0] else { return }
            capture.append(Data(bytes: channel, count: Int(output.frameLength) * MemoryLayout<Float>.size))
        }
        engine.prepare()
        try engine.start()
    }
    func enableKeyboardSession() {
        guard !recording, !busy else { return }
        busy = true
        let current = generation
        Task {
            defer { busy = false }
            do {
                try await prepareEngine(generation: current)
                keyboardSession = true
                Shared.defaults.set(Date().addingTimeInterval(900).timeIntervalSince1970, forKey: "sessionUntil")
                Shared.defaults.set("ready", forKey: "captureState")
                status = "Keyboard session ready for 15 minutes. Microphone indicator stays on; audio is discarded until you tap Speak."
                sessionTimer?.invalidate()
                sessionTimer = Timer.scheduledTimer(withTimeInterval: 900, repeats: false) { [weak self] _ in Task { @MainActor in self?.endSession() } }
            } catch is CancellationError {} catch { status = error.localizedDescription }
        }
    }
    func start(fromKeyboard: Bool = false) {
        guard !recording, !busy else { return }
        guard let recovery = Shared.directory?.appendingPathComponent("pending-recording.f32") else { status = "App Group storage is unavailable. Check signing capabilities before recording.";Shared.defaults.set(status, forKey: "error");return }
        guard !FileManager.default.fileExists(atPath: recovery.path) else { status = "Retry or delete saved recording before starting another. Existing audio preserved.";Shared.defaults.set(status, forKey: "error");return }
        busy = true
        let current = generation
        Task {
            defer { busy = false }
            do {
                try await prepareEngine(generation: current)
                self.fromKeyboard = fromKeyboard
                generation += 1
                capture.begin()
                recording = true; status = "Listening…"
                Shared.defaults.removeObject(forKey: "error")
                Shared.defaults.set("recording", forKey: "captureState")
                limitTimer?.invalidate()
                limitTimer = Timer.scheduledTimer(withTimeInterval: 300, repeats: false) { [weak self] _ in Task { @MainActor in self?.stop() } }
            } catch is CancellationError {} catch { status = error.localizedDescription; Shared.defaults.set(status, forKey: "error") }
        }
    }
    func stop() {
        guard recording else { return }
        let audio = capture.stop()
        let current = generation
        recording = false;busy = true;limitTimer?.invalidate()
        Shared.defaults.set("processing", forKey: "captureState");status = "Transcribing on your local model…"
        work = Task {
            defer { busy = false;if !keyboardSession { stopEngine() } }
            do {
                guard let recovery = Shared.directory?.appendingPathComponent("pending-recording.f32") else { throw RelayError.message("App Group storage is unavailable. Check signing capabilities.") }
                try audio.write(to: recovery, options: [.atomic, .completeFileProtection])
                let result = try await Relay.shared.request("v1/dictate", body: audio, type: "application/octet-stream")
                guard current == generation else { try? FileManager.default.removeItem(at: recovery);return }
                let text = result["text"] as? String ?? ""
                history.insert(Dictation(text: text, raw: result["raw"] as? String ?? text), at: 0);persist()
                if fromKeyboard { Shared.defaults.set(text, forKey: "result");Shared.defaults.set(UUID().uuidString, forKey: "resultID") } else { draft += (draft.isEmpty ? "" : " ") + text }
                try? FileManager.default.removeItem(at: recovery)
                Shared.defaults.set("ready", forKey: "captureState");status = result["warning"] as? String ?? "Words ready."
            } catch {
                // Cancelled (Cancel cancels this task and its request): like Android, drop the saved audio and keep "Cancelled.".
                guard current == generation else { if let recovery = Shared.directory?.appendingPathComponent("pending-recording.f32") { try? FileManager.default.removeItem(at: recovery) };return }
                status = error.localizedDescription + " Audio retained for retry.";Shared.defaults.set(status, forKey: "error");Shared.defaults.set("ready", forKey: "captureState")
            }
        }
    }
    func cancel() {
        generation += 1
        work?.cancel();work = nil
        _ = capture.stop();recording = false;limitTimer?.invalidate();Shared.defaults.set("ready", forKey: "captureState");status = "Cancelled."
        if !keyboardSession { stopEngine() }
    }
    func stopEngine() { engine.stop();engine.inputNode.removeTap(onBus: 0);try? AVAudioSession.sharedInstance().setActive(false) }
    func endSession() { cancel();keyboardSession = false;sessionTimer?.invalidate();Shared.defaults.removeObject(forKey: "sessionUntil");stopEngine();status = "Keyboard session ended." }
    func addNote(_ text: String) { guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return };notes.insert(Note(text: text), at: 0);persist() }
    func retry() {
        guard !recording, !busy else { return }
        busy = true
        let current = generation
        work = Task {
            defer { busy = false }
            do {
                guard let url = Shared.directory?.appendingPathComponent("pending-recording.f32") else { return }
                let result = try await Relay.shared.request("v1/dictate", body: Data(contentsOf: url), type: "application/octet-stream")
                guard current == generation else { return } // cancelled meanwhile: keep the saved audio, add nothing
                let text = result["text"] as? String ?? "";history.insert(Dictation(text: text, raw: result["raw"] as? String ?? text), at: 0);persist();try FileManager.default.removeItem(at: url);status = "Recording recovered in History."
            } catch { if current == generation { status = error.localizedDescription } } // cancelled: keep "Cancelled." and the saved audio
        }
    }
}
