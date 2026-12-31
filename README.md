# NutType

Speak. No typing necessary.

Local-model dictation for desktop, with native Android floating bubble, optional Android keyboard, and iPhone app/keyboard source. Speech runs through transcribe.cpp on your machine. Optional local language model handles semantic cleanup, spoken edits, transforms and meeting notes. No hosted transcription account required.

Build status: functional desktop and Android foundation. Feature parity work is still under verification. iPhone build is **unverified**: no Mac/Xcode available. Native Windows paste is **unverified** in noninteractive test conditions. Do not call these checks passed.

## Desktop

Requires Node 22.23 or newer. Install approved dependencies and launch:

```sh
npm ci
npm start
```

First start discovers existing speech GGUF files in `~/.t3/userdata/speech/models`. Choose another GGUF in Settings if needed. Model files stay outside Git. Parakeet English supports English; Qwen-ASR and other models expose their own supported languages after loading.

Settings → Transcription → Speech model lists downloadable models with accuracy grades, seconds per 30 s of speech, languages, size and weight licence. Grades and speeds are the Handy project's reference measurements, not your hardware. Download (or Download and use, when no model is selected yet) fetches the file from Hugging Face at a pinned revision, following only Hugging Face redirects, and installs it only when its size and SHA-256 match the catalog. Installed models live in `speech-models` in the NutType data folder; NutType checks the whole file again the first time it is used after each start and refuses a file that changed. Use existing copies a listed model you already have (paste its file or folder path; T3 Code's copies get their own button) and checks it the same way. Delete refuses the model in use; press Stop using first. Browse accepts any other GGUF file, but NutType never follows links: a model path that is or passes through a symlink or junction (for example a Hugging Face cache snapshot) is refused; choose the file itself.

The ↻ button beside the search field refreshes the list. NutType then reads the newest index from Handy's GitHub repository (`handy-computer/models`) and the licence of each new model from its original publisher's Hugging Face page. Nothing refreshes by itself. The same licence and engine rules apply as for the built-in list, and models you installed always stay. A new Moonshine model, or one that needs a newer engine, waits for a NutType update. If the refresh fails, the list stays as it was. The refreshed list is saved as `speech-catalog.json` in the NutType data folder until the next app update.

The built-in list is generated from the pinned `@handy-computer/models` package by `node ops/speech-catalog.mjs` (CI checks it with `--check`). That package is the Handy project's own index of its Hugging Face models, with file hashes and measurements. To pull the newest list, run `node ops/speech-catalog.mjs --update` and open a PR with the diff: it installs the newest package, reads each new model's licence from its original publisher's Hugging Face page (`src/core/speech-licenses.json`), and prints what it added, removed or left out. A model left out as `needs engine` waits for a `transcribe-cpp` update. When a model's file is re-published, `ops/speech-previous.json` keeps the old hash, so installed copies stay usable. Only Apache-2.0, MIT, CC-BY-4.0, NVIDIA Open Model License and OpenMDW-1.1 models are listed.

Settings save as you change them; shortening history retention asks before it deletes dictations. Set local language model's OpenAI-compatible base URL and model ID in Settings. Click Find models to verify connection. Loopback, private LAN and Tailscale endpoints are accepted; public cloud endpoints are rejected. Light cleanup works without language model. Medium/high cleanup, transforms, commands, meeting summaries and chat need configured local language model. Errors keep original words.

A dictation shorter than 5 seconds gets light cleanup only: no language model, no cloud cleanup and no transform after dictation. Settings shows whether the language model address answers (Connected or Offline). When it does not answer, dictation skips it at once and checks again in the background, at most once every 30 seconds. The first request that finds it offline says so; later dictations stay quiet, and the first dictation after it returns still gets light cleanup. A request you start yourself (spoken edit, transform, meeting summary or chat) checks the address again first.

Settings → Vocabulary and cleanup → Clean up with chooses which language model cleans up a dictation of 5 seconds or longer: Off, This computer (its own language model, listed when an address and a model ID are set), one of your signed-in other computers, or the Codex or Claude Code sign-in (Cloud cleanup, below). Off asks no model for cleanup and keeps light cleanup; with no language model set here and nothing else chosen, cleanup is Off and nothing is said about a missing model. The style for the kind of app is part of the cleanup, whichever model does it. Another computer gets the dictation's text, the cleanup rules, your dictionary's spellings, and the kind of app (email, work, personal or other) with its style, on its `/v1/rewrite` route through sconnect; audio, nearby text from other apps, app names and window titles stay on this computer. NutType asks every computer when Settings opens and on ↻: one that does not answer, runs a NutType too old to say, or has no language model that answers cannot be chosen, and the note says why. While the chosen computer does not answer, dictation skips it at once, gets light cleanup, says so once, and checks again in the background at most once every 30 seconds. Spoken edits, transforms, meeting features and phone dictation keep this computer's own language model. The chosen computer is saved in NutType's `sconnect` folder, not with your settings, so exports and Restore backup never carry it; Sign out removes it. Restore backup also keeps this computer's Off or This computer choice.

