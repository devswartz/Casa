import Foundation

/*
 * DOWNLOADS TO THE PHONE: the rules and the records, without AVFoundation, so
 * ios/LinuxTests/downloads.sh can test them (docs/manager/offline-downloads.md).
 * DownloadManager does the transfers, DownloadsView shows them.
 *
 * The page hands over records (web/assets/movies-downloads.js `record`). Each
 * carries a signed ticket that fixes the person, the title and the tracks; the
 * phone never holds a session cookie or a Jellyfin login for this.
 */

struct DownloadSubtitle: Codable, Equatable {
    /// The track's name in the playlist (Jellyfin's display title).
    var title: String
    var language: String?
}

struct DownloadRecord: Codable, Equatable, Identifiable {
    enum State: String, Codable {
        case waiting, downloading, paused, ready, failed
        /// It was here and iOS deleted it to make room.
        case removed
    }

    var id: String
    var person: String
    var item: String
    var ticket: String
    var title: String
    var series: String?
    var season: Int?
    var episode: Int?
    var year: Int?
    var runtime: Double
    var position: Double
    var played: Bool
    var poster: String?
    var quality: String
    var copied: Bool
    var height: Int?
    var estimatedBytes: Int64
    var subtitle: DownloadSubtitle?
    var added: Date

    var state: State = .waiting
    /// 0…1 while downloading.
    var progress: Double = 0
    /// Why it waits or failed, in words for the person.
    var reason: String?
    /// "Wait for Wi-Fi" was chosen for this one.
    var wifiOnly = false
    /// casa's handle on the transfer, for telling it the transfer is over.
    var downloadId: String?
    /// Relative to the app's home directory: the absolute path changes with every update.
    var path: String?
    var bytes: Int64?
    /// Something the person should know that is not a failure (the title left the library).
    var note: String?

    var isEpisode: Bool { series != nil }
    var name: String {
        guard let series else { return title }
        let tag = [season.map { "S\($0)" }, episode.map { "E\($0)" }].compactMap { $0 }.joined(separator: " · ")
        return tag.isEmpty ? "\(series) · \(title)" : "\(series) · \(tag)"
    }
    /// It still needs to be transferred.
    var pending: Bool { state == .waiting || state == .downloading || state == .paused }

    /// A record from the page, or nil when a required part is missing or malformed.
    static func parse(_ any: Any, now: Date, id: String = UUID().uuidString) -> DownloadRecord? {
        guard let d = any as? [String: Any],
              let person = d["person"] as? String, !person.isEmpty,
              let item = d["item"] as? String, !item.isEmpty,
              let ticket = d["ticket"] as? String, !ticket.isEmpty,
              let title = d["title"] as? String, !title.isEmpty,
              let bytes = (d["estimated_bytes"] as? NSNumber)?.int64Value, bytes > 0
        else { return nil }
        func int(_ k: String) -> Int? { (d[k] as? NSNumber)?.intValue }
        func num(_ k: String) -> Double { max(0, (d[k] as? NSNumber)?.doubleValue ?? 0) }
        let sub = d["subtitle"] as? [String: Any]
        return DownloadRecord(
            id: id, person: person, item: item, ticket: ticket, title: title,
            series: d["series"] as? String, season: int("season"), episode: int("episode"), year: int("year"),
            runtime: num("runtime_sec"), position: num("position_sec"),
            played: (d["played"] as? NSNumber)?.boolValue ?? false,
            poster: d["poster"] as? String, quality: d["quality"] as? String ?? "standard",
            copied: (d["copy"] as? NSNumber)?.boolValue ?? false, height: int("height"), estimatedBytes: bytes,
            subtitle: sub.map { DownloadSubtitle(title: $0["title"] as? String ?? "", language: $0["language"] as? String) },
            added: now)
    }
}

/// A position watched on the phone that casa has not been told yet.
struct DownloadEvent: Codable, Equatable {
    var id: String
    var record: String
    var person: String
    var ticket: String
    var position: Double
    var played: Bool
    var at: Date
}

struct DownloadSettings: Codable, Equatable {
    var quality = "standard"
    var cellular = true
    var deleteWatched = false
}

enum DownloadRules {
    /// A download may never leave the phone with less than this.
    static let keepFree: Int64 = 2_000_000_000
    /// Over cellular, anything this big is asked about first, with its size.
    static let largeOnCellular: Int64 = 300_000_000
    /// Jellyfin's own mark for "watched".
    static let watchedAt = 0.9

    static func size(_ bytes: Int64) -> String {
        bytes >= 1_000_000_000 ? String(format: "%.1f GB", Double(bytes) / 1e9) : "\(max(0, Int((Double(bytes) / 1e6).rounded()))) MB"
    }

