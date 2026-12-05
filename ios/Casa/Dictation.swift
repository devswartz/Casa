import AVFoundation
import Speech
import UIKit

/*
 * The composer's mic button: Apple's Speech framework over the microphone.
 *
 * On-device recognition when this phone supports it for the language, the
 * server otherwise. The audio session is set up for recording only while
 * dictating and deactivated the moment it stops, so music or a video
 * elsewhere is ducked for no longer than the dictation itself. It is
 * deactivated WITHOUT notifyOthersOnDeactivation: that would tell apps Casa
 * paused earlier to resume, which is how the mic once started music
 * (DictationAudio). The keyboard's own dictation key is untouched and works
 * either way.
 *
 * One dictation is one or more ATTEMPTS: a fresh AVAudioEngine, request and
 * recognition task each. A new attempt replaces the old one when on-device
 * recognition fails or stays mute (then the server is used), when the audio
 * route changes under the engine (WKWebView shares this app's audio session),
 * or when no audio reaches the request at all. DictationWatchdog decides.
 * Nothing here fails silently: every failure ends in `ended(reason)`, which
 * the bar shows for a few seconds (DictationProblem.line), and an NSLog.
 *
 * Results are the WHOLE transcript of the current attempt; `began` is called
 * at the start of each attempt so ComposerModel re-anchors its DictationInsert
 * after any words already placed. All callbacks run on the main queue.
 */
final class Dictation: ObservableObject {
    enum Availability { case unknown, ready, denied }

    @Published private(set) var recording = false
    /// 0...1, the input level, for the button's pulse.
    @Published private(set) var level: CGFloat = 0
    @Published private(set) var availability: Availability

    struct Handlers {
        /// An attempt is listening; words from now on start a new transcript.
        var began: () -> Void
        /// The whole transcript of the current attempt so far, and when its first word began.
        var text: (String, TimeInterval?) -> Void
        /// Called exactly once per start(): nil when it simply stopped, else
        /// the reason it could not work.
        var ended: (String?) -> Void
    }

    /// Recording, or waiting on the permission alerts to start recording.
    var busy: Bool { recording || pending }

    /// One engine + request + task. Counters are touched on the main queue only.
    private final class Attempt {
        let request = SFSpeechAudioBufferRecognitionRequest()
        let onDevice: Bool
        var engine: AVAudioEngine?
        var task: SFSpeechRecognitionTask?
        var buffers = 0
        var live = 0
        var loud = 0
        var gotResult = false
        init(onDevice: Bool) { self.onDevice = onDevice }
    }

    /// Held for the whole dictation: a recogniser that is released mid-task
    /// leaves the task alive and silent (the "lights up, no words" shape).
    private var recognizer: SFSpeechRecognizer?
    private var attempt: Attempt?
    private var handlers: Handlers?
    private var watch = DictationWatchdog.Budget()
    private var userStopped = false
    private var pending = false
    private var watchdog: DispatchWorkItem?
    private var observers: [NSObjectProtocol] = []
    private var previousCategory: (AVAudioSession.Category, AVAudioSession.Mode, AVAudioSession.CategoryOptions)?

    /// Nothing is read at construction: the app is also launched in the
    /// background for the collector, and that path should touch nothing here.
    init() { availability = .unknown }

    /// Re-read the two permissions (they can change in Settings at any time).
    func refresh() { availability = Dictation.currentAvailability() }

    static func currentAvailability() -> Availability {
        let speech = SFSpeechRecognizer.authorizationStatus()
        let mic = AVAudioApplication.shared.recordPermission
        if speech == .denied || speech == .restricted || mic == .denied { return .denied }
        if speech == .authorized && mic == .granted { return .ready }
        return .unknown
    }

    /// Asks for both permissions if they have not been answered, then starts.
    /// (The permission alerts make the app resign active; ComposerModel's
    /// handler for that must not undo a start that is still pending.)
    /// The callbacks arrive on arbitrary queues; everything after them is on main.
    func start(_ handlers: Handlers) {
        dispatchPrecondition(condition: .onQueue(.main))
        guard !busy else { return }
        pending = true
        self.handlers = handlers
        SFSpeechRecognizer.requestAuthorization { status in
            guard status == .authorized else {
                DispatchQueue.main.async { self.refused() }
                return
            }
            AVAudioApplication.requestRecordPermission { granted in
                DispatchQueue.main.async {
                    guard granted else { return self.refused() }
                    self.availability = .ready
                    self.begin()
                }
            }
        }
    }

