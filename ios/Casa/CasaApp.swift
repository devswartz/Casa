import AVFoundation
import SwiftUI
import UserNotifications
import WidgetKit
#if DEBUG
import Combine
#endif

/// The whole app: a WKWebView pointed at the homelab, plus the three native
/// capabilities a web app cannot have on iOS — a URL scheme it can be deep
/// linked into, APNs push, and background location.
@main
struct CasaApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) var appDelegate
    @StateObject private var router = Router()
    @StateObject private var composer = ComposerModel()
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup { shell }
            /*
             * A THIRD, IDEMPOTENT RESET — and none of the three is
             * load-bearing alone.
             *
             * `AppDelegate.applicationDidBecomeActive` does not fire in a
             * scene-based app. `UIApplication.didBecomeActiveNotification`
             * did not reach the collector's observer in an XCUIApplication
             * launch. Both are kept because they cost nothing and may fire
             * where this does not. This one is the scene-era spelling, and
             * the probe overlay already proves the SwiftUI view lifecycle
             * runs in these launches.
             *
             * What actually carries the guarantee is the three-second
             * survival timer in `start()`, which depends on no callback at
             * all. This exists so that a person opening the app clears the
             * counter immediately rather than three seconds later.
             */
            .onChange(of: scenePhase) { _, phase in
                guard phase == .active else { return }
                // A share the extension saved but could not open Casa for.
                if let p = ShareHandoff.pendingPath() { router.path = p }
                CollectorController.shared.applicationDidBecomeActive()
                AppDelegate.refreshGlanceSurfaces()
                DownloadManager.shared.foreground()
            }
    }

    /// Split out only so the debug probe can be added without a conditional
    /// inside a modifier chain.
    private var shell: some View {
        let base = ShellLayout(router: router, composer: composer)
            .onOpenURL { url in router.handle(url) }
        #if DEBUG
        return AnyView(base.overlay(alignment: .topLeading) { CollectorProbe() })
        #else
        return AnyView(base)
        #endif
    }
}

/*
 * The web view, and under it the Claude chat's native input bar while a chat
 * is open (ComposerBar).
 *
 * With no bar the web view fills the screen and ignores the keyboard, as it
 * always has: the page handles its own inputs. With the bar, the web view ends
 * at the bar's top edge and the pair respects the keyboard, so the bar rides
 * on it and the page simply becomes shorter, which claude-scroll.js treats as
 * a resize (a reader at the latest message stays there). Frame, not scroll
 * insets: position:fixed elements on the page (its chips row, the Latest
 * pill, sheets) ignore a scroll view's insets and would sit under the bar.
 */
private struct ShellLayout: View {
    @ObservedObject var router: Router
    @ObservedObject var composer: ComposerModel
    @ObservedObject var downloads = DownloadsRoute.shared

