import Foundation
import Security

/*
 * The collector's own credential, and nothing else's.
 *
 * WHY THIS IS NOT THE WEBVIEW'S COOKIE. It is technically easy to lift
 * `casa_sid` out of `WKWebsiteDataStore.default().httpCookieStore` — httpOnly
 * blocks `document.cookie`, not the native cookie store — and it was
 * deliberately rejected. A session cookie for an admin can open the front door
 * and the garage with one `POST /api/v1/action`; those targets were taken off
 * the step-up list on purpose, so the only thing standing between that cookie
 * and a door is one header. A background location collector needs the right to
 * append its own coordinates. It must not be able to open a door, so it is not
 * given a credential that can. On top of that, WebKit is the wrong dependency
 * in a background launch (a few seconds of process life, a main-actor callback
 * to await) and a cookie's lifetime is tied to the person's browsing session —
 * a logout would kill the collector silently, which is the exact failure mode
 * this whole project exists to stop.
 *
 * So: the web layer mints `casa1.<id>.<secret>` inside its authenticated
 * session and hands it down over the existing bridge; the shell keeps it here
 * and sends it as `Authorization: Bearer …`. Server-side it resolves to a
 * scoped principal whose only permitted URL is POST /api/v1/ingest/location.
 *
 * ACCESSIBILITY IS LOAD-BEARING. `kSecAttrAccessibleAfterFirstUnlock`, not
 * `WhenUnlocked`. A significant-location-change relaunch happens while the
 * phone is in a pocket and locked; with `WhenUnlocked` the read simply returns
 * nothing, every upload 401s, and the collector looks dead with nothing having
 * failed. It is never synced to iCloud (no `kSecAttrSynchronizable`): the
 * credential belongs to this device so that revoking one phone revokes one
 * phone.
 */
enum CollectorCredential {
    private static let service = "com.devswartz.casa.collector"
    private static let account = "ingest"

    /// The whole `casa1.<id>.<secret>` string, or nil when no credential has
    /// ever been issued. **Nil is a normal state, not an error** — the server
    /// refuses to mint unless the roster says this member collects, so a build
    /// that lands on a phone before the server is ready must sit quietly.
    static func load() -> String? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        guard status == errSecSuccess,
              let data = item as? Data,
              let value = String(data: data, encoding: .utf8),
              !value.isEmpty
        else { return nil }
        return value
    }

    /// Whether this device holds a credential — stored, non-empty, and the
    /// right shape.
    ///
    /// THE ONE NOTION OF "WE HOLD ONE", deliberately. It is what the arming
    /// path gates on, what `status()` reports, and — through
    /// `has_credential` on `POST /api/v1/devices` — what stops the server
    /// minting a replacement on every foreground and `401`-ing whatever
    /// upload was in flight. Three near-identical checks would drift, and the
    /// one that drifted would turn routine 401s back on, which is the noise
    /// this exists to remove. Shape is judged by `looksLikeCredential` and
    /// nowhere else.
    ///
    /// It says nothing about whether the server still honours it. That is not
    /// knowable from here and does not need to be: a revoked credential comes
    /// back `401` once, is discarded, and the next foreground reports false.
    static var isHeld: Bool {
        guard let value = load() else { return false }
        return looksLikeCredential(value)
    }

    /*
     * "THE KEYCHAIN IS LOCKED", WHICH IS NOT "WE HOLD NO CREDENTIAL".
     *
     * After a reboot and before the first unlock, an AfterFirstUnlock item is
     * unreadable: `load()` returns nil exactly as if nothing were stored, and
     * the status is errSecInteractionNotAllowed. iOS can launch the app in that
     * window for a location event. The collector must then wait (and re-arm
     * when protected data becomes available) rather than treat it as "never
     * enrolled" — and must not write state it could not read first.
     */
    static var lockedBeforeFirstUnlock: Bool {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        return SecItemCopyMatching(query as CFDictionary, nil) == errSecInteractionNotAllowed
    }

    /// Replaces whatever is there. The server revokes the previous row when it
    /// mints, so two credentials must never be live on one device — storing a
    /// second one would mean uploading with a credential the server has
    /// already killed.
    @discardableResult
    static func save(_ value: String) -> Bool {
        guard looksLikeCredential(value), let data = value.data(using: .utf8) else { return false }
        clear()
        let item: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlock,
        ]
        let status = SecItemAdd(item as CFDictionary, nil)
        if status != errSecSuccess {
            NSLog("%@", "casa collector: could not store the credential (OSStatus \(Int(status)))")
            return false
        }
        // The widgets, Siri and notification actions read a copy from the App
        // Group (ios/Shared/Glance.swift); it follows this one exactly.
        SharedCredential.mirror(value)
        return true
    }

    static func clear() {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        SecItemDelete(query as CFDictionary)
        SharedCredential.mirror(nil)
    }

    /// Shape only. The server is the authority on whether a credential is
    /// live; this just stops an empty string or a stray value from being
    /// stored and then sent as a bearer on every wake for a week.
    static func looksLikeCredential(_ value: String) -> Bool {
        let parts = value.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 3, parts[0] == "casa1" else { return false }
        guard !parts[1].isEmpty, parts[2].count >= 16 else { return false }
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "._-"))
        return value.unicodeScalars.allSatisfy { allowed.contains($0) }
    }
}