    private func refused() {
        availability = .denied
        guard pending else { return }
        pending = false
        end(DictationProblem.denied)
    }

    private func begin() {
        // A tap on stop while the alerts were up cancelled this start.
        guard pending, !recording else { return }
        pending = false
        guard let recognizer = SFSpeechRecognizer() ?? SFSpeechRecognizer(locale: Locale(identifier: "en-US")) else {
            return end("speech recognition does not support this language")
        }
        guard recognizer.isAvailable else {
            return end("speech recognition is not available right now (offline, or Siri & Dictation is off)")
        }
        let session = AVAudioSession.sharedInstance()
        previousCategory = (session.category, session.mode, session.categoryOptions)
        do {
            // playAndRecord, not record: the web view shares this session, and
            // `.record` mutes its playback, which WebKit answers by taking the
            // session back — the engine then stops with no error.
            try session.setCategory(DictationAudio.category, mode: DictationAudio.mode,
                                    options: DictationAudio.options)
            try session.setActive(true)
        } catch {
            releaseAudioSession()
            return end("the audio session would not start (\(error.localizedDescription))")
        }
        DictationAudio.micStarted()
        self.recognizer = recognizer
        watch = DictationWatchdog.Budget()
        userStopped = false
        recording = true
        observe()
        startAttempt(onDevice: recognizer.supportsOnDeviceRecognition)
    }

