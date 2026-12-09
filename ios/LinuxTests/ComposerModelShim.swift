import Foundation

/*
 * Linux only: the dictation path of ios/Casa/ComposerModel.swift, with no
 * UIKit, WebKit or Dictation engine, so the pure DictationInsert /
 * DictationTranscript rules can be driven the way the model drives them.
 * KEEP IN STEP with ComposerModel: beginDictationInsert, dictationListening,
 * dictated, dictationEnded, cancelDictation and userEdited are copied from it
 * (only the draft saving and the page bridge are left out).
 */
final class ComposerModel {
    private(set) var page = ComposerPageState.closed
    private(set) var text = ""
    private(set) var hint: String?
    private var insert: DictationInsert?
    private var transcript = DictationTranscript()
    private var dictationRun = 0
    var cursor = 0
    private(set) var pendingCursor: Int?

    init(defaults: UserDefaults = .standard) {}

    func apply(_ state: ComposerPageState) { page = state }

    func userEdited(_ newText: String, cursor: Int) {
        self.cursor = cursor
        guard newText != text else { return }
        if insert != nil { cancelDictation() }
        text = newText
    }

    private func setText(_ newText: String, cursor: Int?) {
        text = newText
        pendingCursor = cursor ?? (newText as NSString).length
        self.cursor = pendingCursor ?? 0
    }

    func takePendingCursor() -> Int? {
        defer { pendingCursor = nil }
        return pendingCursor
    }

    func beginDictationInsert() -> Int {
        dictationRun += 1
        transcript.reset()
        insert = DictationInsert(text: text, cursor: cursor)
        return dictationRun
    }

    func dictationListening(run: Int) {
        guard run == dictationRun, insert != nil else { return }
        transcript.reset()
        insert = DictationInsert(text: text, cursor: cursor)
    }

    func dictated(_ words: String, start: TimeInterval? = nil, final: Bool = false, ended: Bool = false, run: Int) {
        guard run == dictationRun, let insert else { return }
        let (t, c) = insert.apply(transcript.feed(words, start: start, final: final, ended: ended))
        guard t != text else { return }
        setText(t, cursor: c)
    }

    func dictationEnded(_ problem: String?, run: Int) {
        if run == dictationRun { insert = nil }
        if let problem { hint = DictationProblem.line(problem) }
    }

    func cancelDictation() {
        dictationRun += 1
        insert = nil
    }
}
