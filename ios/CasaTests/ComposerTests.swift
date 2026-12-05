import XCTest
@testable import Casa

/*
 * The native composer's pure half (ComposerCore.swift): the page's state
 * messages, the per-chat drafts, a failed send's give-back, and where
 * dictation lands in a draft. The bridge's page half is tested in WebKit by
 * the repo's Playwright repro and test/composer.test.mjs.
 */
final class ComposerTests: XCTestCase {

    // MARK: the page's messages

    func testOpenStateParses() {
        let s = ComposerPageState.parse([
            "type": "state", "open": true, "key": "s1", "placeholder": "Reply to Claude…",
            "enabled": true, "canAttach": true, "busy": false, "sending": false,
            "draft": "hi", "prefill": false, "maxImages": 6,
        ] as [String: Any])
        XCTAssertEqual(s, ComposerPageState(open: true, key: "s1", placeholder: "Reply to Claude…",
                                            enabled: true, canAttach: true, busy: false, sending: false,
                                            draft: "hi", prefill: false, maxImages: 6))
    }

    func testClosedAndMalformed() {
        XCTAssertEqual(ComposerPageState.parse(["type": "state", "open": false] as [String: Any]), .closed)
        XCTAssertNil(ComposerPageState.parse("state"))
        XCTAssertNil(ComposerPageState.parse(["type": "other", "open": true] as [String: Any]))
        XCTAssertNil(ComposerPageState.parse(["type": "state"] as [String: Any]), "no open flag")
        XCTAssertNil(ComposerPageState.parse(["type": "state", "open": true] as [String: Any]), "open needs a key")
        XCTAssertNil(ComposerPageState.parse(["type": "state", "open": true, "key": ""] as [String: Any]))
    }

    func testMissingFlagsFailClosed() {
        let s = ComposerPageState.parse(["type": "state", "open": true, "key": "k"] as [String: Any])
        XCTAssertEqual(s?.enabled, false)
        XCTAssertEqual(s?.canAttach, false)
        XCTAssertEqual(s?.maxImages, 6)
    }

    func testSendResultParses() {
        XCTAssertEqual(ComposerSendResult.parse(["type": "sent", "id": "a", "ok": true] as [String: Any]),
                       ComposerSendResult(id: "a", ok: true))
        XCTAssertEqual(ComposerSendResult.parse(["type": "sent", "id": "a"] as [String: Any])?.ok, false, "no ok is a failure")
        XCTAssertNil(ComposerSendResult.parse(["type": "state", "open": false] as [String: Any]))
        XCTAssertNil(ComposerSendResult.parse(["type": "sent"] as [String: Any]))
    }

    func testJSLiteralIsValidJSONForAnyText() throws {
        let lit = try XCTUnwrap(jsLiteral(["key": "s1", "text": "quote \" back\\slash </script> \u{2028} 👍"]))
        let back = try JSONSerialization.jsonObject(with: Data(lit.utf8)) as? [String: String]
        XCTAssertEqual(back?["text"], "quote \" back\\slash </script> \u{2028} 👍")
        XCTAssertEqual(jsLiteral("plain"), "\"plain\"")
    }

    // MARK: drafts

    func testDraftsArePerChatAndBlankForgets() {
        var b = DraftBook()
        b.set("one", for: "s1")
        b.set("two", for: "s2")
        XCTAssertEqual(b.text(for: "s1"), "one")
        XCTAssertEqual(b.text(for: "s2"), "two")
        b.set("  \n", for: "s1")
        XCTAssertEqual(b.text(for: "s1"), "")
        XCTAssertNil(b.entries["s1"])
    }

    func testDraftsAgeOutAndAreCapped() {
        var b = DraftBook()
        let t0 = Date(timeIntervalSince1970: 1_000_000)
        b.set("old", for: "old", now: t0)
        b.set("new", for: "new", now: t0.addingTimeInterval(31 * 24 * 3600))
        XCTAssertEqual(Set(b.entries.keys), ["new"])
        for i in 0..<(DraftBook.maxEntries + 10) {
            b.set("x", for: "k\(i)", now: t0.addingTimeInterval(32 * 24 * 3600 + Double(i)))
        }
        XCTAssertEqual(b.entries.count, DraftBook.maxEntries)
        XCTAssertNotNil(b.entries["k\(DraftBook.maxEntries + 9)"], "the newest are kept")
    }

    func testDraftsSurviveARelaunch() {
        let d = UserDefaults(suiteName: "ComposerTests.\(UUID().uuidString)")!
        var b = DraftBook()
        b.set("kept", for: "s1")
        b.save(d)
        XCTAssertEqual(DraftBook.load(d).text(for: "s1"), "kept")
    }

