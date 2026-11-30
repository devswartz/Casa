import CoreLocation
import Foundation

/*
 * WHEN A BURST STARTS, WHEN IT ENDS, AND WHY — AS VALUES.
 *
 * Added 2026-11-30 (branch drive-detection) after a day of drives in which
 * bursts failed to start on three of five, one burst sat parked at Work for
 * 94 minutes past a 45-minute cap, and the server could say nothing about why.
 * Everything that DECIDES lives here, pure: no CoreLocation managers, no
 * CoreMotion, no UIKit, no main actor, no clock of its own. The controller
 * gathers the inputs, asks, and does what it is told — and records the answer
 * as a telemetry event, so the next drive's analysis reads a reason instead of
 * reverse-engineering one from the gaps. CollectorBurstPolicyTests pins it.
 *
 * ============================================================ THE ORDER ===
 *
 * Starting a burst, highest priority first. The order IS the design:
 *
 *   1. an explicit edge — the dynamic departure geofence, or a saved place's
 *      geofence — starts one. Leaving is the strongest signal there is.
 *   2. a VALID travelling speed starts one, and is read before anything else
 *      that could argue the phone is at rest. Unchanged from CollectorCadence.
 *   3. motion `automotive` at medium/high confidence starts one. It outranks a
 *      saved place (a car pulling out of the driveway is inside the home
 *      geofence) and it outranks wifi (cars have hotspots).
 *   4. inside a saved place: no burst. Unchanged.
 *   5. motion says sustained, non-automotive stationary: no burst.
 *   6. wifi, ONLY on a phone whose valid speed says it is at rest: no burst.
 *      The car-hotspot rule, unchanged and not relaxable: wifi is a tiebreaker
 *      on a phone already judged not travelling, and it is read last.
 *   7. otherwise a burst, as before — a speedless fix in open country may well
 *      be a car, and one bounded session is the cheap side of that bet.
 *
 * With motion unavailable or denied, (3) and (5) can never fire and the rule
 * is exactly `CollectorCadence.shouldStartBurst` — degrade to the old
 * behaviour, never to something new. A test enumerates that equivalence.
 *
 * Reviewing a RUNNING burst, on every wake and every tick, by WALL CLOCK:
 *
 *   a. past the cap (measured from the start of the CHAIN, which a stall
 *      restart does not reset): roll over if still moving, else end.
 *   b. motion says sustained stationary and speed does not say travelling: end.
 *   c. the stream sent `isStationary` (Apple's Automatic Pause) and nothing
 *      non-stationary since, for the grace period: end.
 *   d. the stream has gone quiet. After a stationary update that silence IS
 *      the pause, so end. Otherwise it is a stall: restart, bounded.
 *   e. a fresh burst whose stream has never yielded once inside
 *      `firstUpdateDeadline`: restart once, early. See below.
 *
 * ================================================== WHY "WALL CLOCK" ===
 *
 * THE 94-MINUTE BURST AT WORK. Three things, each necessary:
 *
 *  - `noteStationary` needed TWO stationary updates 300 s apart. Apple's
 *    liveUpdates sends exactly ONE: "When pause is triggered, we will send an
 *    update with a non-nil location and isStationary flag marked as True" and
 *    then nothing until the device moves (WWDC23 session 10180). So the
 *    stationary end was unreachable by construction. Dead code, as suspected.
 *  - The silence that followed tripped the watchdog's STALL path, which
 *    restarted the burst — and `startBurst` re-armed a fresh 45-minute cap
 *    every time. A stall restart reset the cap, so the cap never bound.
 *  - Every timer was a `Task.sleep`, which only fires while the process runs.
 *    A suspended app never ran them; an overdue cap fired whenever iOS next
 *    happened to give the app time.
 *
 * So the review is a function of timestamps, run on every wake, and its
 * deadlines are compared against `Date()` rather than waited for.
 *
 * ======================================== THE EARLY FIRST-UPDATE RESTART ===
 *
 * A HYPOTHESIS, LABELLED AS ONE. On 2026-11-30 the 14:19 and 15:32 bursts
 * (started from significant-change wakes at 16.8 and 10.6 m/s) produced no
 * burst rows; the 14:30 burst — which in the data looks like the watchdog's
 * stall restart ten minutes after 14:19 — delivered 11-second fixes at once.
 * And during the dead window the significant-change fixes were GPS-grade
 * (2.0 m, valid speed), so a GPS session existed while nothing reached the
 * app. A first live update normally arrives within seconds; a burst with none
 * after `firstUpdateDeadline` is restarted on the next wake rather than after
 * the ten-minute stall. It spends the same stall budget, so it is bounded.
 * Whether it helps is exactly what the telemetry will show.
 */

