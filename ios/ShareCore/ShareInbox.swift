import Foundation

/*
 * The App Group side of a share: `Share/pending.json` (the newest share not
 * yet delivered to the page) and `Share/<id>.jpg` (an image, kept until the
 * page has fetched it or it is a day old).
 *
 * Without the App Group entitlement `containerURL` answers nil and every call
 * here is a no-op that says so (`available == false`); URL and text still
 * reach the app on the link. Nothing here throws past its caller silently:
 * the extension shows the error, the app logs it.
 */
enum ShareInbox {
    static let group = "group.com.devswartz.casa"
    static let maxPendingAge: TimeInterval = 60 * 60
    static let maxImageAge: TimeInterval = 24 * 60 * 60

    /// Overridable for tests (a temp directory instead of the App Group).
    static var rootOverride: URL?

    static var directory: URL? {
        #if os(iOS)
        let root = rootOverride ?? FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)
        #else
        let root = rootOverride   // Linux tests: no App Groups
        #endif
        guard let root else { return nil }
        let dir = root.appendingPathComponent("Share", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    static var available: Bool { directory != nil }

    private static var pendingFile: URL? { directory?.appendingPathComponent("pending.json") }

    static func imageFile(id: String) -> URL? {
        guard ShareLink.isSafeID(id) else { return nil }
        return directory?.appendingPathComponent("\(id).jpg")
    }

    enum Failure: Error, CustomStringConvertible {
        case noAppGroup
        var description: String { "Casa's shared storage is not available on this build" }
    }

    /// Extension: record the share. Called after any image file is written.
    static func savePending(_ p: SharePayload) throws {
        guard let f = pendingFile else { throw Failure.noAppGroup }
        let enc = JSONEncoder()
        enc.dateEncodingStrategy = .secondsSince1970
        try enc.encode(p).write(to: f, options: .atomic)
    }

    /// App: the undelivered share, if it is recent. An old one is discarded
    /// rather than opened hours later as a surprise.
    static func pending(now: Date = Date()) -> SharePayload? {
        guard let f = pendingFile, let data = try? Data(contentsOf: f) else { return nil }
        let dec = JSONDecoder()
        dec.dateDecodingStrategy = .secondsSince1970
        guard let p = try? dec.decode(SharePayload.self, from: data), ShareLink.isSafeID(p.id) else {
            try? FileManager.default.removeItem(at: f)
            return nil
        }
        if now.timeIntervalSince(p.created) > maxPendingAge {
            try? FileManager.default.removeItem(at: f)
            return nil
        }
        return p
    }

    /// App: the share was delivered; forget the pending record (the image
    /// stays for the page to fetch).
    static func consume(id: String) {
        guard let f = pendingFile, let p = pending(), p.id == id else { return }
        try? FileManager.default.removeItem(at: f)
    }

    static func imageData(id: String) -> Data? {
        imageFile(id: id).flatMap { try? Data(contentsOf: $0) }
    }

    static func removeImage(id: String) {
        if let f = imageFile(id: id) { try? FileManager.default.removeItem(at: f) }
    }

    /// Images older than a day go, whoever wrote them.
    static func sweep(now: Date = Date()) {
        guard let dir = directory,
              let files = try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: [.contentModificationDateKey]) else { return }
        for f in files where f.pathExtension == "jpg" {
            let m = (try? f.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate ?? .distantPast
            if now.timeIntervalSince(m) > maxImageAge { try? FileManager.default.removeItem(at: f) }
        }
    }
}