    func testOpeningPrefersPrefillThenOursThenThePages() {
        var b = DraftBook()
        let page = { (draft: String, prefill: Bool) in
            ComposerPageState(open: true, key: "s1", enabled: true, draft: draft, prefill: prefill)
        }
        XCTAssertEqual(b.opening(page("from the browser", false)), "from the browser")
        b.set("ours", for: "s1")
        XCTAssertEqual(b.opening(page("stale page copy", false)), "ours")
        XCTAssertEqual(b.opening(page("About worker: ", true)), "About worker: ")
    }

    func testFailedSendGivesBackWithoutLosingNewTyping() {
        XCTAssertEqual(DraftBook.restore(sent: "sent", typedSince: ""), "sent")
        XCTAssertEqual(DraftBook.restore(sent: "sent", typedSince: "more"), "sent\nmore")
        XCTAssertEqual(DraftBook.restore(sent: "", typedSince: "more"), "more")
    }

    // MARK: dictation into a draft

    func testDictationIntoAnEmptyBox() {
        let ins = DictationInsert(text: "", cursor: 0)
        XCTAssertEqual(ins.apply("Hello").text, "Hello")
        XCTAssertEqual(ins.apply("Hello there").text, "Hello there")
        XCTAssertEqual(ins.apply("Hello there").cursor, 11)
    }

    func testPartialsReplaceEachOtherAndAppendToTheDraft() {
        let ins = DictationInsert(text: "Check the logs.", cursor: 15)
        XCTAssertEqual(ins.apply("Then").text, "Check the logs. Then")
        let r = ins.apply("Then deploy it")
        XCTAssertEqual(r.text, "Check the logs. Then deploy it", "the whole transcript replaces the last partial")
        XCTAssertEqual(r.cursor, (r.text as NSString).length)
    }

    func testDictationAtTheCursorKeepsBothSides() {
        let ins = DictationInsert(text: "Fix bug", cursor: 4)
        let r = ins.apply("the login")
        XCTAssertEqual(r.text, "Fix the login bug")
        XCTAssertEqual(r.cursor, 13)
        let beforeComma = DictationInsert(text: "Hi, there", cursor: 2)
        XCTAssertEqual(beforeComma.apply("Devon").text, "Hi Devon, there", "no space before punctuation")
        let afterSpace = DictationInsert(text: "Say ", cursor: 4)
        XCTAssertEqual(afterSpace.apply("hello").text, "Say hello", "no doubled space")
    }

    func testEmptyTranscriptLeavesTheDraftAlone() {
        let ins = DictationInsert(text: "Keep me", cursor: 4)
        XCTAssertEqual(ins.apply("  ").text, "Keep me")
        XCTAssertEqual(ins.apply("").cursor, 4)
    }

    func testCursorIsUTF16LikeUITextView() {
        // "👍 " is three UTF-16 units; the cursor after it is 3, not 2.
        let ins = DictationInsert(text: "👍 ok", cursor: 3)
        let r = ins.apply("yes")
        XCTAssertEqual(r.text, "👍 yes ok")
        XCTAssertEqual(r.cursor, 6)
        let clamped = DictationInsert(text: "ab", cursor: 99)
        XCTAssertEqual(clamped.apply("c").text, "ab c")
    }

    // MARK: dictation's fallback and failure lines

    func testOnDeviceFailureBeforeAnyWordsRetriesOnTheServerOnce() {
        var budget = DictationWatchdog.Budget()
        XCTAssertTrue(DictationWatchdog.retryOnServer(onDevice: true, heardWords: false, userStopped: false, budget: budget))
        XCTAssertFalse(DictationWatchdog.retryOnServer(onDevice: true, heardWords: false, userStopped: true, budget: budget),
                       "after a tap on stop, no retry")
        XCTAssertFalse(DictationWatchdog.retryOnServer(onDevice: true, heardWords: true, userStopped: false, budget: budget),
                       "words already landed")
        XCTAssertFalse(DictationWatchdog.retryOnServer(onDevice: false, heardWords: false, userStopped: false, budget: budget),
                       "server already")
        XCTAssertTrue(budget.take(.useServer))
        XCTAssertFalse(budget.take(.useServer), "never a second retry")
        XCTAssertFalse(DictationWatchdog.retryOnServer(onDevice: true, heardWords: false, userStopped: false, budget: budget))
    }