    /// A fresh engine, read AFTER the session is active, a fresh request and task.
    private func startAttempt(onDevice: Bool) {
        guard recording, let recognizer, let handlers else { return }
        tearDownAttempt(cancelTask: true)
        let a = Attempt(onDevice: onDevice)
        a.request.shouldReportPartialResults = true
        a.request.addsPunctuation = true
        a.request.requiresOnDeviceRecognition = onDevice
        let engine = AVAudioEngine()
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            return failAndStop("the microphone reports no input (\(format.sampleRate) Hz); is another app using it?")
        }
        let request = a.request
        // The request is captured strongly: it must outlive every buffer.
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self, weak a] buffer, _ in
            request.append(buffer)
            let rms = Dictation.rms(of: buffer)
            let level = Dictation.level(rms: rms)
            DispatchQueue.main.async {
                guard let self, let a, self.attempt === a else { return }
                a.buffers += 1
                if rms > 0 { a.live += 1 }
                if level >= DictationWatchdog.loudLevel { a.loud += 1 }
                self.level = level
            }
        }
        engine.prepare()
        do { try engine.start() } catch {
            input.removeTap(onBus: 0)
            return failAndStop("the microphone would not start (\(error.localizedDescription))")
        }
        a.engine = engine
        attempt = a
        handlers.began()
        NSLog("%@", "[Dictation] attempt started: \(onDevice ? "on-device" : "server"), \(Int(format.sampleRate)) Hz x\(format.channelCount)")
        a.task = recognizer.recognitionTask(with: request) { [weak self, weak a] result, error in
            DispatchQueue.main.async {
                guard let self, let a, self.attempt === a else { return }
                self.handle(a, result: result, error: error)
            }
        }
        armWatchdog(for: a)
    }

    private func handle(_ a: Attempt, result: SFSpeechRecognitionResult?, error: Error?) {
        if let result {
            a.gotResult = true
            handlers?.text(result.bestTranscription.formattedString,
                           result.bestTranscription.segments.first?.timestamp)
            if result.isFinal { return finish() }
        }
        guard let error else { return }
        let ns = error as NSError
        NSLog("%@", "[Dictation] task error \(ns.domain) \(ns.code): \(ns.localizedDescription) (onDevice=\(a.onDevice), gotResult=\(a.gotResult), buffers=\(a.buffers), userStopped=\(userStopped))")
        if userStopped || a.gotResult { return finish() }
        if DictationWatchdog.retryOnServer(onDevice: a.onDevice, heardWords: a.gotResult,
                                           userStopped: userStopped, budget: watch), watch.take(.useServer) {
            NSLog("[Dictation] on-device failed before any words; retrying with server recognition")
            return startAttempt(onDevice: false)
        }
        failAndStop(DictationProblem.reason(domain: ns.domain, code: ns.code, description: ns.localizedDescription))
    }

    // MARK: the watchdog

    private func armWatchdog(for a: Attempt) {
        watchdog?.cancel()
        let item = DispatchWorkItem { [weak self, weak a] in
            guard let self, let a, self.attempt === a, self.recording, !a.gotResult else { return }
            let v = DictationWatchdog.verdict(buffers: a.buffers, live: a.live, loud: a.loud,
                                              onDevice: a.onDevice, budget: self.watch)
            NSLog("%@", "[Dictation] no words after \(DictationWatchdog.patience)s: buffers=\(a.buffers) live=\(a.live) loud=\(a.loud) onDevice=\(a.onDevice) -> \(v)")
            switch v {
            case .wait: self.armWatchdog(for: a)
            case .restartAudio: _ = self.watch.take(.restartAudio); self.startAttempt(onDevice: a.onDevice)
            case .useServer: _ = self.watch.take(.useServer); self.startAttempt(onDevice: false)
            case .give(let reason): self.failAndStop(reason)
            }
        }
        watchdog = item
        DispatchQueue.main.asyncAfter(deadline: .now() + DictationWatchdog.patience, execute: item)
    }

    /// The route changed (headphones, a call, the web view's own audio): the
    /// engine has stopped by itself. Start over on a fresh one; words already
    /// placed stay, because `began` re-anchors the insert after them.
    private func observe() {
        let nc = NotificationCenter.default
        observers = [
            nc.addObserver(forName: .AVAudioEngineConfigurationChange, object: nil, queue: .main) { [weak self] note in
                guard let self, self.recording, let a = self.attempt, note.object as? AVAudioEngine === a.engine else { return }
                guard self.watch.take(.reroute) else { return self.failAndStop("the audio route kept changing") }
                NSLog("[Dictation] engine configuration changed; restarting the audio")
                self.startAttempt(onDevice: a.onDevice)
            },
            nc.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] note in
                guard let self, self.recording,
                      (note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt) == AVAudioSession.InterruptionType.began.rawValue
                else { return }
                NSLog("[Dictation] audio session interrupted")
                self.stop()
            },
        ]
    }

    // MARK: stopping

    /// Stop listening. The words already heard still arrive (the final result).
    func stop() {
        if pending {
            pending = false
            return end(nil)
        }
        guard recording else { return }
        userStopped = true
        recording = false
        level = 0
        watchdog?.cancel()
        for o in observers { NotificationCenter.default.removeObserver(o) }
        observers = []
        if let a = attempt {
            a.engine?.stop()
            a.engine?.inputNode.removeTap(onBus: 0)
            a.engine = nil
            a.request.endAudio()
            // A task that never answers is not left running for ever.
            DispatchQueue.main.asyncAfter(deadline: .now() + 5) { [weak self, weak a] in
                guard let self, let a, self.attempt === a else { return }
                self.finish()
            }
        }
        releaseAudioSession()
    }

    /// The dictation is over (final result, error, or the 5 s grace after stop).
    private func finish(_ problem: String? = nil) {
        stop()
        watchdog?.cancel()
        tearDownAttempt(cancelTask: problem != nil)
        recognizer = nil
        end(problem)
    }

    /// Tell the model, once.
    private func end(_ problem: String?) {
        if let problem { NSLog("[Dictation] unavailable: %@", problem) }
        let h = handlers
        handlers = nil
        h?.ended(problem)
    }

    private func tearDownAttempt(cancelTask: Bool) {
        guard let a = attempt else { return }
        a.engine?.stop()
        a.engine?.inputNode.removeTap(onBus: 0)
        a.engine = nil
        a.request.endAudio()
        if cancelTask { a.task?.cancel() }
        a.task = nil
        attempt = nil
    }

    private func failAndStop(_ reason: String) {
        userStopped = true
        finish(reason)
    }

    private func releaseAudioSession() {
        DictationAudio.micStopped()
        let session = AVAudioSession.sharedInstance()
        // No notifyOthersOnDeactivation: see DictationAudio.
        try? session.setActive(false, options: DictationAudio.deactivation)
        if let prev = previousCategory {
            try? session.setCategory(prev.0, mode: prev.1, options: prev.2)
        }
        previousCategory = nil
    }

    private static func rms(of buffer: AVAudioPCMBuffer) -> Float {
        guard let samples = buffer.floatChannelData?[0], buffer.frameLength > 0 else { return 0 }
        let n = Int(buffer.frameLength)
        var sum: Float = 0
        for i in 0..<n { sum += samples[i] * samples[i] }
        return (sum / Float(n)).squareRoot()
    }

    private static func level(rms: Float) -> CGFloat {
        let db = 20 * log10(max(rms, 1e-6))
        return CGFloat(min(max((db + 50) / 50, 0), 1))
    }
}
