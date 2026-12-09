import AVFoundation
import Speech
import UIKit

/*
 * The composer's mic button: Apple's Speech framework over the microphone.
 * States, failure modes and the on-device test script: docs/ios-dictation.md.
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
 * when audio stops reaching the request, or when a task that placed words
 * ends on its own (the ~1 minute server limit, a final result after a pause):
 * dictation then carries on until the person taps stop. DictationWatchdog
 * decides. Nothing here fails silently: every failure ends in
 * `ended(reason)`, which the bar shows for a few seconds
 * (DictationProblem.line), and every step is NSLogged with "[Dictation]".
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
        /// The whole transcript of the current attempt so far, when its first
        /// word began (0 on partial results), whether it is the task's final
        /// result, and whether it ends an utterance (a pause; the next result
        /// may start a new transcript inside the same task).
        var text: (String, TimeInterval?, Bool, Bool) -> Void
        /// Called exactly once per start(): nil when it simply stopped, else
        /// the reason it could not work or stopped by itself.
        var ended: (String?) -> Void
        /// A passing note while it keeps working (switched to the server).
        var note: (String) -> Void = { _ in }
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
        var peak: CGFloat = 0
        /// Buffers at the last watchdog tick, and ticks so far.
        var lastBuffers = 0
        var ticks = 0
        /// Results with words in them. Empty partials do NOT count: build 91
        /// set this on an empty result, which switched the watchdog off.
        var gotResult = false
        var results = 0
        var emptyResults = 0
        init(onDevice: Bool) { self.onDevice = onDevice }
    }

    /// Held for the whole dictation: a recogniser that is released mid-task
    /// leaves the task alive and silent (the "lights up, no words" shape).
    private var recognizer: SFSpeechRecognizer?
    private var attempt: Attempt?
    /// Bumped whenever an attempt starts or is torn down. Every callback (tap,
    /// recognition result, watchdog, stop grace) carries the generation it was
    /// made for and is dropped when it no longer matches, so at most ONE task
    /// ever delivers words: a cancelled task's late result lands nowhere.
    private var generation = 0
    private var handlers: Handlers?
    private var watch = DictationWatchdog.Budget()
    private var userStopped = false
    private var pending = false
    /// Some attempt of this dictation placed words.
    private var heardAny = false
    /// Why it stopped when nobody tapped stop (an interruption); shown at the end.
    private var stopNote: String?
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

    private static func log(_ s: String) { NSLog("%@", "[Dictation] \(s)") }

    /// Asks for both permissions if they have not been answered, then starts.
    /// (The permission alerts make the app resign active; ComposerModel's
    /// handler for that must not undo a start that is still pending.)
    /// The callbacks arrive on arbitrary queues; everything after them is on main.
    func start(_ handlers: Handlers) {
        dispatchPrecondition(condition: .onQueue(.main))
        guard !busy else { return }
        // A tap soon after stop, while the last task was still delivering its
        // final words: close that one first, or its late result would land
        // under the new start's handlers and its finish would end the new
        // start before it began (the second tap did nothing).
        drainPrevious()
        pending = true
        self.handlers = handlers
        Dictation.log("start: speech=\(SFSpeechRecognizer.authorizationStatus().rawValue) mic=\(AVAudioApplication.shared.recordPermission.rawValue)")
        SFSpeechRecognizer.requestAuthorization { status in
            guard status == .authorized else {
                Dictation.log("speech recognition permission: \(status.rawValue)")
                DispatchQueue.main.async {
                    self.refused(status == .restricted ? DictationProblem.restricted : DictationProblem.denied)
                }
                return
            }
            AVAudioApplication.requestRecordPermission { granted in
                DispatchQueue.main.async {
                    guard granted else {
                        Dictation.log("microphone permission refused")
                        return self.refused(DictationProblem.denied)
                    }
                    self.availability = .ready
                    self.begin()
                }
            }
        }
    }

    private func refused(_ reason: String) {
        availability = .denied
        guard pending else { return }
        pending = false
        end(reason)
    }

    private func drainPrevious() {
        guard attempt != nil || recognizer != nil else { return }
        Dictation.log("closing the previous dictation's task early (tapped again while it finished)")
        watchdog?.cancel()
        tearDownAttempt(cancelTask: true)
        recognizer = nil
        end(nil)
    }

    private func begin() {
        // A tap on stop while the alerts were up cancelled this start.
        guard pending, !recording else { return }
        pending = false
        guard let recognizer = SFSpeechRecognizer() ?? SFSpeechRecognizer(locale: Locale(identifier: "en-US")) else {
            return end("speech recognition does not support this language (\(Locale.current.identifier))")
        }
        Dictation.log("recogniser \(recognizer.locale.identifier): available=\(recognizer.isAvailable) onDevice=\(recognizer.supportsOnDeviceRecognition)")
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
            Dictation.log("audio session failed: \(error)")
            releaseAudioSession()
            return end("the audio session would not start (\(error.localizedDescription))")
        }
        guard session.isInputAvailable else {
            releaseAudioSession()
            return end("no microphone is available")
        }
        Dictation.log("session active: in=\(session.currentRoute.inputs.map { $0.portName }) out=\(session.currentRoute.outputs.map { $0.portName })")
        DictationAudio.micStarted()
        self.recognizer = recognizer
        watch = DictationWatchdog.Budget()
        userStopped = false
        heardAny = false
        stopNote = nil
        recording = true
        observe()
        startAttempt(onDevice: recognizer.supportsOnDeviceRecognition)
    }

    /// A fresh engine, read AFTER the session is active, a fresh request and task.
    private func startAttempt(onDevice: Bool) {
        guard recording, let recognizer, let handlers else { return }
        tearDownAttempt(cancelTask: true)
        generation += 1
        let gen = generation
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
                guard let self, let a, self.generation == gen, self.attempt === a else { return }
                a.buffers += 1
                if rms > 0 { a.live += 1 }
                if level >= DictationWatchdog.loudLevel { a.loud += 1 }
                a.peak = max(a.peak, level)
                self.level = level
            }
        }
        engine.prepare()
        do { try engine.start() } catch {
            input.removeTap(onBus: 0)
            Dictation.log("engine start failed: \(error)")
            return failAndStop("the microphone would not start (\(error.localizedDescription))")
        }
        a.engine = engine
        attempt = a
        handlers.began()
        Dictation.log("attempt started: \(onDevice ? "on-device" : "server"), \(Int(format.sampleRate)) Hz x\(format.channelCount)")
        a.task = recognizer.recognitionTask(with: request) { [weak self, weak a] result, error in
            DispatchQueue.main.async {
                guard let self, let a, self.generation == gen, self.attempt === a else {
                    if result?.isFinal == true || error != nil { Dictation.log("ignored a result from a closed task") }
                    return
                }
                self.handle(a, result: result, error: error)
            }
        }
        armWatchdog(for: a)
    }

    private func handle(_ a: Attempt, result: SFSpeechRecognitionResult?, error: Error?) {
        if let result {
            let words = result.bestTranscription.formattedString
            // iOS 17+: a non-final result with metadata closes an utterance at
            // a pause; the recogniser then reports only the words after it.
            let ended = !result.isFinal && result.speechRecognitionMetadata != nil
            if ended { Dictation.log("utterance ended at a pause (words=\(!words.isEmpty))") }
            a.results += 1
            if words.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                a.emptyResults += 1
                if ended { handlers?.text(words, nil, false, true) }
            } else {
                let start = result.bestTranscription.segments.first?.timestamp
                if !a.gotResult { Dictation.log("first words after \(a.buffers) buffers (start=\(start ?? -1))") }
                a.gotResult = true
                heardAny = true
                handlers?.text(words, start, result.isFinal, ended)
            }
            if result.isFinal {
                Dictation.log("final result (words=\(a.gotResult), start=\(result.bestTranscription.segments.first?.timestamp ?? -1), userStopped=\(userStopped))")
                return taskEnded(a, reason: "it stopped without recognising any words")
            }
        }
        guard let error else { return }
        let ns = error as NSError
        Dictation.log("task error \(ns.domain) \(ns.code): \(ns.localizedDescription) (onDevice=\(a.onDevice), gotResult=\(a.gotResult), results=\(a.results)/\(a.emptyResults) empty, buffers=\(a.buffers), userStopped=\(userStopped))")
        taskEnded(a, reason: DictationProblem.reason(domain: ns.domain, code: ns.code, description: ns.localizedDescription))
    }

    /// The task is over. After a tap on stop that is the end; otherwise keep
    /// dictating (a new task) if it placed words, else retry or say why.
    private func taskEnded(_ a: Attempt, reason: String) {
        switch DictationWatchdog.ending(userStopped: userStopped, heardWords: a.gotResult,
                                        onDevice: a.onDevice, budget: watch) {
        case .finish:
            finish()
        case .carryOn:
            _ = watch.take(.carryOn)
            Dictation.log("task ended on its own after words; carrying on with a new one")
            startAttempt(onDevice: a.onDevice)
        case .retryOnServer:
            _ = watch.take(.useServer)
            Dictation.log("on-device failed before any words; retrying with server recognition")
            handlers?.note("Trying Apple's speech service…")
            startAttempt(onDevice: false)
        case .fail:
            failAndStop(heardAny && reason == "no speech detected" ? DictationWatchdog.longPause : reason)
        }
    }

    // MARK: the watchdog

    /// Judges the attempt every `patience` seconds for as long as it lives.
    private func armWatchdog(for a: Attempt) {
        watchdog?.cancel()
        let gen = generation
        let item = DispatchWorkItem { [weak self, weak a] in
            guard let self, let a, self.generation == gen, self.attempt === a, self.recording else { return }
            self.tick(a)
        }
        watchdog = item
        DispatchQueue.main.asyncAfter(deadline: .now() + DictationWatchdog.patience, execute: item)
    }

    private func tick(_ a: Attempt) {
        a.ticks += 1
        let fresh = a.buffers - a.lastBuffers
        a.lastBuffers = a.buffers
        let running = a.engine?.isRunning ?? false
        let session = AVAudioSession.sharedInstance()
        let intact = session.category == DictationAudio.category
        // Audio that stopped arriving is checked first, words or not: build 91
        // only judged attempts with no words and never noticed a stall.
        if a.buffers > 0, DictationWatchdog.stalled(newBuffers: fresh, engineRunning: running, sessionIntact: intact) {
            Dictation.log("audio stalled: new=\(fresh) running=\(running) category=\(session.category.rawValue)")
            guard watch.take(.reroute) else { return failAndStop("the microphone stopped sending audio") }
            if !intact {
                do {
                    try session.setCategory(DictationAudio.category, mode: DictationAudio.mode, options: DictationAudio.options)
                    try session.setActive(true)
                } catch {
                    return failAndStop("another part of the app took the audio session (\(error.localizedDescription))")
                }
            }
            return startAttempt(onDevice: a.onDevice)
        }
        if a.gotResult { return armWatchdog(for: a) }
        let v = DictationWatchdog.verdict(buffers: a.buffers, live: a.live, loud: a.loud, onDevice: a.onDevice,
                                          budget: watch, ticks: a.ticks, heardBefore: heardAny)
        Dictation.log("no words after \(Int(Double(a.ticks) * DictationWatchdog.patience))s: buffers=\(a.buffers) live=\(a.live) loud=\(a.loud) peak=\(Int(a.peak * 100))% results=\(a.results)/\(a.emptyResults) empty onDevice=\(a.onDevice) -> \(v)")
        switch v {
        case .wait: armWatchdog(for: a)
        case .restartAudio: _ = watch.take(.restartAudio); startAttempt(onDevice: a.onDevice)
        case .useServer:
            _ = watch.take(.useServer)
            handlers?.note("Trying Apple's speech service…")
            startAttempt(onDevice: false)
        case .give(let reason): failAndStop(reason)
        }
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
                Dictation.log("engine configuration changed; restarting the audio")
                self.startAttempt(onDevice: a.onDevice)
            },
            nc.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] note in
                guard let self, self.recording,
                      (note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt) == AVAudioSession.InterruptionType.began.rawValue
                else { return }
                Dictation.log("audio session interrupted")
                self.stopNote = DictationProblem.interrupted
                self.stop()
            },
            nc.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification, object: nil, queue: .main) { [weak self] _ in
                guard let self, self.recording else { return }
                Dictation.log("media services were reset")
                self.failAndStop(DictationProblem.mediaReset)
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
            let gen = generation
            DispatchQueue.main.asyncAfter(deadline: .now() + 5) { [weak self, weak a] in
                guard let self, let a, self.generation == gen, self.attempt === a else { return }
                Dictation.log("no final result 5 s after stop; closing")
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
        end(problem ?? stopNote)
    }

    /// Tell the model, once.
    private func end(_ problem: String?) {
        if let problem { Dictation.log("ended: \(problem)") }
        stopNote = nil
        let h = handlers
        handlers = nil
        h?.ended(problem)
    }

    private func tearDownAttempt(cancelTask: Bool) {
        guard let a = attempt else { return }
        generation += 1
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
        // Deactivating a session that is playing stops that playback: leave it
        // active while Casa's own audiobook is playing (ducking ends when the
        // category goes back below).
        if !(BookAudio.instance?.isPlaying ?? false) {
            // No notifyOthersOnDeactivation: see DictationAudio.
            do { try session.setActive(false, options: DictationAudio.deactivation) } catch {
                Dictation.log("session deactivation: \(error.localizedDescription)")
            }
        }
        if let prev = previousCategory {
            do { try session.setCategory(prev.0, mode: prev.1, options: prev.2) } catch {
                Dictation.log("restoring the audio category: \(error.localizedDescription)")
            }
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