Use push-to-talk shortcut shown in Settings. Hold to record and release to finish. Double-tap latches hands-free; toggle shortcut starts/stops hands-free directly. Escape cancels while recording; on Linux through the shortcut portal it is Ctrl+Win+Escape, to avoid claiming unmodified Escape across every app. A shortcut of modifiers only, such as Ctrl+Win, is a hold: any other key pressed with it (Ctrl+Win+E) cancels that recording, so other shortcuts keep working.

Features:

- Microphone picker, recording level, cancellation, five-minute dictation limit and CPU/Vulkan selection.
- Native Windows focus/input helper; Linux shortcuts read from the keyboard when allowed, else the shortcut portal; input through desktop portals. Copy fallback when safe insertion cannot be verified.
- Dictionary/pronunciation aliases, exact voice snippets, four app-category styles and custom local transforms.
- Searchable history, original/cleaned text, explicit correction learning, optional audio playback, retention and recoverable failed recordings.
- Rich-text Scratchpad, five tabs, image insertion, autosave, versions/restore and text export.
- Meeting microphone/system-audio capture where supported, pause/resume, timestamped transcript, notes, summaries/actions, chat and reusable skills.
- Transcript imports: text, SRT, VTT and segment JSON. Calendar import: UTC or floating-time iCalendar; timezone-tagged recurring calendars are not silently reinterpreted.
- Cross-meeting retrieval, transcript editing, audio playback, backup/import, insights and themes.

Speaker names are editable. Optional local Sortformer detects up to four speakers after meeting capture. Original transcript can be restored. Speaker attribution needs ASR word timestamps, such as Parakeet, and supports recordings up to 60 minutes. Verify labels against audio; overlap and noisy rooms need further real-world checks. First build supports local ICS only; OAuth calendar connections and associated reminder/call-detection automation are deferred. Enterprise SSO/admin and mobile on-device models are not implemented. Phone clients use your private relay; they need access to that host.

**Updates.** The released Windows portable exe and Linux AppImage check the public repo `Squarrelinc/nuttype-releases` 15 seconds after start and every 12 hours, or when you press Settings → Updates → Check for updates. Download update fetches the new file from GitHub into the folder that holds NutType and checks its size and SHA-256 against the release. NutType keeps working; it never restarts by itself. Restart to update checks once more that the download is still the latest release, then quits. A small helper waits until NutType and its launcher have exited, replaces the old file in one step under the same name (shortcuts and Start at sign-in keep working) and starts it. If the new file cannot take the old one's place, the old one stays and starts again. Your data stays. Restart refuses while you record or work. Updating needs write access to that folder, and on Windows it needs PowerShell; where either is missing or blocked by policy, download the new version from GitHub. The Windows exe is not code-signed, so the check is the same as a manual download from GitHub. The updater trusts the folder that holds NutType, as the exe itself does: anyone who can write there can change NutType either way. Development runs (`npm start`) never update themselves. The first build with the updater is a manual download.

**Update all.** Signed in, Settings → Updates also lists your other computers with the NutType version each one reports. When one of them is a relay host that updates itself (below), Update all takes the place of Download update. One press looks for a newer release, starts this app's download and asks each such computer to install the latest release. The request carries nothing: that computer takes the release from GitHub and checks it by itself. The list then shows how each update goes; while Settings is open it asks again every 10 seconds, for 15 minutes at most, and for a minute after the new version first shows: a host goes back to its old version when the new one stops early, and then shows why. A refusal stays until you check for updates or open Settings again. A sign-out ends the round and empties the list. A relay host takes no dictation while it restarts, so a dictation in that moment uses this computer. Restart to update stays your own press; it waits until every computer was asked. NutType desktop apps on your other computers update on those computers.

### Cloud cleanup (optional)

Cleanup is local by default. If Codex CLI is installed and signed in with a personal ChatGPT plan (Free, Go, Plus, Pro), Style → Cloud cleanup offers **Use Codex CLI (Luna, low)**. After you confirm a dialog and a short test run passes, the text of each desktop dictation of 5 seconds or longer goes to OpenAI through your own Codex sign-in, and the cleaned text comes back. With it go the cleanup rules, your dictionary's spellings (the whole list up to 4,000 characters, whether or not the dictation uses them) and the kind of app (email, work, personal or other) with its style. Audio never leaves your machine, and neither does text from other apps: nearby text only shapes formatting locally. Phone dictation, spoken edits, transforms and meeting features stay local. Turn it off on the same card. Settings → Clean up with shows the same choice: Codex there opens the same dialog, and any other entry turns Codex off. The consent lives in its own file in the data folder, so exports and Restore backup never carry it.

What NutType checks before any text leaves: Codex is on PATH and reports its version; no managed Codex settings exist (system config and requirements files, the Windows `HKLM\SOFTWARE\Policies\OpenAI\Codex` policy, macOS managed preferences, the cloud settings cache); the Codex account is a personal ChatGPT plan. The cleanup runs with your user config ignored, telemetry, notify, hooks, plugins, apps, MCP servers, memories, web search, image tools, sub-agents and the shell off, a read-only sandbox, an empty temporary folder and a reduced environment (no proxy, base URL or API key variables). Any other result sends nothing and shows the reason.

