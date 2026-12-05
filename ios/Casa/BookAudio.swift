import AVFoundation
import MediaPlayer
import UIKit

/*
 * AUDIOBOOKS, PLAYED NATIVELY (2026-12-02).
 *
 * The web player (web/assets/books-player.js) plays a book through two <audio>
 * elements in the page. In this shell that stopped when the phone locked. The
 * `audio` background mode plus a `.playback` session (Info.plist, AppDelegate)
 * is what keeps a WebKit <audio> going, but three things a book needs stay out
 * of reach of a page that iOS may suspend at any moment:
 *   - most books are one mp3 PER CHAPTER, so every chapter ends in a hand-over
 *     to a new file, and in the background the page must be awake, at that
 *     instant, to start it;
 *   - the sleep timer is a page timer, which is throttled or frozen while the
 *     page is hidden;
 *   - lock-screen play after a long pause has to reach a page that has been
 *     suspended in the meantime.
 * So when the page sees `window.webkit.messageHandlers.casaAudio` it hands the
 * whole book to this AVQueuePlayer and becomes the remote control and the
 * progress reporter. Browsers do not have the handler and keep the web player.
 *
 * WHAT STAYS IN THE PAGE: the casa session, the ABS play session, and the
 * progress sync (POST /api/v1/books/playback/sync every ~15 s, on pause, after
 * a seek, close on stop). The shell never reads `casa_sid` (see the collector's
 * note in WebShellView); it only reports positions, and the page posts them.
 * While the app is in the background the page is woken at most every 15 s by
 * an event from here, which is what lets it post a sync at all.
 *
 * Messages, page -> shell (casaAudio.postMessage):
 *   { op: "load", load: Number, at: bookSec, play: Bool, rate, duration,
 *     title, author, artwork: absUrl|null,
 *     tracks: [{ url: absUrl, offset, duration }], chapters: [{ start, end, title }] }
 *   { op: "play" } { op: "pause" } { op: "seek", at } { op: "rate", rate }
 *   { op: "sleep", seconds? , at? }   neither = off; `at` = pause at that book second
 *   { op: "stop" }
 * Events, shell -> page: window.casaAudioEvent({ kind, load, at, playing,
 *   stalled, listened, rate, reason? }) where kind is
 *   state | seeked (a lock-screen skip/scrub) | ended | error | sleep.
 * `load` echoes the page's number so a late event from a previous book is
 * dropped; `listened` is wall-clock seconds actually playing since that load.
 *
 * Track and artwork URLs must be https on the page's own host: they are the
 * signed same-origin paths from POST /api/v1/books/items/:id/play, which need
 * no cookie. Anything else is refused, so the bridge cannot be pointed at an
 * arbitrary stream.
 */
final class BookAudio: NSObject {
    /// Created on the first casaAudio message, never at launch: a background
    /// launch (the collector) must not build a player.
    private(set) static var instance: BookAudio?
    static var shared: BookAudio {
        if let s = instance { return s }
        let s = BookAudio()
        instance = s
        return s
    }

    /// Hands one JSON event to the page. Set by the web view's coordinator.
    var emit: ((String) -> Void)?

    private struct Track { let url: URL; let offset: Double; let duration: Double }
    private struct Chapter { let start: Double; let end: Double; let title: String }

    private let player = AVQueuePlayer()
    private var tracks: [Track] = []
    private var chapters: [Chapter] = []
    private var duration: Double = 0
    private var loadId: Double = 0

    /// The items in the queue, in order; `queued[0]` is track `base`.
    private var queued: [AVPlayerItem] = []
    private var base = 0

    private var rate: Float = 1
    /// What the person asked for. AVPlayer's own status says whether sound is
    /// coming out; this says whether it should be.
    private var wantPlay = false
    /// Playing, or meant to be: dictation leaves the session active meanwhile.
    var isPlaying: Bool { wantPlay }
    private var ended = false
    /// Seconds into `pendingItem` to seek to once it is ready to play.
    private var pendingWithin: Double?
    private var pendingItem: AVPlayerItem?
    /// The item an error was last reported for, so one failure is one event.
    private weak var failedItem: AVPlayerItem?
    /// Book seconds of a seek in flight, so the position does not flick back.
    private var seekingTo: Double?
    private var seekSerial = 0
    private var lastPosition: Double = 0

