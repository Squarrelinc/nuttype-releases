import UIKit

final class KeyboardViewController: UIInputViewController {
    private let status = UILabel()
    private let speak = UIButton(type: .system)
    private var timer: Timer?
    private var resultID = ""
    private var documentID: UUID?
    private var shifted = false
    private var symbols = false
    private let characters = UIStackView()
    private var keyboardHeight: NSLayoutConstraint?
    private weak var symbolSwitch: UIButton?
    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = UIColor(red: 0.93, green: 0.95, blue: 0.89, alpha: 1)
        let stack = UIStackView();stack.axis = .vertical;stack.spacing = 6;stack.translatesAutoresizingMaskIntoConstraints = false;view.addSubview(stack)
        keyboardHeight = view.heightAnchor.constraint(equalToConstant: 320)
        keyboardHeight?.isActive = true
        NSLayoutConstraint.activate([stack.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 8),stack.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -8),stack.topAnchor.constraint(equalTo: view.topAnchor, constant: 8),stack.bottomAnchor.constraint(lessThanOrEqualTo: view.bottomAnchor, constant: -8)])
        status.text = "NutType · Your local voice";status.font = .systemFont(ofSize: 12);status.numberOfLines = 2;stack.addArrangedSubview(status)
        let tools = UIStackView();tools.distribution = .fillEqually;tools.heightAnchor.constraint(equalToConstant: 44).isActive = true
        speak.setTitle("● Speak", for: .normal);speak.addTarget(self, action: #selector(toggleVoice), for: .touchUpInside);tools.addArrangedSubview(speak)
        tools.addArrangedSubview(key("Cancel") { Shared.request("cancel") });stack.addArrangedSubview(tools)
        characters.axis = .vertical;characters.spacing = 6;stack.addArrangedSubview(characters);renderCharacters()
        let bottom = UIStackView();bottom.distribution = .fillEqually
        let actions: [(String, () -> Void)] = [("⇧", { [weak self] in self?.shifted.toggle();self?.renderCharacters() }), ("123", { [weak self] in self?.symbols.toggle();self?.renderCharacters() }), ("🌐", { [weak self] in self?.advanceToNextInputMode() }), ("Space", { [weak self] in self?.textDocumentProxy.insertText(" ") }), ("⌫", { [weak self] in self?.textDocumentProxy.deleteBackward() }), ("Return", { [weak self] in self?.textDocumentProxy.insertText("\n") })]
        for (label, action) in actions {
            let button = key(label, action: action);if label == "123" { symbolSwitch = button };bottom.addArrangedSubview(button)
        }
        bottom.heightAnchor.constraint(equalToConstant: 44).isActive = true
        stack.addArrangedSubview(bottom)
        resultID = Shared.defaults.string(forKey: "resultID") ?? ""
    }
    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        timer?.invalidate()
        timer = Timer.scheduledTimer(withTimeInterval: 0.2, repeats: true) { [weak self] _ in self?.update() }
    }
    override func viewWillDisappear(_ animated: Bool) {
        if documentID != nil && Shared.defaults.string(forKey: "captureState") == "recording" { Shared.request("stop") }
        documentID = nil;timer?.invalidate();timer = nil
        super.viewWillDisappear(animated)
    }
    private func key(_ label: String, action: @escaping () -> Void) -> UIButton {
        let button = UIButton(type: .system);button.setTitle(label, for: .normal);button.backgroundColor = .systemBackground;button.layer.cornerRadius = 6
        button.accessibilityLabel = ["⇧": "Shift", "🌐": "Next keyboard", "⌫": "Delete", "123": "Numbers and symbols" ][label] ?? label
        button.addAction(UIAction { _ in action() }, for: .touchUpInside);return button
    }
    private func renderCharacters() {
        for row in characters.arrangedSubviews { characters.removeArrangedSubview(row);row.removeFromSuperview() }
        let rows = symbols ? ["1234567890", "@#$%&*()-+", "[]{}<>_=\\|", ".,?!'\"/:;~"] : ["qwertyuiop", "asdfghjkl", "zxcvbnm"]
        for letters in rows {
            let row = UIStackView();row.distribution = .fillEqually;row.spacing = 4;row.heightAnchor.constraint(equalToConstant: 44).isActive = true
            for character in letters {
                let value = shifted ? String(character).uppercased() : String(character)
                row.addArrangedSubview(key(value) { [weak self] in self?.textDocumentProxy.insertText(value) })
            }
            characters.addArrangedSubview(row)
        }
        keyboardHeight?.constant = symbols ? 360 : 320
        symbolSwitch?.setTitle(symbols ? "ABC" : "123", for: .normal)
        symbolSwitch?.accessibilityLabel = symbols ? "Letters" : "Numbers and symbols"
    }
    @objc private func toggleVoice() {
        guard hasFullAccess else { status.text = "Enable Full Access in keyboard settings for shared app data.";return }
        let until = Shared.defaults.double(forKey: "sessionUntil")
        guard until > Date().timeIntervalSince1970 else { status.text = "Open NutType and enable keyboard session first.";return }
        let recording = Shared.defaults.string(forKey: "captureState") == "recording"
        if !recording { documentID = textDocumentProxy.documentIdentifier }
        Shared.request(recording ? "stop" : "start")
    }
    private func update() {
        let phase = Shared.defaults.string(forKey: "captureState") ?? "ready"
        speak.setTitle(phase == "recording" ? "■ Stop" : phase == "processing" ? "Transcribing…" : "● Speak", for: .normal)
        speak.isEnabled = phase != "processing"
        if let error = Shared.defaults.string(forKey: "error"), !error.isEmpty { status.text = error }
        let nextID = Shared.defaults.string(forKey: "resultID") ?? ""
        if !nextID.isEmpty && nextID != resultID {
            resultID = nextID
            guard documentID == textDocumentProxy.documentIdentifier else { status.text = "Writing field changed. Words are saved in NutType History.";return }
            if let text = Shared.defaults.string(forKey: "result") { textDocumentProxy.insertText(text);Shared.defaults.removeObject(forKey: "result");status.text = "Words ready." }
        }
    }
    deinit { timer?.invalidate() }
}
