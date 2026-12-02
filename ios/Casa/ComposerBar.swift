import PhotosUI
import SwiftUI
import UIKit

/*
 * The Claude chat's input bar, drawn natively while a chat is open (see
 * ComposerModel). It sits BELOW the web view, not over it: the shell's layout
 * (CasaApp) shrinks the web view to end at the bar's top edge, and the bar
 * rides on the keyboard, so neither covers the conversation and the page,
 * which follows its latest message on a resize, never jumps.
 *
 *   [ + ]  [ text ……………………… ]  [stop]  [mic | send]
 *
 * The mic is always there, so dictation can add to a draft; Send joins it
 * once there is something to send. Colours are the web composer's (claude.css).
 */
struct ComposerBar: View {
    @ObservedObject var model: ComposerModel
    @ObservedObject var dictation: Dictation
    @State private var textHeight: CGFloat = 40
    @State private var showPhotos = false
    @State private var showCamera = false
    @State private var picked: [PhotosPickerItem] = []

    static let accent = Color(red: 0.894, green: 0.510, blue: 0.346)   // hsl(18 72% 62%)
    static let accentInk = Color(red: 0.102, green: 0.051, blue: 0.027) // #1a0d07
    static let barColor = Color(red: 0.078, green: 0.094, blue: 0.125)  // #141820
    static let field = Color.white.opacity(0.08)

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let hint = model.hint {
                Text(hint).font(.footnote).foregroundStyle(Color.white.opacity(0.7)).padding(.horizontal, 4)
            }
            if !model.images.isEmpty { thumbs }
            HStack(alignment: .bottom, spacing: 7) {
                attach
                ZStack(alignment: .topLeading) {
                    ComposerTextView(model: model, height: $textHeight)
                    if model.text.isEmpty {
                        Text(model.page.placeholder)
                            .font(.system(size: 17))
                            .foregroundStyle(Color.white.opacity(0.42))
                            .padding(.horizontal, 14).padding(.vertical, 10)
                            .lineLimit(1)
                            .allowsHitTesting(false)
                    }
                }
                .frame(height: textHeight)
                .background(RoundedRectangle(cornerRadius: 20, style: .continuous).fill(Self.field))
                if model.page.busy {
                    circle(system: "stop.fill", fill: Color(red: 0.85, green: 0.27, blue: 0.20), ink: .white) { model.interrupt() }
                        .accessibilityLabel("Interrupt")
                }
                mic
                if model.hasContent { send }
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        // No top rule of its own: the page's chips strip, when there is one,
        // sits directly above in the same colour and carries the hairline.
        .background(Self.barColor.ignoresSafeArea(edges: .bottom))
        .opacity(model.page.enabled ? 1 : 0.7)
        .environment(\.colorScheme, .dark)
        .animation(.easeOut(duration: 0.15), value: model.hasContent)
        .photosPicker(isPresented: $showPhotos, selection: $picked,
                      maxSelectionCount: max(1, model.roomForImages), matching: .images)
        .onChange(of: picked) { _, items in load(items) }
        .fullScreenCover(isPresented: $showCamera) {
            CameraPicker { model.add([$0]) }.ignoresSafeArea()
        }
    }

    private var attach: some View {
        Menu {
            Button { showPhotos = true } label: { Label("Photo Library", systemImage: "photo.on.rectangle") }
            if UIImagePickerController.isSourceTypeAvailable(.camera) {
                Button { showCamera = true } label: { Label("Take Photo", systemImage: "camera") }
            }
        } label: {
            Image(systemName: "plus")
                .font(.system(size: 18, weight: .semibold))
                .foregroundStyle(Color.white.opacity(0.85))
                .frame(width: 40, height: 40)
                .background(Circle().fill(Self.field))
        }
        .disabled(!model.page.canAttach || model.roomForImages == 0)
        .opacity(model.page.canAttach ? 1 : 0.4)
        .accessibilityLabel("Attach a photo")
    }

    private var mic: some View {
        let denied = dictation.availability == .denied
        let on = dictation.recording
        return Button { model.toggleDictation() } label: {
            Image(systemName: on ? "mic.fill" : "mic")
                .font(.system(size: 18, weight: .semibold))
                .foregroundStyle(on ? Self.accentInk : Color.white.opacity(0.85))
                .frame(width: 40, height: 40)
                .background(Circle().fill(on ? Self.accent : Self.field))
                .background(
                    Circle().fill(Self.accent.opacity(0.35))
                        .scaleEffect(on ? 1 + dictation.level * 0.45 : 1)
                        .animation(.easeOut(duration: 0.12), value: dictation.level)
                )
        }
        // Dimmed, not disabled, when refused: a tap says why (DictationProblem.denied).
        .disabled(!model.page.enabled)
        .opacity(denied ? 0.35 : 1)
        .accessibilityLabel(on ? "Stop dictation" : "Dictate")
    }

    private var send: some View {
        Button { model.send() } label: {
            ZStack {
                Circle().fill(Self.accent)
                if model.sending {
                    ProgressView().tint(Self.accentInk)
                } else {
                    Image(systemName: "arrow.up").font(.system(size: 18, weight: .bold)).foregroundStyle(Self.accentInk)
                }
            }
            .frame(width: 40, height: 40)
        }
        .disabled(!model.page.enabled || model.sending)
        .opacity(model.page.enabled ? 1 : 0.35)
        .accessibilityLabel(model.sending ? "Sending" : "Send")
    }