// MARK: - motion, as plain values

/// What the phone may know about motion. `unavailable` covers both "this
/// hardware has no coprocessor" and the simulator; `denied`/`restricted` are
/// the person's or a profile's answer. Reported on the envelope as itself.
enum CollectorMotionAccess: String, Equatable {
    case authorized
    case denied
    case restricted
    case notDetermined
    case unavailable
}

/// One `CMMotionActivity`, flattened so a test can construct it.
/// `confidence`: 0 low, 1 medium, 2 high — CMMotionActivityConfidence's raw values.
struct CollectorMotionSample: Equatable {
    var start: Date
    var stationary = false
    var walking = false
    var running = false
    var automotive = false
    var cycling = false
    var unknown = false
    var confidence = 0

    /// The one word the envelope and the events carry. Automotive wins because
    /// iOS reports `automotive && stationary` for a car stopped at a light, and
    /// that is a car, not a parked phone.
    var label: String {
        if automotive { return "automotive" }
        if cycling { return "cycling" }
        if running { return "running" }
        if walking { return "walking" }
        if stationary { return "stationary" }
        return "unknown"
    }
}

/// The question the policy actually asks of motion, answered once per wake.
struct CollectorMotionSummary: Equatable {
    var access: CollectorMotionAccess
    /// The activity in effect now, or nil when there is none to read.
    var current: String?
    var currentConfidence: Int?
    /// An automotive activity at medium/high confidence was in effect at some
    /// moment inside the recency window.
    var automotive: Bool
    /// The start of the uninterrupted run of medium/high, NON-automotive,
    /// non-moving stationary activity that reaches up to now. Nil if the
    /// current activity is anything else.
    var stationarySince: Date?

    static func unavailable(_ access: CollectorMotionAccess) -> CollectorMotionSummary {
        CollectorMotionSummary(access: access, current: nil, currentConfidence: nil,
                               automotive: false, stationarySince: nil)
    }

    /// Only authorized motion is ever a decision input.
    var usable: Bool { access == .authorized }

    func sustainedStationary(now: Date, for duration: TimeInterval) -> Bool {
        guard usable, !automotive, let since = stationarySince else { return false }
        return now.timeIntervalSince(since) >= duration
    }

    /*
     * Turn the activity log into the summary.
     *
     * CoreMotion hands back TRANSITIONS: each activity is in effect from its
     * own start until the next one starts (the last one, until now). So
     * "automotive recently" means an automotive activity whose in-effect
     * interval overlaps [now - recency, now], not one that STARTED recently —
     * a drive that began twenty minutes ago is still a drive.
     */
    static func summarize(_ samples: [CollectorMotionSample], now: Date,
                          access: CollectorMotionAccess,
                          automotiveRecency: TimeInterval = 120,
                          minConfidence: Int = 1) -> CollectorMotionSummary {
        guard access == .authorized else { return .unavailable(access) }
        let s = samples.filter { $0.start <= now }.sorted { $0.start < $1.start }
        guard let last = s.last else {
            return CollectorMotionSummary(access: access, current: nil, currentConfidence: nil,
                                          automotive: false, stationarySince: nil)
        }
        var automotive = false
        for (i, a) in s.enumerated() where a.automotive && a.confidence >= minConfidence {
            let end = i + 1 < s.count ? s[i + 1].start : now
            if end >= now.addingTimeInterval(-automotiveRecency) { automotive = true; break }
        }
        func restful(_ a: CollectorMotionSample) -> Bool {
            a.stationary && !a.automotive && !a.walking && !a.running && !a.cycling
                && a.confidence >= minConfidence
        }
        var since: Date?
        for a in s.reversed() {
            guard restful(a) else { break }
            since = a.start
        }
        return CollectorMotionSummary(access: access, current: last.label,
                                      currentConfidence: last.confidence,
                                      automotive: automotive, stationarySince: since)
    }
}

