import SwiftUI
import UIKit
import WebKit

/// A photo waiting to be sent: re-encoded once, on arrival, like the web composer does.
struct ComposerImage: Identifiable, Equatable {
    let id = UUID()
    let thumb: UIImage
    let jpeg: Data

    /// Downscaled to 1568 px on the long edge and JPEG at 0.86 — the same as
    /// web/assets/app.js shrinkImage, so a 12 MP photo is a few hundred KB.
    init?(_ image: UIImage) {
        let longEdge = max(image.size.width, image.size.height)
        guard longEdge > 0 else { return nil }
        let k = min(1, 1568 / longEdge)
        let size = CGSize(width: (image.size.width * k).rounded(), height: (image.size.height * k).rounded())
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = true
        let scaled = UIGraphicsImageRenderer(size: size, format: format).image { ctx in
            UIColor.white.setFill()
            ctx.fill(CGRect(origin: .zero, size: size))
            image.draw(in: CGRect(origin: .zero, size: size))
        }
        guard let data = scaled.jpegData(compressionQuality: 0.86) else { return nil }
        jpeg = data
        thumb = scaled
    }

    static func == (a: ComposerImage, b: ComposerImage) -> Bool { a.id == b.id }
}

/*
 * The native composer's state. The page decides WHETHER there is a composer
 * and what it may do (`page`); this owns WHAT is in it: the text, the photos,
 * dictation. See ComposerCore.swift and web/assets/app.js `NATIVE_BRIDGE`.
 */
final class ComposerModel: ObservableObject {
    @Published private(set) var page = ComposerPageState.closed
    @Published private(set) var text = ""
    @Published private(set) var images: [ComposerImage] = []
    @Published private(set) var inFlight = false
    /// A one-line note above the bar (the dictation permission hint), shown once.
    @Published private(set) var hint: String?
    /// Bumped to ask the text view to take focus, or to move its cursor.
    @Published private(set) var focusTick = 0
    /// Where the text view should put its cursor after a programmatic change (UTF-16).
    private(set) var pendingCursor: Int?

    let dictation = Dictation()
    weak var web: WKWebView?

