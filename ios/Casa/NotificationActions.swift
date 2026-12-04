import Foundation
import UserNotifications

/*
 * The actions the Map's notes want on the notification itself
 * (src/messages.ts `messagePayload` sets the category):
 *
 *   CASA_LOVE     "Send a heart back"  → POST /api/v1/messages/<id>/reply {kind: heart}
 *   CASA_CHECKIN  "I'm okay"           → POST /api/v1/messages/<id>/reply {kind: okay}
 *
 * Sent with the device credential (it reaches that one route, digits-only id,
 * acting as this phone's user: src/devicecreds.ts), because the action runs
 * in the background with no webview. If it fails, a local notification says
 * so: a reply that silently did not go is the one thing this must not do.
 */
enum NotificationActions {
    static let heart = "CASA_HEART_BACK"
    static let okay = "CASA_IM_OKAY"

    static func register() {
        let love = UNNotificationCategory(
            identifier: "CASA_LOVE",
            actions: [UNNotificationAction(identifier: heart, title: "Send a heart back", options: [])],
            intentIdentifiers: [], options: [])
        let checkin = UNNotificationCategory(
            identifier: "CASA_CHECKIN",
            actions: [UNNotificationAction(identifier: okay, title: "I'm okay", options: [])],
            intentIdentifiers: [], options: [])
        UNUserNotificationCenter.current().setNotificationCategories([love, checkin])
    }

    /// True when `response` was one of ours (handled, completion called).
    static func handle(_ response: UNNotificationResponse, completion: @escaping () -> Void) -> Bool {
        let kind: String
        switch response.actionIdentifier {
        case heart: kind = "heart"
        case okay: kind = "okay"
        default: return false
        }
        guard let msg = response.notification.request.content.userInfo["casa_msg"] as? [String: Any],
              let id = (msg["id"] as? Int) ?? (msg["id"] as? NSNumber)?.intValue, id > 0 else {
            completion()
            return true
        }
        Task {
            var failure: String?
            do {
                let (code, json) = try await GlanceClient.send("POST", "/api/v1/messages/\(id)/reply", ["kind": kind])
                if code != 200 { failure = (json["reason"] as? String) ?? "Casa answered \(code)." }
            } catch {
                failure = error.localizedDescription
            }
            if let failure { await tellFailure(failure) }
            completion()
        }
        return true
    }

    private static func tellFailure(_ why: String) async {
        let c = UNMutableNotificationContent()
        c.title = "Reply not sent"
        c.body = why
        c.userInfo = ["casa_url": "casa://map"]
        try? await UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: UUID().uuidString, content: c, trigger: nil))
    }
}
