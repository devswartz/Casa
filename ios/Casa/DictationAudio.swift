import AVFAudio
import Foundation

/*
 * How dictation borrows the shared audio session, and the one rule that keeps
 * it from starting anyone's playback. Pure apart from the clock, for tests.
 *
 * Build 91 bug: tapping the mic made music start. The session was handed back
 * with `.notifyOthersOnDeactivation`, which tells every other app whose audio
 * CASA had interrupted that it may resume. Since 2026-12-02 Casa's category is
 * `.playback` (not mixable), so any earlier activation of it, by the web view
 * playing something or by a paused audiobook, had already interrupted (paused)
 * Music or a podcast app. The dictation's deactivation then posted
 * "interruption ended, should resume" to that app, and it played.
 *
 * Dictation itself never interrupts anyone (`.duckOthers` makes it mixable), so
 * it has nothing to hand back: it deactivates with NO options. Ducking ends on
 * deactivation by itself; anything paused before the mic stays paused.
 *
 * A Bluetooth headset or car also opens a call-style (HFP) link for the mic and
 * some send a "play" remote command when that link opens or closes. Casa's own
 * audiobook ignores remote play while the mic is live and for a moment after.
 */
enum DictationAudio {
    static let category: AVAudioSession.Category = .playAndRecord
    static let mode: AVAudioSession.Mode = .default
    /// `.duckOthers` implies mixing: other audio is lowered, never interrupted.
    static let options: AVAudioSession.CategoryOptions = [.duckOthers, .defaultToSpeaker, .allowBluetooth]
    /// No `.notifyOthersOnDeactivation`: dictation must never resume anything.
    static let deactivation: AVAudioSession.SetActiveOptions = []

    /// Seconds after the mic stops during which a remote "play" is still
    /// taken to be the headset's reaction to the mic, not the person.
    static let remotePlayQuiet: TimeInterval = 2

    /// Whether a remote play command (lock screen, headset, car) may start
    /// Casa's audio now. `micStoppedAt` is nil when the mic has never been used.
    static func allowsRemotePlay(micLive: Bool, micStoppedAt: TimeInterval?, now: TimeInterval) -> Bool {
        if micLive { return false }
        guard let stopped = micStoppedAt else { return true }
        return now - stopped >= remotePlayQuiet || now < stopped
    }

    // Main queue only: set by Dictation, read by BookAudio's remote commands.
    private(set) static var micLive = false
    private(set) static var micStoppedAt: TimeInterval?

    static func micStarted() { micLive = true }
    static func micStopped(at now: TimeInterval = ProcessInfo.processInfo.systemUptime) {
        guard micLive else { return }
        micLive = false
        micStoppedAt = now
    }

    static var remotePlayAllowed: Bool {
        allowsRemotePlay(micLive: micLive, micStoppedAt: micStoppedAt, now: ProcessInfo.processInfo.systemUptime)
    }
}
