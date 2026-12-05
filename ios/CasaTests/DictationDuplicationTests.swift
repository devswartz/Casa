import XCTest
@testable import Casa

/*
 * Build 98 (1.0.2): "dictation puts two copies of what I said in the box".
 *
 * Partial results report segment timestamps of 0; only the final result
 * carries real ones. DictationTranscript read the jump from 0 to the real
 * start as "a new transcript after a pause" and the model re-anchored after
 * the words, so the final copy landed after the partial copy, on every stop
 * and on every task that ended by itself (pause, ~1 minute limit).
 *
 * These drive ComposerModel the way Dictation.swift does (began, text with
 * start time and final flag, ended) through each sequence and assert every
 * utterance is in the box exactly once (docs/ios-dictation.md).
 */
final class DictationDuplicationTests: XCTestCase {
    private func openModel(_ text: String = "") -> ComposerModel {
        let defaults = UserDefaults(suiteName: "DictationDuplicationTests.\(UUID().uuidString)")!
        let m = ComposerModel(defaults: defaults)
        m.apply(ComposerPageState(open: true, key: "chat-1", enabled: true))
        if !text.isEmpty { m.userEdited(text, cursor: (text as NSString).length) }
        return m
    }

    private func count(_ needle: String, in hay: String) -> Int {
        hay.lowercased().components(separatedBy: needle.lowercased()).count - 1
    }

    // MARK: one utterance, then stop

    /// The build 98 shape exactly: partials at time 0, the final at 1.4 s.
    func testPartialsThenFinalWithRealTimesLandOnce() {
        let m = openModel()
        let run = m.beginDictationInsert()
        m.dictationListening(run: run)
        m.dictated("hello", start: 0, run: run)
        m.dictated("hello there", start: 0, run: run)
        m.dictated("hello there how are you", start: 0, run: run)
        // tap stop: the final result arrives with real segment times
        m.dictated("Hello there, how are you?", start: 1.4, final: true, run: run)
        m.dictationEnded(nil, run: run)
        XCTAssertEqual(m.text, "Hello there, how are you?")
    }

    func testFinalAfterPartialsIntoAnExistingDraftLandsOnce() {
        let m = openModel("Note:")
        let run = m.beginDictationInsert()
        m.dictationListening(run: run)
        m.dictated("buy milk", start: 0, run: run)
        m.dictated("Buy milk.", start: 2.1, final: true, run: run)
        m.dictationEnded(nil, run: run)
        XCTAssertEqual(m.text, "Note: Buy milk.")
    }

    /// The final can also change the first words and the start time at once.
    func testAFinalThatRewritesTheOpeningIsStillOneCopy() {
        let m = openModel()
        let run = m.beginDictationInsert()
        m.dictationListening(run: run)
        m.dictated("I was", start: 0.5, run: run)
        m.dictated("Hi, I was here.", start: 1.6, final: true, run: run)
        XCTAssertEqual(m.text, "Hi, I was here.")
    }

    /// The same result delivered twice (a final repeated, a partial repeated).
    func testTheSameResultTwiceIsOneCopy() {
        let m = openModel()
        let run = m.beginDictationInsert()
        m.dictationListening(run: run)
        m.dictated("Deploy it.", start: 0.8, run: run)
        m.dictated("Deploy it.", start: 0.8, run: run)
        m.dictated("Deploy it.", start: 0.8, final: true, run: run)
        m.dictated("Deploy it.", start: 0.8, final: true, run: run)
        XCTAssertEqual(m.text, "Deploy it.")
    }

    // MARK: a pause inside one task

    /// Partials restart after a pause (times all 0): both sentences stay,
    /// and the final carrying the whole task replaces them, not adds to them.
    func testPauseThenAWholeTaskFinalKeepsOneCopyOfEach() {
        let m = openModel()
        let run = m.beginDictationInsert()
        m.dictationListening(run: run)
        m.dictated("Fix the login bug", start: 0, run: run)
        m.dictated("Then", start: 0, run: run)
        XCTAssertEqual(m.text, "Fix the login bug Then", "the pause keeps the first sentence")
        m.dictated("Then deploy it", start: 0, run: run)
        XCTAssertEqual(m.text, "Fix the login bug Then deploy it")
        m.dictated("Fix the login bug. Then deploy it.", start: 1.1, final: true, run: run)
        XCTAssertEqual(m.text, "Fix the login bug. Then deploy it.")
        XCTAssertEqual(count("fix the login bug", in: m.text), 1)
        XCTAssertEqual(count("deploy it", in: m.text), 1)
    }

    /// The other way the final can come: only the words since the pause.
    func testPauseThenAFinalOfTheLastSentenceKeepsOneCopyOfEach() {
        let m = openModel()
        let run = m.beginDictationInsert()
        m.dictationListening(run: run)
        m.dictated("Fix the login bug", start: 0, run: run)
        m.dictated("Then deploy it", start: 0, run: run)
        m.dictated("Then deploy it.", start: 7.3, final: true, run: run)
        XCTAssertEqual(m.text, "Fix the login bug Then deploy it.")
    }

    // MARK: a task that ends by itself, and the next one (carry on)

