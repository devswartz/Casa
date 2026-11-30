import Foundation
import Network
import NetworkExtension

/*
 * WHAT NETWORK THIS PHONE IS ON, AND THE ONE THING IT IS ALLOWED TO DECIDE.
 *
 * Devon asked for this on 2026-11-30, the same day the cadence was fixed:
 * "I think wifi may be useful - let's add it." The gap it fills is narrow and
 * worth stating precisely, because the gap people assume it fills is already
 * closed and the thing it could break is the bug that was just fixed.
 *
 * NOT "AM I HOME". The saved-place geofences answer that, and they answer it
 * for work too — `insideAKnownPlace` in `CollectorCadence.shouldStartBurst` is
 * that half. The remaining hole is a phone PARKED SOMEWHERE THAT IS NOT A
 * SAVED PLACE: a shop, a friend's house, a trailhead. There, a
 * significant-change fix can still open a 45-minute GPS session on a car that
 * is not going anywhere. "On wifi and reporting itself at rest" is a good
 * proxy for that, and it is the only thing this file is allowed to say.
 *
 * ===================================================================
 * THE TRAP: CARS HAVE WIFI HOTSPOTS.
 * ===================================================================
 *
 * A phone that joins a car's hotspot — or a bus's, or a train's, or a
 * passenger's tethered phone — is ON WIFI AND DOING 25 m/s. If "on wifi" were
 * ever allowed to mean "stationary", that phone would be put straight back on
 * the five-minute cadence Devon reported on the morning of 2026-11-30, and the
 * next report would be IDENTICAL to the one that was just fixed while the
 * cause had moved somewhere nobody would look.
 *
 * So the rule, and it is not negotiable:
 *
 *   1. Wifi is a TIEBREAKER on a phone the speed test has ALREADY judged not
 *      to be travelling. The speed test wins outright; see
 *      `CollectorCadence.shouldStartBurst`, where `travelling(speed:)` returns
 *      before wifi is even looked at.
 *   2. "Not judged travelling" is not the same as "judged not travelling". An
 *      absent or invalid speed is an ABSENCE OF EVIDENCE and wifi may not act
 *      on it. A phone iOS relaunched mid-journey hands us a fix with no usable
 *      speed; it may well be on the car's hotspot; and it still gets its
 *      burst, exactly as it did before this file existed. Only a VALID speed
 *      below walking pace lets wifi suppress anything.
 *   3. Wifi never suppresses an edge. Arrivals, departures and
 *      significant-change fixes are captured `forced: true` and nothing here
 *      is consulted on that path. The timeline is derived from those edges and
 *      the derivation is unforgiving.
 *   4. Wifi never ends, shortens or prevents a RUNNING burst. See the comment
 *      on `noteStationary` in CollectorController for why that was considered
 *      and declined.
 *
 * `CollectorNetworkTests.testCarWifiCannotSuppressADrive` and its sharper
 * sibling `testALearnedPlaceNetworkCannotSuppressADriveEither` are the
 * assertion form of all of this, and they are the point of the exercise.
 *
 * TWO LAYERS, AND ONLY THE FIRST ONE DECIDES ANYTHING.
 *
 *   interface type   `NWPathMonitor`. No entitlement. wifi / cellular /
 *                    other / none, plus "no path yet", which is its own
 *                    answer and is never read as "no wifi".
 *   the network      `NEHotspotNetwork.fetchCurrent`, which needs
 *                    `com.apple.developer.networking.wifi-info` AND location
 *                    authorization (the collector holds Always). The name is
 *                    turned into a salted hash the moment it arrives, matched
 *                    against the networks learned inside casa's own places,
 *                    and then dropped. See CollectorPlaceNetworks. The name
 *                    never leaves the phone and the hash never leaves the
 *                    phone; a BOOLEAN leaves the phone.
 *
 * `CNCopyCurrentNetworkInfo` is deliberately not used: deprecated, and it
 * returns nil on current iOS even with the entitlement.
 */