    /// Why `need` more bytes do not fit, or nil when they do.
    static func noRoom(need: Int64, free: Int64) -> String? {
        need + keepFree <= free ? nil
            : "It needs about \(size(need)) and 2 GB has to stay free, but this phone has \(size(free)) free."
    }

    static func asksFirst(bytes: Int64, onCellular: Bool, settings: DownloadSettings) -> Bool {
        onCellular && settings.cellular && bytes >= largeOnCellular
    }

    /// Relative to the app's home directory, whichever way iOS wrote the location:
    /// already relative, absolute, or absolute through the /private link.
    static func relative(_ path: String, home: String) -> String {
        func plain(_ p: String) -> String { p.hasPrefix("/private/") ? String(p.dropFirst("/private".count)) : p }
        let base = plain(home.hasSuffix("/") ? home : home + "/")
        let full = plain(path)
        return full.hasPrefix(base) ? String(full.dropFirst(base.count)) : path
    }

    static func watched(position: Double, runtime: Double) -> Bool {
        runtime > 0 && position >= runtime * watchedAt
    }

    /// A transfer that ended "well" but holds much less than the title is not one.
    static func complete(seconds: Double, runtime: Double) -> Bool {
        runtime <= 0 || seconds >= runtime * 0.97
    }

    /// Which subtitle in the file is the chosen one: its name, else its language.
    static func subtitleIndex(_ want: DownloadSubtitle, names: [String], languages: [String?]) -> Int? {
        if !want.title.isEmpty, let i = names.firstIndex(of: want.title) { return i }
        guard let l = want.language, !l.isEmpty else { return nil }
        // Jellyfin says "eng", the playlist may say "en".
        return languages.firstIndex { have in
            guard let have, !have.isEmpty else { return false }
            let short = Locale(identifier: have).language.languageCode?.identifier(.alpha3) ?? have
            return have == l || short == l
        }
    }
}

/// Everything the phone remembers. One JSON file; the media stay where iOS put them.
struct DownloadIndex: Codable, Equatable {
    /// The person casa last confirmed signed in. Lists show only this person's records.
    var person: String?
    var settings = DownloadSettings()
    var records: [DownloadRecord] = []
    var events: [DownloadEvent] = []

    var mine: [DownloadRecord] { person.map { p in records.filter { $0.person == p } } ?? [] }
    func record(_ id: String) -> DownloadRecord? { records.first { $0.id == id } }

    mutating func update(_ id: String, _ change: (inout DownloadRecord) -> Void) {
        guard let i = records.firstIndex(where: { $0.id == id }) else { return }
        change(&records[i])
    }

    /// Bytes still to come for everything queued.
    var queuedBytes: Int64 {
        records.filter(\.pending).reduce(0) { $0 + Int64(Double($1.estimatedBytes) * (1 - $1.progress)) }
    }

    enum Added: Equatable { case added([String]), refused(String) }

    /// Takes the page's records, or refuses all of them with a reason. A title
    /// this person has already is skipped; a failed or removed one is replaced.
    mutating func add(_ new: [DownloadRecord], free: Int64) -> Added {
        guard let person else { return .refused("Casa has not said who is signed in yet. Try again in a moment.") }
        guard !new.isEmpty else { return .refused("Casa sent nothing to download.") }
        guard new.allSatisfy({ $0.person == person }) else {
            return .refused("That download belongs to someone else. Reload Casa and try again.")
        }
        var fresh: [DownloadRecord] = []
        for r in new where !fresh.contains(where: { $0.item == r.item }) {
            let have = mine.first { $0.item == r.item }
            if let have, have.state != .failed, have.state != .removed { continue }
            fresh.append(r)
        }
        guard !fresh.isEmpty else { return .refused("Already on this phone or waiting.") }
        let need = queuedBytes + fresh.reduce(0) { $0 + $1.estimatedBytes }
        if let why = DownloadRules.noRoom(need: need, free: free) { return .refused(why) }
        records.removeAll { old in old.person == person && fresh.contains { $0.item == old.item } }
        records += fresh
        return .added(fresh.map(\.id))
    }

    func needsWifi(_ r: DownloadRecord) -> Bool { r.wifiOnly || !settings.cellular }

    /// The next one to transfer. One at a time, and a paused one holds the queue: it owns the server's converter.
    /// On cellular, one that waits for Wi-Fi lets a later one that need not go first.
    func next(onCellular: Bool) -> DownloadRecord? {
        if records.contains(where: { $0.state == .downloading || $0.state == .paused }) { return nil }
        let waiting = records.filter { $0.state == .waiting }
        return waiting.first { !onCellular || !needsWifi($0) } ?? waiting.first
    }

