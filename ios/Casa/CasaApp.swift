import SwiftUI
import UserNotifications

/// The whole app: a WKWebView pointed at the homelab, plus the three native
/// capabilities a web app cannot have on iOS — a URL scheme it can be deep
/// linked into, APNs push, and (later) background location.
@main
struct CasaApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) var appDelegate
    @StateObject private var router = Router()

    var body: some Scene {
        WindowGroup {
            WebShellView(router: router)
                .ignoresSafeArea()
                .onOpenURL { url in router.handle(url) }
        }
    }
}

/// Translates `casa://camera/front_door?event=123` into a path the web UI
/// understands. The scheme is the entire reason this is a native target: iOS
/// grants URL schemes only to compiled apps, so a notification can land on the
/// right screen instead of a bare Safari tab.
final class Router: ObservableObject {
    @Published var path: String = "/"

    func handle(_ url: URL) {
        guard url.scheme == "casa" else { return }
        var p = "/" + (url.host ?? "")
        if !url.path.isEmpty { p += url.path }
        if let q = url.query, !q.isEmpty { p += "?" + q }
        path = p
    }
}

final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    static var deviceTokenHex: String?

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { granted, _ in
            guard granted else { return }
            DispatchQueue.main.async { application.registerForRemoteNotifications() }
        }
        return true
    }

    func application(
        _ application: UIApplication,
        didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data
    ) {
        let hex = deviceToken.map { String(format: "%02x", $0) }.joined()
        AppDelegate.deviceTokenHex = hex
        // The web layer owns the session, so it registers the token with
        // /api/v1/devices once it has one. Stash it for the bridge to read.
        NotificationCenter.default.post(name: .casaDeviceToken, object: hex)
    }

    func application(
        _ application: UIApplication,
        didFailToRegisterForRemoteNotificationsWithError error: Error
    ) {
        NSLog("casa: APNs registration failed: \(error.localizedDescription)")
    }

    /// Tapping a notification carries a `casa://` target in its payload.
    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        if let target = response.notification.request.content.userInfo["casa_url"] as? String,
           let url = URL(string: target) {
            NotificationCenter.default.post(name: .casaOpenURL, object: url)
        }
        completionHandler()
    }
}

extension Notification.Name {
    static let casaDeviceToken = Notification.Name("casaDeviceToken")
    static let casaOpenURL = Notification.Name("casaOpenURL")
}
