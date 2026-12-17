import ImageIO
import UIKit
import UniformTypeIdentifiers

/*
 * CasaShare: "Casa" in the share sheet. Takes ONE thing (a link, text, or a
 * photo), hands it to the app and opens the app on Kitchen -> Add recipe.
 * No compose UI: the add screen in the app is where the recipe is checked.
 *
 * Flow (ShareLink.swift has the contract):
 *   1. collect: web URL > text (a URL inside text is lifted out) > image;
 *      an image is kept alongside a URL/text when both are shared.
 *   2. an image is downscaled to 2048 px JPEG straight from the file
 *      (ImageIO thumbnail: a 48 MP photo decoded whole would blow the
 *      extension's ~120 MB memory limit) and written to the App Group.
 *   3. the payload is written to the App Group (fallback), then
 *      casa://share?... is opened.
 *   4. opened -> the sheet closes. Not opened -> it says so and that the
 *      share is waiting for the next time Casa is opened. Nothing usable ->
 *      it says what it accepts. Never a silent close.
 */
final class ShareViewController: UIViewController {
    private let label = UILabel()
    private let done = UIButton(type: .system)
    private var started = false

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = UIColor(red: 9 / 255, green: 12 / 255, blue: 18 / 255, alpha: 1)
        label.textColor = .white
        label.numberOfLines = 0
        label.textAlignment = .center
        label.font = .preferredFont(forTextStyle: .headline)
        label.text = "Opening Casa…"
        done.setTitle("Done", for: .normal)
        done.titleLabel?.font = .preferredFont(forTextStyle: .headline)
        done.isHidden = true
        done.addTarget(self, action: #selector(finish), for: .touchUpInside)
        let stack = UIStackView(arrangedSubviews: [label, done])
        stack.axis = .vertical
        stack.spacing = 20
        stack.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.centerYAnchor.constraint(equalTo: view.centerYAnchor),
            stack.leadingAnchor.constraint(equalTo: view.layoutMarginsGuide.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: view.layoutMarginsGuide.trailingAnchor),
        ])
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        guard !started else { return }
        started = true
        Task { await run() }
    }

    @objc private func finish() {
        extensionContext?.completeRequest(returningItems: nil)
    }

    @MainActor private func say(_ text: String) {
        label.text = text
        done.isHidden = false
    }

    // MARK: - the share

    @MainActor private func run() async {
        let found = await collect()
        let id = SharePayload.newID()
        var hasImage = false
        if let imageURL = found.imageFile {
            guard ShareInbox.available, let dest = ShareInbox.imageFile(id: id) else {
                if found.url == nil && found.text == nil {
                    return say("Photos can't be handed to Casa on this build. Share a link or text instead.")
                }
                // A link with a photo: the link still goes.
                return open(SharePayload(id: id, url: found.url, text: found.text, image: false))
            }
            if Self.writeJPEG(from: imageURL, to: dest) { hasImage = true }
            else if found.url == nil && found.text == nil { return say("Casa couldn't read that photo.") }
        }
        let p = SharePayload(id: id, url: found.url, text: found.text, image: hasImage)
        if p.isEmpty { return say("Casa can add a recipe from a link, some text or a photo. There was none of those here.") }
        ShareInbox.sweep()
        open(p)
    }

    @MainActor private func open(_ p: SharePayload) {
        // Saved first: if the app cannot be opened from here, it picks this
        // up the next time it becomes active (ShareHandoff.deliverPending).
        let saved = (try? ShareInbox.savePending(p)) != nil
        guard let link = ShareLink.deepLink(for: p) else { return say("Casa couldn't build a link for that.") }
        openApp(link) { [weak self] ok in
            guard let self else { return }
            if ok { self.finish(); return }
            self.say(saved
                ? "Saved. Open Casa to finish adding it."
                : "iOS didn't let Casa open from here. Copy the link and add it in Casa → Kitchen.")
        }
    }

    /*
     * Opening the containing app. `extensionContext.open` only works for
     * Today/widget extensions; for a share extension it answers false. The
     * route that works (iOS 17 and 18) is UIApplication's
     * open(_:options:completionHandler:) found on the responder chain. That
     * method is marked unavailable to extensions at COMPILE time, so it is
     * called through the Objective-C runtime; if the selector ever stops
     * answering, this reports false and the App Group fallback above takes
     * over. See docs/ops/ios-share-extension.md "Opening the app".
     */
    private func openApp(_ url: URL, completion: @escaping (Bool) -> Void) {
        let sel = NSSelectorFromString("openURL:options:completionHandler:")
        var r: UIResponder? = self
        while let cur = r {
            if cur.isKind(of: UIApplication.self), cur.responds(to: sel), let imp = cur.method(for: sel) {
                typealias Fn = @convention(c) (AnyObject, Selector, NSURL, NSDictionary, (@convention(block) (Bool) -> Void)?) -> Void
                let fn = unsafeBitCast(imp, to: Fn.self)
                let block: @convention(block) (Bool) -> Void = { ok in DispatchQueue.main.async { completion(ok) } }
                fn(cur, sel, url as NSURL, NSDictionary(), block)
                return
            }
            r = cur.next
        }
        extensionContext?.open(url) { ok in DispatchQueue.main.async { completion(ok) } }
    }

    // MARK: - reading the attachments

    private struct Found {
        var url: String?
        var text: String?
        var imageFile: URL?
    }

    private func collect() async -> Found {
        var f = Found()
        let items = (extensionContext?.inputItems as? [NSExtensionItem]) ?? []
        for item in items {
            for provider in item.attachments ?? [] {
                if f.url == nil, provider.hasItemConformingToTypeIdentifier(UTType.url.identifier),
                   let u = await loadURL(provider) {
                    if u.isFileURL {
                        if f.imageFile == nil, let t = UTType(filenameExtension: u.pathExtension), t.conforms(to: .image) {
                            f.imageFile = await copyToTemp(u)
                        }
                    } else if let s = ShareLink.webURL(u.absoluteString) {
                        f.url = s
                    }
                    continue
                }
                if f.text == nil, provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier),
                   let t = await loadText(provider) {
                    f.text = t
                    continue
                }
                if f.imageFile == nil, provider.hasItemConformingToTypeIdentifier(UTType.image.identifier) {
                    f.imageFile = await loadImageFile(provider)
                }
            }
            // Some apps (Instagram among them) put the caption here rather
            // than in an attachment.
            if f.text == nil, let t = item.attributedContentText?.string, !t.isEmpty { f.text = t }
        }
        return f
    }

    private func loadURL(_ p: NSItemProvider) async -> URL? {
        await withCheckedContinuation { c in
            p.loadItem(forTypeIdentifier: UTType.url.identifier, options: nil) { item, _ in
                if let u = item as? URL { return c.resume(returning: u) }
                if let d = item as? Data, let u = URL(dataRepresentation: d, relativeTo: nil) { return c.resume(returning: u) }
                if let s = item as? String { return c.resume(returning: URL(string: s)) }
                c.resume(returning: nil)
            }
        }
    }

    private func loadText(_ p: NSItemProvider) async -> String? {
        await withCheckedContinuation { c in
            p.loadItem(forTypeIdentifier: UTType.plainText.identifier, options: nil) { item, _ in
                if let s = item as? String { return c.resume(returning: s) }
                if let a = item as? NSAttributedString { return c.resume(returning: a.string) }
                if let d = item as? Data { return c.resume(returning: String(data: d, encoding: .utf8)) }
                c.resume(returning: nil)
            }
        }
    }

    /// The file the provider hands over is deleted when its handler returns,
    /// so it is copied out first.
    private func loadImageFile(_ p: NSItemProvider) async -> URL? {
        await withCheckedContinuation { c in
            p.loadFileRepresentation(forTypeIdentifier: UTType.image.identifier) { url, _ in
                c.resume(returning: url.flatMap { Self.copyToTempSync($0) })
            }
        }
    }

    private func copyToTemp(_ u: URL) async -> URL? {
        let scoped = u.startAccessingSecurityScopedResource()
        defer { if scoped { u.stopAccessingSecurityScopedResource() } }
        return Self.copyToTempSync(u)
    }

    private static func copyToTempSync(_ u: URL) -> URL? {
        let dest = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString)
            .appendingPathExtension(u.pathExtension.isEmpty ? "img" : u.pathExtension)
        do { try FileManager.default.copyItem(at: u, to: dest); return dest } catch { return nil }
    }

    /// 2048 px on the long side, JPEG 0.85: about 0.5-1.5 MB, well under the
    /// server's 12 MB photo-import limit, and enough to read a recipe card.
    static func writeJPEG(from src: URL, to dest: URL) -> Bool {
        defer { try? FileManager.default.removeItem(at: src) }
        guard let source = CGImageSourceCreateWithURL(src as CFURL, nil) else { return false }
        let opts: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: 2048,
        ]
        guard let cg = CGImageSourceCreateThumbnailAtIndex(source, 0, opts as CFDictionary),
              let data = UIImage(cgImage: cg).jpegData(compressionQuality: 0.85) else { return false }
        do { try data.write(to: dest, options: .atomic); return true } catch { return false }
    }
}