// MARK: - the policy

struct CollectorBurstPolicy {
    static let standard = CollectorBurstPolicy()

    var cadence = CollectorCadence.standard
    /// Bounds a leaked session. From the start of the chain; see the header.
    var cap: TimeInterval = 45 * 60
    /// Silence from a stream that last said it was MOVING, before a restart.
    var stall: TimeInterval = 600
    /// How long "stationary" must hold — from motion, or from the stream's own
    /// pause notice — before a burst is ended. One stationary reading is a red
    /// light, not an arrival.
    var stationaryGrace: TimeInterval = 300
    /// A fresh stream that has yielded nothing by now is restarted early.
    var firstUpdateDeadline: TimeInterval = 90
    /// A fix older than this says nothing about speed now.
    var freshFix: TimeInterval = 120

    /// What woke the decision. Edges are their own reasons; everything else is
    /// judged on the evidence.
    enum Trigger: Equatable {
        case departureExit
        case placeExit(String)
        case significantChange
        case foreground
        case tick
    }

    struct Evidence: Equatable {
        var now: Date
        /// A VALID speed (>= 0) from a fresh fix, or nil. -1 must already be nil.
        var speed: CLLocationSpeed?
        var insideAKnownPlace: Bool
        var onWifi: Bool
        var motion: CollectorMotionSummary
    }

    enum Start: Equatable {
        case start(String)
        case refuse(String)

        var started: Bool { if case .start = self { return true } else { return false } }
        var reason: String {
            switch self { case .start(let r), .refuse(let r): return r }
        }
    }

    func shouldStart(_ trigger: Trigger, _ e: Evidence) -> Start {
        switch trigger {
        case .departureExit: return .start("departure_exit")
        case .placeExit: return .start("left_place")
        default: break
        }
        /* 2. Speed first, and it wins outright. */
        if cadence.travelling(speed: e.speed) { return .start("speed") }
        /* 3. Motion automotive: above a saved place, above wifi. */
        if e.motion.usable, e.motion.automotive { return .start("motion_automotive") }
        /* 4. Unchanged. */
        if e.insideAKnownPlace { return .refuse("inside_place") }
        /* 5. Only ever a refusal, and only for a phone motion positively calls
              at rest — never automotive, by construction of the summary. */
        if e.motion.sustainedStationary(now: e.now, for: stationaryGrace) {
            return .refuse("motion_stationary")
        }
        /* 6. THE CAR-HOTSPOT RULE. A valid, non-negative speed that (2)
              already rejected, and only then. A nil speed falls through. */
        if e.onWifi, let s = e.speed, s >= 0 { return .refuse("wifi_at_rest") }
        /* 7. As before. */
        return .start(e.speed == nil ? "speed_unknown" : "slow_outside_places")
    }

    /// A running burst, as the review needs to see it.
    struct Running: Equatable {
        /// When this CHAIN began. A stall restart keeps it; a rollover resets it.
        var chainStartedAt: Date
        /// When this session began.
        var startedAt: Date
        /// When the stream last yielded anything; nil if it never has.
        var lastUpdateAt: Date?
        /// Set by an `isStationary == true` update, cleared by a moving one.
        var stationarySince: Date?
    }

    enum Review: Equatable {
        case keep
        case end(String)
        /// End and immediately begin another. `resetsCap` is true only for a
        /// rollover, which is the one case allowed to start a new 45 minutes.
        case restart(String, resetsCap: Bool)
    }

