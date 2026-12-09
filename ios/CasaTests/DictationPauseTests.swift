import XCTest
@testable import Casa

/*
 * Devon, on build 79 (and still possible in 103): "when dictating, if I stop
 * talking and then start talking again it can REPLACE what I dictated
 * previously."
 *
 * After a pause SFSpeechRecognizer often carries on in the SAME task but
 * reports only the words since the pause; partial results carry no times (0),
 * so DictationTranscript has to tell "a new transcript" from "a revision of
 * the current one" by the text (and, from iOS 17, by the utterance-end result
 * that carries speechRecognitionMetadata: `ended`). Build 89 added that
 * detection, but it read these as revisions, so the new words replaced the
 * old ones:
 *  - the next utterance starts with the same word ("I went home" / "I am"),
 *  - its first partial is as long as everything before it ("Yes" / "That"),
 *  - it starts by repeating the earlier opening ("I think so" / "I think we
 *    should go"), which also looked like a whole-task final and wiped the
 *    earlier words.
 * Every case below drives ComposerModel the way Dictation.swift does.
 */
final class DictationPauseTests: XCTestCase {
    private func openModel(_ text: String = "") -> ComposerModel {
        let defaults = UserDefaults(suiteName: "DictationPauseTests.\(UUID().uuidString)")!
        let m = ComposerModel(defaults: defaults)
        m.apply(ComposerPageState(open: true, key: "chat-1", enabled: true))
        if !text.isEmpty { m.userEdited(text, cursor: (text as NSString).length) }
        return m
    }

    private func start(_ m: ComposerModel) -> Int {
        let run = m.beginDictationInsert()
        m.dictationListening(run: run)
        return run
    }

    // MARK: the report, as Devon said it

    /// The utterance-end result (metadata, not final), then a new transcript
    /// whose first partial is as long as the old one.
    func testHelloWorldPauseHowAreYou() {
        let m = openModel()
        let run = start(m)
        m.dictated("hello", start: 0, run: run)
        m.dictated("hello world", start: 0, run: run)
        m.dictated("Hello world.", start: 0.4, ended: true, run: run)
        m.dictated("how are you", start: 0, run: run)
        XCTAssertEqual(m.text, "Hello world. how are you")
        m.dictated("How are you?", start: 0, run: run)
        XCTAssertEqual(m.text, "Hello world. How are you?", "the new sentence revises only itself")
    }

    /// The same without the utterance-end result: word-by-word partials.
    func testHelloWorldPauseHowAreYouWithoutTheEndMarker() {
        let m = openModel()
        let run = start(m)
        m.dictated("hello", start: 0, run: run)
        m.dictated("hello world", start: 0, run: run)
        m.dictated("how", start: 0, run: run)
        m.dictated("how are", start: 0, run: run)
        m.dictated("how are you", start: 0, run: run)
        XCTAssertEqual(m.text, "hello world how are you")
    }

    /// The common shape: both sentences start with the same word.
    func testTheNextSentenceStartsWithTheSameWord() {
        let m = openModel()
        let run = start(m)
        m.dictated("I went home", start: 0, run: run)
        m.dictated("I", start: 0, run: run)
        XCTAssertEqual(m.text, "I went home I")
        m.dictated("I am tired", start: 0, run: run)
        XCTAssertEqual(m.text, "I went home I am tired")
    }

    /// First partial after the pause is two words with the same opening word.
    func testATwoWordRestartWithTheSameOpeningWord() {
        let m = openModel()
        let run = start(m)
        m.dictated("I went home today", start: 0, run: run)
        m.dictated("I am", start: 0, run: run)
        m.dictated("I am tired", start: 0, run: run)
        XCTAssertEqual(m.text, "I went home today I am tired")
    }

    /// The next sentence repeats the first one's opening and goes on. Build
    /// 103 took that for a whole-task final and dropped "I think so".
    func testTheNextSentenceRepeatsTheOpening() {
        let m = openModel()
        let run = start(m)
        m.dictated("I think so", start: 0, run: run)
        m.dictated("I", start: 0, run: run)
        m.dictated("I think", start: 0, run: run)
        m.dictated("I think we should", start: 0, run: run)
        m.dictated("I think we should go", start: 0, run: run)
        XCTAssertEqual(m.text, "I think so I think we should go")
        m.dictated("I think we should go.", start: 0.3, final: true, run: run)
        XCTAssertEqual(m.text, "I think so I think we should go.")
    }