    /// Build 71, "lights up, no words": every silent shape gets one remedy, then a visible reason.
    func testTheNoWordsWatchdog() {
        typealias W = DictationWatchdog
        var budget = W.Budget()
        // Quiet room, nobody has spoken: keep listening.
        XCTAssertEqual(W.verdict(buffers: 190, live: 190, loud: 3, onDevice: true, budget: budget), .wait)
        // No buffers at all, or nothing but digital zero: a fresh engine, once.
        XCTAssertEqual(W.verdict(buffers: 0, live: 0, loud: 0, onDevice: true, budget: budget), .restartAudio)
        XCTAssertEqual(W.verdict(buffers: 190, live: 0, loud: 0, onDevice: false, budget: budget), .restartAudio)
        // Speech heard, no words, on-device: the server, once.
        XCTAssertEqual(W.verdict(buffers: 190, live: 190, loud: W.loudEnough, onDevice: true, budget: budget), .useServer)
        _ = budget.take(.restartAudio)
        _ = budget.take(.useServer)
        guard case .give = W.verdict(buffers: 0, live: 0, loud: 0, onDevice: true, budget: budget) else {
            return XCTFail("a second dead engine must be reported, not restarted")
        }
        guard case .give = W.verdict(buffers: 190, live: 190, loud: 80, onDevice: true, budget: budget) else {
            return XCTFail("speech with no words after the server retry must be reported")
        }
        guard case .give = W.verdict(buffers: 190, live: 190, loud: 80, onDevice: false, budget: W.Budget()) else {
            return XCTFail("the server hearing speech and returning nothing has no further remedy")
        }
    }

    func testRerouteBudgetRunsOut() {
        var budget = DictationWatchdog.Budget()
        XCTAssertTrue(budget.take(.reroute))
        XCTAssertTrue(budget.take(.reroute))
        XCTAssertTrue(budget.take(.reroute))
        XCTAssertFalse(budget.take(.reroute))
    }

    func testFailureLinesNameTheReason() {
        XCTAssertEqual(DictationProblem.reason(domain: "kAFAssistantErrorDomain", code: 1110, description: "x"),
                       "no speech detected")
        let other = DictationProblem.reason(domain: "kAFAssistantErrorDomain", code: 1700, description: " Siri and Dictation are disabled ")
        XCTAssertEqual(other, "Siri and Dictation are disabled (kAFAssistantErrorDomain 1700)")
        XCTAssertEqual(DictationProblem.reason(domain: "D", code: 3, description: ""), "error (D 3)")
        XCTAssertEqual(DictationProblem.line("no speech detected"), "Dictation unavailable: no speech detected")
        XCTAssertEqual(DictationProblem.line(DictationProblem.denied), DictationProblem.denied)
    }

    // MARK: dictation into the model (the path from onText to the text box)

    private func openModel(_ text: String) -> ComposerModel {
        let defaults = UserDefaults(suiteName: "ComposerTests.\(UUID().uuidString)")!
        let m = ComposerModel(defaults: defaults)
        m.apply(ComposerPageState(open: true, key: "chat-1", enabled: true))
        m.userEdited(text, cursor: (text as NSString).length)
        return m
    }

    func testPartialsAndTheFinalResultLandInTheBox() {
        let m = openModel("Check the logs.")
        let run = m.beginDictationInsert()
        m.dictated("and the", run: run)
        XCTAssertEqual(m.text, "Check the logs. and the")
        m.dictated("And the deploy", run: run)
        XCTAssertEqual(m.text, "Check the logs. And the deploy")
        XCTAssertEqual(m.takePendingCursor(), ("Check the logs. And the deploy" as NSString).length)
        // A tap on stop does not abandon the run: the final result still lands.
        m.dictated("And the deploy.", run: run)
        XCTAssertEqual(m.text, "Check the logs. And the deploy.")
        m.dictationEnded(nil, run: run)
        m.dictated("late", run: run)
        XCTAssertEqual(m.text, "Check the logs. And the deploy.", "nothing after the run ended")
    }

    /// Build 71: the permission alerts on a first tap resign the app active,
    /// and that cleared the insert, so every transcript was dropped.
    func testResigningActiveDoesNotDropTheDictation() {
        let m = openModel("")
        let run = m.beginDictationInsert()
        NotificationCenter.default.post(name: UIApplication.willResignActiveNotification, object: nil)
        NotificationCenter.default.post(name: UIApplication.didBecomeActiveNotification, object: nil)
        m.dictated("hello there", run: run)
        XCTAssertEqual(m.text, "hello there")
    }

