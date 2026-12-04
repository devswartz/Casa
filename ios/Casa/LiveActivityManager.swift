import ActivityKit
import Foundation

/*
 * The app's half of the Live Activity (B1 heading home, B3 on my way).
 *
 * Casa STARTS activities remotely (APNs push-to-start, iOS 17.2+), so the
 * app's jobs are only:
 *   1. report this phone's push-to-start token  → POST /api/v1/live/tokens {kind:start}
 *   2. for every activity iOS started, report its own update token
 *                                               → POST /api/v1/live/tokens {kind:update, episode}
 * Both with the device credential (it reaches exactly those routes, see
 * src/devicecreds.ts), because a push-to-start wakes the app in the
 * background with no webview. The server sends updates and the end.
 *
 * On iOS 17.0/17.1 there is no push-to-start: nothing is registered, and the
 * web Map card says so in the server's words ("needs iOS 17.2 or later").
 */
@MainActor
final class LiveActivityManager {
    static let shared = LiveActivityManager()
    private var started = false
    private var watched = Set<String>()

    func start() {
        guard !started else { return }
        started = true
        guard ActivityAuthorizationInfo().areActivitiesEnabled else {
            NSLog("%@", "casa: Live Activities are switched off for Casa in Settings; not registering")
            return
        }
        if #available(iOS 17.2, *) {
            Task {
                for await data in Activity<CasaTripAttributes>.pushToStartTokenUpdates {
                    await Self.report(["kind": "start", "token": data.hex])
                }
            }
        }
        // Activities already running (the app was relaunched), then every new one.
        for a in Activity<CasaTripAttributes>.activities { watch(a) }
        Task {
            for await a in Activity<CasaTripAttributes>.activityUpdates { watch(a) }
        }
    }

    private func watch(_ activity: Activity<CasaTripAttributes>) {
        guard watched.insert(activity.id).inserted else { return }
        let episode = activity.attributes.episode
        Task {
            for await data in activity.pushTokenUpdates {
                await Self.report(["kind": "update", "episode": episode, "token": data.hex])
            }
        }
    }

    /// A failure is logged with the server's reason; the server, not the
    /// phone, is where "not delivered" becomes visible (GET /api/v1/live).
    private static func report(_ body: [String: Any]) async {
        do {
            let (code, json) = try await GlanceClient.send("POST", "/api/v1/live/tokens", body)
            if code != 200 { NSLog("%@", "casa: live token \(body["kind"] ?? "?") refused \(code) \(json["error"] ?? "")") }
        } catch {
            NSLog("%@", "casa: live token \(body["kind"] ?? "?") not sent: \(error.localizedDescription)")
        }
    }
}

extension Data {
    var hex: String { map { String(format: "%02x", $0) }.joined() }
}
