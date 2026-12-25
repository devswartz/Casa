import AVFoundation
import Combine
import Network
import UIKit

/*
 * DOWNLOADS TO THE PHONE: the transfers (docs/manager/offline-downloads.md).
 * The rules and the records are DownloadCore; the screen is DownloadsView;
 * playback is DownloadPlayer.
 *
 *   page → app  (casaDownloads)            app → page  (window.casaDownloadsEvent)
 *   hello {person} | signedOut | open      DownloadIndex.pageState, plus `note` for
 *   list | add {items}                     something the person must be told
 *
 * One title at a time. For each, casa is asked for a fresh address with the
 * record's ticket (POST …/download/start), and iOS then fetches the HLS stream
 * straight from Jellyfin in a background session: it goes on with the app in
 * the background or ended by iOS, but not after a force-quit.
 *
 * Everything here runs on the main thread; the sessions deliver there too.
 */
@MainActor
final class DownloadManager: NSObject, ObservableObject {
    static let shared = DownloadManager()

    /// Two background sessions, because cellular use is a session's property, not a task's.
    private enum Lane: String, CaseIterable {
        case any = "com.devswartz.casa.downloads.any"
        case wifi = "com.devswartz.casa.downloads.wifi"
    }
    nonisolated static func owns(session identifier: String) -> Bool { Lane(rawValue: identifier) != nil }

    @Published private(set) var index = DownloadIndex()
    /// Something wrong with the store itself, shown at the top of the screen.
    @Published private(set) var problem: String?
    @Published private(set) var free: Int64?

    /// Sends one JSON object to the page (WebShellView).
    var emit: ((String) -> Void)?

    private let store = DownloadStore(folder: URL.applicationSupportDirectory.appendingPathComponent("Downloads", isDirectory: true))
    private let api = URLSession(configuration: .ephemeral)
    private let net = NWPathMonitor()
    private var path: NWPath?
    private var sessions: [Lane: AVAssetDownloadURLSession] = [:]
    private var tasks: [String: AVAssetDownloadTask] = [:]
    private var completions: [String: () -> Void] = [:]
    private var started = false
    private var starting: String?
    private var syncing = false
    private var checking: Set<String> = []
    private var ticker: Timer?
    private var retry: Timer?

    private var onCellular: Bool { path.map { $0.usesInterfaceType(.cellular) || $0.isExpensive } ?? false }
    private var connected: Bool { path?.status == .satisfied }

    // MARK: - life

    /// At every launch, before iOS delivers a finished transfer. Creates the
    /// sessions only for someone who has downloads. Until the list has been read
    /// nothing is saved and no session is made; the next call tries again.
    func start() {
        guard !started else { return }
        do { (index, problem) = try store.load() } catch {
            problem = "The list of downloads could not be read: \(error.localizedDescription)"
            return
        }
        started = true
        net.pathUpdateHandler = { [weak self] p in
            MainActor.assumeIsolated {
                self?.path = p
                self?.tell()
                self?.advance()
            }
        }
        net.start(queue: .main)
        if index.records.contains(where: \.pending) { reattach() }
        refresh()
    }

    /// iOS woke the app for one of our sessions.
    func handleEvents(session identifier: String, completion: @escaping () -> Void) {
        completions[identifier] = completion
        start()
        // Without the list a finished file would look like nobody's and be deleted.
        if started, let lane = Lane(rawValue: identifier) { _ = session(lane) }
    }

    /// The app came to the front: what iOS may have changed meanwhile, then anything waiting.
    func foreground() {
        start()
        guard started else { return }
        refresh()
        // Woken before the list could be read: its sessions are still to be made.
        for id in completions.keys { if let lane = Lane(rawValue: id) { _ = session(lane) } }
        sync()
        advance()
    }

