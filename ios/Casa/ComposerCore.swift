import Foundation
import CoreGraphics

/*
 * THE NATIVE COMPOSER'S PURE HALF: what the page says, the drafts, and how
 * dictation lands in a draft. No UIKit, no WebKit, so CasaTests can pin it.
 *
 * The bridge, end to end, is described once, in web/assets/app.js above
 * `NATIVE_BRIDGE`. In short: the page posts `casaComposer` state messages
 * (open/closed, which chat, what the placeholder says, whether it can send),
 * the shell owns the input row and its draft, and Send calls back into the
 * page's own send path, so there is exactly one send implementation.
 */

/// One `casaComposer` message from the page.
struct ComposerPageState: Equatable {
    var open: Bool
    var key: String = ""
    var placeholder: String = ""
    var enabled: Bool = false
    var canAttach: Bool = false
    /// Claude is working: the bar shows Stop.
    var busy: Bool = false
    /// The page is sending a message right now.
    var sending: Bool = false
    /// The page's copy of this chat's draft (localStorage, or what it just put there).
    var draft: String = ""
    /// The page put `draft` there on purpose (Ask manager, a slash command): it replaces ours.
    var prefill: Bool = false
    var maxImages: Int = 6

    static let closed = ComposerPageState(open: false)

    /// nil for anything that is not a well-formed state message; the bar then stays as it was.
    static func parse(_ body: Any) -> ComposerPageState? {
        guard let d = body as? [String: Any], d["type"] as? String == "state",
              let open = d["open"] as? Bool else { return nil }
        guard open else { return .closed }
        guard let key = d["key"] as? String, !key.isEmpty, key.count <= 200 else { return nil }
        func flag(_ k: String) -> Bool { d[k] as? Bool ?? false }
        let maxImages = (d["maxImages"] as? Int).map { min(max($0, 0), 20) } ?? 6
        return ComposerPageState(
            open: true, key: key,
            placeholder: String((d["placeholder"] as? String ?? "").prefix(120)),
            enabled: flag("enabled"), canAttach: flag("canAttach"), busy: flag("busy"),
            sending: flag("sending"), draft: d["draft"] as? String ?? "",
            prefill: flag("prefill"), maxImages: maxImages)
    }
}

/// The page's answer to one native send: `{ type: "sent", id, ok }`.
struct ComposerSendResult: Equatable {
    let id: String
    let ok: Bool

    static func parse(_ body: Any) -> ComposerSendResult? {
        guard let d = body as? [String: Any], d["type"] as? String == "sent",
              let id = d["id"] as? String, !id.isEmpty else { return nil }
        return ComposerSendResult(id: id, ok: d["ok"] as? Bool ?? false)
    }
}

/// A value as a JavaScript literal (JSON is one), for evaluateJavaScript.
///
/// NOT callAsyncJavaScript: its Swift signature lives in the libswiftWebKit
/// overlay, which an iOS 18 runtime does not have, and the app then dies in
/// dyld at launch ("Library not loaded: libswiftWebKit.dylib"; CI run
/// 46874295223). evaluateJavaScript(_:completionHandler:) is plain Objective-C.
func jsLiteral(_ value: Any) -> String? {
    guard JSONSerialization.isValidJSONObject([value]),
          let data = try? JSONSerialization.data(withJSONObject: [value]),
          let array = String(data: data, encoding: .utf8) else { return nil }
    // Unwrap the one-element array: fragments are not valid top-level JSON objects for the serializer.
    return String(array.dropFirst().dropLast())
}

/// The shell's drafts, one per chat, kept across launches (UserDefaults) — text only.
struct DraftBook: Codable, Equatable {
    struct Entry: Codable, Equatable {
        var text: String
        var at: Date
    }

    static let maxAge: TimeInterval = 30 * 24 * 3600
    static let maxEntries = 60

    private(set) var entries: [String: Entry] = [:]

    func text(for key: String) -> String { entries[key]?.text ?? "" }

    /// Empty (or blank) text forgets the draft. Old and excess drafts age out.
    mutating func set(_ text: String, for key: String, now: Date = Date()) {
        if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            entries[key] = nil
        } else {
            entries[key] = Entry(text: text, at: now)
        }
        let cut = now.addingTimeInterval(-Self.maxAge)
        entries = entries.filter { $0.value.at > cut }
        if entries.count > Self.maxEntries {
            let keep = entries.sorted { $0.value.at > $1.value.at }.prefix(Self.maxEntries)
            entries = Dictionary(uniqueKeysWithValues: keep.map { ($0.key, $0.value) })
        }
    }

    /// What the box shows when `state`'s chat opens: the page's prefill if it
    /// made one, else our own draft, else the page's (typed in a browser, or
    /// before this build).
    func opening(_ state: ComposerPageState) -> String {
        if state.prefill { return state.draft }
        let ours = text(for: state.key)
        return ours.isEmpty ? state.draft : ours
    }

    /// A failed send: the sent text comes back, and anything typed since stays below it.
    /// Same rule as web/assets/composer.js `restoreText`.
    static func restore(sent: String, typedSince: String) -> String {
        let blank = { (s: String) in s.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        if blank(typedSince) { return sent }
        if blank(sent) { return typedSince }
        return sent + "\n" + typedSince
    }

    static func load(_ defaults: UserDefaults, key: String = "casa.composer.drafts") -> DraftBook {
        guard let data = defaults.data(forKey: key),
              let book = try? JSONDecoder().decode(DraftBook.self, from: data) else { return DraftBook() }
        return book
    }

    func save(_ defaults: UserDefaults, key: String = "casa.composer.drafts") {
        if let data = try? JSONEncoder().encode(self) { defaults.set(data, forKey: key) }
    }
}