    /// A final after a pause or the ~1 minute limit, then a fresh task: the
    /// first part once, the second after it once.
    func testContinuationAfterAFinalLandsEachPartOnce() {
        let m = openModel()
        let run = m.beginDictationInsert()
        m.dictationListening(run: run)
        m.dictated("first part of the message", start: 0, run: run)
        m.dictated("First part of the message.", start: 0.9, final: true, run: run)
        m.dictationListening(run: run)   // Dictation carries on with a new task
        m.dictated("second", start: 0, run: run)
        m.dictated("second part", start: 0, run: run)
        m.dictated("Second part.", start: 1.2, final: true, run: run)
        m.dictationEnded(nil, run: run)
        XCTAssertEqual(m.text, "First part of the message. Second part.")
    }

    /// A stall or route change restarts the audio mid-sentence.
    func testAnAudioRestartMidSentenceAddsOnlyTheNewWords() {
        let m = openModel()
        let run = m.beginDictationInsert()
        m.dictationListening(run: run)
        m.dictated("pick up the", start: 0, run: run)
        m.dictationListening(run: run)   // fresh engine and task
        m.dictated("kids at three", start: 0, run: run)
        XCTAssertEqual(m.text, "pick up the kids at three")
    }

    // MARK: the server fallback

    /// On-device stays mute, the server is tried: its words land once.
    func testFallbackAfterSilenceLandsOnce() {
        let m = openModel("Reminder:")
        let run = m.beginDictationInsert()
        m.dictationListening(run: run)   // on-device attempt: no words
        m.dictationListening(run: run)   // server attempt
        m.dictated("call the vet", start: 0, run: run)
        m.dictated("Call the vet.", start: 0.6, final: true, run: run)
        m.dictationEnded(nil, run: run)
        XCTAssertEqual(m.text, "Reminder: Call the vet.")
    }

    // MARK: stale callbacks

    /// A cancelled dictation's late result lands nowhere, and the next
    /// dictation's words land once.
    func testAStaleResultAfterCancelIsIgnored() {
        let m = openModel()
        let old = m.beginDictationInsert()
        m.dictationListening(run: old)
        m.dictated("send the report", start: 0, run: old)
        m.cancelDictation()
        m.dictated("Send the report.", start: 1.0, final: true, run: old)
        XCTAssertEqual(m.text, "send the report")
        let next = m.beginDictationInsert()
        m.dictationListening(run: next)
        m.dictationListening(run: old)   // a stale `began` re-anchors nothing
        m.dictated("today", start: 0, run: next)
        m.dictated("Send the report.", start: 1.0, final: true, run: old)
        m.dictated("Today.", start: 0.4, final: true, run: next)
        XCTAssertEqual(m.text, "send the report Today.")
    }

    /// Stop, then the mic again at once: the first dictation's late final
    /// result must not land in (or duplicate into) the second.
    func testTapAgainWhileTheLastFinalIsPending() {
        let m = openModel()
        let first = m.beginDictationInsert()
        m.dictationListening(run: first)
        m.dictated("one", start: 0, run: first)
        // stop tapped; Dictation closes the old task when the mic is tapped again
        m.dictationEnded(nil, run: first)
        let second = m.beginDictationInsert()
        m.dictationListening(run: second)
        m.dictated("One.", start: 0.5, final: true, run: first)
        m.dictated("two", start: 0, run: second)
        XCTAssertEqual(m.text, "one two")
    }

    // MARK: the pure rules

    func testTimeZeroIsUnknownNotAJump() {
        var t = DictationTranscript()
        _ = t.feed("hello there", start: 0)
        XCTAssertFalse(t.restarted("Hello there.", start: 2.0), "0 -> real time is not a pause")
        XCTAssertFalse(t.restarted("Hello there friend", start: 0))
        XCTAssertTrue(t.restarted("so", start: 0), "the text signal still spots a new transcript")
    }

    func testTheSameOpeningWordsAreARevisionWhateverTheTimes() {
        var t = DictationTranscript()
        _ = t.feed("call mum", start: 0.3)
        XCTAssertFalse(t.restarted("Call mum tonight", start: 4.0))
        XCTAssertTrue(t.restarted("Tonight", start: 4.0))
    }

    func testAFinalIsNeverANewTranscript() {
        var t = DictationTranscript()
        _ = t.feed("and the deploy", start: 0)
        XCTAssertEqual(t.feed("Deploy.", start: 0, final: true), "Deploy.")
    }

    func testWordsIgnoresCaseAndPunctuation() {
        XCTAssertEqual(DictationTranscript.words(" Hello, there. How's it? "), ["hello", "there", "hows", "it"])
        XCTAssertTrue(DictationTranscript.repeats(["fix", "the", "bug"], in: ["fix", "the", "bugs", "then", "ship"]))
        XCTAssertFalse(DictationTranscript.repeats(["fix", "the", "bug"], in: ["then", "ship", "it", "now"]))
        XCTAssertFalse(DictationTranscript.repeats(["fix", "the", "bug"], in: ["fix", "the", "bug"]), "must go on past the old words")
    }
}