    /// A one-word first sentence, then a longer first word: only the
    /// recogniser's utterance-end result can say that is a new sentence.
    func testAShortFirstSentenceWithTheEndMarker() {
        let m = openModel()
        let run = start(m)
        m.dictated("Yes.", start: 0.2, ended: true, run: run)
        m.dictated("That", start: 0, run: run)
        m.dictated("That sounds good", start: 0, run: run)
        XCTAssertEqual(m.text, "Yes. That sounds good")
    }

    // MARK: what must still be one copy

    /// The end marker, and then a recogniser that does NOT restart (the
    /// transcript keeps growing): no second copy.
    func testEndMarkerThenACumulativeTranscriptIsOneCopy() {
        let m = openModel()
        let run = start(m)
        m.dictated("Hello world.", start: 0.4, ended: true, run: run)
        m.dictated("Hello world. How", start: 0, run: run)
        m.dictated("Hello world. How are you", start: 0, run: run)
        XCTAssertEqual(m.text, "Hello world. How are you")
    }

    /// After a pause, the final carries the whole task: it replaces both.
    func testEndMarkerThenAWholeTaskFinalIsOneCopy() {
        let m = openModel()
        let run = start(m)
        m.dictated("hello world", start: 0, run: run)
        m.dictated("Hello world.", start: 0.4, ended: true, run: run)
        m.dictated("how are you", start: 0, run: run)
        m.dictated("Hello world. How are you?", start: 0.4, final: true, run: run)
        XCTAssertEqual(m.text, "Hello world. How are you?")
    }

    /// Revisions inside one sentence still replace only that sentence.
    func testARevisionAfterThePauseReplacesOnlyTheNewSentence() {
        let m = openModel()
        let run = start(m)
        m.dictated("hello world", start: 0, run: run)
        m.dictated("how", start: 0, run: run)
        m.dictated("how are", start: 0, run: run)
        m.dictated("who are you", start: 0, run: run)
        XCTAssertEqual(m.text, "hello world who are you")
        m.dictated("How are you?", start: 0, run: run)
        XCTAssertEqual(m.text, "hello world How are you?")
    }

    /// A contraction that drops a word is a revision, not a new sentence.
    func testAShorterRevisionIsNotARestart() {
        let m = openModel()
        let run = start(m)
        m.dictated("I want to go", start: 0, run: run)
        m.dictated("I wanna go", start: 0, run: run)
        XCTAssertEqual(m.text, "I wanna go")
    }

    func testAnEmptyResultBetweenSentencesChangesNothing() {
        let m = openModel()
        let run = start(m)
        m.dictated("hello world", start: 0, run: run)
        m.dictated("", start: 0, ended: true, run: run)
        m.dictated(" ", start: 0, final: true, run: run)
        XCTAssertEqual(m.text, "hello world")
        m.dictationEnded(nil, run: run)
        XCTAssertEqual(m.text, "hello world")
    }

    /// A task that ends on its own after the pause, then the next task.
    func testATaskEndingAtThePauseThenTheNextTask() {
        let m = openModel()
        let run = start(m)
        m.dictated("hello world", start: 0, run: run)
        m.dictated("Hello world.", start: 0.3, final: true, run: run)
        m.dictationListening(run: run)   // carry on: a new task
        m.dictated("how are you", start: 0, run: run)
        XCTAssertEqual(m.text, "Hello world. how are you")
    }

    // MARK: hands and the app in between

    /// Typing between sentences ends the dictation; the next one adds after.
    func testTheUserEditsBetweenSentences() {
        let m = openModel()
        let run = start(m)
        m.dictated("hello world", start: 0, run: run)
        m.userEdited("hello world!", cursor: 12)
        m.dictated("how are you", start: 0, run: run)
        XCTAssertEqual(m.text, "hello world!", "the old dictation's words land nowhere")
        let next = start(m)
        m.dictated("how are you", start: 0, run: next)
        XCTAssertEqual(m.text, "hello world! how are you")
    }

    /// Backgrounding stops the mic (the final lands); back in the app the
    /// next dictation adds after it.
    func testBackgroundAndForegroundBetweenSentences() {
        let m = openModel()
        let run = start(m)
        m.dictated("hello world", start: 0, run: run)
        m.dictated("Hello world.", start: 0.3, final: true, run: run)
        m.dictationEnded(nil, run: run)
        let next = start(m)
        m.dictated("how are you", start: 0, run: next)
        XCTAssertEqual(m.text, "Hello world. how are you")
    }
}
