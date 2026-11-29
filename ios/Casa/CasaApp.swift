import SwiftUI
import UserNotifications

/// The whole app: a WKWebView pointed at the homelab, plus the three native
/// capabilities a web app cannot have on iOS — a URL scheme it can be deep
/// linked into, APNs push, and background location.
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
        /*
         * The collector is created HERE, synchronously, before this method
         * returns — not lazily from the webview coordinator.
         *
         * When iOS relaunches a terminated app for a significant location
         * change or a geofence event, the event is delivered to a
         * CLLocationManager delegate that must already exist by the time
         * didFinishLaunching has returned. Create it later and the app wakes,
         * finds nobody listening, and goes back to sleep — a collector that
         * works while you are watching it and never once in the background.
         *
         * It arms nothing on its own: with no credential in the Keychain
         * (which is every phone until the server mints one) it logs a line and
         * stops there. The same call also reattaches the background upload
         * session, which is how a transfer the system completed while the app
         * was dead gets its completion seen exactly once.
         */
        CollectorController.shared.start()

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

    /// The foreground is when the web layer re-mints the device credential and
    /// hands the place list down, so it is also the moment to re-arm and to
    /// drain whatever the phone collected while it was away.
    func applicationDidBecomeActive(_ application: UIApplication) {
        CollectorController.shared.applicationDidBecomeActive()
    }

    /// The app was woken only to be told a background upload finished. Hold
    /// the completion handler for the session delegate to call, or iOS treats
    /// the app as having hung — and recreate the session, because that is what
    /// reattaches the delegate to the finished task.
    func application(
        _ application: UIApplication,
        handleEventsForBackgroundURLSession identifier: String,
        completionHandler: @escaping () -> Void
    ) {
        CollectorUploader.shared.backgroundEventsCompletion = completionHandler
        CollectorUploader.shared.prepare()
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