/// The interface type, as it goes on the wire. Four values and no others.
///
/// `offline` is spelled that way in Swift and `"none"` on the wire on purpose:
/// an enum case literally named `none`, on a type that is also used as an
/// `Optional` (unknown is `nil` here), collides with `Optional.none` at every
/// comparison site and the compiler resolves it by guessing. The wire contract
/// the server half is written against is `"none"`, so the rawValue carries it.
enum CollectorNetworkKind: String {
    case wifi = "wifi"
    case cellular = "cellular"
    case other = "other"
    case offline = "none"
}

/// What the observer has seen, as a value. Pure, `Sendable`, and constructible
/// by hand — so the decision it feeds can be tested on a Linux box, which is
/// the property `CollectorCadence` exists to protect.
struct CollectorNetworkState: Sendable, Equatable {
    /// `nil` until `NWPathMonitor` has produced its first path.
    ///
    /// UNKNOWN IS NOT "NO WIFI" AND IT IS CERTAINLY NOT "WIFI". The collector
    /// is launched in the background for location events and may live about
    /// 135 ms; the monitor's first callback is not guaranteed to land inside
    /// that. Defaulting unknown to "on wifi" would suppress tracking on every
    /// cold launch, which is a silent collector — the failure mode this house
    /// treats as a defect in its own right.
    /* `= nil` spelled out: the memberwise initialiser's default argument
       for an optional `var` is synthesised rather than written, and this type
       is constructed by hand in tests in exactly that form. */
    var kind: CollectorNetworkKind? = nil

    /// Whether the wifi network we are on is one learned inside a saved place.
    ///
    /// Meaningful only while `kind == .wifi`. `nil` there means "on wifi and
    /// could not identify it" — no entitlement on this build, a fetch that has
    /// not answered yet, a fetch that answered nil, or no salt available
    /// before first unlock. `nil` is never read as `false`.
    var learnedPlaceNetwork: Bool? = nil

    /// Has the monitor produced a path yet? Goes out as `network_known`, so a
    /// thin trail can be told apart from a trail thinned by something that had
    /// not finished starting up.
    var known: Bool { kind != nil }

    /// THE ONLY QUESTION ANYTHING MAY ASK THIS TYPE IN ORDER TO CHANGE
    /// BEHAVIOUR. False when unknown, by construction.
    var onWifi: Bool { kind == .wifi }

    /// The `network_at_place` wire value, tri-state like the other envelope
    /// booleans: `true`, `false`, or `nil` meaning "did not say".
    ///
    /// Not on wifi at all is a positive `false` — there is no network, so it
    /// is certainly not one of casa's. On wifi with the name unidentified is
    /// `nil`, because that is a genuine "cannot say" and the server must not
    /// read it as "somewhere new".
    var atPlace: Bool? {
        guard let kind else { return nil }
        guard kind == .wifi else { return false }
        return learnedPlaceNetwork
    }
}

/*
 * THE IMPURE HALF, AND THE ONLY IMPURE HALF.
 *
 * A LIFETIME, NOT A LOOKUP. `NWPathMonitor` holds a system resource and needs
 * a queue, so it is started ONCE per armed collector and cancelled where the
 * collector already stands everything else down (`CollectorController.stop`).
 * Both calls are idempotent: this class assumes it will be called twice,
 * because `rearm` runs on launch, on foreground, on a bridge message and on an
 * authorization change.
 *
 * WHY IT IS NOT CANCELLED IN `endBurst`. The state it holds is not
 * burst-scoped — it is read when NO burst is running, to decide whether to
 * start one. Tearing it down at the end of every burst would leave the path
 * permanently unknown for the rest of the process, which (see
 * `CollectorNetworkState.kind`) means wifi would never suppress anything
 * again. That is safe but useless. `stop()` is the real stand-down and is
 * where this belongs.
 *
 * NOTHING BLOCKS ON IT. There is no "wait for the first path" and no "wait for
 * the SSID" anywhere: every reader takes whatever is there, and "nothing yet"
 * is a legitimate answer with a defined meaning. `NWPathMonitor.currentPath`
 * is deliberately NOT read at start time either — before the first callback it
 * reports a default path, and a default that reads as `offline` or `wifi`
 * would be a fact invented by this process rather than observed.
 *
 * ISOLATION. `@MainActor`, like `CollectorController`, so the controller can
 * read `state` synchronously with no lock and no hop. The path monitor is
 * started on `DispatchQueue.main` so its callback already runs on the main
 * queue, and the hotspot fetch's completion hops there itself — which is what
 * makes `MainActor.assumeIsolated` true in both places. Same shape as the
 * `didBecomeActive` observer's `queue: .main` and the uploader's
 * `onUnauthorized` hop in CollectorController. Path changes are rare events
 * (joining a network, losing one), not a stream, so the main queue is not
 * being asked to carry traffic.
 */
