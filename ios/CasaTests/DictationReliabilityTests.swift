import XCTest
@testable import Casa

/*
 * Build 91: "tapping dictate does nothing except the icon changes colour. No
 * words appear, no error." Every way an attempt can sit silent must end in a
 * remedy or a visible reason, and a task that ends on its own after words
 * must carry on rather than stop quietly (docs/ios-dictation.md).
 */
final class DictationReliabilityTests: XCTestCase {
    typealias W = DictationWatchdog

    /// The build 91 hole: live, quiet-ish audio and no words waited for ever.
    func testQuietWithNoWordsDoesNotWaitForever() {
        var budget = W.Budget()
        XCTAssertEqual(W.verdict(buffers: 190, live: 190, loud: 3, onDevice: true, budget: budget, ticks: 1), .wait)
        XCTAssertEqual(W.verdict(buffers: 380, live: 380, loud: 3, onDevice: true, budget: budget, ticks: W.quietTicks),
                       .useServer, "on-device and quiet for too long: try the server")
        _ = budget.take(.useServer)
        guard case .give(let reason) = W.verdict(buffers: 380, live: 380, loud: 3, onDevice: false,
                                                 budget: budget, ticks: W.quietTicks) else {
            return XCTFail("the server hearing nothing for too long must be reported")
        }
        XCTAssertTrue(DictationProblem.line(reason).hasPrefix("Dictation unavailable: it heard no speech"))
    }

    func testAPauseAfterWordsWaitsLongerThenSaysSo() {
        let budget = W.Budget()
        XCTAssertEqual(W.verdict(buffers: 400, live: 400, loud: 0, onDevice: true, budget: budget,
                                 ticks: W.quietTicks, heardBefore: true), .wait,
                       "a person thinking mid-dictation is not cut off at the first-words limit")
        XCTAssertEqual(W.verdict(buffers: 1500, live: 1500, loud: 0, onDevice: true, budget: budget,
                                 ticks: W.quietTicksAfterWords, heardBefore: true), .give(W.longPause))
        XCTAssertEqual(DictationProblem.line(W.longPause), W.longPause)
    }

    func testQuietSpeechCountsAsSpeech() {
        // About -35 dBFS (level 0.3) is ordinary speech at arm's length; build 91 needed -32.
        XCTAssertLessThanOrEqual(W.loudLevel, 0.3)
    }

    func testAStalledEngineIsNoticedWordsOrNot() {
        XCTAssertFalse(W.stalled(newBuffers: 180, engineRunning: true, sessionIntact: true))
        XCTAssertTrue(W.stalled(newBuffers: 0, engineRunning: true, sessionIntact: true), "buffers stopped arriving")
        XCTAssertTrue(W.stalled(newBuffers: 180, engineRunning: false, sessionIntact: true), "engine stopped")
        XCTAssertTrue(W.stalled(newBuffers: 180, engineRunning: true, sessionIntact: false), "category taken")
    }

    /// The ~1 minute server limit, or a final result after a pause: keep going.
    func testATaskThatEndsOnItsOwnAfterWordsCarriesOn() {
        var budget = W.Budget()
        XCTAssertEqual(W.ending(userStopped: false, heardWords: true, onDevice: false, budget: budget), .carryOn)
        XCTAssertEqual(W.ending(userStopped: true, heardWords: true, onDevice: false, budget: budget), .finish)
        XCTAssertEqual(W.ending(userStopped: true, heardWords: false, onDevice: true, budget: budget), .finish)
        XCTAssertEqual(W.ending(userStopped: false, heardWords: false, onDevice: true, budget: budget), .retryOnServer)
        XCTAssertEqual(W.ending(userStopped: false, heardWords: false, onDevice: false, budget: budget), .fail)
        for _ in 0..<100 { XCTAssertTrue(budget.take(.carryOn)) }
        XCTAssertEqual(W.ending(userStopped: false, heardWords: true, onDevice: false, budget: budget), .finish,
                       "the backstop ends it rather than looping")
    }

    func testWholeSentenceReasonsAreShownAsIs() {
        for line in [DictationProblem.denied, DictationProblem.restricted,
                     DictationProblem.interrupted, DictationProblem.mediaReset] {
            XCTAssertEqual(DictationProblem.line(line), line)
        }
        XCTAssertEqual(DictationProblem.line("no speech detected"), "Dictation unavailable: no speech detected")
    }

    /// A carried-on attempt starts its transcript from nothing: `began`
    /// re-anchors, so the earlier words stay and the new ones follow.
    func testCarryingOnKeepsTheWordsAlreadyPlaced() {
        let defaults = UserDefaults(suiteName: "DictationReliabilityTests.\(UUID().uuidString)")!
        let m = ComposerModel(defaults: defaults)
        m.apply(ComposerPageState(open: true, key: "chat-1", enabled: true))
        let run = m.beginDictationInsert()
        m.dictationListening(run: run)
        m.dictated("First part of the message.", run: run)
        m.dictationListening(run: run)   // the next task, after the 1 minute limit
        m.dictated("Second part", run: run)
        XCTAssertEqual(m.text, "First part of the message. Second part")
    }
}
