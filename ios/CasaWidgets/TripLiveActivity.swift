import ActivityKit
import SwiftUI
import WidgetKit

/*
 * "Vida · ~12 min · 38 mph" on the Lock Screen and in the Dynamic Island.
 *
 * Started by a push-to-start from casa (src/live.ts), never locally. FAIL
 * VISIBLY: when the server says `stale`, or iOS marks the activity stale
 * (the server sets `stale-date` = newest fix + 5 min), it reads "no update
 * since 6:02" and shows NO ETA and NO speed: nothing is extrapolated here.
 * The ETA is always "~".
 */
struct TripLiveActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: CasaTripAttributes.self) { ctx in
            TripLockView(attrs: ctx.attributes, state: ctx.state, stale: ctx.isStale)
                .padding()
                .activityBackgroundTint(Color.black.opacity(0.6))
                .widgetURL(URL(string: "casa://map/\(ctx.attributes.subject)"))
        } dynamicIsland: { ctx in
            let t = TripText(attrs: ctx.attributes, state: ctx.state, stale: ctx.isStale)
            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading) { Text(ctx.attributes.name).font(.headline) }
                DynamicIslandExpandedRegion(.trailing) { Text(t.eta).font(.headline) }
                DynamicIslandExpandedRegion(.bottom) { Text(t.detail).font(.caption).foregroundStyle(.secondary) }
            } compactLeading: {
                Text(ctx.attributes.name.prefix(1)).bold()
            } compactTrailing: {
                Text(t.eta)
            } minimal: {
                Text(t.short)
            }
            .widgetURL(URL(string: "casa://map/\(ctx.attributes.subject)"))
        }
    }
}

/// All the words, in one place, so the Lock Screen and the island agree.
struct TripText {
    let attrs: CasaTripAttributes
    let state: CasaTripAttributes.ContentState
    let stale: Bool

    private var since: String {
        state.updated.map { $0.formatted(date: .omitted, time: .shortened) } ?? "a while"
    }
    private var isStale: Bool { stale || state.phase == "stale" }

    var eta: String {
        switch state.phase {
        case "arrived": return "Home"
        case "ended": return "—"
        default:
            if isStale { return "?" }
            return state.eta_min.map { "~\($0) min" } ?? "…"
        }
    }

    var short: String {
        if isStale || state.phase != "driving" { return "•" }
        return state.eta_min.map { "~\($0)" } ?? "…"
    }

    var detail: String {
        switch state.phase {
        case "arrived": return attrs.shared ? "Arrived at \(attrs.to)" : "\(attrs.name) is home"
        case "ended":
            switch state.reason {
            case "timeout": return "Stopped after 2 hours"
            case "paused": return "\(attrs.name) paused sharing"
            case "stopped": return "\(attrs.name) stopped sharing"
            default: return "Ended"
            }
        default:
            if isStale { return "No update since \(since)" }
            var parts: [String] = [attrs.shared ? "On the way to \(attrs.to)" : "Heading home"]
            if let s = state.speed_mph { parts.append("\(s) mph") }
            if state.eta_min == nil, let d = state.dist_mi { parts.append(String(format: "%.1f mi", d)) }
            return parts.joined(separator: " · ")
        }
    }
}

struct TripLockView: View {
    let attrs: CasaTripAttributes
    let state: CasaTripAttributes.ContentState
    let stale: Bool

    var body: some View {
        let t = TripText(attrs: attrs, state: state, stale: stale)
        HStack {
            VStack(alignment: .leading, spacing: 2) {
                Text(attrs.name).font(.headline)
                Text(t.detail).font(.subheadline).foregroundStyle(.secondary)
            }
            Spacer()
            Text(t.eta).font(.title2.bold()).monospacedDigit()
        }
    }
}
