import ActivityKit
import Foundation

/*
 * The Live Activity's data, shared by the app (which registers its tokens)
 * and the widget extension (which draws it). The server builds the APNs
 * payload from src/live.ts: `attributes-type` must be this struct's NAME and
 * the JSON keys must match exactly, or iOS drops a push-to-start silently.
 * Keep in step with `LiveState` in src/live.ts.
 */
struct CasaTripAttributes: ActivityAttributes {
    struct ContentState: Codable, Hashable {
        /// driving | stale | arrived | ended
        var phase: String
        var eta_min: Int?
        var speed_mph: Int?
        var dist_mi: Double?
        /// The fix the numbers came from, ms since 1970.
        var updated_ms: Double?
        var reason: String?

        var updated: Date? { updated_ms.map { Date(timeIntervalSince1970: $0 / 1000) } }
    }

    /// The server's episode id: reported back with this activity's update token.
    var episode: Int
    var subject: String
    var name: String
    /// "Home", or a partner's first name for "on my way".
    var to: String
    /// Started deliberately ("on my way") rather than inferred ("heading home").
    var shared: Bool
}
