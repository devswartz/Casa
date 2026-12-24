import SwiftUI
import UIKit
import WebKit

/// Where the web UI is served from. One origin, so the browser's token never
/// has to cross one. Not private: the collector needs the same default when it
/// wakes in the background with no webview to ask.
#if DEBUG
/*
 * UNDER THE UI-TEST LAUNCH ARGUMENT THE SHELL MUST NOT TOUCH THE REAL HOUSE.
 *
 * Found by reading CT117's audit log, not by anything failing: run 36's CI job
 * armed the collector, captured a point, and POSTed the fixture credential to
 * https://home.devswartz.com, which correctly refused it four times
 * ("device credential rejected"). Nothing was stored — `location_points` still
 * holds zero non-`ha:` rows — but a CI runner reaching the household's
 * production server is not something anybody designed.
 *
 * The webview was the worse half: it loaded production on EVERY launch, which
 * is more traffic than the uploads were.
 *
 * 127.0.0.1:1 is a closed port, so the webview shows an error page and nothing
 * leaves the runner. The uploader's fallback resolves here too
 * (`CollectorDefaults.origin ?? casaOrigin`), and the harness pins
 * `CollectorDefaults.origin` as well and refuses to store a credential if
 * either resolves anywhere routable — a default is not an assertion.
 */
let casaUITestOrigin = "https://127.0.0.1:1"
let casaOrigin: String = ProcessInfo.processInfo.arguments.contains("-casa-ui-test")
    ? casaUITestOrigin : "https://home.devswartz.com"
#else
let casaOrigin = "https://home.devswartz.com"
#endif

/*
 * The page's own ground (#090c12, web/assets/claude.css and styles.css),
 * painted natively under the web view too.
 *
 * WHY. The web view is not opaque and had no colour of its own, so anywhere
 * WebKit had not painted yet showed what is under it: the SwiftUI host's
 * system background, WHITE whenever the phone is in light mode. The likely
 * source of the white flash between chats (Devon, 2026-12-03; read from the
 * code, not yet seen on a device): opening or leaving a chat shows or hides
 * the native composer bar, the web view is resized under an animation, and
 * any strip WebKit has not repainted yet shows through. A new document (a
 * reload after a deploy, a push opening a chat) does the same before its
 * first paint. Dark under everything, as the app always is.
 */
let casaGround = UIColor(red: 9 / 255, green: 12 / 255, blue: 18 / 255, alpha: 1)

struct WebShellView: UIViewRepresentable {
    @ObservedObject var router: Router
    /// The Claude chat's native input bar (ComposerModel); not observed here, the web view never redraws for it.
    let composer: ComposerModel

    func makeCoordinator() -> Coordinator { Coordinator(router: router, composer: composer) }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()          // persistent: the session survives a relaunch
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []

        // Bridge: the page asks for the APNs token, the shell answers.
        let controller = WKUserContentController()
        controller.add(context.coordinator, name: "casa")
        // The Claude chat's composer; its presence is what tells the page to
        // hide its own input row (web/assets/app.js NATIVE_BRIDGE).
        controller.add(context.coordinator, name: "casaComposer")
        // Audiobooks: its presence is what makes web/assets/books-player.js
        // hand a book to the native player (BookAudio) instead of <audio>.
        controller.add(context.coordinator, name: "casaAudio")
        // Films on the phone: its presence is what makes the page offer
        // Download (web/assets/movies-downloads.js, DownloadManager).
        controller.add(context.coordinator, name: "casaDownloads")
        config.userContentController = controller