    private var book: DraftBook
    private let defaults: UserDefaults
    private var imagesByKey: [String: [ComposerImage]] = [:]
    private var insert: DictationInsert?
    /// The text view's cursor, as it last reported it.
    var cursor = 0

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        book = DraftBook.load(defaults)
        NotificationCenter.default.addObserver(
            forName: UIApplication.willResignActiveNotification, object: nil, queue: .main
        ) { [weak self] _ in self?.stopDictation() }
    }

    var hasContent: Bool { !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !images.isEmpty }
    var sending: Bool { inFlight || page.sending }
    var roomForImages: Int { max(0, page.maxImages - images.count) }

    // MARK: the page

    func apply(_ state: ComposerPageState) {
        let old = page
        guard state.open else {
            stopDictation()
            page = state
            web?.scrollView.keyboardDismissMode = .none
            return
        }
        let switched = !old.open || old.key != state.key
        if switched {
            stopDictation()
            if old.open { imagesByKey[old.key] = images }
            images = imagesByKey[state.key] ?? []
        }
        page = state
        if switched || state.prefill {
            setText(book.opening(state), cursor: nil)
            if state.prefill { focusTick += 1 }
            if text != state.draft { tellPage() }
        }
        web?.scrollView.keyboardDismissMode = .onDrag
        if switched {
            dictation.refresh()
            if dictation.availability == .denied { showDeniedHintOnce() }
        }
    }

    // MARK: editing

    /// Typing, paste, the keyboard's own dictation: anything the person did in the text view.
    func userEdited(_ newText: String, cursor: Int) {
        self.cursor = cursor
        guard newText != text else { return }
        // Hands on the text end a mic dictation: its prefix/suffix no longer describe the draft.
        if insert != nil { stopDictation() }
        text = newText
        saveDraft()
    }

    private func setText(_ newText: String, cursor: Int?) {
        text = newText
        pendingCursor = cursor ?? (newText as NSString).length
        self.cursor = pendingCursor ?? 0
    }

    func takePendingCursor() -> Int? {
        defer { pendingCursor = nil }
        return pendingCursor
    }

    private func saveDraft() {
        guard page.open else { return }
        book.set(text, for: page.key)
        book.save(defaults)
        tellPage()
    }

    /// The page mirrors the draft (its slash menu, its own copy for a browser).
    private func tellPage() {
        guard page.open else { return }
        web?.callAsyncJavaScript(
            "if (window.casaComposer) window.casaComposer.input({ key, text });",
            arguments: ["key": page.key, "text": text], in: nil, in: .page, completionHandler: nil)
    }

    // MARK: photos

    func add(_ picked: [UIImage]) {
        let room = roomForImages
        guard room > 0 else { return }
        let key = page.key
        DispatchQueue.global(qos: .userInitiated).async {
            let ready = picked.prefix(room).compactMap { ComposerImage($0) }
            DispatchQueue.main.async {
                guard self.page.key == key else {
                    self.imagesByKey[key, default: []].append(contentsOf: ready)
                    return
                }
                self.images.append(contentsOf: ready.prefix(self.roomForImages))
            }
        }
    }

    func remove(_ image: ComposerImage) { images.removeAll { $0.id == image.id } }

    // MARK: dictation

    func toggleDictation() {
        if dictation.recording { stopDictation(); return }
        guard page.enabled else { return }
        insert = DictationInsert(text: text, cursor: cursor)
        dictation.start(onText: { [weak self] transcript in
            guard let self, let insert = self.insert else { return }
            let (t, c) = insert.apply(transcript)
            self.setText(t, cursor: c)
            self.saveDraft()
        }, denied: { [weak self] in
            self?.insert = nil
            self?.showDeniedHintOnce()
        })
    }

    func stopDictation() {
        dictation.stop()
        insert = nil
    }

    private func showDeniedHintOnce() {
        let flag = "casa.composer.dictationHintShown"
        guard !defaults.bool(forKey: flag) else { return }
        defaults.set(true, forKey: flag)
        hint = "Dictation needs Microphone and Speech Recognition for Casa in Settings."
        DispatchQueue.main.asyncAfter(deadline: .now() + 5) { [weak self] in self?.hint = nil }
    }

    // MARK: send and stop

    /*
     * Cleared at once, like any chat app; through the page's own send
     * (window.casaComposer.send), which shows a banner on failure; and on
     * failure the text and photos come back, with anything typed since kept.
     */
    func send() {
        guard page.open, page.enabled, !sending, hasContent, let web else { return }
        stopDictation()
        let key = page.key
        let sentText = text
        let sentImages = images
        setText("", cursor: 0)
        images = []
        saveDraft()
        inFlight = true
        let payload: [String: Any] = [
            "key": key,
            "text": sentText,
            "images": sentImages.map { ["mime": "image/jpeg", "data": $0.jpeg.base64EncodedString()] },
        ]
        web.callAsyncJavaScript(
            "return window.casaComposer ? await window.casaComposer.send(p) : false;",
            arguments: ["p": payload], in: nil, in: .page
        ) { [weak self] result in
            guard let self else { return }
            self.inFlight = false
            let ok = (try? result.get()) as? Bool ?? false
            guard !ok else { return }
            if self.page.key == key {
                self.setText(DraftBook.restore(sent: sentText, typedSince: self.text), cursor: nil)
                self.images = sentImages + self.images
                self.saveDraft()
            } else {
                self.book.set(DraftBook.restore(sent: sentText, typedSince: self.book.text(for: key)), for: key)
                self.book.save(self.defaults)
                self.imagesByKey[key] = sentImages + (self.imagesByKey[key] ?? [])
            }
        }
    }

    func interrupt() {
        web?.evaluateJavaScript("window.casaComposer && window.casaComposer.stop()")
    }
}
