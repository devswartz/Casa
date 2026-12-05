import AVFAudio
import XCTest
@testable import Casa

/*
 * Build 91: tapping the mic started music. Dictation must borrow the audio
 * session without interrupting anyone and hand it back without telling apps
 * Casa paused earlier to resume (DictationAudio.swift).
 */
final class DictationAudioTests: XCTestCase {

    func testDeactivationNeverAsksOthersToResume() {
        XCTAssertFalse(DictationAudio.deactivation.contains(.notifyOthersOnDeactivation))
    }

    func testDictationDucksRatherThanInterrupts() {
        XCTAssertTrue(DictationAudio.options.contains(.duckOthers))
        // .playAndRecord, not .record: the web view shares the session.
        XCTAssertEqual(DictationAudio.category, .playAndRecord)
    }

    func testRemotePlayIsIgnoredWhileTheMicIsLive() {
        XCTAssertFalse(DictationAudio.allowsRemotePlay(micLive: true, micStoppedAt: nil, now: 100))
        XCTAssertFalse(DictationAudio.allowsRemotePlay(micLive: true, micStoppedAt: 50, now: 100))
    }

    func testRemotePlayIsIgnoredJustAfterTheMicStops() {
        let quiet = DictationAudio.remotePlayQuiet
        XCTAssertFalse(DictationAudio.allowsRemotePlay(micLive: false, micStoppedAt: 100, now: 100))
        XCTAssertFalse(DictationAudio.allowsRemotePlay(micLive: false, micStoppedAt: 100, now: 100 + quiet - 0.1))
        XCTAssertTrue(DictationAudio.allowsRemotePlay(micLive: false, micStoppedAt: 100, now: 100 + quiet))
    }

    func testRemotePlayIsAllowedWhenTheMicWasNeverUsed() {
        XCTAssertTrue(DictationAudio.allowsRemotePlay(micLive: false, micStoppedAt: nil, now: 0))
    }

    func testMicStateRoundTrip() {
        DictationAudio.micStarted()
        XCTAssertTrue(DictationAudio.micLive)
        XCTAssertFalse(DictationAudio.remotePlayAllowed)
        DictationAudio.micStopped(at: 10)
        XCTAssertFalse(DictationAudio.micLive)
        XCTAssertEqual(DictationAudio.micStoppedAt, 10)
        // A second stop (stop() then finish()) does not move the clock.
        DictationAudio.micStopped(at: 99)
        XCTAssertEqual(DictationAudio.micStoppedAt, 10)
    }
}