Limits you accept by turning it on:
- Codex always adds your global Codex instructions (`~/.codex/AGENTS.md`) to the request, as in every Codex session.
- If you switch your Codex sign-in to a work account during the second or two of a dictation, that one dictation could go out under the work account.
- A few Codex tools cannot be removed by configuration (`exec`, `wait`, `apply_patch`, MCP resource reads); with the settings above every call fails, and `test/cli-real.mjs` checks this.
- Cleaned text is pasted without a preview when auto-paste is on, so text that misleads the model could change your words.
- Each dictation takes about 5-15 seconds and counts against your ChatGPT plan's Codex usage.
- NutType's settings for Codex were audited against Codex CLI 0.172.0. Other Codex versions get the same settings, unchecked. A version that refuses one of them fails its run, and that dictation gets local cleanup. A version that accepts them but has a feature they do not turn off is not covered. `NUTTYPE_REAL_CLI=1 node test/cli-real.mjs` repeats the check on the installed version; it uses your Codex sign-in and plan usage.

**Claude Code.** The same card offers **Use Claude Code (Haiku 5.5)** when Claude Code is installed and signed in through claude.ai with a personal Claude plan (Pro or Max). Dialog, test run, scope, what goes out, Off and consent file are the same as for Codex, and only one of the two sign-ins is on at a time. Confirming the dialog for one ends the other at once; if the one you chose is refused or its test run fails, cloud cleanup is off until you choose again. A cleanup computer you chose stays chosen until a sign-in has passed its test. Each sign-in has its own queue, so while you switch from one to the other a run of each can overlap. The text goes to Anthropic through your own Claude Code sign-in. Each dictation is one `claude -p` run, the way T3 Code starts Claude Code for a one-shot answer.

What NutType checks before any text leaves: Claude Code is on PATH and reports its version; no managed Claude Code settings exist (the system `managed-settings.json`, `managed-settings.d` and `managed-mcp.json`, the Windows `SOFTWARE\Policies\ClaudeCode` policy under HKLM and HKCU, macOS managed preferences, the server-managed settings cache); Claude Code's own config file (`~/.claude.json`, or `.claude.json` in `CLAUDE_CONFIG_DIR`, and the older `.config.json`) can be read and has no `env` block, because Claude Code loads that block over the environment NutType gives it and it can name another endpoint or a proxy (a settings folder that is not a full path is refused, and each file is looked for under both Unicode spellings of the folder name, because Claude Code reads them from there); NutType is not running under WSL (there Windows policy can apply to Claude Code and cannot be read from Linux); `claude auth status` exits 0 and reports a claude.ai sign-in with a Pro or Max plan at Anthropic itself. The run has every tool off except the one that returns the answer, no session file, safe mode (no CLAUDE.md, skills, plugins, hooks, MCP servers, custom commands or agents), no settings files, no claude.ai connectors, no telemetry, error reports or update check, an empty temporary folder and a reduced environment (no API key, token, endpoint, provider, proxy or model variables). Each run reports about itself, one line per step: first where its request goes (Anthropic's own service, the stored sign-in and no API key, the model), before the request ends; then the model that answered; then its usage. Any other endpoint, sign-in, model or provider turns cloud cleanup off, also for a run that failed or that NutType stopped. So does a run that ended well without all three reports.

Limits you accept by turning it on:
- Anthropic's Agent SDK documentation says: "Unless previously approved, Anthropic does not allow third party developers to offer claude.ai login or rate limits for their products". Its [legal and compliance page for Claude Code](https://code.claude.com/docs/en/legal-and-compliance) adds that developers may not "route requests through Free, Pro, Max, or Ultra plan credentials on behalf of their users", that this does not prevent an end user "from signing in to the unmodified Claude Code binary with their own Claude subscription", and that a product which runs Claude Code must agree to Anthropic's Commercial Terms of Service and may not "remove, disable, or restrict any authentication method built into it". NutType has no approval from Anthropic. It starts the unmodified Claude Code already on your computer with your own sign-in and never reads that sign-in; for its run it leaves API key variables out and refuses a sign-in that is not a personal plan. Whether that meets Anthropic's conditions is open on both sides: for NutType as the developer, and for you under your own agreement with Anthropic.
- Claude Code adds a note about this computer to every request: the path of the temporary folder (it holds your user name on most systems), the operating system and its version, the shell and the date. It also sends its own device, account and session identifiers, as in every Claude Code session.
- In Claude Code, `@` before a file path attaches that file, from anywhere on the computer, even with every tool off. NutType escapes every `@` in the dictation and the spellings, so nothing is attached; `test/claude-real.mjs` checks this.
- The report above is Claude Code's own word about itself: NutType does not watch the network. A run stopped before its first line has nothing to check.
- If you switch your Claude Code sign-in during a dictation, that one dictation could go out under the other account.
- On Windows only the native `claude.exe` is found; an npm install is not offered.
- Cleaned text is pasted without a preview when auto-paste is on, as with Codex.
- Each dictation takes about 2 seconds and counts against your Claude plan's usage. NutType lets Claude Code retry a failed request once (its own count runs past NutType's 60-second limit); after that the dictation gets local cleanup.
- These settings were checked against Claude Code 2.1.358. Other versions get the same settings, unchecked, with the same limit as for Codex. `NUTTYPE_REAL_CLI=1 node test/claude-real.mjs` repeats the check on the installed version; it uses your Claude Code sign-in and plan usage.

