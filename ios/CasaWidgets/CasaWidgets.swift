import SwiftUI
import WidgetKit

/// The widget extension: the people glance (Home Screen + Lock Screen) and
/// the heading-home / on-my-way Live Activity. See docs/ios-bundle.md.
@main
struct CasaWidgets: WidgetBundle {
    var body: some Widget {
        GlanceWidget()
        TripLiveActivity()
    }
}