@MainActor
final class CollectorNetworkObserver {
    static let shared = CollectorNetworkObserver()

    private(set) var state = CollectorNetworkState()

    /*
     * Called when a wifi network has just been IDENTIFIED — the one moment
     * learning can succeed, because it is the first moment a fingerprint
     * exists for the network we are on.
     *
     * WHY A CALLBACK AND NOT A POLL. A foreground calls `rearm`, which starts
     * this observer, and then tries to learn — and at that instant there is no
     * path yet and no network name, so the attempt is always wasted. The first
     * path and the hotspot answer arrive after that method has returned.
     * Without this hook, learning on a cold launch would depend on the NEXT
     * foreground, which is a silent off-by-one-session.
     *
     * Assigned by CollectorController, which is also `@MainActor`, so no hop
     * and no lock. It captures nothing and goes through the singleton.
     */
    var onNetworkIdentified: (() -> Void)?

    private var monitor: NWPathMonitor?
    /// The salted hash of the network we are on, and the ONLY form in which
    /// this process keeps it. The name itself exists for the few lines of
    /// `identify(ssid:)` and is never stored, logged or uploaded.
    private var fingerprint: String?
    private var lastIdentifyAt: Date?
    /// A path can flap; identifying a network is a Keychain read and a hash.
    private let identifyFloor: TimeInterval = 10

    /// Idempotent. Starting a second monitor would leak the first.
    func start() {
        guard monitor == nil else { return }
        let m = NWPathMonitor()
        monitor = m
        m.pathUpdateHandler = { path in
            /* Runs on the main QUEUE because of `start(queue: .main)` below,
               which is what makes this assertion hold. A checked assumption
               that traps loudly beats an unchecked one that corrupts quietly;
               that is the same reasoning as the delegate boundaries in
               CollectorController. Captures nothing but the path. */
            MainActor.assumeIsolated {
                CollectorNetworkObserver.shared.record(path)
            }
        }
        m.start(queue: .main)
    }

    /// Idempotent, and resets to UNKNOWN rather than to `offline`. A cancelled
    /// monitor has stopped observing; it has not observed an absence.
    func cancel() {
        monitor?.cancel()
        monitor = nil
        state = CollectorNetworkState()
        fingerprint = nil
        lastIdentifyAt = nil
    }

    /*
     * LEARNING, AND THE ONE CONDITION THE CALLER OWNS.
     *
     * Called by the controller when it believes the phone is sitting inside
     * `placeId` — the geofence and the fix geometry are its business, not
     * this file's. All this does is attach the network we are on to that
     * place.
     *
     * CONTAMINATION, ADMITTED RATHER THAN DESIGNED AROUND. A car parked in
     * Devon's driveway, inside the home geofence, with its hotspot on and the
     * phone joined to it, teaches this store that the car's hotspot is a
     * "home" network. No hash can tell that apart from the house router, and
     * no amount of extra observation helps — the car is parked there every
     * night. This is survivable for exactly one reason: `atPlace` is NOT an
     * input to any burst decision (see `CollectorCadence.shouldStartBurst`).
     * If it is ever promoted to one, this paragraph is the reason that would
     * be a regression of the 2026-11-30 bug, and the promotion needs evidence
     * from the server data first — a week in which `network_at_place` is
     * never true on a row whose `trigger` is `burst` during a drive.
     */
    func learn(placeId: String) {
        guard state.onWifi, let fingerprint else { return }
        guard CollectorPlaceNetworks.placeId(for: fingerprint) != placeId else { return }
        CollectorPlaceNetworks.learn(fingerprint, at: placeId)
        state.learnedPlaceNetwork = true
        NSLog("%@", "casa collector: learned this wifi network as belonging to \(placeId)")
    }