    private func measure() {
        let values = try? URL.homeDirectory.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey])
        free = values?.volumeAvailableCapacityForImportantUsage
    }

    private func refresh() {
        measure()
        index.missing { FileManager.default.fileExists(atPath: Self.file($0).path) }
        save()
    }

    private func save(note: String? = nil) {
        guard started else { return }       // never over a list that was not read
        do { try store.save(index) } catch {
            problem = "The list of downloads could not be saved: \(error.localizedDescription)"
        }
        tell(note: note)
    }

    private func tell(note: String? = nil) {
        let state = index.pageState(free: free, cellular: onCellular, note: note)
        guard let emit, let data = try? JSONSerialization.data(withJSONObject: state),
              let json = String(data: data, encoding: .utf8) else { return }
        emit(json)
    }

    // MARK: - the page

    func handle(_ body: [String: Any]) {
        start()
        guard started else { return tell(note: problem) }
        switch body["type"] as? String {
        case "hello":
            guard let person = body["person"] as? String, !person.isEmpty else { return }
            index.person = person
            save()
            sync()
            advance()
        case "signedOut":
            // Hidden, not deleted: they are back when this person signs in again.
            index.person = nil
            save()
        case "open":
            DownloadsRoute.shared.showing = true
        case "list":
            refresh()
        case "add":
            let raw = body["items"] as? [Any] ?? []
            let records = raw.compactMap { DownloadRecord.parse($0, now: Date()) }
            guard records.count == raw.count else {
                return tell(note: "Casa sent a download this app does not understand. Update the app.")
            }
            askThen(bytes: records.reduce(0) { $0 + $1.estimatedBytes }) { wifiOnly in
                self.add(records, wifiOnly: wifiOnly)
            }
        default:
            break
        }
    }

    private func add(_ records: [DownloadRecord], wifiOnly: Bool) {
        refresh()
        guard let free else { return tell(note: "This phone did not say how much space is free, so nothing was downloaded.") }
        var records = records
        for i in records.indices { records[i].wifiOnly = wifiOnly }
        switch index.add(records, free: free) {
        case .refused(let why):
            tell(note: why)
        case .added(let ids):
            save(note: ids.count == 1 ? "Added to Downloads." : "\(ids.count) added to Downloads.")
            for id in ids { fetchPoster(id) }
            advance()
        }
    }

    /// Before anything large goes over cellular: its size, and the choice to wait.
    private func askThen(bytes: Int64, _ go: @escaping (_ wifiOnly: Bool) -> Void) {
        guard DownloadRules.asksFirst(bytes: bytes, onCellular: onCellular, settings: index.settings) else { return go(false) }
        let alert = UIAlertController(
            title: "Download over cellular?",
            message: "You are not on Wi-Fi. This uses about \(DownloadRules.size(bytes)) of mobile data.",
            preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "Download Now", style: .default) { _ in go(false) })
        alert.addAction(UIAlertAction(title: "Wait for Wi-Fi", style: .default) { _ in go(true) })
        alert.addAction(UIAlertAction(title: "Cancel", style: .cancel))
        guard let top = Self.topController() else { return tell(note: "Casa could not ask about cellular, so nothing was downloaded.") }
        top.present(alert, animated: true)
    }

    static func topController() -> UIViewController? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        var top = (scenes.first { $0.activationState == .foregroundActive } ?? scenes.first)?.keyWindow?.rootViewController
        while let next = top?.presentedViewController, !next.isBeingDismissed { top = next }
        return top
    }

    // MARK: - what the person does on the Downloads screen

    func setSettings(_ change: (inout DownloadSettings) -> Void) {
        change(&index.settings)
        save()
        advance()
    }

    func pause(_ id: String) {
        guard let task = tasks[id] else { return }
        task.suspend()
        index.update(id) { $0.state = .paused }
        save()
    }

    func resume(_ id: String) {
        guard let r = index.record(id) else { return }
        if r.state == .paused, let task = tasks[id] {
            task.resume()
            index.update(id) { $0.state = .downloading }
            save()
            return tick()
        }
        guard r.state == .failed || r.state == .removed || r.state == .waiting else { return }
        askThen(bytes: r.estimatedBytes) { wifiOnly in
            self.index.update(id) { $0.state = .waiting; $0.reason = nil; $0.progress = 0; $0.wifiOnly = wifiOnly }
            self.save()
            self.advance()
        }
    }

    func delete(_ ids: [String]) {
        for id in ids {
            guard let r = index.record(id) else { continue }
            index.records.removeAll { $0.id == id }      // first: a late callback then finds nothing to change
            tasks.removeValue(forKey: id)?.cancel()
            if let p = r.path { removeFile(p) }
            try? FileManager.default.removeItem(at: store.poster(id))
            end(r)
        }
        refresh()
        advance()
    }

    func poster(_ id: String) -> UIImage? { UIImage(contentsOfFile: store.poster(id).path) }

    func watched(_ id: String, position: Double) {
        index.watched(id, position: position, at: Date())
        save()
    }

    /// The player closed. `toTheEnd`: this viewing got there; an earlier one does not count.
    func stoppedWatching(_ id: String, toTheEnd: Bool) {
        sync()
        if index.settings.deleteWatched, toTheEnd { delete([id]) }
    }

    // MARK: - files

    static func file(_ relative: String) -> URL { URL.homeDirectory.appendingPathComponent(relative) }

    private func removeFile(_ relative: String) {
        let url = Self.file(relative)
        guard FileManager.default.fileExists(atPath: url.path) else { return }
        do { try FileManager.default.removeItem(at: url) } catch {
            problem = "A downloaded file could not be deleted: \(error.localizedDescription)"
        }
    }

    private static func bytes(at url: URL) -> Int64 {
        let keys: Set<URLResourceKey> = [.totalFileAllocatedSizeKey]
        let files = FileManager.default.enumerator(at: url, includingPropertiesForKeys: Array(keys))
        var sum: Int64 = 0
        while let f = files?.nextObject() as? URL {
            sum += Int64((try? f.resourceValues(forKeys: keys))?.totalFileAllocatedSize ?? 0)
        }
        return sum
    }

    private func fetchPoster(_ id: String) {
        guard let s = index.record(id)?.poster, let url = URL(string: s), url.host == URL(string: casaOrigin)?.host else { return }
        let to = store.poster(id)
        api.dataTask(with: url) { data, response, _ in
            guard let data, (response as? HTTPURLResponse)?.statusCode == 200, UIImage(data: data) != nil else { return }
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    guard self.index.record(id) != nil, (try? data.write(to: to, options: .atomic)) != nil else { return }
                    // Fetched. The changed record is also what redraws its row.
                    self.index.update(id) { $0.poster = nil }
                    self.save()
                }
            }
        }.resume()
    }

    // MARK: - casa

    struct Refusal: Error {
        var status: Int?
        var reason: String
        /// Asking again with the same ticket cannot help.
        var settled: Bool { status.map { [400, 403, 404, 422].contains($0) } ?? false }
    }

    private func post(_ name: String, _ body: [String: Any]) async -> Result<[String: Any], Refusal> {
        guard let url = URL(string: casaOrigin + "/api/v1/s/movies/download/" + name) else {
            return .failure(Refusal(reason: "Casa's address is not valid."))
        }
        var req = URLRequest(url: url, timeoutInterval: 45)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        do {
            req.httpBody = try JSONSerialization.data(withJSONObject: body)
            let (data, response) = try await api.data(for: req)
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
            if status == 200, let json { return .success(json) }
            return .failure(Refusal(status: status, reason: json?["reason"] as? String ?? "Casa answered with an error (HTTP \(status))."))
        } catch {
            return .failure(Refusal(reason: "Casa could not be reached: \(error.localizedDescription)"))
        }
    }

    /// Names this phone to casa, so it can replace its own unfinished transfer. Random, used for nothing else.
    private static var phone: String {
        let key = "casa.downloads.phone"
        if let id = UserDefaults.standard.string(forKey: key) { return id }
        let id = UUID().uuidString
        UserDefaults.standard.set(id, forKey: key)
        return id
    }

    /// Lets the server stop converting. Best effort: it also gives up by itself.
    private func end(_ r: DownloadRecord) {
        guard let id = r.downloadId else { return }
        Task { _ = await post("end", ["ticket": r.ticket, "download_id": id]) }
    }

    /// Tells casa what was watched on the phone. What it does not answer stays queued.
    private func sync() {
        guard !syncing, let body = index.progressBody() else { return }
        syncing = true
        Task {
            let answer = await post("progress", body)
            syncing = false
            guard case .success(let json) = answer, let results = json["results"] as? [[String: Any]] else { return }
            let before = index.events.count
            index.synced(results)
            save()
            if index.events.count < before { sync() }        // more than a hundred, or newer ones since
        }
    }

    // MARK: - the queue

    /// Not before iOS has said what network this is; that calls here too.
    private func advance() {
        guard started, path != nil, starting == nil, let r = index.next(onCellular: onCellular) else { return }
        let wait = index.needsWifi(r)
        if !connected || (wait && onCellular) {
            return hold(r.id, connected ? "Waiting for Wi-Fi. Open Casa on Wi-Fi to start it." : "Waiting for a connection.")
        }
        measure()
        if let free, let why = DownloadRules.noRoom(need: r.estimatedBytes, free: free) { return fail(r.id, why) }

        starting = r.id
        let time = BackgroundTime("casa-download-start")
        Task {
            await begin(r, lane: wait ? .wifi : .any)
            starting = nil
            // Nothing to do if it is running or waits for a retry; goes on if it failed or was deleted.
            if index.next(onCellular: onCellular)?.id != r.id { advance() }
            time.end()
        }
    }

    private func begin(_ r: DownloadRecord, lane: Lane) async {
        let json: [String: Any]
        switch await post("start", ["ticket": r.ticket, "phone": Self.phone]) {
        case .failure(let no) where no.settled: return fail(r.id, no.reason)
        case .failure(let no): return hold(r.id, no.reason, retry: true)
        case .success(let ok): json = ok
        }
        guard let handle = json["download_id"] as? String, let url = (json["url"] as? String).flatMap(URL.init(string:)) else {
            return fail(r.id, "Casa's answer had no address to download from.")
        }
        var current = r
        current.downloadId = handle
        guard index.record(r.id) != nil else { return end(current) }     // deleted while casa was answering
        index.update(r.id) { $0.downloadId = handle }

        do {
            let asset = AVURLAsset(url: url)
            let (selection, missing) = try await Self.tracks(asset, subtitle: r.subtitle)
            guard index.record(r.id)?.state == .waiting else { return end(current) }
            let config = AVAssetDownloadConfiguration(asset: asset, title: r.name)
            config.primaryContentConfiguration.mediaSelections = [selection]
            let task = session(lane).makeAssetDownloadTask(downloadConfiguration: config)
            task.taskDescription = r.id
            tasks[r.id] = task
            index.update(r.id) {
                $0.state = .downloading; $0.progress = 0; $0.reason = nil
                $0.note = missing ? "The subtitles you chose were not in the download." : nil
            }
            save()
            task.resume()
            tick()
        } catch {
            end(current)
            hold(r.id, "Jellyfin's stream could not be opened: \(error.localizedDescription)", retry: true)
        }
    }

    /// The tracks to fetch: the stream's own audio, and the chosen subtitle or none.
    private static func tracks(_ asset: AVURLAsset, subtitle: DownloadSubtitle?) async throws -> (AVMediaSelection, missing: Bool) {
        let preferred = try await asset.load(.preferredMediaSelection)
        guard let selection = preferred.mutableCopy() as? AVMutableMediaSelection,
              let group = try await asset.loadMediaSelectionGroup(for: .legible) else { return (preferred, subtitle != nil) }
        let option = subtitle.flatMap { choose($0, in: group) }
        selection.select(option, in: group)
        return (selection, subtitle != nil && option == nil)
    }

    static func choose(_ want: DownloadSubtitle, in group: AVMediaSelectionGroup) -> AVMediaSelectionOption? {
        DownloadRules.subtitleIndex(want, names: group.options.map(\.displayName), languages: group.options.map(\.extendedLanguageTag))
            .map { group.options[$0] }
    }

    /// Not now, and why. With `retry`, asked again in a minute while the app runs.
    private func hold(_ id: String, _ why: String, retry again: Bool = false) {
        if index.record(id)?.reason != why {
            index.update(id) { $0.state = .waiting; $0.reason = why }
            save()
        }
        guard again else { return }
        retry?.invalidate()
        retry = Timer.scheduledTimer(withTimeInterval: 60, repeats: false) { _ in
            MainActor.assumeIsolated { DownloadManager.shared.advance() }
        }
    }

    private func fail(_ id: String, _ why: String) {
        index.update(id) { $0.state = .failed; $0.reason = why; $0.progress = 0 }
        save()
        if starting == nil { advance() }
    }

    // MARK: - the sessions

    private func session(_ lane: Lane) -> AVAssetDownloadURLSession {
        if let s = sessions[lane] { return s }
        let config = URLSessionConfiguration.background(withIdentifier: lane.rawValue)
        config.allowsCellularAccess = lane == .any
        config.sessionSendsLaunchEvents = true
        config.isDiscretionary = false
        let s = AVAssetDownloadURLSession(configuration: config, assetDownloadDelegate: self, delegateQueue: .main)
        sessions[lane] = s
        return s
    }

    /// Finds the transfers that went on without the app. The ones iOS no longer
    /// has are called stopped only after its last callbacks had time to arrive.
    private func reattach() {
        Task {
            for lane in Lane.allCases {
                for case let task as AVAssetDownloadTask in await session(lane).allTasks {
                    guard let id = task.taskDescription, index.record(id) != nil else { task.cancel(); continue }
                    tasks[id] = task
                }
            }
            tick()
            try? await Task.sleep(for: .seconds(3))
            // Arrived, but the app ended before it was checked.
            for r in index.records where (r.state == .downloading || r.state == .paused) && r.path != nil && tasks[r.id] == nil { finish(r.id, error: nil) }
            let known = Set(tasks.keys).union(checking)
            for r in index.records where (r.state == .downloading || r.state == .paused) && !known.contains(r.id) { end(r) }
            index.reconcile(running: known)
            save()
            advance()
        }
    }

    /// Progress once a second while something runs and somebody may be looking.
    private func tick() {
        guard ticker == nil else { return }
        ticker = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { _ in
            MainActor.assumeIsolated { DownloadManager.shared.progressed() }
        }
    }

    private func progressed() {
        guard index.records.contains(where: { $0.state == .downloading }) else {
            ticker?.invalidate(); ticker = nil
            return
        }
        for (id, task) in tasks { note(id, progress: task.progress.fractionCompleted) }
    }

    private func note(_ id: String, progress p: Double) {
        guard let r = index.record(id), r.state == .downloading, p.isFinite, p > r.progress + 0.001 else { return }
        index.update(id) { $0.progress = min(1, p) }
        tell()
    }

    /// The record a callback is about. None when the title was deleted while iOS
    /// was finishing, even if it has been added again since.
    private func record(of task: URLSessionTask) -> DownloadRecord? {
        guard let r = task.taskDescription.flatMap(index.record), r.state == .downloading || r.state == .paused else { return nil }
        if let current = tasks[r.id], current !== task { return nil }
        return r
    }

    fileprivate func arrived(_ task: URLSessionTask, at location: URL) {
        let relative = DownloadRules.relative(location.relativePath, home: URL.homeDirectory.path)
        guard let id = record(of: task)?.id else { return removeFile(relative) }
        index.update(id) { $0.path = relative }
        save()
    }

    fileprivate func completed(_ task: URLSessionTask, error: Error?) {
        guard let id = record(of: task)?.id else { return }
        tasks[id] = nil
        finish(id, error: error)
    }

    private func finish(_ id: String, error: Error?) {
        guard let r = index.record(id), checking.insert(id).inserted else { return }
        end(r)
        let time = BackgroundTime("casa-download-finish")
        Task {
            var why = error.map(Self.words)
            if why == nil {
                if let p = r.path { why = await Self.check(Self.file(p), runtime: r.runtime) } else { why = "iOS reported no file for it." }
            }
            checking.remove(id)
            if let why {
                if let p = r.path { removeFile(p) }
                index.update(id) { $0.path = nil; $0.state = .failed; $0.reason = why; $0.progress = 0 }
            } else if let p = r.path {
                keep(Self.file(p))
                let size = Self.bytes(at: Self.file(p))
                index.update(id) { $0.state = .ready; $0.reason = nil; $0.progress = 1; $0.bytes = size; $0.downloadId = nil }
            }
            refresh()
            advance()
            time.end()
        }
    }

    private static func words(_ error: Error) -> String {
        let e = error as NSError
        if e.domain == NSURLErrorDomain, e.code == NSURLErrorCancelled {
            return "It stopped because Casa was closed from the app switcher or iOS ended it."
        }
        return "The download failed: \(e.localizedDescription)"
    }

    /// Nil when the file really plays offline and is as long as the title.
    private static func check(_ url: URL, runtime: Double) async -> String? {
        let asset = AVURLAsset(url: url)
        guard asset.assetCache?.isPlayableOffline == true else { return "The downloaded file cannot be played offline." }
        do {
            let seconds = try await asset.load(.duration).seconds
            return DownloadRules.complete(seconds: seconds, runtime: runtime) ? nil
                : "Only \(Int(seconds / 60)) of \(Int(runtime / 60)) minutes arrived."
        } catch { return "The downloaded file could not be opened: \(error.localizedDescription)" }
    }

    /// Asks iOS to remove other apps' downloads before this one.
    private func keep(_ url: URL) {
        let policy = AVMutableAssetDownloadStorageManagementPolicy()
        policy.priority = .important
        policy.expirationDate = .distantFuture
        AVAssetDownloadStorageManager.shared().setStorageManagementPolicy(policy, for: url)
    }

    fileprivate func eventsDone(_ identifier: String?) {
        guard let identifier else { return }
        completions.removeValue(forKey: identifier)?()
    }
}

