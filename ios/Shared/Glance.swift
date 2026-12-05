import Foundation
import Security

/*
 * The glance (GET /api/v1/people/glance, src/glance.ts) as the widgets and
 * the Siri intents read it, plus the two things they share with the app:
 *
 *  · A COPY of the collector's device credential in a keychain access group
 *    the widget extension can read (the App Group). The original stays where
 *    it always was (CollectorCredential); this copy is written whenever that
 *    one is saved and deleted whenever it is cleared. Server-side the
 *    credential reaches only a handful of exact routes (src/devicecreds.ts).
 *  · The last good glance, cached in the App Group container, so a widget
 *    that cannot reach the server draws the last answer WITH its age rather
 *    than nothing (and never a confident place on old data).
 */
/*
 * THE APP GROUP EXISTS ONLY IN THE WIDGETS BUILD VARIANT.
 *
 * `CASA_APP_GROUP` is set by ios/variant-widgets.yml on the app and the
 * extension, together with the entitlement. In the no-widgets variant
 * (variant-nowidgets.yml, a TestFlight build that does not wait on Devon's
 * portal steps) there is no group: the credential copy lives in the app's
 * own keychain group and the cache in the app's own Caches directory, so the
 * app-side users of this file (Siri, note replies, Live Activity tokens, On
 * my way) keep working. Asking for an access group the binary is not
 * entitled to would fail every keychain call with errSecMissingEntitlement.
 */
#if CASA_APP_GROUP
let casaAppGroup: String? = "group.com.devswartz.casa"
#else
let casaAppGroup: String? = nil
#endif
let casaGlanceOrigin = "https://home.devswartz.com"

struct GlancePerson: Codable, Hashable, Identifiable {
    struct Eta: Codable, Hashable {
        var eta_min: Int?
        var speed_mph: Int?
        var updated_ms: Double
        var to: String
        var shared: Bool
    }
    var key: String
    var name: String
    var kind: String
    var is_me: Bool
    var state: String
    var place_name: String?
    var since_ms: Double?
    var last_ms: Double?
    var battery: Double?
    var stale: Bool
    var heading_home: Eta?
    var line: String
    var line_private: String
    var say_where: String
    var say_home: String

    var id: String { key }
    var firstName: String { name.split(separator: " ").first.map(String.init) ?? name }
}

struct Glance: Codable, Hashable {
    var asof_ms: Double
    var people: [GlancePerson]

    var asOf: Date { Date(timeIntervalSince1970: asof_ms / 1000) }

    /// Partner first is the server's order; this just finds by key or first name.
    func person(_ query: String) -> GlancePerson? {
        let q = query.lowercased()
        return people.first { $0.key.lowercased() == q || $0.firstName.lowercased() == q }
    }
}

enum GlanceError: LocalizedError {
    case noCredential, http(Int), transport(String)
    var errorDescription: String? {
        switch self {
        case .noCredential: return "Open Casa once on this iPhone so it can sign in for widgets."
        case .http(let c): return c == 401 ? "Casa signed this iPhone out. Open Casa to sign in again." : "Casa answered \(c)."
        case .transport(let m): return "Couldn't reach Casa: \(m)"
        }
    }
}

enum SharedCredential {
    private static let service = "com.devswartz.casa.shared"
    private static let account = "device"

    private static var base: [String: Any] {
        var q: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
                                kSecAttrService as String: service,
                                kSecAttrAccount as String: account]
        if let group = casaAppGroup { q[kSecAttrAccessGroup as String] = group }
        return q
    }

    /// Called by the app whenever the collector credential is saved (value) or cleared (nil).
    static func mirror(_ value: String?) {
        SecItemDelete(base as CFDictionary)
        guard let value, let data = value.data(using: .utf8) else { return }
        var item = base
        item[kSecValueData as String] = data
        // Same reasoning as CollectorCredential: a widget refreshes while the phone is locked.
        item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock
        let status = SecItemAdd(item as CFDictionary, nil)
        if status != errSecSuccess { NSLog("%@", "casa: could not mirror the device credential for widgets (OSStatus \(Int(status)))") }
    }

    static func load() -> String? {
        var q = base
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &item) == errSecSuccess,
              let data = item as? Data, let s = String(data: data, encoding: .utf8), !s.isEmpty else { return nil }
        return s
    }
}

enum GlanceClient {
    /// The App Group container when there is one (widgets variant, and the
    /// group provisioned); otherwise this process's own Caches directory —
    /// the app still gets a last-good glance for Siri, the widget simply does
    /// not exist to share it with.
    private static var cacheURL: URL? {
        let dir = casaAppGroup.flatMap { FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: $0) }
            ?? FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
        return dir?.appendingPathComponent("glance.json")
    }

    static func cached() -> Glance? {
        guard let url = cacheURL, let data = try? Data(contentsOf: url) else { return nil }
        return try? JSONDecoder().decode(Glance.self, from: data)
    }

    /// Fetch, cache, return. Throws with a reason a person can act on.
    static func fetch() async throws -> Glance {
        guard let cred = SharedCredential.load() else { throw GlanceError.noCredential }
        guard let url = URL(string: casaGlanceOrigin + "/api/v1/people/glance") else { throw GlanceError.transport("bad url") }
        var req = URLRequest(url: url, timeoutInterval: 15)
        req.setValue("Bearer " + cred, forHTTPHeaderField: "Authorization")
        let result: (Data, URLResponse)
        do { result = try await URLSession.shared.data(for: req) } catch { throw GlanceError.transport(error.localizedDescription) }
        let (data, resp) = result
        let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
        guard code == 200 else { throw GlanceError.http(code) }
        let g = try JSONDecoder().decode(Glance.self, from: data)
        if let url = cacheURL { try? data.write(to: url, options: .atomic) }
        return g
    }

    /// POST/DELETE with the device credential (Live Activity tokens, on my way).
    @discardableResult
    static func send(_ method: String, _ path: String, _ body: [String: Any]?) async throws -> (Int, [String: Any]) {
        guard let cred = SharedCredential.load() else { throw GlanceError.noCredential }
        guard let url = URL(string: casaGlanceOrigin + path) else { throw GlanceError.transport("bad url") }
        var req = URLRequest(url: url, timeoutInterval: 15)
        req.httpMethod = method
        req.setValue("Bearer " + cred, forHTTPHeaderField: "Authorization")
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        let result: (Data, URLResponse)
        do { result = try await URLSession.shared.data(for: req) } catch { throw GlanceError.transport(error.localizedDescription) }
        let (data, resp) = result
        let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        return ((resp as? HTTPURLResponse)?.statusCode ?? 0, json)
    }
}
