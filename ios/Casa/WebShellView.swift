import SwiftUI
import UIKit
import WebKit

/// Where the web UI is served from. One origin, so the browser's token never
/// has to cross one.
private let casaOrigin = "https://home.devswartz.com"

struct WebShellView: UIViewRepresentable {
    @ObservedObject var router: Router

    func makeCoordinator() -> Coordinator { Coordinator(router: router) }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()          // persistent: the session survives a relaunch
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []

        // Bridge: the page asks for the APNs token, the shell answers.
        let controller = WKUserContentController()
        controller.add(context.coordinator, name: "casa")
        config.userContentController = controller

        let web = WKWebView(frame: .zero, configuration: config)
        web.allowsBackForwardNavigationGestures = true
        web.scrollView.contentInsetAdjustmentBehavior = .never
        web.isOpaque = false
        web.navigationDelegate = context.coordinator
        context.coordinator.web = web
        web.load(URLRequest(url: URL(string: casaOrigin)!))
        return web
    }

    func updateUIView(_ web: WKWebView, context: Context) {
        context.coordinator.navigate(to: router.path)
    }

    final class Coordinator: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
        weak var web: WKWebView?
        private let router: Router
        private var lastPath = "/"

        init(router: Router) {
            self.router = router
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
        }

        func navigate(to path: String) {
            guard path != lastPath, let web, let url = URL(string: casaOrigin + path) else { return }
            lastPath = path
            web.load(URLRequest(url: url))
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

        func userContentController(
            _ userContentController: WKUserContentController,
            didReceive message: WKScriptMessage
        ) {
            guard let body = message.body as? [String: Any],
                  let kind = body["type"] as? String else { return }
            switch kind {
            case "deviceToken":
                deliverDeviceToken(AppDelegate.deviceTokenHex ?? "")
            default:
                break
            }
        }
    }
}