    func testTypingAbandonsTheDictation() {
        let m = openModel("Hi")
        let run = m.beginDictationInsert()
        m.dictated("there", run: run)
        XCTAssertEqual(m.text, "Hi there")
        m.userEdited("Hi there!", cursor: 9)
        m.dictated("there friend", run: run)
        XCTAssertEqual(m.text, "Hi there!", "a result after hands-on editing lands nowhere")
        // A newer run is unaffected by the older one's late results.
        let next = m.beginDictationInsert()
        m.dictated("stale", run: run)
        m.dictated("Bye", run: next)
        XCTAssertEqual(m.text, "Hi there! Bye")
    }

    /// A second attempt (fresh engine, or the server) starts its transcript
    /// from nothing: the words already placed stay, the new ones follow them.
    func testASecondAttemptAddsAfterTheWordsAlreadyPlaced() {
        let m = openModel("Note:")
        let run = m.beginDictationInsert()
        m.dictationListening(run: run)
        m.dictated("buy milk", run: run)
        XCTAssertEqual(m.text, "Note: buy milk")
        m.dictationListening(run: run)
        m.dictated("and eggs", run: run)
        XCTAssertEqual(m.text, "Note: buy milk and eggs")
        m.dictationListening(run: run - 1)
        m.dictated("and bread", run: run)
        XCTAssertEqual(m.text, "Note: buy milk and bread", "a stale run's start re-anchors nothing")
    }

    /// The bug: pause, keep talking, and the recogniser (same task, no final)
    /// reports only the new words. They must be appended, not replace the first.
    func testPauseThenMoreSpeechInTheSameTaskKeepsTheEarlierWords() {
        let m = openModel("")
        let run = m.beginDictationInsert()
        m.dictationListening(run: run)
        m.dictated("Fix the", start: 0.4, run: run)
        m.dictated("Fix the login bug", start: 0.4, run: run)
        XCTAssertEqual(m.text, "Fix the login bug")
        m.dictated("Then", start: 6.2, run: run)
        XCTAssertEqual(m.text, "Fix the login bug Then")
        m.dictated("Then deploy it", start: 6.2, run: run)
        XCTAssertEqual(m.text, "Fix the login bug Then deploy it")
        m.dictated("Another", run: run)
        XCTAssertEqual(m.text, "Fix the login bug Then deploy it Another", "no timestamps: the text signal still sees it")
    }

    func testARevisionOfTheTailIsNotARestart() {
        let m = openModel("")
        let run = m.beginDictationInsert()
        m.dictated("recognize speech", start: 0.3, run: run)
        m.dictated("wreck a nice beach", start: 0.3, run: run)
        XCTAssertEqual(m.text, "wreck a nice beach")
        m.dictated("Recognize speech today", run: run)
        XCTAssertEqual(m.text, "Recognize speech today")
    }

    func testTranscriptRestartDetection() {
        var t = DictationTranscript()
        XCTAssertFalse(t.restarted("", start: nil))
        XCTAssertFalse(t.restarted("hello there", start: 1), "nothing to restart from yet")
        XCTAssertEqual(t.feed("hello there", start: 1), "hello there")
        XCTAssertFalse(t.restarted("hello there friend", start: 1.1))
        XCTAssertEqual(t.feed("hello there friend", start: 1.1), "hello there friend")
        XCTAssertTrue(t.restarted("so", start: 5))
        XCTAssertEqual(t.feed("so", start: 5), "hello there friend so")
        XCTAssertFalse(t.restarted("so then", start: 5))
        XCTAssertEqual(t.feed("so then", start: 5), "hello there friend so then")
        t.reset()
        XCTAssertEqual(t.text, "")
        XCTAssertFalse(t.restarted("so", start: 9), "the first result of a fresh attempt is never a restart")
    }

    func testAFailureShowsOneLine() {
        let m = openModel("")
        let run = m.beginDictationInsert()
        m.dictationEnded("no speech detected", run: run)
        XCTAssertEqual(m.hint, "Dictation unavailable: no speech detected")
    }

    // MARK: the plist

    /// The mic button asks SFSpeechRecognizer for permission; without this key
    /// that is a crash, not a refusal. Read from the built app, as
    /// CollectorBurstPolicyTests does for its keys.
    func testTheSpeechPurposeStringShipped() {
        for key in ["NSSpeechRecognitionUsageDescription", "NSMicrophoneUsageDescription"] {
            let s = Bundle.main.object(forInfoDictionaryKey: key) as? String
            XCTAssertGreaterThan(s?.count ?? 0, 20, "\(key) is missing from the built app")
        }
        XCTAssertTrue((Bundle.main.object(forInfoDictionaryKey: "NSMicrophoneUsageDescription") as? String ?? "").contains("dictate"))
        // Positive control through the same read.
        XCTAssertNotNil(Bundle.main.object(forInfoDictionaryKey: "UIBackgroundModes"), "this read is not looking at the app's Info.plist")
    }
}
