import CoreMotion
import Foundation

/*
 * MOTION ACTIVITY, ASKED FOR ON EVERY WAKE — NEVER SUBSCRIBED TO.
 *
 * `startActivityUpdates` only delivers while the app is running in the
 * foreground, which is the one state this collector does not care about. What
 * works from a background wake is `queryActivityStarting(from:to:to:)`: the
 * motion coprocessor keeps its own log whether or not anybody is listening,
 * and a woken app can read the last hour of it in milliseconds. So every wake
 * — a significant change, a geofence edge, a burst tick, a foreground — asks
 * for the recent log and summarises it with the pure
 * `CollectorMotionSummary.summarize`. Nothing here decides anything.
 *
 * PERMISSION. Motion needs `NSMotionUsageDescription` in Info.plist; touching
 * CoreMotion's activity API without it is a privacy-violation CRASH, and it
 * would happen during a background wake where nobody sees it. The key is in
 * Casa/Info.plist (appended, the XcodeGen `info:` trap does not apply because
 * project.yml has no `info:` block), and CollectorBurstPolicyTests asserts it
 * is present in the BUILT app bundle, which is the only check that proves it
 * survived generation.
 *
 * The first query on a `notDetermined` phone is what raises iOS's prompt, so
 * a query is only made in that state when the caller says a person is
 * present (`mayPrompt`, the foreground). A background wake on an undecided
 * phone just reports `notDetermined` and the policy degrades to speed, place
 * and wifi — exactly the behaviour before motion existed.
 *
 * DENIED OR UNAVAILABLE IS REPORTED, NOT ABSORBED. The access state rides on
 * every envelope as `motion` and on every telemetry event, so "the burst
 * didn't end because motion was off" is a fact on the server, not a guess.
 */
@MainActor
final class CollectorMotion {
    static let shared = CollectorMotion()

    private let manager = CMMotionActivityManager()
    /// How far back each wake reads. Long enough that a phone parked for an
    /// hour still has its stationary run on record; CoreMotion keeps days.
    private let window: TimeInterval = 3600
    /// A wake is ~10 s of runtime. If CoreMotion has not answered in this
    /// long, the decision goes ahead without it, as if motion were off.
    private let timeout: TimeInterval = 2

    /// The most recent summary, for the paths that cannot wait for a query
    /// (every live update) and for the envelope.
    private(set) var last: CollectorMotionSummary = .unavailable(.notDetermined)
    /// The last error CoreMotion returned, verbatim and short. Diagnostic.
    private(set) var lastError: String?

    static var access: CollectorMotionAccess {
        guard CMMotionActivityManager.isActivityAvailable() else { return .unavailable }
        switch CMMotionActivityManager.authorizationStatus() {
        case .authorized: return .authorized
        case .denied: return .denied
        case .restricted: return .restricted
        case .notDetermined: return .notDetermined
        @unknown default: return .unavailable
        }
    }

    /// One answer per call, always, and always on the main actor: from the
    /// query, from the timeout, or immediately when there is nothing to ask.
    func sample(mayPrompt: Bool = false,
                _ completion: @escaping @MainActor (CollectorMotionSummary) -> Void) {
        let access = Self.access
        guard access == .authorized || (access == .notDetermined && mayPrompt) else {
            let s = CollectorMotionSummary.unavailable(access)
            last = s
            completion(s)
            return
        }
        let once = Once()
        let now = Date()
        DispatchQueue.main.asyncAfter(deadline: .now() + timeout) {
            MainActor.assumeIsolated {
                guard once.claim() else { return }
                /* Keep whatever we last knew about ACCESS, but nothing about
                   activity: a stale "automotive" must not start a burst. */
                let s = CollectorMotionSummary.unavailable(Self.access == .authorized ? .notDetermined : Self.access)
                completion(s)
            }
        }
        manager.queryActivityStarting(from: now.addingTimeInterval(-window), to: now,
                                      to: OperationQueue.main) { activities, error in
            let samples: [CollectorMotionSample] = (activities ?? []).map { a in
                CollectorMotionSample(start: a.startDate, stationary: a.stationary,
                                      walking: a.walking, running: a.running,
                                      automotive: a.automotive, cycling: a.cycling,
                                      unknown: a.unknown, confidence: a.confidence.rawValue)
            }
            let message = error.map { String($0.localizedDescription.prefix(60)) }
            MainActor.assumeIsolated {
                CollectorMotion.shared.lastError = message
                /* Re-read access: the query may be what just raised and
                   answered the prompt. */
                let s = CollectorMotionSummary.summarize(samples, now: Date(), access: Self.access)
                CollectorMotion.shared.last = s
                guard once.claim() else { return }
                completion(s)
            }
        }
    }
}

/// A one-shot latch for "whichever answers first".
@MainActor
private final class Once {
    private var fired = false
    func claim() -> Bool {
        if fired { return false }
        fired = true
        return true
    }
}