/*
 * Dictation into an existing draft.
 *
 * The recogniser reports the WHOLE transcript so far on every partial result,
 * not the new words, so each result replaces the previous one between a fixed
 * prefix (the draft before the cursor when dictation began) and a fixed suffix
 * (the draft after it). The draft is never replaced; words land at the cursor.
 * Offsets are UTF-16, the unit UITextView's selectedRange uses.
 */
struct DictationInsert: Equatable {
    let prefix: String
    let suffix: String

    init(text: String, cursor: Int) {
        let ns = text as NSString
        let at = min(max(cursor, 0), ns.length)
        prefix = ns.substring(to: at)
        suffix = ns.substring(from: at)
    }

    /// The draft with `transcript` in place, and the cursor just after it.
    func apply(_ transcript: String) -> (text: String, cursor: Int) {
        let words = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !words.isEmpty else {
            return (prefix + suffix, (prefix as NSString).length)
        }
        let lead = prefix.last.map { !$0.isWhitespace } ?? false ? " " : ""
        let trail = suffix.first.map { !$0.isWhitespace && !".,;:!?)".contains($0) } ?? false ? " " : ""
        let head = prefix + lead + words
        return (head + trail + suffix, (head as NSString).length)
    }
}

/*
 * Spotting that the recogniser started a NEW transcript inside one task.
 *
 * After a pause SFSpeechRecognizer often carries on in the same task but
 * reports only the words since the pause: the "whole transcript so far" is
 * now short and unrelated to the last one. Replacing the old words with it
 * is the bug Devon hit ("if I pause and then start talking again, it will
 * replace the original things I said"). When this says `true` the caller
 * commits what is in the draft (re-anchors its DictationInsert after it)
 * before applying the new transcript.
 *
 * Signal 1, when the engine gives it: the first segment's start time. In a
 * continuing transcript it is fixed; after a restart it jumps forward.
 * Signal 2, otherwise: the new text does not begin with the old text's first
 * word and is shorter than the old text (a revision keeps growing; a restart
 * drops back), so a late revision of the tail never splits a sentence.
 */
struct DictationTranscript: Equatable {
    private var text = ""
    private var start: TimeInterval?

    /// Forget everything (a new attempt or a new dictation).
    mutating func reset() { self = DictationTranscript() }

    /// Feed one result; true when it begins a new transcript. Empty text is ignored.
    mutating func restarted(_ new: String, start newStart: TimeInterval? = nil) -> Bool {
        let words = new.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !words.isEmpty else { return false }
        defer { text = words; start = newStart ?? start }
        guard !text.isEmpty else { return false }
        if let a = start, let b = newStart { return b > a + 0.75 }
        func first(_ s: String) -> String { s.split(separator: " ").first.map { $0.lowercased() } ?? "" }
        let (o, n) = (first(text), first(words))
        let sameStart = n.hasPrefix(o) || o.hasPrefix(n)
        return !sameStart && words.count < text.count
    }
}

/*
 * What dictation does about a recognition attempt that has produced no words.
 * Pure, for tests; Dictation.swift asks it and carries out the answer.
 *
 * "Lights up, no words" (build 71, and again build 91: "the icon changes
 * colour, nothing else, no error") is an attempt that is alive and silent:
 *  - no audio reaches the request, or only digital silence does (a stale
 *    engine, or the web view taking the shared audio session back) — start a
 *    fresh engine, once;
 *  - audio STOPS reaching it part-way (the engine stalled without posting a
 *    configuration change; the session category was changed under it) —
 *    `stalled`, checked on every tick for every attempt, words or not;
 *  - sound is heard but no words come (an on-device model that never answers)
 *    — retry once through Apple's server;
 *  - only quiet is heard — the person has not spoken yet; keep listening, but
 *    NOT for ever: after `quietTicks` the server is tried, then the reason is
 *    shown. Build 91 waited here indefinitely whenever speech stayed under
 *    `loudLevel`, which is exactly "lights up, nothing happens, no error".
 * Each remedy has a budget, so it can never loop; when one is spent the
 * failure is shown instead.
 */