/// Delivered on the main queue (see `session(_:)`), which is what `assumeIsolated` checks.
extension DownloadManager: AVAssetDownloadDelegate {
    nonisolated func urlSession(_ session: URLSession, assetDownloadTask: AVAssetDownloadTask, didFinishDownloadingTo location: URL) {
        MainActor.assumeIsolated { arrived(assetDownloadTask, at: location) }
    }

    /// iOS 18 and later say where it goes at the start; the call above is deprecated in iOS 27. Either is enough.
    @available(iOS 18.0, *)
    nonisolated func urlSession(_ session: URLSession, assetDownloadTask: AVAssetDownloadTask, willDownloadTo location: URL) {
        MainActor.assumeIsolated { arrived(assetDownloadTask, at: location) }
    }

    nonisolated func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        MainActor.assumeIsolated { completed(task, error: error) }
    }

    nonisolated func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
        let identifier = session.configuration.identifier
        MainActor.assumeIsolated { eventsDone(identifier) }
    }
}

/// Time to finish something after the app leaves the screen. iOS kills an app
/// that has not given it back when it runs out, so that ends it too.
@MainActor
private final class BackgroundTime {
    private var id = UIBackgroundTaskIdentifier.invalid

    init(_ name: String) {
        id = UIApplication.shared.beginBackgroundTask(withName: name) { self.end() }
    }

    func end() {
        guard id != .invalid else { return }
        UIApplication.shared.endBackgroundTask(id)
        id = .invalid
    }
}

/// What is on screen: the Downloads sheet, and the reason casa itself did not load.
@MainActor
final class DownloadsRoute: ObservableObject {
    static let shared = DownloadsRoute()
    @Published var showing = false
    @Published var offline: String?
    /// Loads the page again (WebShellView).
    var reload: (() -> Void)?
}