    // MARK: - observation

    /// The one place an `NWPath` becomes a value.
    ///
    /// WHY CELLULAR IS CHECKED BEFORE WIFI. `usesInterfaceType` can answer yes
    /// to both — a path with wifi assist, or one carried over cellular while
    /// wifi is still up. `wifi` is the only value in this enum that can
    /// suppress anything, so anything ambiguous must land somewhere else.
    /// Wired ethernet (an iPhone on a dock) lands in `other` for the same
    /// reason: it is a strong stationary hint, and acting on a hint this code
    /// has never seen in the wild is not how the car-hotspot trap gets closed.
    private func record(_ path: Network.NWPath) {
        let kind = Self.kind(of: path)
        let changed = state.kind != kind
        state.kind = kind
        guard kind == .wifi else {
            // Off wifi: the previous network's identity is no longer a fact
            // about now. Dropped rather than kept, so a phone that leaves the
            // house cannot report the house's network from a stale cache.
            fingerprint = nil
            state.learnedPlaceNetwork = nil
            return
        }
        /* The network under us can change without the interface type
           changing, so this is not gated on `changed` alone — but it IS
           floored, because a flapping path must not turn into a Keychain read
           and a hash every second. */
        let now = Date()
        if !changed, let last = lastIdentifyAt, now.timeIntervalSince(last) < identifyFloor { return }
        lastIdentifyAt = now
        identify()
    }

    /// Asks which network this is, and turns the answer into a hash.
    ///
    /// NIL IS UNKNOWN, NEVER "NOT HOME". `fetchCurrent` answers nil without
    /// the entitlement, without location authorization, when the phone is not
    /// actually on a wifi network, and in the simulator. Every one of those is
    /// "cannot say", and `atPlace` reports `nil` for it so the server can tell
    /// it apart from a network we positively do not recognise.
    private func identify() {
        NEHotspotNetwork.fetchCurrent { network in
            /* The SSID is copied out here and the NEHotspotNetwork object is
               not carried across the hop — only a String, which is Sendable.
               The completion queue is unspecified, so this hops to the main
               queue itself, the same shape as the uploader's `onUnauthorized`
               callback in CollectorController. */
            let ssid = network?.ssid
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    CollectorNetworkObserver.shared.identified(ssid: ssid)
                }
            }
        }
    }

    private func identified(ssid: String?) {
        // The path may have moved off wifi while the fetch was outstanding.
        guard state.onWifi else { return }
        guard let ssid, let hash = CollectorPlaceNetworks.fingerprint(of: ssid) else {
            fingerprint = nil
            state.learnedPlaceNetwork = nil
            return
        }
        fingerprint = hash
        state.learnedPlaceNetwork = CollectorPlaceNetworks.isLearned(hash)
        onNetworkIdentified?()
    }

    /// Pure. `NWPath` cannot be constructed by hand, which is exactly why
    /// every DECISION downstream takes `CollectorNetworkState` or a plain
    /// `Bool` and never an `NWPath`.
    ///
    /// `Network.NWPath`, spelled in full: NetworkExtension exports an `NWPath`
    /// of its own, and this file imports both frameworks (the other one for
    /// `NEHotspotNetwork`), so the bare name is ambiguous and does not compile.
    /// `NWPathMonitor` needs no prefix -- only `Network` declares that one.
    private static func kind(of path: Network.NWPath) -> CollectorNetworkKind {
        guard path.status == .satisfied else { return .offline }
        if path.usesInterfaceType(.cellular) { return .cellular }
        if path.usesInterfaceType(.wifi) { return .wifi }
        return .other
    }
}
