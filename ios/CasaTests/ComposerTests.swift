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