### Linux integration

NutType reads shortcuts straight from the keyboard (`/dev/input/event*`, read only) when your user may read those nodes. It keeps only the keys held now, never a record of typing. Shortcut changes then apply at once, and hold shortcuts such as Ctrl+Win work. To allow it, an administrator adds a udev rule, for example `/etc/udev/rules.d/70-nuttype-input.rules`.

**Warning:** this rule gives your user read and write access to every keyboard and every other device with keys: hotkey buttons, remotes, some mice. Any program you run can then read every key you press on those devices, and send key events to them as if you pressed the keys. NutType only reads.

```
SUBSYSTEM=="input", KERNEL=="event*", ENV{ID_INPUT_KEY}=="1", TAG+="uaccess"
```

Log out and in again. Without access NutType uses the shortcut portal, which binds once at start and cannot hold modifiers only.

Linux shortcut portal requires valid installed application identity. Proposed per-user launcher setup:

```sh
node src/platform/install-linux.mjs
```

Run only after approval to create `~/.local/share/applications/com.squarrel.nuttype.desktop`. Script preserves any existing file not managed by NutType. Remove managed launcher to undo. In packaged installs, set `NUTTYPE_EXECUTABLE` to installed binary before running setup.

One dictation bar serves the mouse and the shortcuts: a thin pill at rest, tools while you hover it, a waveform with Cancel and Stop while you dictate, a message when something needs you. Drag it to the bottom, left or right screen edge; NutType remembers the place and shows it on the screen your cursor is on. Settings can hide the pill at rest; the bar then shows only while you dictate.

KDE Plasma 6 on Wayland: NutType loads a KWin script at start and unloads it at quit. The script keeps the dictation bar on its screen edge, above other windows. NutType asks KWin which window is active when dictation starts, again just before it types, and again every 20 characters. Dictation then types into the window it started in, as on Windows. If another window is active by then, or its title now matches an excluded app, or KWin does not answer, NutType does not type (or stops, and says after how many characters) and keeps the transcript. Allow desktop keyboard input once in Settings: the desktop portal keeps the grant until you revoke it, through a restore token NutType keeps in `linux-input.json` in its data folder (delete that file to ask again).

On KDE Plasma Wayland, NutType types the transcript into the target window, one character at a time through the desktop portal. NutType no longer uses the clipboard to insert text: it neither reads nor changes the clipboard or Klipper history while it types. One risk remains: a key you press within about 0.1 ms of a typed character can combine with it, so a Ctrl you press then can turn a typed v into Ctrl+V, which pastes what you copied, or a typed c or x into Ctrl+C or Ctrl+X, which replaces it (below). About 500 characters take 0.4 seconds; characters outside your keyboard layout, such as Chinese, take about 1.6 seconds per 500. Limits:

- With IBus on (the input method for Pinyin and others; set in KDE's Virtual Keyboard settings), KDE sends every key of a text field through it and back, so typed Shift would stick (`IT HAS< REALLY`) and Pinyin would swallow words. There NutType sends no keys: it joins IBus as an input source named NutType for some milliseconds, IBus inserts the text (emoji included, up to 500 characters at a time), and NutType switches back to your source. When NutType quits it sets your source again, because IBus drops it. If NutType is killed or crashes after such an insertion, IBus is left without a source: pick yours again.
- Otherwise no emoji or other characters beyond U+FFFF: NutType keeps the transcript and asks you to use Copy.
- Apps that run under XWayland (X11 apps) take plain ASCII only; with any other character NutType keeps the transcript.
- Line breaks and tabs become spaces, so typing never presses Enter or Tab.
- Typing needs KDE Plasma 6.6.6 or later. Older KWin types wrong or missing characters without a word: "zeit" as "yeit" on a German layout, Latin letters lost while a Cyrillic layout is active, or the wrong case with Caps Lock on. On older Plasma NutType keeps the transcript and asks you to use Copy.
- With KDE Sticky Keys on, NutType does not type: Sticky Keys can keep Ctrl active after you let go, which NutType cannot see. It keeps the transcript and asks you to use Copy. It never changes your Sticky Keys setting. NutType reads the setting from KDE's settings file (`kaccessrc`), so it can miss a change that KWin has not written there yet.
- Typing needs the udev rule above. KDE adds the Ctrl, Alt, Shift or Super keys you hold to every key NutType sends, so a typed v while you hold Ctrl is Ctrl+V. NutType cannot release your keys for you (KWin ignores that). So it types only when it can read every keyboard, and every other device with a Ctrl, Alt, Shift or Super key (a foot pedal or macro pad), and see their keys. If one cannot be read, NutType keeps the transcript and asks you to use Copy.
- Any key counts, not only Ctrl, Alt, Shift and Super, because any key can be set to act as one (Caps Lock as Ctrl, for example). NutType waits up to 2 seconds for every key to go up, and for a keyboard that was just connected or lost key events to stay quiet for 1 second; then it keeps the transcript and asks you to use Copy. A key pressed while it waits also stops it.
- If you press a key while it types, even briefly, it stops at the next character and says: "Stopped: a key you pressed may have combined with the typed text after N characters." It never types the rest again.
- That stop finds a combined key; it does not prevent one. A modifier you press within about 0.1 ms of a typed key can still combine with that one key. Measured on a test desktop: in 2 of 20 tests where Ctrl went down at a random time during typing, one character arrived as a shortcut (Ctrl+V, which pastes the clipboard). NutType sees only keyboards it can read. One case stays unseen: a key held since before a keyboard was connected or lost key events, while another key was pressed and released after it. Don't press keys while NutType types.
- With Caps Lock on, NutType inverts the case of the letters it sends, so they arrive as written. It reads Caps Lock from the keyboard light; on a keyboard without one, letters arrive with their case swapped.
- Any other input method that is active in the target app (such as fcitx, set as the virtual keyboard in KDE) passes every typed key on late, as IBus does, but cannot take the text whole. NutType takes one as active when KDE has a virtual keyboard set and a text field has focus; an on-screen keyboard set there counts too. There NutType presses Shift as a key of its own for capitals and punctuation, and waits 0.03 seconds after each Shift change, so typing takes longer (about 1.1 seconds for 160 characters). Without that, capitals and punctuation arrive wrong ("In our" as "iN OUR", a comma as "<"). Shift stays down over a run of such characters (up to 20; any character typed without Shift ends it), so do not click while NutType types: a click then can count as Shift+click. This works with the English (US) keyboard layout only, on a desktop set to English, and for plain ASCII text only: with another layout or desktop language, or with accents, dashes, curly quotes or other characters outside ASCII (they would be lost on the way), NutType keeps the transcript and asks you to use Copy. NutType checks the keyboard and the target window again after each Shift change. The input method must be in a mode that passes Latin letters through; in a Chinese or Japanese mode it turns the typed letters into its own text. fcitx is untested. If an input method comes on while NutType types plain keys, NutType stops and says that the last characters may be wrong.
- An input method in an XWayland app (IBus, or one that uses XIM) still gets typed keys; what arrives with Pinyin on is untested.

Copy in NutType goes to Klipper. If Klipper is not running, Copy says so.

In a KDE Wayland session without that KWin integration (Plasma 5, or NutType started with `--ozone-platform=x11`), Paste is refused: it would go through the clipboard. Use Copy there; it writes the clipboard directly, not through Klipper.

Other Wayland desktops do not expose the active window or text field through this integration. Enable keyboard input portal permission in Settings. Choose Paste latest in hub, focus writing field, then click Paste on the dictation bar. For native Undo rewrite, select unchanged rewritten text in original field, then click Undo on bar. Native paste remains unverified. Copy stays available when target cannot be verified.

## Android

Native Java/platform SDK implementation. One third-party library: Bouncy Castle (below), for X25519 on every supported version. Requires Android 9 or newer.

```powershell
powershell -NoProfile -File mobile/android/build.ps1
```

Build needs JDK, Android SDK platform `android-36`, and build tools `36.0.0`. Script creates development APK at `mobile/android/build/nuttype-debug.apk`. Debug signing key stays in ignored build directory. APK is not a production release.

Open app, grant microphone permission, and configure private relay URL/device token. Keep your existing keyboard. In Settings allow floating bubble, enable NutType text insertion, then show voice bubble. Bubble appears over eligible text fields while keyboard is visible. Tap to start, then tap ✓ to finish or ✕ to cancel; or hold while speaking and release to finish. The in-app mic works the same way. Drag to move it. Password, numeric and banking fields are excluded. Changed targets retain words in History and offer clipboard paste. NutType keyboard remains optional.

**Updates.** Release builds check the public repo `Squarrelinc/nuttype-releases` at most every 12 hours, or when you tap Settings → App version → Check for updates. A newer release shows "Update available" on Home. Tap Update: NutType downloads the APK from GitHub, checks its size and SHA-256 against the release, checks once more that it is still the latest release, and hands it to Android. Confirm in Android's install screen. The first time, Android asks you to allow NutType to install apps. Your data stays. Android refuses an APK signed with another key. The first install of a build with the updater is manual; download the APK from the latest release. Debug and QA builds never update themselves.

Android evidence includes APK build/open, encrypted pairing, relay connection and recovery upload. A physical Android phone passes tap and hold speaker/microphone tests, local ASR, original-field insertion, draft spacing, empty placeholders and password/numeric exclusions. Isolated QA build uses `mobile/android/build.ps1 -Isolated`, separate package `com.squarrel.nuttype.qa` and separate data. Native test preserves enabled accessibility services; interactive helper temporarily suppresses them. Physical speaker tests need explicit microphone/speaker approval and exclusive Device control. Optional custom IME activation remains unverified; primary flow keeps existing keyboard.

## iPhone

**Source only; no Xcode build or device verification.** Native SwiftUI app, keyboard extension, Keychain pairing and shared App Group storage:

```sh
python mobile/ios/create-project.py
open mobile/ios/NutType.xcodeproj
```

On Mac, choose your Apple development team for both targets and enable `group.com.squarrel.nuttype` App Group. Build NutType scheme. Signing or publishing requires a separate owner decision.

iOS forbids microphone access inside keyboard extension. Start explicit keyboard session in companion app, then use keyboard in writing app. Session lasts 15 minutes with visible microphone indicator; audio is discarded until Speak is requested. Session can be ended in app. Existing writing field must still match before result insertion.

Speaker model: [official Sortformer Q8_0](https://huggingface.co/handy-computer/diar_streaming_sortformer_4spk-v2.1-gguf), 139,310,336 bytes, NVIDIA Open Model License. Model stays outside Git. SHA256: `a5dacdc650790266c7a362e54e6bf51952015487edaa606c4e11632bc32442a9`. Select downloaded GGUF as Speaker model in Settings, **Advanced**. `node test/diarization.mjs` tests two alternating synthetic voices with real local ASR; `node test/meeting-speakers-desktop.mjs` tests saved audio, detection and transcript restore.

## Private mobile relay

Enable relay in desktop Sharing & access → Other ways to connect, then create one token per device. Token appears once; server stores its hash. Revoking device removes access. Preferences/snippets/dictionary use same authenticated relay.

### Share with my devices

Sharing & access → Share with my tailnet makes the desktop app the dictation server for your phones, with one confirmation. NutType asks your Tailscale for an HTTPS certificate for this computer's tailnet name and serves the relay itself at `https://<machine>.<tailnet>.ts.net:<relay port>/` on this computer's tailnet IPv4 address. It runs no `tailscale serve` and changes no Tailscale, firewall or public setting. Enter that address and a pairing token on the phone.

- Who can connect: devices of this tailnet that Tailscale lists as peers. Devices this computer was shared to (`ShareeNode`), this computer itself, LAN and internet addresses are dropped before TLS. Every request still needs a device pairing token.
- What it trusts: Tailscale's normal routing. Software running as you or as an administrator is trusted, as it is for the rest of NutType (it can request the same certificate). Routing setups that override Tailscale and mutual sharing between tailnets are not supported. On Linux, Share needs Tailscale's firewall mode set to on, and a regular account may need `sudo tailscale set --operator=$USER` for certificates. Tailscale userspace networking is not supported.
- The certificate puts this computer's tailnet name in public certificate logs. Tailscale keeps its own certificate cache; NutType keeps the key in memory only.
- Closing the window keeps sharing; Quit stops it, and so does a crash: nothing stays published. Stop sharing returns the relay to the "Enable relay" setting (the loopback relay below, when checked).
- With Start NutType when I sign in on, NutType starts hidden in the tray and shares again; if Tailscale is not connected yet, it retries every 15 seconds. The share follows the approved tailnet, device and port: another tailnet, a profile switch or a new relay port needs Share again, and a profile switch is noticed within 45 seconds.
- IPv4 only. Verified live on Windows; macOS and Linux are covered by tests only.

**Pair a phone with a QR code** (Android). While sharing, Sharing & access → Add a phone → Show QR code. The phone's camera opens NutType, which asks this computer to pair and shows a 6-digit code; type that code on the computer and approve. The phone then saves the share address and its own new device token. The QR code holds a one-time invite valid for 10 minutes, never a token. Until a new pairing is saved, the phone keeps its old one. Another Android app could claim the same link scheme; the typed code is what stops a request you did not make. iPhone pairing by QR is not available yet; pair it with a token as below.

### Loopback relay for your own setup

Relay listens on loopback by default. Use an existing authorized Tailscale HTTPS mapping to reach it from phone. NutType does not change Tailscale, firewall or public exposure automatically. Standalone relay supports explicit TLS certificate/key when binding outside loopback:

```sh
NUTTYPE_DATA_DIR=/path/to/nuttype-data npm run relay
```

### Relay host that updates itself (Linux)

A relay installed from a release's relay bundle replaces its own code when a device that may use it asks (`POST /v1/update`): any paired device, and any device signed in to the account through sconnect, phones included. The desktop app sends it from Settings → Updates → Update all. Each release holds `NutType-<version>-relay-linux-x64.tar.gz`: the relay's code and its packages for Linux x64. The host needs Node 22 or newer.

One-time setup, in a folder of your choice (the root):

```sh
mkdir -p versions data && chmod 700 data
tar -xzf NutType-<version>-relay-linux-x64.tar.gz -C versions   # after checking it against SHA256SUMS
mv versions/nuttype-relay-<version> versions/<version>
ln -s versions/<version> current
```

Run the launcher as the service, with the root as its working folder: `NUTTYPE_DATA_DIR=<root>/data node current/src/relay-launch.mjs`. Relay commands (`pair`, `devices`, `revoke`, `init-cloud`) run from the root too: `NUTTYPE_DATA_DIR=<root>/data node current/src/relay.mjs <command>`.

- The host decides what to install: the relay bundle of the latest public release, checked against that release's SHA-256. The request cannot name a version or an address. Phones on the cloud relay cannot ask.
- It installs only a newer version that is still the latest release after the download, and only after the bundle unpacked whole and its code and speech library loaded on this computer.
- Once the new version is in place, the host takes no new dictation, waits for a running one to finish, then restarts.
- A new version that stops within its first 30 seconds is taken back: the earlier version runs again, `GET /v1/status` says why, and that version is not tried a second time.
- The version before the current one stays in `versions/` as a way back by hand: point `current` at it and restart the service.
- Any other exit of the relay is passed on, so the service manager's own restart rule applies.
- A relay started with `npm run relay` or `node src/relay.mjs` never updates itself.

### Speech server for desktop

A relay on a stronger machine can transcribe desktop dictation too. In desktop Settings, open **Advanced** and set **Speech server** to that relay's private URL, such as its Tailscale Serve HTTPS address. Then paste a device token paired on that relay. Desktop sends audio to `POST /v1/transcribe` with its own language and up to 500 dictionary words. Relay returns raw text only and keeps no history. Desktop then runs its own clean-up, snippets and history. Token stays in a separate `speech-token` file, mode 600, bound to that server's origin. Exports, backups and the renderer never include it. Changing the server URL removes it. If the speech server fails or is busy, desktop uses the local model and shows a warning, so a local model stays required. Speaker detection always runs locally.

Keep tokens out of Git. Private backup exports omit device credentials and audio. Configured model server runs on your own infrastructure. Cloud relay is opt-in, carries only end-to-end sealed bytes, and is never a fallback for a plain URL.

### Phone through sconnect (optional, Android)

sconnect is a separately run connection service: a sign-in relay (Clerk) plus an agent on this computer that keeps a Cloudflare tunnel up. The relay only hands out short connection credentials; requests go from the phone through the tunnel to the agent, and the agent forwards `/apps/nuttype/...` to NutType. Each request carries a proof signed by the phone's Android Keystore key. The agent adds its own token, which NutType checks; nobody copies a token and the phone never holds one.

Computer, once:
1. If Share with my devices is on, stop it (sharing moves the listener off loopback).
2. Sharing & access → Other ways to connect → Enable relay. This starts NutType's loopback listener on `127.0.0.1:<relay port>` (default 8754).
3. In the sconnect agent config, map `apps.nuttype` to `http://127.0.0.1:<relay port>`; link the agent (sconnect `agent/README.md`).
4. `node agent/cli.mjs app-token nuttype --generate`, then run the agent. The agent writes a random token into its private state folder (`~/.local/state/sconnect/agent`, or `SCONNECT_AGENT_STATE`); NutType on this computer reads that file and trusts it, on the plain loopback listener only (Linux). Nothing to copy. `app-token nuttype --remove`, unlinking the agent, or revoking the link in sconnect cuts off every phone that uses sconnect. After a new link, run step 4 again.

Phone: Settings → Connection → Account → Sign in. The browser opens with the code filled in; approve it there. With one computer on your account, NutType pins it after checking that NutType answers there. With several, choose one under Transcribe with → Choose; a failed check keeps the computer you had. A computer that leaves your account clears only its pin. Nothing to type. Test checks the route. While ready, every phone request goes through sconnect, with no fallback to other routes. After relinking the computer, use Transcribe with → Choose. Sign out removes the tokens, the pin and the device key.

The sconnect, sign-in and client addresses are built into the APK from the repository variables `SCONNECT_RELAY`, `SCONNECT_CLERK` and `SCONNECT_CLIENT` (`mobile/android/sconnect-defaults.mjs`). A build without them shows "This build has no sconnect service"; other routes work as before.

Desktop (Windows and Linux) does the same after Environments → Account → Sign in. Windows also links this computer, so your other devices can reach it; Linux only signs in, so it uses your other computers but is not reachable itself (run the separate sconnect agent for that, above). On Linux, Sign in needs the system keychain (GNOME Keyring, KWallet or another Secret Service); without one it is refused before anything is saved. Settings → Transcription → Transcribe with lists your other computers; choosing one pins it after NutType there answers, and the first option clears the pin (it names the route then used: this computer, or the cloud relay or speech server when one is set). Under the list NutType shows whether the chosen computer answers (Connected with its speech model, or Offline with the reason); it asks when Settings opens, on Refresh and after you choose a computer. When the question or a dictation fails for another reason, such as an expired sign-in or a refusal by that computer, the note shows that reason and dictation still tries that computer. While that computer is offline, dictation uses this computer at once, says so once, and checks again in the background at most once every 30 seconds. History shows for each dictation which computer transcribed it and with which speech model (the other computer needs a NutType that reports the model). Dictation audio then goes to `/v1/transcribe` on that computer, as with a speech server: raw text back, no history there, clean-up and history here. A pinned computer comes before the cloud relay and the speech server. If it fails, this computer's model transcribes and a warning says why; the recording stays recoverable. Meeting capture always stays off sconnect. Proofs use a P-256 key kept sealed by the system keychain in NutType's `sconnect` folder; without a keychain the route is refused. Sign out removes the pin and the key.

### Cloud relay (optional)

Reaches the relay host without Tailscale. A small Cloudflare Worker (`relay/worker.mjs`) passes sealed bytes between devices and the host; the host keeps one outbound WebSocket to it and opens no listening port. Every request is end to end encrypted with Noise IK (`src/core/noise.mjs`): the device pins the host's key, the host knows each paired device's key, and the relay cannot read anything, and cannot forge, replay, truncate or reorder without the endpoints noticing. It can still refuse service. Cloudflare sees timing, sizes, IP addresses and the Google account used to sign in.

Status: relay, host side, desktop and Android clients are in place. The iPhone client is source only: it has not been built on a Mac yet.

Host setup (Linux only), with the service stopped:

```sh
NUTTYPE_DATA_DIR=/path/to/nuttype-data node src/relay.mjs init-cloud   # prints the host token hash for the Worker
```

The data directory must be mode 700. Start the service with `NUTTYPE_CLOUD_RELAY=https://<relay host>` set. Then, while it runs:

```sh
node src/relay.mjs pair "Phone"   # one-time pairing code, valid 15 minutes
node src/relay.mjs devices        # list cloud devices
node src/relay.mjs revoke <id>    # takes effect on the next request
```

Treat a pairing code like a password and send it only to yourself: it pins the host's key. Re-pairing a device creates a new record; revoke the old one. Cloud devices live in `cloud-devices.json` in the data directory, never in `nuttype.json`, exports or backups.

Desktop: Environments → Cloud relay. Paste the pairing code and press Pair; your browser opens Google sign-in, then returns to NutType through a one-time listener on `127.0.0.1`. The desktop keeps its key, session token and pairing in a `cloud-relay` file sealed with the system keychain (Electron `safeStorage`), outside `nuttype.json`, exports and backups; it refuses to pair when no keychain protects it (Linux `basic_text`). While paired and in use, dictation goes to the cloud relay first; the Speech server URL above is its fallback only when it is a Tailscale `https://*.ts.net` address, then the local model. "Sign in again" renews an expired session.

Android: Settings → Other ways to connect → Cloud relay. Paste the pairing code and tap Pair; Google sign-in opens in the browser and returns to NutType. The phone's key, session token and pairing are sealed with an Android Keystore key. While paired and in use, every request goes to the cloud relay first; the private relay URL above is its fallback only when it is a Tailscale `https://*.ts.net` address.

iPhone (source, unbuilt): Settings → Cloud relay works like Android. Sign-in runs in an iOS authentication session, so only NutType receives the `com.squarrel.nuttype://auth` return; the record is kept in the Keychain (this device only).

Relay changes go only through the maintainers' deploy script: no dashboard edits. Sign-in is Google, limited to the accounts in the Worker's `ALLOWED_SUBS`; session tokens last 90 days. When the relay is down, a device falls back to its saved Tailscale address only if that is an `https://*.ts.net` URL, and only before any sealed byte of the request was sent.

## Verification

```sh
npm test
node test/noise-java.mjs
npm run test:desktop
npm run test:speech
node test/voice.mjs
npm run package
node test/packaged.mjs
node test/share-desktop.mjs
node test/pair-java.mjs
npm audit
git diff --check
```

Speech test generates synthetic speech with platform speech synthesizer and converts it with installed FFmpeg. Voice test uses Chromium fake audio input, never personal microphone. Real local language-model test needs `NUTTYPE_LLM_URL` and `NUTTYPE_LLM_MODEL` environment variables; run `node test/local-llm.mjs`. Share tests need the `openssl` command (Git for Windows ships one). The real Share proof needs Tailscale with HTTPS certificates and another tailnet machine over SSH: `NUTTYPE_REAL_TAILSCALE=1 NUTTYPE_REAL_PEER=<ssh host> node test/share-real.mjs`. The Windows portable sign-in check runs after `npx electron-builder --win portable`: `node test/share-packaged.mjs`.

## Third-party notices

The speech model catalog (`src/core/speech-catalog.json`) is generated from `@handy-computer/models` (MIT, Handy). Its filters and recommendation rule are adapted from T3 Code (MIT, Copyright (c) 2026 T3 Tools Inc.). Model weights are not bundled; each is downloaded under its own licence, shown in Settings.

The desktop draws pairing QR codes with Project Nayuki's QR Code generator library v1.5.0 (`src/vendor/qrcodegen.mjs`, unchanged apart from one export line), MIT License, copyright (c) Project Nayuki; the full notice is at the top of that file.

The Android app bundles Bouncy Castle 1.86 (`org.bouncycastle:bcprov-jdk18on`, pinned by SHA-256 in `mobile/android/bcprov.sha256`), used only for X25519. Its licence, copied into the APK as `META-INF/LICENSE.md`:

> MIT License (https://opensource.org/licenses/MIT)
>
> Copyright (c) 2000-2026 The Legion of the Bouncy Castle Inc. (https://www.bouncycastle.org).
> Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
> associated documentation files (the "Software"), to deal in the Software without restriction,
> including without limitation the rights to use, copy, modify, merge, publish, distribute,
> sub license, and/or sell copies of the Software, and to permit persons to whom the Software is
> furnished to do so, subject to the following conditions: The above copyright notice and this
> permission notice shall be included in all copies or substantial portions of the Software.
>
> **THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT
> NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
> NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
> DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT
> OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.**