    private var listened: Double = 0
    private var lastTick: CFTimeInterval = 0
    private var lastEmit: CFTimeInterval = 0
    private var resumeAfterInterruption = false

    private var sleepTimer: Timer?
    private var sleepAt: Double?

    private var title = ""
    private var artist = ""
    private var artwork: MPMediaItemArtwork?
    private var artTask: URLSessionDataTask?
    private var shownChapter = -2

    private var timeObserver: Any?
    private var observations: [NSKeyValueObservation] = []
    private var itemObservation: NSKeyValueObservation?
    private var tokens: [NSObjectProtocol] = []
    private var commandsReady = false

    private override init() {
        super.init()
        player.actionAtItemEnd = .advance
        player.automaticallyWaitsToMinimizeStalling = true
        timeObserver = player.addPeriodicTimeObserver(
            forInterval: CMTime(seconds: 0.5, preferredTimescale: 600), queue: .main
        ) { [weak self] _ in
            self?.tick()
        }
        observations.append(player.observe(\.timeControlStatus, options: [.new]) { [weak self] _, _ in
            DispatchQueue.main.async { self?.statusChanged() }
        })
        observations.append(player.observe(\.currentItem, options: [.new]) { [weak self] _, _ in
            DispatchQueue.main.async { self?.currentItemChanged() }
        })
        let nc = NotificationCenter.default
        tokens.append(nc.addObserver(forName: AVPlayerItem.didPlayToEndTimeNotification, object: nil, queue: .main) { [weak self] note in
            self?.itemEnded(note.object as? AVPlayerItem)
        })
        tokens.append(nc.addObserver(forName: AVPlayerItem.failedToPlayToEndTimeNotification, object: nil, queue: .main) { [weak self] note in
            guard let self, let item = note.object as? AVPlayerItem, self.queued.contains(where: { $0 === item }) else { return }
            let err = note.userInfo?[AVPlayerItemFailedToPlayToEndTimeErrorKey] as? Error
            self.fail(err ?? item.error)
        })
        tokens.append(nc.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] note in
            self?.interrupted(note)
        })
        tokens.append(nc.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main) { [weak self] note in
            self?.routeChanged(note)
        })
        // Coming back to the foreground: tell the page at once rather than at
        // the next 1 s tick, so its clock is right when it is first seen.
        tokens.append(nc.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            guard let self, !self.tracks.isEmpty else { return }
            self.emitState("state")
        })
    }

    // ------------------------------------------------------------- messages --

    func handle(_ body: [String: Any], pageHost: String?) {
        guard let op = body["op"] as? String else { return }
        switch op {
        case "load": load(body, pageHost: pageHost)
        case "play": play()
        case "pause": pause()
        case "seek": if let at = Self.num(body["at"]) { seek(to: at, kind: "state") }
        case "rate": if let r = Self.num(body["rate"]) { setRate(r) }
        case "sleep": setSleep(seconds: Self.num(body["seconds"]), at: Self.num(body["at"]))
        case "stop": stop()
        default: break
        }
    }

    /// A new document replaced the page (a reload after a deploy, a
    /// navigation). Its book player is gone, so nothing would ever pause this
    /// one or save its position: stop rather than play on with no controls.
    func pageReplaced() {
        if !tracks.isEmpty { stop() }
    }

    private func load(_ body: [String: Any], pageHost: String?) {
        let raw = body["tracks"] as? [[String: Any]] ?? []
        var list: [Track] = []
        for t in raw {
            guard let s = t["url"] as? String, let url = Self.allowed(s, host: pageHost),
                  let offset = Self.num(t["offset"]) else { break }
            list.append(Track(url: url, offset: max(0, offset), duration: max(0, Self.num(t["duration"]) ?? 0)))
        }
        clearQueue()
        loadId = Self.num(body["load"]) ?? 0
        guard !list.isEmpty, list.count == raw.count else {
            tracks = []
            wantPlay = false
            MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
            emitState("error", reason: "the app refused the audio addresses it was given")
            return
        }
        tracks = list
        chapters = (body["chapters"] as? [[String: Any]] ?? []).compactMap { (c: [String: Any]) -> Chapter? in
            guard let start = Self.num(c["start"]), let end = Self.num(c["end"]) else { return nil }
            return Chapter(start: start, end: end, title: c["title"] as? String ?? "")
        }
        let last = list[list.count - 1]
        duration = Self.num(body["duration"]).flatMap { $0 > 0 ? $0 : nil } ?? (last.offset + last.duration)
        title = body["title"] as? String ?? ""
        artist = body["author"] as? String ?? ""
        rate = Self.clampRate(Self.num(body["rate"]) ?? 1)
        listened = 0
        lastTick = 0
        ended = false
        shownChapter = -2
        sleepTimer?.invalidate()
        sleepTimer = nil
        sleepAt = nil
        artwork = nil
        fetchArtwork(body["artwork"] as? String, host: pageHost)
        setUpCommands()
        wantPlay = (body["play"] as? Bool) ?? false
        if wantPlay { activateSession() }
        start(at: Self.num(body["at"]) ?? 0)
        updateNowPlaying()
        emitState("state")
    }

    // ------------------------------------------------------------- playback --

    /// Fill the queue from the track holding `at`, and start there.
    private func start(at rawAt: Double) {
        guard !tracks.isEmpty else { return }
        let at = clampPosition(rawAt)
        let i = trackIndex(at)
        clearQueue()
        base = i
        for j in i..<tracks.count {
            let item = AVPlayerItem(url: tracks[j].url)
            item.audioTimePitchAlgorithm = .timeDomain    // speech at 1.5x without chipmunks
            queued.append(item)
            player.insert(item, after: nil)
        }
        let within = max(0, at - tracks[i].offset)
        lastPosition = at
        if within > 0.05 {
            pendingWithin = within
            pendingItem = queued.first
            seekSerial += 1
            seekingTo = at
        }
        watchCurrentItem()
        resumeIfWanted()
    }

    private func clearQueue() {
        itemObservation = nil
        pendingWithin = nil
        pendingItem = nil
        seekingTo = nil
        player.pause()
        player.removeAllItems()
        queued = []
        base = 0
    }

    private func watchCurrentItem() {
        itemObservation = nil
        guard let item = player.currentItem else { return }
        itemObservation = item.observe(\.status, options: [.initial, .new]) { [weak self] item, _ in
            DispatchQueue.main.async { self?.itemStatus(item) }
        }
    }

    private func itemStatus(_ item: AVPlayerItem) {
        guard item === player.currentItem else { return }
        switch item.status {
        case .readyToPlay:
            guard let within = pendingWithin else { return resumeIfWanted() }
            pendingWithin = nil
            guard item === pendingItem else {
                // The queue moved past the item the offset belonged to.
                pendingItem = nil
                seekingTo = nil
                return resumeIfWanted()
            }
            pendingItem = nil
            let serial = seekSerial
            item.seek(to: CMTime(seconds: within, preferredTimescale: 600),
                      toleranceBefore: .zero, toleranceAfter: .zero) { [weak self] _ in
                DispatchQueue.main.async { self?.seekFinished(serial) }
            }
        case .failed:
            fail(item.error)
        default:
            break
        }
    }

    private func seekFinished(_ serial: Int) {
        guard serial == seekSerial else { return }    // a newer seek owns the state
        seekingTo = nil
        lastPosition = position
        resumeIfWanted()
        updateNowPlaying()
    }

    private func resumeIfWanted() {
        guard wantPlay, !ended, pendingWithin == nil, seekingTo == nil, player.currentItem != nil else { return }
        activateSession()
        player.defaultRate = rate
        player.play()
    }

    func play() {
        guard !tracks.isEmpty else { return }
        wantPlay = true
        // After the end, after a failure, or with nothing queued: rebuild.
        if ended || player.currentItem == nil || player.currentItem?.status == .failed {
            // After the end, play starts the book again (as the page does).
            let from = ended ? 0 : lastPosition
            ended = false
            start(at: from)
        } else {
            resumeIfWanted()
        }
        updateNowPlaying()
        emitState("state")
    }

    func pause() {
        guard !tracks.isEmpty else { return }
        wantPlay = false
        resumeAfterInterruption = false
        player.pause()
        lastPosition = position
        updateNowPlaying()
        emitState("state")
    }

    private func seek(to rawAt: Double, kind: String) {
        guard !tracks.isEmpty else { return }
        let at = clampPosition(rawAt)
        ended = false
        let i = trackIndex(at)
        if let cur = currentIndex, cur == i, let item = player.currentItem, item.status == .readyToPlay {
            seekSerial += 1
            let serial = seekSerial
            seekingTo = at
            pendingWithin = nil
            pendingItem = nil
            item.seek(to: CMTime(seconds: max(0, at - tracks[i].offset), preferredTimescale: 600),
                      toleranceBefore: .zero, toleranceAfter: .zero) { [weak self] _ in
                DispatchQueue.main.async { self?.seekFinished(serial) }
            }
        } else {
            start(at: at)
        }
        lastPosition = at
        updateNowPlaying()
        emitState(kind)
    }

    private func setRate(_ r: Double) {
        rate = Self.clampRate(r)
        player.defaultRate = rate
        if player.rate != 0 { player.rate = rate }
        updateNowPlaying()
    }

    private func setSleep(seconds: Double?, at: Double?) {
        sleepTimer?.invalidate()
        sleepTimer = nil
        sleepAt = nil
        if let seconds, seconds > 0 {
            // A main-runloop timer keeps running in the background while the
            // audio does; a page timer would not.
            sleepTimer = Timer.scheduledTimer(withTimeInterval: seconds, repeats: false) { [weak self] _ in
                guard let self else { return }
                self.sleepTimer = nil
                self.pause()
                self.emitState("sleep")
            }
        } else if let at {
            sleepAt = at
        }
    }

    func stop() {
        wantPlay = false
        ended = false
        resumeAfterInterruption = false
        sleepTimer?.invalidate()
        sleepTimer = nil
        sleepAt = nil
        artTask?.cancel()
        artTask = nil
        clearQueue()
        tracks = []
        chapters = []
        loadId = 0
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
        // Hand the audio back to whatever was playing before (a podcast app).
        // Fails harmlessly if the web view is playing something itself.
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    private func fail(_ error: Error?) {
        // Item status .failed and failedToPlayToEndTime can both report one failure.
        if let item = player.currentItem {
            if item === failedItem { return }
            failedItem = item
        }
        // Where it was meant to be, read before the seek state is dropped: a
        // failed item's own clock says 0.
        lastPosition = position
        wantPlay = false
        pendingWithin = nil
        pendingItem = nil
        seekingTo = lastPosition
        player.pause()
        updateNowPlaying()
        emitState("error", reason: error?.localizedDescription ?? "the audio file would not load")
    }

    // --------------------------------------------------------- AVPlayer news --

    private func tick() {
        guard !tracks.isEmpty else { return }
        let now = CACurrentMediaTime()
        if player.timeControlStatus == .playing {
            if lastTick > 0 { listened += min(2, now - lastTick) }    // real time, never a seek
            lastTick = now
        } else {
            lastTick = 0
        }
        let pos = position
        if seekingTo == nil { lastPosition = pos }
        if let s = sleepAt, wantPlay, pos >= s - 0.25 {
            sleepAt = nil
            pause()
            emitState("sleep")
            return
        }
        if chapterIndex(pos) != shownChapter { updateNowPlaying() }
        // Once a second for the page's clock while it is on screen; every 15 s
        // in the background, which is what wakes the page to sync.
        let every: CFTimeInterval = UIApplication.shared.applicationState == .active ? 1 : 15
        if now - lastEmit >= every { emitState("state") }
    }

    private func statusChanged() {
        guard !tracks.isEmpty else { return }
        lastTick = player.timeControlStatus == .playing ? CACurrentMediaTime() : 0
        updateNowPlaying()
        emitState("state")
    }

    private func currentItemChanged() {
        guard !tracks.isEmpty else { return }
        watchCurrentItem()
        updateNowPlaying()
    }

    private func itemEnded(_ item: AVPlayerItem?) {
        guard let item, let last = queued.last, item === last else { return }
        ended = true
        wantPlay = false
        lastPosition = duration
        updateNowPlaying()
        emitState("ended")
    }

    private func interrupted(_ note: Notification) {
        guard !tracks.isEmpty,
              let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
        switch type {
        case .began:
            // A call, an alarm, Siri. The system has already paused us.
            resumeAfterInterruption = wantPlay
            wantPlay = false
            lastPosition = position
            updateNowPlaying()
            emitState("state")
        case .ended:
            let opts = (note.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt).map {
                AVAudioSession.InterruptionOptions(rawValue: $0)
            } ?? []
            if resumeAfterInterruption && opts.contains(.shouldResume) { play() }
            resumeAfterInterruption = false
        @unknown default:
            break
        }
    }

    private func routeChanged(_ note: Notification) {
        guard !tracks.isEmpty,
              let raw = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
              AVAudioSession.RouteChangeReason(rawValue: raw) == .oldDeviceUnavailable,
              wantPlay else { return }
        // Headphones out: AVPlayer has paused itself; make that the intent too,
        // so the next tick does not read as playing.
        pause()
    }

    // ----------------------------------------------------------- lock screen --

    private func setUpCommands() {
        guard !commandsReady else { return }
        commandsReady = true
        let c = MPRemoteCommandCenter.shared()
        // A headset or car can send "play" when dictation opens or closes its
        // mic link; that is not the person asking (DictationAudio).
        c.playCommand.addTarget { [weak self] _ in
            guard let self, !self.tracks.isEmpty else { return .noActionableNowPlayingItem }
            guard DictationAudio.remotePlayAllowed else { return .commandFailed }
            self.play()
            return .success
        }
        c.pauseCommand.addTarget { [weak self] _ in
            guard let self, !self.tracks.isEmpty else { return .noActionableNowPlayingItem }
            self.pause()
            return .success
        }
        c.togglePlayPauseCommand.addTarget { [weak self] _ in
            guard let self, !self.tracks.isEmpty else { return .noActionableNowPlayingItem }
            if self.wantPlay { self.pause() } else {
                guard DictationAudio.remotePlayAllowed else { return .commandFailed }
                self.play()
            }
            return .success
        }
        c.skipBackwardCommand.preferredIntervals = [15]
        c.skipBackwardCommand.addTarget { [weak self] event in
            guard let self, !self.tracks.isEmpty else { return .noActionableNowPlayingItem }
            let by = (event as? MPSkipIntervalCommandEvent)?.interval ?? 15
            self.seek(to: self.position - by, kind: "seeked")
            return .success
        }
        c.skipForwardCommand.preferredIntervals = [30]
        c.skipForwardCommand.addTarget { [weak self] event in
            guard let self, !self.tracks.isEmpty else { return .noActionableNowPlayingItem }
            let by = (event as? MPSkipIntervalCommandEvent)?.interval ?? 30
            self.seek(to: self.position + by, kind: "seeked")
            return .success
        }
        c.nextTrackCommand.addTarget { [weak self] _ in
            guard let self, !self.tracks.isEmpty else { return .noActionableNowPlayingItem }
            let i = self.chapterIndex(self.position)
            guard i >= 0, i + 1 < self.chapters.count else { return .commandFailed }
            self.seek(to: self.chapters[i + 1].start, kind: "seeked")
            return .success
        }
        c.previousTrackCommand.addTarget { [weak self] _ in
            guard let self, !self.tracks.isEmpty else { return .noActionableNowPlayingItem }
            let t = self.position
            let i = self.chapterIndex(t)
            guard i >= 0 else { return .commandFailed }
            // Same rule as the page's ⏮: the start of this chapter, unless
            // already within 3 s of it.
            let target = (t - self.chapters[i].start > 3 || i == 0) ? self.chapters[i].start : self.chapters[i - 1].start
            self.seek(to: target, kind: "seeked")
            return .success
        }
        c.changePlaybackPositionCommand.addTarget { [weak self] event in
            guard let self, !self.tracks.isEmpty else { return .noActionableNowPlayingItem }
            guard let e = event as? MPChangePlaybackPositionCommandEvent else { return .commandFailed }
            self.seek(to: e.positionTime, kind: "seeked")
            return .success
        }
        // Press-and-hold scrubbing would fight the skip buttons; the scrubber
        // bar does that job.
        c.seekForwardCommand.isEnabled = false
        c.seekBackwardCommand.isEnabled = false
    }

    private func updateNowPlaying() {
        guard !tracks.isEmpty else { return }
        let pos = position
        shownChapter = chapterIndex(pos)
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: title,
            MPMediaItemPropertyArtist: artist,
            MPMediaItemPropertyPlaybackDuration: duration,
            MPNowPlayingInfoPropertyElapsedPlaybackTime: pos,
            MPNowPlayingInfoPropertyPlaybackRate: (wantPlay && !ended) ? Double(rate) : 0.0,
            MPNowPlayingInfoPropertyDefaultPlaybackRate: Double(rate),
            MPNowPlayingInfoPropertyMediaType: MPNowPlayingInfoMediaType.audio.rawValue,
        ]
        if shownChapter >= 0 {
            info[MPMediaItemPropertyAlbumTitle] = chapters[shownChapter].title
            info[MPNowPlayingInfoPropertyChapterNumber] = shownChapter
            info[MPNowPlayingInfoPropertyChapterCount] = chapters.count
        }
        if let artwork { info[MPMediaItemPropertyArtwork] = artwork }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
    }

    private func fetchArtwork(_ s: String?, host: String?) {
        artTask?.cancel()
        artTask = nil
        guard let s, let url = Self.allowed(s, host: host) else { return }
        let want = loadId
        artTask = URLSession.shared.dataTask(with: url) { [weak self] data, _, _ in
            guard let data, let image = UIImage(data: data) else { return }
            DispatchQueue.main.async {
                guard let self, self.loadId == want, !self.tracks.isEmpty else { return }
                self.artwork = MPMediaItemArtwork(boundsSize: image.size) { _ in image }
                self.updateNowPlaying()
            }
        }
        artTask?.resume()
    }

    private func activateSession() {
        let session = AVAudioSession.sharedInstance()
        do {
            // Dictation holds .playAndRecord while the mic is live and puts the
            // old category back afterwards; leave it alone meanwhile.
            if session.category != .playAndRecord,
               session.category != .playback || session.mode != .spokenAudio {
                try session.setCategory(.playback, mode: .spokenAudio, options: [])
            }
            try session.setActive(true)
        } catch {
            NSLog("%@", "casa audio: the audio session would not start: \(error.localizedDescription)")
        }
    }

    // ---------------------------------------------------------------- state --

    private var currentIndex: Int? {
        guard let item = player.currentItem,
              let k = queued.firstIndex(where: { $0 === item }) else { return nil }
        return base + k
    }

    /// Book seconds.
    private var position: Double {
        if ended { return duration }
        if let s = seekingTo { return s }
        guard let i = currentIndex, i < tracks.count else { return lastPosition }
        let t = player.currentItem?.currentTime().seconds ?? 0
        return clampPosition(tracks[i].offset + (t.isFinite ? max(0, t) : 0))
    }

    private func clampPosition(_ t: Double) -> Double {
        guard t.isFinite else { return 0 }
        return max(0, min(duration > 0 ? duration - 0.25 : t, t))
    }

    private func trackIndex(_ t: Double) -> Int {
        var i = tracks.count - 1
        while i > 0 && t < tracks[i].offset - 0.001 { i -= 1 }
        return max(0, i)
    }

    private func chapterIndex(_ t: Double) -> Int {
        guard !chapters.isEmpty else { return -1 }
        var i = chapters.count - 1
        while i > 0 && t < chapters[i].start - 0.001 { i -= 1 }
        return i
    }

    private func emitState(_ kind: String, reason: String? = nil) {
        lastEmit = CACurrentMediaTime()
        var o: [String: Any] = [
            "kind": kind,
            "load": Self.finite(loadId),
            "at": Self.finite((position * 10).rounded() / 10),
            "playing": wantPlay && !ended,
            "stalled": wantPlay && player.timeControlStatus == .waitingToPlayAtSpecifiedRate,
            "listened": Self.finite(listened),
            "rate": Self.finite(Double(rate)),
        ]
        if let reason { o["reason"] = reason }
        // NaN would raise an Objective-C exception inside JSONSerialization,
        // which `try?` cannot catch; `finite` above and this check prevent it.
        guard JSONSerialization.isValidJSONObject(o),
              let data = try? JSONSerialization.data(withJSONObject: o),
              let json = String(data: data, encoding: .utf8) else { return }
        emit?(json)
    }

    // -------------------------------------------------------------- helpers --

    private static func num(_ v: Any?) -> Double? {
        guard let n = v as? NSNumber else { return nil }
        let d = n.doubleValue
        return d.isFinite ? d : nil
    }

    private static func finite(_ d: Double) -> Double { d.isFinite ? d : 0 }

    private static func clampRate(_ r: Double) -> Float { Float(min(3, max(0.5, r))) }

    /// https on the page's own host only.
    private static func allowed(_ s: String, host: String?) -> URL? {
        guard let url = URL(string: s), url.scheme == "https",
              let h = url.host, let host, h == host else { return nil }
        return url
    }
}