        let web = WKWebView(frame: .zero, configuration: config)
        web.allowsBackForwardNavigationGestures = true
        web.scrollView.contentInsetAdjustmentBehavior = .never
        web.isOpaque = false
        web.backgroundColor = casaGround
        web.scrollView.backgroundColor = casaGround
        web.underPageBackgroundColor = casaGround
        web.navigationDelegate = context.coordinator
        context.coordinator.web = web
        DownloadsRoute.shared.reload = { [weak coordinator = context.coordinator] in coordinator?.load() }
        composer.web = web
        web.load(URLRequest(url: URL(string: casaOrigin)!))
        return web
    }

    func updateUIView(_ web: WKWebView, context: Context) {
        context.coordinator.navigate(to: router.path)
    }

    final class Coordinator: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
        weak var web: WKWebView?
        private let router: Router
        private let composer: ComposerModel
        private var lastPath = "/"

        init(router: Router, composer: ComposerModel) {
            self.router = router
            self.composer = composer
            super.init()
            NotificationCenter.default.addObserver(
                forName: .casaOpenURL, object: nil, queue: .main
            ) { [weak self] note in
                if let url = note.object as? URL { self?.router.handle(url) }
            }
            // APNs usually hands over the token AFTER the page has loaded and
            // already asked for it, so push it when it arrives rather than
            // making the web layer poll.
            NotificationCenter.default.addObserver(
                forName: .casaDeviceToken, object: nil, queue: .main
            ) { [weak self] note in
                if let token = note.object as? String { self?.deliverDeviceToken(token) }
            }
            // Same shape for the collector: its state changes on a permission
            // answer, an upload and a background wake, none of which the page
            // can see, so it is pushed rather than polled.
            NotificationCenter.default.addObserver(
                forName: .casaCollectorStatus, object: nil, queue: .main
            ) { [weak self] note in
                if let status = note.object as? [String: Any] { self?.deliverCollectorStatus(status) }
            }
        }

        func navigate(to path: String) {
            guard path != lastPath, let web, let url = URL(string: casaOrigin + path) else { return }
            lastPath = path
            web.load(URLRequest(url: url))
        }

        private var failed: URL?

        /// The page that did not load, again (OfflineView "Try Again").
        func load() {
            guard let url = failed ?? URL(string: casaOrigin + lastPath) else { return }
            web?.load(URLRequest(url: url))
        }

        /// Nothing came back at all: say why instead of showing a black screen.
        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            let e = error as NSError
            // Replaced by a newer load, or handed to another app: not failures.
            if e.domain == NSURLErrorDomain, e.code == NSURLErrorCancelled { return }
            if e.domain == "WebKitErrorDomain" { return }
            #if DEBUG
            // The UI tests load a closed port on purpose and look at the shell itself.
            if ProcessInfo.processInfo.arguments.contains("-casa-ui-test") { return }
            #endif
            failed = e.userInfo[NSURLErrorFailingURLErrorKey] as? URL
            DownloadsRoute.shared.offline = e.localizedDescription
        }

        /// Keep everything on our own origin inside the app; send anything else
        /// (a Jellyfin link, a support page) to Safari rather than trapping the
        /// user in a webview with no chrome.
        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction,
            decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
        ) {
            guard let url = navigationAction.request.url else { return decisionHandler(.allow) }
            // casa:// links inside the page are the app's
            // own: route them here rather than bouncing through iOS.
            if url.scheme == "casa" {
                router.handle(url)
                return decisionHandler(.cancel)
            }
            // The identity provider is a separate origin and must stay in-app,
            // or the passkey ceremony cannot complete.
            // demo.devswartz.com is the reviewer instance: a copy of the app
            // over an invented house, with no credentials for the real one. It
            // stays in-app so App Store review experiences the app rather than
            // a Safari tab.
            let inAppHosts = ["home.devswartz.com", "id.devswartz.com", "demo.devswartz.com"]
            if let host = url.host, inAppHosts.contains(host) || url.scheme == "about" {
                return decisionHandler(.allow)
            }
            if navigationAction.navigationType == .linkActivated {
                UIApplication.shared.open(url)
                return decisionHandler(.cancel)
            }
            decisionHandler(.allow)
        }

        /// A new document (a reload after a deploy, a navigation) has no chat
        /// open until it says so. The drafts stay; only the bar goes.
        func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
            composer.pageReplaced()
            DownloadsRoute.shared.offline = nil
            // Only if a book was ever played: never builds the player here.
            BookAudio.instance?.pageReplaced()
        }

        /// iOS killed the page's web content process (memory pressure, e.g. a
        /// heavy map). WKWebView then shows a blank black view until someone
        /// reloads it, and the user's only way out was force-closing the
        /// app. Reload in place instead: the session cookie survives, and
        /// the page comes back on the same path (didCommit resets the bar).
        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            if webView.url != nil {
                webView.reload()
            } else if let url = URL(string: casaOrigin + lastPath) {
                webView.load(URLRequest(url: url))
            }
        }

        /// Hands the APNs token to the web layer, which owns the session and
        /// so is the only side that can register it. An empty token is
        /// delivered too: the page reads that as "not yet" and waits for the
        /// event. Both values are sanitised because they are interpolated
        /// into JavaScript source, not passed as data.
        func deliverDeviceToken(_ token: String) {
            let safe = token.filter { $0.isHexDigit }
            let name = UIDevice.current.name.filter { $0.isLetter || $0.isNumber || $0 == " " }
            let js = "window.casaDeviceToken=\"\(safe)\";"
                + "window.casaDeviceName=\"\(name)\";"
                + "window.dispatchEvent(new Event(\"casa:devicetoken\"));"
            web?.evaluateJavaScript(js)
        }

        /*
         * The collector's state, pushed into the page. JSON is interpolated as
         * a JS literal rather than a string, so the page gets numbers and
         * booleans instead of having to parse them; every value in it is one
         * this app produced.
         */
        func deliverCollectorStatus(_ status: [String: Any]) {
            guard let data = try? JSONSerialization.data(withJSONObject: status),
                  let json = String(data: data, encoding: .utf8) else { return }
            let js = "window.casaCollector=\(json);"
                + "window.dispatchEvent(new Event(\"casa:collector\"));"
            web?.evaluateJavaScript(js)
        }

        func userContentController(
            _ userContentController: WKUserContentController,
            didReceive message: WKScriptMessage
        ) {
            if message.name == "casaComposer" {
                // Only from our own origin's top frame: a message that is not a
                // well-formed state leaves the bar as it was.
                let host = message.frameInfo.securityOrigin.host
                guard message.frameInfo.isMainFrame,
                      host == URL(string: casaOrigin)?.host || host == "demo.devswartz.com" else { return }
                if let result = ComposerSendResult.parse(message.body) { composer.finishSend(result); return }
                if let state = ComposerPageState.parse(message.body) { composer.apply(state) }
                return
            }
            if message.name == "casaAudio" {
                // Same origin rule as the composer. The player only accepts
                // https URLs on this host, so it cannot be aimed elsewhere.
                let host = message.frameInfo.securityOrigin.host
                guard message.frameInfo.isMainFrame,
                      host == URL(string: casaOrigin)?.host || host == "demo.devswartz.com",
                      let body = message.body as? [String: Any] else { return }
                let audio = BookAudio.shared
                // Events go back as a JS literal; every value in them is one
                // BookAudio produced (numbers, booleans, an error sentence
                // escaped by JSONSerialization).
                audio.emit = { [weak self] json in
                    self?.web?.evaluateJavaScript("window.casaAudioEvent&&window.casaAudioEvent(\(json));")
                }
                audio.handle(body, pageHost: host)
                return
            }
            if message.name == "casaDownloads" {
                // The real house only: the reviewer demo has nothing to download.
                guard message.frameInfo.isMainFrame,
                      message.frameInfo.securityOrigin.host == URL(string: casaOrigin)?.host,
                      let body = message.body as? [String: Any] else { return }
                let downloads = DownloadManager.shared
                downloads.emit = { [weak self] json in
                    self?.web?.evaluateJavaScript("window.casaDownloadsEvent&&window.casaDownloadsEvent(\(json));")
                }
                downloads.handle(body)
                return
            }
            guard let body = message.body as? [String: Any],
                  let kind = body["type"] as? String else { return }
            switch kind {
            case "deviceToken":
                deliverDeviceToken(AppDelegate.deviceTokenHex ?? "")

            /*
             * THE COLLECTOR'S ENROLMENT, and why it comes through here.
             *
             * The device credential is minted by POST /api/v1/devices inside
             * the page's own authenticated session and handed down. The shell
             * never reads `casa_sid` out of the cookie store to do it itself —
             * that cookie can open the front door with one POST, and a
             * location collector has no business holding something that can.
             *
             * The place list arrives the same way, so the credential stays
             * single-purpose: it never needs read access to /api/v1/places.
             *
             *   { type: "collector", enabled: Bool,
             *     credential: "casa1.<id>.<secret>"?,   // only when just minted
             *     origin: "https://home.devswartz.com",
             *     places: [{ id, lat, lon, radius }]? }
             *
             * No message at all is the normal case today: the server refuses
             * to mint for a member whose roster entry does not say so, and the
             * shell then does nothing at all.
             */
            case "collector":
                CollectorController.shared.apply(
                    enabled: (body["enabled"] as? NSNumber)?.boolValue ?? false,
                    credential: body["credential"] as? String,
                    origin: body["origin"] as? String ?? casaOrigin,
                    places: body["places"] as? [[String: Any]]
                )

            /*
             * One step at a time, each after the page has explained itself:
             * "whenInUse" then, separately and later, "always". iOS gives
             * exactly one shot at each dialog, and a prompt with no context is
             * a "Don't Allow".
             */
            case "collectorPermission":
                CollectorController.shared.requestAuthorization(
                    step: body["step"] as? String ?? ""
                )

            case "collectorStatus":
                deliverCollectorStatus(CollectorController.shared.status())

            /*
             * Kitchen -> Add recipe, opened from the share sheet with
             * `image=<id>` in its hash, asks for the photo:
             *   { type: "sharedImage", id: "<id>" }
             * and gets window.casaSharedImage({id, type, base64} | {id, error})
             * plus a "casa:sharedimage" event (ShareHandoff.imageMessage).
             * Same origin rule as the composer: only our own top frame.
             */
            case "sharedImage":
                let host = message.frameInfo.securityOrigin.host
                guard message.frameInfo.isMainFrame,
                      host == URL(string: casaOrigin)?.host || host == "demo.devswartz.com" else { return }
                let json = ShareHandoff.imageMessage(id: body["id"] as? String ?? "")
                web?.evaluateJavaScript("window.casaSharedImage=\(json);"
                    + "window.dispatchEvent(new Event(\"casa:sharedimage\"));")

            default:
                break
            }
        }
    }
}
