import Foundation

/*
 * THE SHARE HAND-OFF, extension -> app -> web page. Pure Foundation, so it is
 * compiled into both the app and the CasaShare extension and tested on Linux
 * (ios/LinuxTests/share.sh) as well as in CasaTests.
 *
 *   Share sheet (Safari, Instagram, Photos…)
 *     -> CasaShare.appex builds a SharePayload, writes it to the App Group
 *        (ShareInbox) and opens   casa://share?id=<id>&url=<u>&text=<t>&image=1
 *     -> the app's Router turns that into the web path
 *        /#kitchen/add?url=<u>&text=<t>&image=<id>&share=<id>
 *     -> the page (web/assets, Kitchen "add recipe") reads the hash query.
 *        For `image=<id>` it asks the shell for the bytes over the `casa`
 *        bridge: {type:"sharedImage", id} -> window.casaSharedImage({...}).
 *
 * URL and text travel ON the link, so they work even where the App Group is
 * missing. The App Group copy is what makes images possible and is the
 * fallback when iOS does not let the extension open the app: the next time
 * Casa becomes active it picks the pending share up (ShareHandoff).
 *
 * docs/ops/ios-share-extension.md has the full contract.
 */
struct SharePayload: Codable, Equatable {
    /// Random, URL-safe; names the image file and de-duplicates delivery.
    var id: String
    /// http(s) only. Anything else (file://, a custom scheme) is dropped.
    var url: String?
    /// What was shared as text, minus the URL when the text was only a URL.
    var text: String?
    /// True when `<id>.jpg` was written to the App Group's Share directory.
    var image: Bool
    var created: Date

    init(id: String = SharePayload.newID(), url: String?, text: String?, image: Bool, created: Date = Date()) {
        let n = ShareLink.normalise(url: url, text: text)
        self.id = id
        self.url = n.url
        self.text = n.text
        self.image = image
        self.created = created
    }

    var isEmpty: Bool { url == nil && text == nil && !image }

    static func newID() -> String {
        UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased().prefix(16).description
    }
}

enum ShareLink {
    static let scheme = "casa"
    static let host = "share"
    /// The web route the app opens (built by 53af874f's Kitchen add screen).
    static let webRoute = "kitchen/add"
    /// A long caption still fits on the link; the App Group copy keeps it all.
    static let maxTextOnLink = 2000
    /// Hard cap on what is ever handed on, link or file.
    static let maxText = 20000

    /// RFC 3986 unreserved only: safe in a casa:// query and in a URL
    /// fragment alike, and decoded identically by URLComponents and by the
    /// page's URLSearchParams.
    private static let unreserved: CharacterSet = {
        var s = CharacterSet()
        s.insert(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")
        return s
    }()

    static func encode(_ s: String) -> String {
        s.addingPercentEncoding(withAllowedCharacters: unreserved) ?? ""
    }

    private static func query(_ pairs: [(String, String?)]) -> String {
        pairs.compactMap { k, v in v.map { "\(k)=\(encode($0))" } }.joined(separator: "&")
    }

    /// Extension side: the link that opens the app.
    static func deepLink(for p: SharePayload) -> URL? {
        let text = p.text.map { String($0.prefix(maxTextOnLink)) }
        let q = query([("id", p.id), ("url", p.url), ("text", text), ("image", p.image ? "1" : nil)])
        return URL(string: "\(scheme)://\(host)?\(q)")
    }

    /// App side: what the link says. Nil when it is not a share link.
    static func parse(_ link: URL) -> SharePayload? {
        guard link.scheme == scheme, link.host == host,
              let items = URLComponents(url: link, resolvingAgainstBaseURL: false)?.queryItems else { return nil }
        func v(_ k: String) -> String? { items.first(where: { $0.name == k })?.value }
        guard let id = v("id"), isSafeID(id) else { return nil }
        let p = SharePayload(id: id, url: v("url"), text: v("text"), image: v("image") == "1")
        return p.isEmpty ? nil : p
    }

    /// The path the web shell loads: origin + this. A fragment, not a path,
    /// because the page routes by hash and the server serves one document.
    static func webPath(for p: SharePayload) -> String {
        let q = query([("url", p.url), ("text", p.text), ("image", p.image ? p.id : nil), ("share", p.id)])
        return "/#\(webRoute)?\(q)"
    }

    /// The id becomes a file name: never let a link pick the path.
    static func isSafeID(_ id: String) -> Bool {
        !id.isEmpty && id.count <= 64 && id.unicodeScalars.allSatisfy { CharacterSet.alphanumerics.contains($0) && $0.isASCII }
    }

    /// Only http(s) links are handed on.
    static func webURL(_ s: String?) -> String? {
        guard let s = s?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty,
              let u = URL(string: s), let sc = u.scheme?.lowercased(), sc == "http" || sc == "https",
              u.host != nil else { return nil }
        return s
    }

    /// The first http(s) link inside free text (an Instagram caption, a
    /// message with a recipe link in it). NSRegularExpression, not
    /// NSDataDetector, so it behaves the same on Linux.
    static func firstWebURL(in text: String) -> String? {
        guard let re = try? NSRegularExpression(pattern: #"https?://[^\s<>"'“”]+"#, options: [.caseInsensitive]) else { return nil }
        let ns = text as NSString
        guard let m = re.firstMatch(in: text, range: NSRange(location: 0, length: ns.length)) else { return nil }
        var s = ns.substring(with: m.range)
        // Trailing sentence punctuation is almost never part of the link.
        while let last = s.last, ".,;:!?)]}".contains(last) { s.removeLast() }
        return webURL(s)
    }

    /// One shape for every source: a URL if there is one (given, or found in
    /// the text), and the text only when it says more than the URL.
    static func normalise(url: String?, text: String?) -> (url: String?, text: String?) {
        var u = webURL(url)
        var t = text?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let tt = t, tt.isEmpty { t = nil }
        if u == nil, let tt = t { u = firstWebURL(in: tt) }
        if let tt = t, let uu = u, tt == uu { t = nil }
        if let tt = t, tt.count > maxText { t = String(tt.prefix(maxText)) }
        return (u, t)
    }
}