enum DictationWatchdog {
    /// Seconds between judgements of an attempt.
    static let patience: Double = 4
    /// The level (0...1, Dictation.level) that counts as someone speaking.
    /// 0.25 is about -37 dBFS; build 91's 0.35 (-32 dBFS) missed quiet speech.
    static let loudLevel: CGFloat = 0.25
    /// Loud buffers (~21 ms each) that count as "spoke": about half a second.
    static let loudEnough = 24
    /// Ticks of quiet with no words before giving up on this attempt: before
    /// any words in this dictation (about 8 s), and after some (a pause, ~32 s).
    static let quietTicks = 2
    static let quietTicksAfterWords = 8

    enum Remedy: Hashable { case restartAudio, useServer, reroute, carryOn }

    struct Budget: Equatable {
        /// carryOn: a new task after one ended on its own having placed words
        /// (the ~1 minute server limit, a final result after a pause). Each is
        /// backed by real words, so the cap is only a backstop.
        private var left: [Remedy: Int] = [.restartAudio: 1, .useServer: 1, .reroute: 3, .carryOn: 100]
        init() {}
        func has(_ r: Remedy) -> Bool { (left[r] ?? 0) > 0 }
        /// Spends one; false when none was left.
        mutating func take(_ r: Remedy) -> Bool {
            guard has(r) else { return false }
            left[r, default: 0] -= 1
            return true
        }
    }

    enum Verdict: Equatable { case wait, restartAudio, useServer, give(String) }

    static let longPause = "Dictation stopped after a long pause."

    /// `buffers`: buffers that reached the request; `live`: those not pure
    /// digital zero; `loud`: those at or above `loudLevel`; `ticks`: judgements
    /// of this attempt so far, this one included; `heardBefore`: an earlier
    /// attempt of this dictation placed words.
    static func verdict(buffers: Int, live: Int, loud: Int, onDevice: Bool, budget: Budget,
                        ticks: Int = 1, heardBefore: Bool = false) -> Verdict {
        if buffers == 0 || live == 0 {
            if budget.has(.restartAudio) { return .restartAudio }
            return .give(buffers == 0 ? "no audio is reaching it from the microphone"
                                      : "the microphone is sending only silence")
        }
        guard loud >= loudEnough else {
            if heardBefore {
                return ticks >= quietTicksAfterWords ? .give(longPause) : .wait
            }
            guard ticks >= quietTicks else { return .wait }
            if onDevice && budget.has(.useServer) { return .useServer }
            return .give("it heard no speech. Is the right microphone in use? Try speaking closer")
        }
        if onDevice && budget.has(.useServer) { return .useServer }
        return .give("it heard you but recognised no words")
    }

    /// Audio has stopped reaching the request since the last tick, the engine
    /// has stopped, or someone changed the session category under it.
    static func stalled(newBuffers: Int, engineRunning: Bool, sessionIntact: Bool) -> Bool {
        newBuffers == 0 || !engineRunning || !sessionIntact
    }

    /// An attempt's task failed before any words: retry on the server?
    static func retryOnServer(onDevice: Bool, heardWords: Bool, userStopped: Bool, budget: Budget) -> Bool {
        onDevice && !heardWords && !userStopped && budget.has(.useServer)
    }

    /// A task ended on its own (final result or error) while still dictating.
    enum Ending: Equatable { case finish, carryOn, retryOnServer, fail }

    static func ending(userStopped: Bool, heardWords: Bool, onDevice: Bool, budget: Budget) -> Ending {
        if userStopped { return .finish }
        if heardWords { return budget.has(.carryOn) ? .carryOn : .finish }
        if retryOnServer(onDevice: onDevice, heardWords: heardWords, userStopped: userStopped, budget: budget) {
            return .retryOnServer
        }
        return .fail
    }
}

/// The one line the bar shows when dictation cannot work. Pure, for tests.
enum DictationProblem {
    static let denied = "Dictation needs Microphone and Speech Recognition for Casa in Settings."
    static let restricted = "Dictation is blocked on this phone (Screen Time or a profile restricts Speech Recognition)."
    static let interrupted = "Dictation stopped: a call, Siri or another app took the microphone."
    static let mediaReset = "Dictation stopped: the phone's audio system restarted. Tap the mic again."

    /// Reasons that are already a whole sentence (they start "Dictation ")
    /// are shown as they are; the rest follow "Dictation unavailable: ".
    static func line(_ reason: String) -> String {
        reason.hasPrefix("Dictation ") ? reason : "Dictation unavailable: \(reason)"
    }

    /// A recognition task's error, as a reason. kAFAssistantErrorDomain codes
    /// are not public API, so only the one whose meaning is certain is named;
    /// the rest show the system's own description with domain and code, which
    /// is what a bug report needs.
    static func reason(domain: String, code: Int, description: String) -> String {
        if domain == "kAFAssistantErrorDomain" && code == 1110 { return "no speech detected" }
        let text = description.trimmingCharacters(in: .whitespacesAndNewlines)
        let shown = text.isEmpty ? "error" : String(text.prefix(100))
        return "\(shown) (\(domain) \(code))"
    }
}