    func review(_ b: Running, _ e: Evidence) -> Review {
        let moving = cadence.travelling(speed: e.speed) || (e.motion.usable && e.motion.automotive)
        /* a. The cap, by wall clock, from the chain. */
        if e.now.timeIntervalSince(b.chainStartedAt) >= cap {
            return moving ? .restart("cap_rollover", resetsCap: true) : .end("cap")
        }
        /* b. Motion says sustained rest, and speed does not argue. Not in a
              session's first `stationaryGrace`: CoreMotion's classifier lags
              the car by up to a minute or so, and a burst started by a
              departure exit must not be ended by the stationary run that the
              departure itself is about to break. */
        if !cadence.travelling(speed: e.speed),
           e.now.timeIntervalSince(b.startedAt) >= stationaryGrace,
           e.motion.sustainedStationary(now: e.now, for: stationaryGrace) {
            return .end("motion_stationary")
        }
        /* c. The stream's own pause notice, held for the grace period. */
        if let since = b.stationarySince, e.now.timeIntervalSince(since) >= stationaryGrace, !moving {
            return .end("stationary")
        }
        /* d. Silence. */
        let last = b.lastUpdateAt ?? b.startedAt
        if e.now.timeIntervalSince(last) >= stall {
            /* After a stationary notice the silence is Apple's Automatic
               Pause, not a dead stream — restarting it is what kept a parked
               phone's GPS session alive for 94 minutes. */
            if b.stationarySince != nil, !moving { return .end("stationary") }
            return .restart("stall", resetsCap: false)
        }
        /* e. A stream that never yielded once. */
        if b.lastUpdateAt == nil, e.now.timeIntervalSince(b.startedAt) >= firstUpdateDeadline {
            return .restart("no_first_update", resetsCap: false)
        }
        return .keep
    }

    // MARK: - the departure geofence

    /*
     * THE RADIUS: 150 m, widened by a poor anchor fix, capped at 400 m.
     *
     * Why 150 m:
     *   - It matches casa's one place radius (150 m, never shown), so a
     *     departure from an unsaved spot is detected about as promptly as one
     *     from a saved place — and the data says saved-place exits do fire.
     *   - Region monitoring is cell/wifi-assisted, not GPS. Apple's guidance is
     *     that regions much under ~100 m are not reliably honoured and that an
     *     exit is only reported after the boundary is crossed by a margin;
     *     below ~100 m a parked phone's own jitter starts to produce false
     *     exits, and every false exit is a 45-minute GPS session.
     *   - It still fires well before the significant-change spine's ~500 m,
     *     which is the whole point: the drive's first few hundred metres.
     *
     * Widened to twice the anchor fix's own accuracy: an exit must mean the
     * phone moved, not that the anchor was a 120 m wifi guess. Capped at 400 m
     * because past that the significant-change spine would usually beat it.
     */
    var departureRadius: CLLocationDistance = 150
    var departureRadiusMax: CLLocationDistance = 400
    /// An anchor fix worse than this is not a place to anchor at all.
    var anchorAccuracyMax: CLLocationAccuracy = 200

    func departureRadius(forAccuracy accuracy: CLLocationAccuracy) -> CLLocationDistance? {
        guard accuracy >= 0, accuracy <= anchorAccuracyMax else { return nil }
        return min(max(departureRadius, accuracy * 2), departureRadiusMax)
    }

    // MARK: - the region budget

    /*
     * APPLE'S BUDGET IS 20 REGIONS PER APP. ONE IS RESERVED FOR DEPARTURE.
     *
     * Priority:
     *   1. the departure geofence — the only region that can detect leaving a
     *      spot that is not a saved place, and the cheapest way to start a
     *      burst at the start of a drive rather than 500 m into it;
     *   2. saved places, up to 19, nearest the phone first when there are more
     *      than that (casa has three today, so this is the future-proofing
     *      half). With no fix to measure from, the server's order stands.
     *
     * `insideAKnownPlace` deliberately does NOT use this subset: geometry
     * against every saved place costs nothing and has no budget.
     */
    static let regionBudget = 20
    static var placeBudget: Int { regionBudget - 1 }

    static func monitoredPlaces(_ places: [CollectorPlace], near: CLLocationCoordinate2D?) -> [CollectorPlace] {
        guard places.count > placeBudget else { return places }
        guard let near else { return Array(places.prefix(placeBudget)) }
        let here = CLLocation(latitude: near.latitude, longitude: near.longitude)
        return Array(places.enumerated().sorted { a, b in
            let da = here.distance(from: CLLocation(latitude: a.element.lat, longitude: a.element.lon))
            let db = here.distance(from: CLLocation(latitude: b.element.lat, longitude: b.element.lon))
            return da == db ? a.offset < b.offset : da < db
        }.prefix(placeBudget).map { $0.element })
    }
}
