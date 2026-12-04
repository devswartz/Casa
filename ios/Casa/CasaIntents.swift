import AppIntents
import Foundation

/*
 * Siri and Shortcuts (map-review B8): "Where's Vida?", "Where's Miley?",
 * "When will Vida be home?", plus "On my way" (B3) without opening the app.
 *
 * The spoken words come from the server (src/glance.ts `say_where` /
 * `say_home`): the same visibility as the Map, and a stale reading is said
 * to be stale. Nothing is decided here.
 */
struct CasaPersonEntity: AppEntity {
    static var typeDisplayRepresentation: TypeDisplayRepresentation = "Person"
    static var defaultQuery = CasaPersonQuery()
    var id: String
    var name: String
    var displayRepresentation: DisplayRepresentation { DisplayRepresentation(title: "\(name)") }
}

struct CasaPersonQuery: EntityQuery {
    func entities(for identifiers: [String]) async throws -> [CasaPersonEntity] {
        try await suggestedEntities().filter { identifiers.contains($0.id) }
    }
    func suggestedEntities() async throws -> [CasaPersonEntity] {
        let g = (try? await GlanceClient.fetch()) ?? GlanceClient.cached()
        return (g?.people ?? []).filter { !$0.is_me }.map { CasaPersonEntity(id: $0.key, name: $0.firstName) }
    }
}

/// Always a fresh fetch: Siri never answers from an old copy as if it were now.
/// A failure throws with a reason a person can act on (GlanceError).
private func glanceForSiri() async throws -> Glance { try await GlanceClient.fetch() }

struct WhereIsIntent: AppIntent {
    static var title: LocalizedStringResource = "Where is…"
    static var description = IntentDescription("Where someone is, from Casa's Map.")
    @Parameter(title: "Person") var person: CasaPersonEntity

    func perform() async throws -> some IntentResult & ProvidesDialog {
        let g = try await glanceForSiri()
        guard let p = g.person(person.id) else { return .result(dialog: "Casa can't see \(person.name) on the Map.") }
        return .result(dialog: "\(p.say_where)")
    }
}

struct WhenHomeIntent: AppIntent {
    static var title: LocalizedStringResource = "When will … be home?"
    static var description = IntentDescription("An estimate, from Casa, of when someone gets home.")
    @Parameter(title: "Person") var person: CasaPersonEntity

    func perform() async throws -> some IntentResult & ProvidesDialog {
        let g = try await glanceForSiri()
        guard let p = g.person(person.id) else { return .result(dialog: "Casa can't see \(person.name) on the Map.") }
        return .result(dialog: "\(p.say_home)")
    }
}

struct OnMyWayIntent: AppIntent {
    static var title: LocalizedStringResource = "On my way home"
    static var description = IntentDescription("Share your live ETA to Home with your partner until you arrive.")

    func perform() async throws -> some IntentResult & ProvidesDialog {
        let (code, json) = try await GlanceClient.send("POST", "/api/v1/live/omw", ["to": "home"])
        guard code == 200 else {
            return .result(dialog: "\((json["reason"] as? String) ?? "Casa couldn't start sharing (\(code)).")")
        }
        let partners = (json["partners"] as? [[String: Any]]) ?? []
        let missed = partners.filter { ($0["ok"] as? Bool) != true }
        if missed.isEmpty { return .result(dialog: "Sharing your ETA home. It stops when you arrive.") }
        return .result(dialog: "Sharing your ETA, but it didn't reach every phone: \(missed.compactMap { $0["reason"] as? String }.joined(separator: "; "))")
    }
}

struct StopOnMyWayIntent: AppIntent {
    static var title: LocalizedStringResource = "Stop sharing my ETA"
    func perform() async throws -> some IntentResult & ProvidesDialog {
        let (code, _) = try await GlanceClient.send("DELETE", "/api/v1/live/omw", nil)
        return .result(dialog: code == 200 ? "Stopped sharing your ETA." : "Casa couldn't stop it (\(code)).")
    }
}

struct CasaShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(intent: WhereIsIntent(), phrases: ["Where is \(\.$person) in \(.applicationName)", "\(.applicationName) where is \(\.$person)"],
                    shortTitle: "Where is…", systemImageName: "location")
        AppShortcut(intent: WhenHomeIntent(), phrases: ["When will \(\.$person) be home in \(.applicationName)", "\(.applicationName) when is \(\.$person) home"],
                    shortTitle: "When home?", systemImageName: "house")
        AppShortcut(intent: OnMyWayIntent(), phrases: ["I'm on my way home in \(.applicationName)", "\(.applicationName) on my way"],
                    shortTitle: "On my way", systemImageName: "car")
        AppShortcut(intent: StopOnMyWayIntent(), phrases: ["Stop sharing my ETA in \(.applicationName)"],
                    shortTitle: "Stop ETA", systemImageName: "car.circle")
    }
}