    /// Records a position. One event per title is enough: the newest says it all.
    mutating func watched(_ id: String, position: Double, at: Date, event: String = UUID().uuidString) {
        guard let r = record(id) else { return }
        let done = DownloadRules.watched(position: position, runtime: r.runtime)
        update(id) {
            $0.position = done ? 0 : position
            if done { $0.played = true }
        }
        let sofar = events.first { $0.record == id }?.played ?? false
        events.removeAll { $0.record == id }
        events.append(DownloadEvent(id: event, record: id, person: r.person, ticket: r.ticket,
                                    position: position, played: done || sofar, at: at))
    }

    /// casa's answers. An event replaced meanwhile keeps its newer version; one casa did not answer stays queued.
    mutating func synced(_ results: [[String: Any]]) {
        for r in results {
            guard let id = r["event_id"] as? String, let what = r["result"] as? String,
                  let e = events.first(where: { $0.id == id }) else { continue }
            events.removeAll { $0.id == id }
            let why = r["reason"] as? String
            switch what {
            case "gone":
                update(e.record) { $0.note = "No longer in the library. It still plays here, but your position stays on this phone." }
            case "rejected":
                update(e.record) { $0.note = "Your position could not be saved to Casa: \(why ?? "no reason given")." }
            default:
                update(e.record) { $0.note = nil }
            }
        }
    }

    /// Transfers this file believes in but iOS no longer runs (force-quit, or a crash).
    mutating func reconcile(running: Set<String>) {
        for r in records where (r.state == .downloading || r.state == .paused) && !running.contains(r.id) {
            update(r.id) {
                $0.state = .failed; $0.progress = 0
                $0.reason = "It stopped because Casa was closed from the app switcher or iOS ended it."
            }
        }
    }

    /// Ready titles whose file has gone.
    mutating func missing(_ exists: (String) -> Bool) {
        for r in records where r.state == .ready && !(r.path.map(exists) ?? false) {
            update(r.id) {
                $0.state = .removed; $0.path = nil; $0.bytes = nil
                $0.reason = "iOS removed it to make room. Download it again to watch it."
            }
        }
    }

    /// Body for POST …/download/progress (at most 100 at a time), oldest first.
    func progressBody() -> [String: Any]? {
        guard !events.isEmpty else { return nil }
        let f = ISO8601DateFormatter()
        return ["events": events.prefix(100).map { e -> [String: Any] in
            ["event_id": e.id, "ticket": e.ticket, "position_sec": e.position, "played": e.played,
             "occurred_at": f.string(from: e.at)]
        }]
    }

    /// What the page is told (window.casaDownloadsEvent): this person's records only, without tickets.
    func pageState(free: Int64?, cellular: Bool, note: String? = nil) -> [String: Any] {
        var out: [String: Any] = [
            "person": person ?? NSNull(),
            "network": cellular ? "cellular" : "wifi",
            "settings": ["quality": settings.quality, "cellular": settings.cellular] as [String: Any],
            "items": mine.map { r -> [String: Any] in
                ["id": r.id, "item": r.item, "state": r.state.rawValue, "progress": r.progress, "reason": r.reason ?? NSNull()]
            },
        ]
        if let free { out["free_bytes"] = free }
        if let note { out["note"] = note }
        return out
    }
}

/// The index on disk. A file that cannot be read is set aside, never overwritten, and said.
struct DownloadStore {
    let folder: URL
    var file: URL { folder.appendingPathComponent("downloads.json") }

    /// Throws when the file is there but iOS will not hand it over now: after a
    /// restart, until the phone is first unlocked. That file is fine, so it stays.
    func load() throws -> (DownloadIndex, problem: String?) {
        guard FileManager.default.fileExists(atPath: file.path) else { return (DownloadIndex(), nil) }
        let data = try Data(contentsOf: file)
        do {
            return (try JSONDecoder().decode(DownloadIndex.self, from: data), nil)
        } catch {
            let aside = folder.appendingPathComponent("downloads-unreadable-\(Int(Date().timeIntervalSince1970)).json")
            try? FileManager.default.moveItem(at: file, to: aside)
            return (DownloadIndex(), "The list of downloads could not be read, so it starts empty. Downloaded files may still take up space (Settings → General → iPhone Storage → Casa).")
        }
    }

    func save(_ index: DownloadIndex) throws {
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try JSONEncoder().encode(index).write(to: file, options: .atomic)
    }

    func poster(_ id: String) -> URL { folder.appendingPathComponent("\(id).jpg") }
}
