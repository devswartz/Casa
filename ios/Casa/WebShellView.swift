import SwiftUI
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
            let inAppHosts = ["home.devswartz.com", "id.devswartz.com"]
            if let host = url.host, inAppHosts.contains(host) || url.scheme == "about" {
                return decisionHandler(.allow)
            }
            if navigationAction.navigationType == .linkActivated {
                UIApplication.shared.open(url)
                return decisionHandler(.cancel)
            }
            decisionHandler(.allow)
        }

        func userContentController(
            _ userContentController: WKUserContentController,
            didReceive message: WKScriptMessage
        ) {
            guard let body = message.body as? [String: Any],
                  let kind = body["type"] as? String else { return }
            switch kind {
            case "deviceToken":
                let token = AppDelegate.deviceTokenHex ?? ""
                web?.evaluateJavaScript("window.casaDeviceToken=\"\(token)\";window.dispatchEvent(new Event(\"casa:devicetoken\"))")
            default:
                break
            }
        }
    }
}
