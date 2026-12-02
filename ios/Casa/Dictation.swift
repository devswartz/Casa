import AVFoundation
import Speech
import UIKit

/*
 * The composer's mic button: Apple's Speech framework over the microphone.
 *
 * On-device recognition when this phone supports it for the language, the
 * server otherwise. The audio session is set up for recording only while
 * dictating and handed back (with notifyOthersOnDeactivation) the moment it
 * stops, so music or a video elsewhere is ducked for no longer than the
 * dictation itself. The keyboard's own dictation key is untouched and works
 * either way.
 *
 * Results are the WHOLE transcript so far; ComposerModel places them with
 * DictationInsert. `onText` is called on the main queue.
 */
final class Dictation: ObservableObject {
    enum Availability { case unknown, ready, denied }

    @Published private(set) var recording = false
    /// 0...1, the input level, for the button's pulse.
    @Published private(set) var level: CGFloat = 0
    @Published private(set) var availability: Availability

    private let engine = AVAudioEngine()
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var task: SFSpeechRecognitionTask?
    private var onText: ((String) -> Void)?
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
    func start(onText: @escaping (String) -> Void, denied: @escaping () -> Void) {
        guard !recording else { return }
        SFSpeechRecognizer.requestAuthorization { status in
            guard status == .authorized else {
                DispatchQueue.main.async { self.availability = .denied; denied() }
                return
            }
            AVAudioApplication.requestRecordPermission { granted in
                DispatchQueue.main.async {
                    guard granted else { self.availability = .denied; denied(); return }
                    self.availability = .ready
                    self.begin(onText)
                }
            }
        }
    }

    private func begin(_ onText: @escaping (String) -> Void) {
        guard !recording else { return }
        guard let recognizer = SFSpeechRecognizer() ?? SFSpeechRecognizer(locale: Locale(identifier: "en-US")),
              recognizer.isAvailable else { return }
        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        request.addsPunctuation = true
        if recognizer.supportsOnDeviceRecognition { request.requiresOnDeviceRecognition = true }

        let session = AVAudioSession.sharedInstance()
        previousCategory = (session.category, session.mode, session.categoryOptions)
        do {
            try session.setCategory(.record, mode: .measurement, options: [.duckOthers])
            try session.setActive(true, options: .notifyOthersOnDeactivation)
        } catch {
            releaseAudioSession()
            return
        }
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else { releaseAudioSession(); return }
        input.removeTap(onBus: 0)
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self, weak request] buffer, _ in
            request?.append(buffer)
            let level = Dictation.level(of: buffer)
            DispatchQueue.main.async { self?.level = level }
        }
        engine.prepare()
        do { try engine.start() } catch {
            input.removeTap(onBus: 0)
            releaseAudioSession()
            return
        }
        self.request = request
        self.onText = onText
        recording = true
        task = recognizer.recognitionTask(with: request) { [weak self] result, error in
            DispatchQueue.main.async {
                guard let self, self.request === request else { return }
                if let result { self.onText?(result.bestTranscription.formattedString) }
                if error != nil || result?.isFinal == true { self.finish() }
            }
        }
    }

    /// Stop listening. The words already heard still arrive (the final result).
    func stop() {
        guard recording else { return }
        recording = false
        level = 0
        engine.stop()
        engine.inputNode.removeTap(onBus: 0)
        request?.endAudio()
        releaseAudioSession()
    }

    private func finish() {
        stop()
        task = nil
        request = nil
        onText = nil
    }

    private func releaseAudioSession() {
        let session = AVAudioSession.sharedInstance()
        try? session.setActive(false, options: .notifyOthersOnDeactivation)
        if let prev = previousCategory {
            try? session.setCategory(prev.0, mode: prev.1, options: prev.2)
        }
        previousCategory = nil
    }

    private static func level(of buffer: AVAudioPCMBuffer) -> CGFloat {
        guard let samples = buffer.floatChannelData?[0], buffer.frameLength > 0 else { return 0 }
        let n = Int(buffer.frameLength)
        var sum: Float = 0
        for i in 0..<n { sum += samples[i] * samples[i] }
        let rms = (sum / Float(n)).squareRoot()
        let db = 20 * log10(max(rms, 1e-6))
        return CGFloat(min(max((db + 50) / 50, 0), 1))
    }
}