    var body: some View {
        let open = composer.page.open
        VStack(spacing: 0) {
            WebShellView(router: router, composer: composer)
                .ignoresSafeArea(open ? .container : .all, edges: open ? .top : .all)
            if open {
                ComposerBar(model: composer, dictation: composer.dictation)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        // Under the web view while it resizes for the bar: dark, never the system's white (WebShellView casaGround).
        .background(Color(casaGround).ignoresSafeArea())
        // Casa itself did not load (no connection, server down): why, and the way to what is on the phone.
        .overlay { if let why = downloads.offline { OfflineView(reason: why, route: downloads) } }
        .sheet(isPresented: $downloads.showing) { DownloadsView() }
        .animation(.easeOut(duration: 0.2), value: open)
    }
}

#if DEBUG
/*
 * TWO INVISIBLE LABELS CARRYING THE COLLECTOR'S OWN ANSWERS.
 *
 * They exist so the UI test can WAIT FOR A CONDITION instead of sleeping and
 * hoping: `monitor_live` goes true the moment construction returns, which is
 * the only honest signal that the launch path finished its work. A fixed sleep
 * would flake on a slow runner and, worse, would pass on a hang.
 *
 * `geofences` is here too, but the test does not wait on it — it is true
 * before construction is even attempted, so waiting on it would pass
 * instantly and prove nothing.
 *
 * Debug only, and CI asserts both identifiers are absent from the release
 * binary rather than trusting this `#if`.
 */
private struct CollectorProbe: View {
    @State private var live = "pending"
    @State private var geofences = "pending"

    var body: some View {
        VStack(spacing: 0) {
            Text(live).accessibilityIdentifier("casa.collector.monitor_live")
            Text(geofences).accessibilityIdentifier("casa.collector.geofences")
        }
        .font(.system(size: 1))
        // Not zero: a fully transparent view can be dropped from the
        // accessibility tree, and then the test would query something that
        // does not exist and read that as "not ready yet" forever.
        .opacity(0.02)
        .allowsHitTesting(false)
        /* SEEDED, not only subscribed. The first status is published inside
           `start()`, long before this view exists, so a probe that waited for
           the NEXT notification was betting on one arriving — and when none
           did, it read as "the app never built a monitor" rather than as "the
           probe never heard". Reading the current answer on appear removes
           the bet; the subscription below then keeps it current. */
        .task { absorb(CollectorController.shared.status()) }
        .onReceive(NotificationCenter.default.publisher(for: .casaCollectorStatus)) { note in
            guard let s = note.object as? [String: Any] else { return }
            absorb(s)
        }
    }

    private func absorb(_ s: [String: Any]) {
        if let v = s["monitor_live"] as? Bool { live = v ? "true" : "false" }
        if let v = s["geofences"] as? Bool { geofences = v ? "true" : "false" }
    }
}
#endif

/// Translates `casa://camera/front_door?event=123` into a path the web UI
/// understands. The scheme is the entire reason this is a native target: iOS
/// grants URL schemes only to compiled apps, so a notification can land on the
/// right screen instead of a bare Safari tab.
final class Router: ObservableObject {
    @Published var path: String = "/"

    func handle(_ url: URL) {
        guard url.scheme == "casa" else { return }
        // casa://share?… from the share extension: Kitchen -> Add recipe,
        // a hash route rather than a path (ShareHandoff). Nil = already
        // delivered or not a well-formed share: stay where we are.
        if url.host == ShareLink.host {
            if let p = ShareHandoff.path(for: url) { path = p }
            return
        }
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
        #if DEBUG
        Self.applyTestHarnessIfAsked()
        #endif
        CollectorController.shared.start()
        /* The heartbeat's BG refresh handler must be registered before this
           method returns, or iOS never delivers the task (CollectorHeartbeat). */
        CollectorHeartbeat.register()
        // Transfers that went on without the app report here (DownloadManager).
        DownloadManager.shared.start()

        /*
         * Audio that keeps playing with the screen locked (2026-12-02). With
         * the `audio` background mode in Info.plist, a `.playback` session is
         * what lets sound continue when the phone locks or the app goes to the
         * background; the default category (soloAmbient) is silenced by both.
         * The web view shares this session. Only the category is set here: it
         * is not ACTIVATED, so a launch (or a background collector wake) never
         * interrupts another app's audio. WebKit activates it when the page
         * plays, and the native audiobook player (BookAudio) on its first play.
         */
        do {
            try AVAudioSession.sharedInstance().setCategory(.playback, mode: .default, options: [])
        } catch {
            NSLog("%@", "casa: could not set the .playback audio category: \(error.localizedDescription)")
        }

        UNUserNotificationCenter.current().delegate = self
        // "Send a heart back" / "I'm okay" on the Map's notes (NotificationActions).
        NotificationActions.register()
        // Live Activity tokens (push-to-start, per activity) to casa. Cheap and
        // idempotent; does nothing when Live Activities are off for Casa.
        #if DEBUG
        if !ProcessInfo.processInfo.arguments.contains("-casa-ui-test") {
            Task { @MainActor in LiveActivityManager.shared.start() }
        }
        #else
        Task { @MainActor in LiveActivityManager.shared.start() }
        #endif
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { granted, _ in
            guard granted else { return }
            DispatchQueue.main.async { application.registerForRemoteNotifications() }
        }
        return true
    }

    #if DEBUG
    /*
     * THE SIMULATOR HARNESS. Debug only, so it is not in the Release archive
     * that ships — the `Build (unsigned)` and `Archive (signed)` steps in
     * .github/workflows/ios.yml both pass `-configuration Release`, and the
     * test action is the only thing that builds Debug.
     *
     * WHY IT HAS TO EXIST. There is no casa server in a simulator, so no
     * credential can ever be minted there — and `rearm()` refuses to arm
     * without one. A UI test with no credential would launch an app in which
     * the entire path under test is skipped, and pass. That is the exact
     * shape of mistake this project has a memo about: an absence read as a
     * pass. So the harness puts a correctly-SHAPED, worthless fixture
     * credential in the Keychain and nothing else.
     *
     * The fixture cannot do anything. It is `casa1.<16 zeroes>.<43 t's>`; the
     * server stores sha256(secret) and would reject it, and there is no
     * server reachable from a simulator anyway. It exists to get past one
     * `isHeld` check.
     *
     * It also appends one line per launch to a file nothing clears, because
     * `applicationDidBecomeActive` wipes the launch counter and the UI test
     * foregrounds every time — so the counter cannot be used to prove the
     * launches happened. CI asserts the COUNT of these lines, which is the
     * only positive evidence that our launch path really ran six times in a
     * real process rather than the test having launched an app that did
     * nothing.
     */
    static func applyTestHarnessIfAsked() {
        let args = ProcessInfo.processInfo.arguments
        guard args.contains("-casa-ui-test") else { return }

        if args.contains("-casa-reset-collector") {
            CollectorCredential.clear()
            CollectorGuards.noteForeground()
            try? FileManager.default.removeItem(at: harnessLaunchLog)
        }

        /*
         * ONE DISTINCTIVE LITERAL, not an assembled string.
         *
         * Built as `"casa1." + String(repeating:)` this left nothing
         * searchable in the binary — and `"casa1."` on its own is in release
         * code, because `looksLikeCredential` checks for it. So the fixture
         * would have been unfindable by the CI step whose whole job is to
         * prove it is not in the shipped binary. It is spelled out here so
         * that step can actually look for it.
         *
         * It satisfies `looksLikeCredential` and nothing else: the server
         * stores sha256(secret), so this would be refused even if it reached
         * one, and no server is reachable from a simulator anyway.
         */
        /*
         * PIN THE UPLOAD ORIGIN, THEN ASSERT IT. A default being correct is
         * not the same as a default being checked, and this combination — a
         * valid-SHAPED credential plus a production origin — is what reached
         * CT117 from a CI runner in run 36.
         */
        CollectorDefaults.origin = casaUITestOrigin
        let effective = CollectorDefaults.origin ?? casaOrigin
        guard effective == casaUITestOrigin, casaOrigin == casaUITestOrigin else {
            /* Refuse to arm rather than crash: the UI test then fails on
               `has_credential:false`, which CI already asserts with a message
               naming the harness. A fixture credential that cannot be stored
               cannot be sent anywhere. */
            NSLog("%@", "casa collector: REFUSING to store the test credential — origin resolves to \(effective) / \(casaOrigin), not loopback")
            return
        }

        _ = CollectorCredential.save(
            "casa1.CASAUITESTFIXTUREONLY.not-a-real-secret-not-a-real-secret")

        if args.contains("-casa-leave-monitor-sentinel") {
            /*
             * INJECT THE PRECONDITION, NOT THE TIMING.
             *
             * What needs testing is: given a sentinel a dead process left
             * behind, does the next launch survive, degrade, and buy one
             * clean retry? Producing that sentinel by actually terminating
             * inside the construction window is a sub-second race no test
             * should depend on, so the state is written directly. This IS the
             * state a crash leaves; only the way it got there differs, and
             * that limit is recorded in COLLECTOR.md §6.
             */
            CollectorGuards.beginMonitorAttempt()
        }

        CollectorGuards.appendLine(harnessLaunchLogName, "launch")
        /*
         * SAY SO IN THE LOG AS WELL AS IN THE FILE.
         *
         * Run 37 passed the six-launch relaunch loop and then failed its
         * container assertion with "expected 6 launches, got 3" — and there
         * was no way to tell from that whether the app had launched three
         * times or the file had lost three appends. Those are a test-harness
         * bug and a filesystem bug respectively. The log gives a count that
         * does not come from the thing under suspicion.
         */
        let recorded = (try? String(contentsOf: harnessLaunchLog, encoding: .utf8))?
            .split(separator: "\n").count ?? -1
        NSLog("%@", "casa collector: ui-test harness ran; launches recorded in file = \(recorded)")
    }

    static let harnessLaunchLogName = "uitest.launches"
    static var harnessLaunchLog: URL {
        CollectorGuards.directory.appendingPathComponent(harnessLaunchLogName)
    }
    #endif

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
        Self.refreshGlanceSurfaces()
    }

    /// Widgets redraw and Siri's person list refreshes whenever the app is
    /// opened or a push arrives (map-review B2: "timeline refresh on push").
    /// The credential mirror is re-asserted too, so a phone that minted its
    /// credential before 1.0.2 gets widgets without a re-mint.
    static func refreshGlanceSurfaces() {
        SharedCredential.mirror(CollectorCredential.load())
        WidgetCenter.shared.reloadAllTimelines()
        CasaShortcuts.updateAppShortcutParameters()
    }

    /// A push arrived (background with content-available, or foreground):
    /// someone's whereabouts may have changed, so the widgets refetch.
    ///
    /// A `casa.kind = checkin` probe is also answered: the server asks rarely
    /// whether this phone can still report, and a resting phone that answers
    /// is told apart from a disconnected one (CollectorHeartbeat). The wake
    /// re-arms the collector too. The completion waits for the answer (≤25 s,
    /// inside the ~30 s a silent push is given).
    func application(
        _ application: UIApplication,
        didReceiveRemoteNotification userInfo: [AnyHashable: Any],
        fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void
    ) {
        WidgetCenter.shared.reloadAllTimelines()
        if let probe = CollectorHeartbeat.probe(userInfo) {
            CollectorHeartbeat.checkIn(reason: "push", ref: probe.ref) { outcome in
                completionHandler(outcome.fetchResult)
            }
            return
        }
        completionHandler(.newData)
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
        if DownloadManager.owns(session: identifier) {
            return DownloadManager.shared.handleEvents(session: identifier, completion: completionHandler)
        }
        CollectorUploader.shared.backgroundEventsCompletion = completionHandler
        CollectorUploader.shared.prepare()
    }

    /// As Info.plist says (iPhone: portrait), except while a downloaded film is on screen.
    func application(
        _ application: UIApplication,
        supportedInterfaceOrientationsFor window: UIWindow?
    ) -> UIInterfaceOrientationMask {
        if UIDevice.current.userInterfaceIdiom == .pad { return .all }
        return DownloadPlayer.isOpen ? .allButUpsideDown : .portrait
    }

    /// Tapping a notification carries a `casa://` target in its payload.
    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        if NotificationActions.handle(response, completion: completionHandler) { return }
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