    private func circle(system: String, fill: Color, ink: Color, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: system)
                .font(.system(size: 16, weight: .bold))
                .foregroundStyle(ink)
                .frame(width: 40, height: 40)
                .background(Circle().fill(fill))
        }
    }

    private var thumbs: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(model.images) { img in
                    Image(uiImage: img.thumb)
                        .resizable().scaledToFill()
                        .frame(width: 56, height: 56)
                        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                        .overlay(alignment: .topTrailing) {
                            Button { model.remove(img) } label: {
                                Image(systemName: "xmark.circle.fill")
                                    .font(.system(size: 18))
                                    .symbolRenderingMode(.palette)
                                    .foregroundStyle(Color.white, Color.black.opacity(0.6))
                            }
                            .offset(x: 6, y: -6)
                            .accessibilityLabel("Remove photo")
                        }
                }
            }
            .padding(.top, 6).padding(.horizontal, 4)
        }
    }

    private func load(_ items: [PhotosPickerItem]) {
        guard !items.isEmpty else { return }
        picked = []
        Task {
            var out: [UIImage] = []
            for item in items {
                if let data = try? await item.loadTransferable(type: Data.self), let img = UIImage(data: data) {
                    out.append(img)
                }
            }
            await MainActor.run { model.add(out) }
        }
    }
}

/// A UITextView, because SwiftUI's TextField on iOS 17 cannot report the
/// cursor, and dictation lands at the cursor. Real keyboard, autocorrect,
/// the keyboard's dictation key and paste (including a pasted photo).
struct ComposerTextView: UIViewRepresentable {
    @ObservedObject var model: ComposerModel
    @Binding var height: CGFloat

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> PastingTextView {
        let v = PastingTextView()
        v.delegate = context.coordinator
        v.font = .systemFont(ofSize: 17)
        v.adjustsFontForContentSizeCategory = false
        v.backgroundColor = .clear
        v.textColor = UIColor(white: 0.965, alpha: 1)
        v.tintColor = UIColor(ComposerBar.accent)
        v.keyboardAppearance = .dark
        v.textContainerInset = UIEdgeInsets(top: 10, left: 9, bottom: 10, right: 9)
        v.isScrollEnabled = true
        v.text = model.text
        v.onPasteImages = { [weak model] images in model?.add(images) }
        v.onLayout = { [weak coordinator = context.coordinator] tv in coordinator?.measure(tv) }
        return v
    }

    func updateUIView(_ v: PastingTextView, context: Context) {
        let c = context.coordinator
        c.parent = self
        // Only a programmatic change (dictation, a cleared or restored draft,
        // another chat) differs here; typing has already updated the model.
        if v.text != model.text {
            v.text = model.text
            c.measure(v)
        }
        if let at = model.takePendingCursor() {
            let len = (v.text as NSString).length
            v.selectedRange = NSRange(location: min(max(at, 0), len), length: 0)
        }
        v.isEditable = model.page.enabled
        if c.focusTick != model.focusTick {
            c.focusTick = model.focusTick
            if model.page.enabled { DispatchQueue.main.async { v.becomeFirstResponder() } }
        }
    }

    final class Coordinator: NSObject, UITextViewDelegate {
        var parent: ComposerTextView
        var focusTick = 0

        init(_ parent: ComposerTextView) {
            self.parent = parent
            focusTick = parent.model.focusTick
        }

        func textViewDidChange(_ tv: UITextView) {
            parent.model.userEdited(tv.text, cursor: tv.selectedRange.location)
            measure(tv)
        }

        func textViewDidChangeSelection(_ tv: UITextView) {
            parent.model.cursor = tv.selectedRange.location
        }

        /// One line to about six, then it scrolls.
        func measure(_ tv: UITextView) {
            guard tv.bounds.width > 0 else { return }
            let fit = tv.sizeThatFits(CGSize(width: tv.bounds.width, height: .greatestFiniteMagnitude)).height
            let h = min(max(fit.rounded(.up), 40), 150)
            guard abs(parent.height - h) > 0.5 else { return }
            DispatchQueue.main.async { self.parent.height = h }
        }
    }
}

final class PastingTextView: UITextView {
    var onPasteImages: (([UIImage]) -> Void)?
    var onLayout: ((UITextView) -> Void)?

    override func layoutSubviews() {
        super.layoutSubviews()
        onLayout?(self)
    }

    override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
        if action == #selector(paste(_:)), isEditable, UIPasteboard.general.hasImages { return true }
        return super.canPerformAction(action, withSender: sender)
    }

    /// A copied photo becomes an attachment; text pastes as text.
    override func paste(_ sender: Any?) {
        let pb = UIPasteboard.general
        if pb.hasImages, !pb.hasStrings, let images = pb.images, !images.isEmpty {
            onPasteImages?(images)
            return
        }
        super.paste(sender)
    }
}

/// The camera, for "Take Photo".
struct CameraPicker: UIViewControllerRepresentable {
    let onImage: (UIImage) -> Void
    @Environment(\.dismiss) private var dismiss

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let p = UIImagePickerController()
        p.sourceType = .camera
        p.delegate = context.coordinator
        return p
    }

    func updateUIViewController(_ controller: UIImagePickerController, context: Context) {}

    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let parent: CameraPicker
        init(_ parent: CameraPicker) { self.parent = parent }

        func imagePickerController(_ picker: UIImagePickerController,
                                   didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            if let image = info[.originalImage] as? UIImage { parent.onImage(image) }
            parent.dismiss()
        }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { parent.dismiss() }
    }
}
