import Foundation

/*
 * The app's half of the share extension (CasaShare): turn a share into the
 * web path of Kitchen -> Add recipe, deliver each share once, and hand a
 * shared photo to the page when it asks. Contract: ShareCore/ShareLink.swift
 * and docs/ops/ios-share-extension.md.
 */
enum ShareHandoff {
    /// Ids already routed this process, so the link and the activation check
    /// (both fire when the extension opens the app) deliver a share once.
    private static var delivered = Set<String>()

    /// casa://share?… -> "/#kitchen/add?…". The App Group copy wins over the
    /// link when it is the same share: it has the full text, not the 2000
    /// characters that fit on the link.
    static func path(for link: URL) -> String? {
        guard let fromLink = ShareLink.parse(link) else { return nil }
        let p = ShareInbox.pending().flatMap { $0.id == fromLink.id ? $0 : nil } ?? fromLink
        return deliver(p)
    }

    /// On activation: a share the extension saved but could not open the app
    /// for. Nil when there is none (or it was already delivered).
    static func pendingPath() -> String? {
        ShareInbox.sweep()
        guard let p = ShareInbox.pending(), !delivered.contains(p.id) else { return nil }
        return deliver(p)
    }

    private static func deliver(_ p: SharePayload) -> String? {
        guard !delivered.contains(p.id) else { return nil }
        delivered.insert(p.id)
        ShareInbox.consume(id: p.id)
        return ShareLink.webPath(for: p)
    }

    /*
     * The page's answer to {type:"sharedImage", id}: a JS literal for
     * window.casaSharedImage. Either the photo,
     *   {id, type:"image/jpeg", base64}
     * or why not,
     *   {id, error:"…"}
     * so the add screen can say it rather than wait. The id is checked
     * before it touches the file system (ShareLink.isSafeID).
     */
    static func imageMessage(id: String) -> String {
        var out: [String: Any] = ["id": ShareLink.isSafeID(id) ? id : ""]
        if !ShareLink.isSafeID(id) {
            out["error"] = "That shared photo id is not valid."
        } else if !ShareInbox.available {
            out["error"] = "This build of Casa cannot receive shared photos (no App Group)."
        } else if let data = ShareInbox.imageData(id: id) {
            out["type"] = "image/jpeg"
            out["base64"] = data.base64EncodedString()
        } else {
            out["error"] = "The shared photo is no longer here (photos are kept for a day). Share it again."
        }
        let json = (try? JSONSerialization.data(withJSONObject: out)).flatMap { String(data: $0, encoding: .utf8) }
        return json ?? #"{"id":"","error":"Could not read the shared photo."}"#
    }
}
