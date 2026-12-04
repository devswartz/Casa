import AppIntents
import SwiftUI
import WidgetKit

/*
 * "Vida · at Work since 8:12 · 54%" / "Miley · Home · 41%".
 *
 * Words come from the server (src/glance.ts) so the widget, the Lock Screen
 * and Siri say the same thing. The widget adds exactly one thing of its own:
 * when the copy it is drawing is older than 30 minutes (the server could not
 * be reached), it says "as of 6:02" instead of passing old data off as now.
 */
struct GlanceConfig: WidgetConfigurationIntent {
    static var title: LocalizedStringResource = "People"
    static var description = IntentDescription("Where your partner and Miley are.")

    @Parameter(title: "Hide place names", default: false)
    var hidePlaces: Bool
}

struct GlanceEntry: TimelineEntry {
    let date: Date
    let glance: Glance?
    let error: String?
    let hidePlaces: Bool
}

struct GlanceProvider: AppIntentTimelineProvider {
    func placeholder(in context: Context) -> GlanceEntry {
        GlanceEntry(date: .now, glance: nil, error: nil, hidePlaces: false)
    }

    func snapshot(for configuration: GlanceConfig, in context: Context) async -> GlanceEntry {
        GlanceEntry(date: .now, glance: GlanceClient.cached(), error: nil, hidePlaces: configuration.hidePlaces)
    }

    func timeline(for configuration: GlanceConfig, in context: Context) async -> Timeline<GlanceEntry> {
        var glance = GlanceClient.cached()
        var failure: String?
        do { glance = try await GlanceClient.fetch() } catch { failure = error.localizedDescription }
        let entry = GlanceEntry(date: .now, glance: glance, error: failure, hidePlaces: configuration.hidePlaces)
        // Someone heading home changes by the minute; otherwise 15 minutes.
        // The app also reloads on every push and every activation.
        let moving = glance?.people.contains { $0.heading_home != nil } ?? false
        return Timeline(entries: [entry], policy: .after(.now.addingTimeInterval(moving ? 120 : 900)))
    }
}

struct GlanceWidget: Widget {
    var body: some WidgetConfiguration {
        AppIntentConfiguration(kind: "CasaGlance", intent: GlanceConfig.self, provider: GlanceProvider()) { entry in
            GlanceView(entry: entry)
                .containerBackground(.fill.tertiary, for: .widget)
                .widgetURL(URL(string: "casa://map"))
        }
        .configurationDisplayName("People")
        .description("Your partner first, then Miley, then you.")
        .supportedFamilies([.systemSmall, .systemMedium, .accessoryCircular, .accessoryRectangular, .accessoryInline])
    }
}

struct GlanceView: View {
    @Environment(\.widgetFamily) private var family
    let entry: GlanceEntry

    private var people: [GlancePerson] {
        (entry.glance?.people ?? []).filter { !$0.is_me }
    }

    /// The Lock Screen honours "hide place names"; the Home Screen does too when set.
    private func line(_ p: GlancePerson) -> String { entry.hidePlaces ? p.line_private : p.line }

    private var oldNote: String? {
        guard let g = entry.glance, entry.date.timeIntervalSince(g.asOf) > 30 * 60 else { return nil }
        return "as of " + g.asOf.formatted(date: .omitted, time: .shortened)
    }

    var body: some View {
        if entry.glance == nil {
            Text(entry.error ?? "Open Casa once to set up").font(.caption).foregroundStyle(.secondary)
        } else {
            switch family {
            case .accessoryCircular: circular
            case .accessoryInline: Text(people.first.map { "\($0.firstName) · \(line($0))" } ?? "Casa")
            case .accessoryRectangular: rows(limit: 2, font: .caption)
            case .systemSmall: rows(limit: 2, font: .caption)
            default: rows(limit: 3, font: .callout)
            }
        }
    }

    @ViewBuilder private var circular: some View {
        if let p = people.first {
            VStack(spacing: 0) {
                Text(p.firstName.prefix(4)).font(.caption2.bold())
                if let eta = p.heading_home?.eta_min { Text("~\(eta)m").font(.caption2) }
                else if let b = p.battery { Text("\(Int(b.rounded()))%").font(.caption2) }
            }
        }
    }

    private func rows(limit: Int, font: Font) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            ForEach(people.prefix(limit)) { p in
                VStack(alignment: .leading, spacing: 0) {
                    Text(p.firstName).font(font.bold())
                    Text(line(p)).font(font).foregroundStyle(p.stale ? .secondary : .primary).lineLimit(2)
                }
            }
            if let note = oldNote { Text(note).font(.caption2).foregroundStyle(.orange) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
