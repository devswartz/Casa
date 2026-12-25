import SwiftUI

/*
 * The Downloads screen: this person's titles on this phone. Native, so it works
 * with no connection at all; opened from the page (casaDownloads "open") and
 * offered by itself when casa cannot be loaded (`OfflineView`).
 */
@MainActor
struct DownloadsView: View {
    @ObservedObject private var downloads = DownloadManager.shared
    @Environment(\.dismiss) private var dismiss
    @State private var confirmAll = false

    private var records: [DownloadRecord] { downloads.index.mine }
    private var watched: [DownloadRecord] { records.filter { $0.state == .ready && $0.played } }
    private var used: Int64 { records.reduce(0) { $0 + ($1.bytes ?? 0) } }
    private var unsent: Int { downloads.index.events.filter { $0.person == downloads.index.person }.count }

    var body: some View {
        NavigationStack {
            List {
                if let problem = downloads.problem {
                    Section { Label(problem, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.orange) }
                }
                Section {
                    if records.isEmpty {
                        Text(downloads.index.person == nil
                             ? "Sign in to Casa to see your downloads."
                             : "Nothing downloaded yet. Open a film or an episode in Media and tap Download.")
                            .foregroundStyle(.secondary)
                    }
                    ForEach(records) { r in
                        DownloadRow(record: r)
                            .swipeActions { Button("Delete", role: .destructive) { downloads.delete([r.id]) } }
                    }
                } footer: {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(space)
                        if unsent > 0 {
                            Text("\(unsent == 1 ? "1 watched position waits" : "\(unsent) watched positions wait") to be sent to Casa.")
                        }
                        Text("Downloads go on when you leave Casa, but closing it from the app switcher stops them.")
                    }
                }
                settings
                if !records.isEmpty {
                    Section {
                        if !watched.isEmpty {
                            Button("Delete Watched (\(watched.count))", role: .destructive) { downloads.delete(watched.map(\.id)) }
                        }
                        Button("Delete All", role: .destructive) { confirmAll = true }
                            .confirmationDialog("Delete all your downloads from this phone?", isPresented: $confirmAll, titleVisibility: .visible) {
                                Button("Delete All", role: .destructive) { downloads.delete(records.map(\.id)) }
                            }
                    }
                }
            }
            .navigationTitle("Downloads")
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
        .preferredColorScheme(.dark)
        .onAppear { downloads.foreground() }
    }

    private var space: String {
        let free = downloads.free.map { "\(DownloadRules.size($0)) free on this phone" }
        return ["\(DownloadRules.size(used)) used", free].compactMap { $0 }.joined(separator: " · ")
    }

    private var settings: some View {
        Section {
            Toggle("Download over cellular", isOn: binding(\.cellular))
            Picker("Quality", selection: binding(\.quality)) {
                Text("Standard (1080p)").tag("standard")
                Text("Small (720p)").tag("small")
            }
            Toggle("Delete after watching", isOn: binding(\.deleteWatched))
        } header: { Text("Settings") } footer: {
            Text("Casa shows the size and asks before a large download starts over cellular. A change applies to downloads that have not started yet.")
        }
    }

    private func binding<T>(_ key: WritableKeyPath<DownloadSettings, T>) -> Binding<T> {
        Binding(get: { downloads.index.settings[keyPath: key] },
                set: { value in downloads.setSettings { $0[keyPath: key] = value } })
    }
}

@MainActor
private struct DownloadRow: View {
    let record: DownloadRecord
    private var downloads: DownloadManager { .shared }

    var body: some View {
        HStack(spacing: 12) {
            poster
            VStack(alignment: .leading, spacing: 3) {
                Text(record.name).font(.headline).lineLimit(2)
                if record.isEpisode { Text(record.title).font(.subheadline).lineLimit(1) }
                Text(detail).font(.footnote).foregroundStyle(.secondary)
                if record.state == .downloading || record.state == .paused { ProgressView(value: record.progress) }
                if let reason = record.reason {
                    Text(reason).font(.footnote).foregroundStyle(record.state == .waiting ? Color.secondary : Color.orange)
                }
                if let note = record.note { Text(note).font(.footnote).foregroundStyle(.orange) }
            }
            Spacer(minLength: 0)
            button
        }
        .contentShape(Rectangle())
        .onTapGesture { if record.state == .ready { DownloadPlayer.play(record) } }
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder private var poster: some View {
        if let image = downloads.poster(record.id) {
            Image(uiImage: image).resizable().scaledToFill()
                .frame(width: 52, height: 78).clipShape(RoundedRectangle(cornerRadius: 8))
        } else {
            RoundedRectangle(cornerRadius: 8).fill(.quaternary)
                .frame(width: 52, height: 78).overlay { Image(systemName: "film") }
        }
    }

    private var quality: String {
        record.copied ? "Original video" : record.height.map { "\($0)p" } ?? record.quality.capitalized
    }

    private var detail: String {
        let about = "about \(DownloadRules.size(record.estimatedBytes))"
        switch record.state {
        case .waiting: return "Waiting · \(quality) · \(about)"
        case .downloading: return "Downloading \(Int(record.progress * 100))% · \(quality) · \(about)"
        case .paused: return "Paused at \(Int(record.progress * 100))% · \(quality) · \(about)"
        case .failed: return "Failed · \(quality) · \(about)"
        case .removed: return "Removed by iOS · \(quality)"
        case .ready:
            let left = max(1, Int((record.runtime - record.position) / 60))
            let seen = record.position > 5 ? "\(left) min left" : record.played ? "Watched" : nil
            return [DownloadRules.size(record.bytes ?? record.estimatedBytes), quality, seen].compactMap { $0 }.joined(separator: " · ")
        }
    }

    @ViewBuilder private var button: some View {
        switch record.state {
        case .ready: icon("play.circle.fill", "Play") { DownloadPlayer.play(record) }
        case .downloading: icon("pause.circle", "Pause") { downloads.pause(record.id) }
        case .paused: icon("arrow.down.circle", "Resume") { downloads.resume(record.id) }
        case .failed, .removed: icon("arrow.clockwise.circle", "Download again") { downloads.resume(record.id) }
        case .waiting:
            // "Wait for Wi-Fi" can be taken back; the setting above rules over it.
            if record.wifiOnly, downloads.index.settings.cellular {
                icon("arrow.down.circle", "Download now") { downloads.resume(record.id) }
            }
        }
    }

    private func icon(_ name: String, _ label: String, _ action: @escaping () -> Void) -> some View {
        Button(action: action) { Image(systemName: name).font(.title) }
            .buttonStyle(.borderless)
            .accessibilityLabel(label)
    }
}

/// In place of a blank page when casa cannot be loaded: why, a retry, and what can still be watched.
@MainActor
struct OfflineView: View {
    let reason: String
    @ObservedObject var route: DownloadsRoute

    var body: some View {
        VStack(spacing: 16) {
            Image(systemName: "wifi.slash").font(.largeTitle)
            Text("Casa could not be loaded").font(.title3.bold())
            Text(reason).foregroundStyle(.secondary).multilineTextAlignment(.center)
            Button("Try Again") { route.reload?() }.buttonStyle(.borderedProminent)
            Button("Downloads") { route.showing = true }.buttonStyle(.bordered)
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color(casaGround).ignoresSafeArea())
        .environment(\.colorScheme, .dark)
    }
}
