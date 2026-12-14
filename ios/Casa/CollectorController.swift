import CoreLocation
import Foundation
import UIKit

/*
 * casa's own location collector.
 *
 * THREE LAYERS, NOT ONE API. Each does something the others cannot:
 *
 *   spine   startMonitoringSignificantLocationChanges()
 *           The only API that relaunches a TERMINATED app for arbitrary
 *           movement. Cell/Wi-Fi based, roughly every 500 m or few minutes,
 *           near-zero battery. It is what makes the collector survive a
 *           reboot, a force-quit and an OS memory purge.
 *   edges   CLMonitor + CircularGeographicCondition around casa's places
 *           The arrival and departure instants, which is where the entire win
 *           is: the derived timeline is made of those edges. Its condition set
 *           is persisted by the system, so it survives relaunch without being
 *           re-registered.
 *   shape   CLLocationUpdate.liveUpdates() inside a CLBackgroundActivitySession
 *           Bounded bursts, so a drive looks like a drive instead of three
 *           dots. Stops itself on arrival, when the phone goes stationary, or
 *           after 45 minutes.
 *
 * DELIBERATELY NOT USED:
 *   - allowDeferredLocationUpdates(untilTraveled:timeout:) — deprecated since
 *     iOS 13 and effectively a no-op on current hardware.
 *   - startUpdatingLocation() with pausesLocationUpdatesAutomatically — the
 *     battery-eater, and the pause heuristic is exactly the thing that makes a
 *     trail stop without anything failing.
 *   - allowsBackgroundLocationUpdates — never set, so the hard runtime
 *     exception for setting it without the `location` background mode cannot
 *     happen. The bursts need that plist key for their own reasons; the spine
 *     and the geofences do not.
 *
 * IT SHIPS DARK. Everything below starts only once a credential exists, and a
 * credential exists only if the SERVER minted one — which it refuses to do
 * unless the roster says this member collects. So on a phone where nothing has
 * been switched on, this class reads the Keychain once at launch, finds
 * nothing, logs one line and does nothing else: no prompts, no monitoring, no
 * network, no retries. "Not enabled" is a normal state here, not an error.
 */
/*
 * ISOLATION. This class is @MainActor, and that is load-bearing rather than
 * decorative.
 *
 * Everything here is main-thread work already: CLLocationManager is created on
 * the main thread and delivers to its delegate there, the geofence and burst
 * event loops mutate this object's state, and UIDevice and UIApplication are
 * themselves @MainActor. Saying so lets the COMPILER prove it, which is the
 * difference between an invariant and a hope — the alternative considered was
 * `@unchecked Sendable`, which merely asserts the same thing and would rot
 * silently the first time somebody adds a property touched off-main.
 *
 * It also deletes work rather than adding it: an unstructured `Task` created
 * in a main-isolated method inherits that isolation, so the geofence and
 * live-update loops now mutate state directly instead of hopping through
 * DispatchQueue.main, and the ordering of what they capture is preserved
 * instead of being re-interleaved by a hop.
 *
 * Three things sit outside, each deliberately:
 *   - the CLLocationManagerDelegate methods. CLLocationManagerDelegate is NOT
 *     an isolated protocol (unlike UIApplicationDelegate and
 *     WKScriptMessageHandler, which are, so the app delegate and the webview
 *     bridge can call in here without ceremony). They stay `nonisolated` so
 *     they witness the requirement exactly, and assert main-actor isolation at
 *     the boundary — which is true because the manager was created on the main
 *     thread, and Core Location delivers on the thread the manager was
 *     initialized on. A checked assertion that fails loudly beats an unchecked
 *     one that corrupts quietly.
 *   - the `onUnauthorized` callback, which is invoked from a network thread.
 *     The closure installed below captures nothing and hops here itself.
 *   - the device envelope, which the uploader needs from a network thread and
 *     which now lives in the thread-safe store instead of behind a lock here.
 */
@MainActor
final class CollectorController: NSObject, CLLocationManagerDelegate {
    static let shared = CollectorController()

    // MARK: tuning
    //
    // THE THROTTLE LIVES HERE, ON THE CLIENT, ON PURPOSE. The server's
    // CASA_LOCATION_MIN_METRES / _MIN_SEC are process-GLOBAL: relaxing them to
    // admit a dense burst would also admit more jitter from the companion
    // app's coarse fixes for the household members who are still on that path
    // and gain nothing from this. So the client sends roughly what the server
    // would keep, and the server's throttle stays the backstop it is.

    /// When a burst starts and ends, and why: pure, and pinned by
    /// CollectorBurstPolicyTests. The cap (45 min, from the start of the
    /// CHAIN), the stall (10 min), the stationary grace (5 min) and the
    /// departure radius all live there now, judged by wall clock on every
    /// wake rather than by `Task.sleep` timers that a suspended app never runs.
    private let policy = CollectorBurstPolicy.standard
    /// How dense the trail is. See CollectorCadence — the rule used to be
    /// "≥ 60 s AND ≥ 60 m" for everything, which made one point a minute the
    /// densest trail this collector could draw even when nothing was wrong.
    private let cadence = CollectorCadence.standard
    /*
     * THE WATCHDOG, AND WHAT COUNTS AS ALIVE.
     *
     * A burst whose `liveUpdates()` stream has silently stopped yielding is
     * indistinguishable from a healthy one: the task is alive, the session is
     * alive, `bursting` reports true, and the only thing that still produces
     * points is the spine. That is a silent degradation, which is the failure
     * mode this house treats as a defect in its own right — so something has
     * to notice, and it must not need an iOS relaunch to do it.
     *
     * Ninety seconds since 2026-12-01 (it was ten minutes). The threshold
     * now lives in CollectorBurstPolicy.stall, and it is measured from the
     * last LOCATION, not the last yield of any kind. The ten minutes were set
     * for a stream thought to be duty-cycled to five-minute delivery; the
     * 2026-12-01 data says those five-minute fixes were the significant-change
     * spine, and the burst itself delivered nothing — while location-less
     * yields kept it looking alive. A healthy stream delivers within seconds,
     * and its one legitimate silence, Apple's pause after `isStationary`, is
     * exempt and judged by the stationary grace instead.
     *
     * `maxStallRestarts` bounds the answer to two fresh sessions, and ANY
     * live LOCATION clears the budget — so a restart that works costs nothing,
     * and a stream that is genuinely dead stops being retried instead of
     * being retried forever.
     */
    private let watchdogTick: TimeInterval = 60
    private let maxStallRestarts = 2
    /// How often a running burst may hand its points to the uploader. Without
    /// this, a drive with no geofence edge and no significant change drains
    /// nothing until it ends: the points exist, correctly timestamped, and
    /// arrive in one lump when the car stops. A dense trail that lands all at
    /// once is not live tracking either.
    private let drainInterval: TimeInterval = 30
    /// At or above this the burst asks Core Location for the automotive
    /// delivery rate rather than the default one. See `liveConfiguration`.
    private let automotiveSpeed: CLLocationSpeed = 5
    /// Saved places kept from the bridge. Not the region budget — that is
    /// CollectorBurstPolicy.regionBudget, and it is applied when the monitor
    /// is synced, nearest first. This only bounds a nonsensical list.
    private let maxPlaces = 100
    /*
     * THE MONITOR'S NAME, AND WHY IT HAS NO PUNCTUATION IN IT.
     *
     * This was `"casa.places"` and that is what crashed Devon's phone on
     * 2026-11-29. `CLMonitor` validates the name and rejects a dot:
     *
     *   *** Assertion failure in +[CLMonitor _requestMonitorWithConfiguration:
     *       locationManager:completion:], CLMonitor.mm:507
     *   *** Terminating app due to uncaught exception
     *       'NSInternalInconsistencyException', reason: 'Monitor name is not valid'
     *
     * It fails on EVERY construction, deterministically, with no second
     * process and no prior store involved — reproduced in a simulator on a
     * first construction in a fresh container. Apple documents none of this.
     * What this codebase has actually proven: **a dot is rejected; plain
     * lowercase alphanumeric is accepted.** Where the real boundary lies
     * between those two is unknown and deliberately untested, which is why
     * there is no underscore or hyphen here either.
     *
     * IT IS A PERSISTENT STORE IDENTIFIER. The system keeps the condition set
     * under this name across launches, so changing it orphans whatever the old
     * name created. That is free exactly once — now, because the old name
     * never successfully constructed anything — and never free again. So this
     * spelling is the conservative one and it stays.
     *
     * One monitor per name per process; the comments on `stop()` and
     * `startMonitorLoop()` explain why it is created once and never torn down.
     */
    private let monitorName = "casaplaces"

    private let manager = CLLocationManager()
    private var monitor: CLMonitor?
    private var monitorTask: Task<Void, Never>?
    private var burstTask: Task<Void, Never>?
    private var burstSession: CLBackgroundActivitySession?
    /// The burst's own CLServiceSession (iOS 18+), layered on the collector's.
    /// `AnyObject` only because the deployment target is 17.0 and the type is
    /// 18.0-only. See `holdServiceSession`.
    private var burstServiceSession: AnyObject?
    /// The collector's long-lived CLServiceSession(authorization: .always),
    /// held for as long as the collector is armed. See `holdServiceSession`.
    private var serviceSession: AnyObject?
    private var serviceSessionTask: Task<Void, Never>?
    /// The newest location this process has SEEN, from any source. The live
    /// stream does not update `manager.location` — at 07:28 on 2026-12-01 the
    /// manager's cached fix was still 05:54's while the stream had delivered
    /// 07:22's — so anything that asks "where is the phone now" reads this.
    private var lastSeenFix: CLLocation?
    /// The burst's lifetime, generation and liveness. See CollectorBurstState:
    /// the generation is what stops a LATE completion from a burst that is
    /// already over from ending the one that replaced it.
    private var burst = CollectorBurstState()
    private var burstWatchdog: Task<Void, Never>?
    /// When this burst CHAIN began. A stall restart keeps it, so a restart
    /// can no longer re-arm the 45-minute cap; only a rollover resets it.
    private var burstChainStartedAt: Date?
    /// Set by the stream's one `isStationary` update (Apple's pause notice).
    private var burstStationarySince: Date?
    /// When the stream last yielded; nil until it has yielded ONCE, which is
    /// how a session that never delivered anything is told apart.
    private var burstLastLiveUpdate: Date?
    /// iOS 18 diagnostics already recorded for this burst.
    private var burstDiagnostics: Set<String> = []
    /// What the monitor is watching, for the envelope.
    private var monitoredPlaceCount = 0
    private var monitoredRegions = 0
    private var lastKept: CLLocation?
    /// The newest fix this process has seen with a VALID travelling speed —
    /// the clock for CollectorCadence's SETTLING window. In memory only: after
    /// a relaunch it is nil, which is the conservative rest gate.
    private var lastTravelledAt: Date?
    /// Why the last KEPT point was kept. Diagnostic only: it rides out in the
    /// device envelope, alongside the per-point `trigger` on each fix. This
    /// one is the batch's last word — useful when the points in a batch are
    /// old and this says what the phone is doing now.
    private var lastTrigger: String?
    private var lastDrainAt: Date?
    private var spineRunning = false
    /// Set once `attach()` has run in this process, so a launch that stood
    /// down after a crash loop can still come up properly the moment somebody
    /// opens the app.
    private var attached = false
    /// This process gave up before arming anything: too many launches in a
    /// row died without the app ever being opened. See CollectorGuards.
    private var crashLoopStandDown = false
    /// This process is deliberately running without geofences, because the
    /// previous one died while constructing the monitor. The spine and the
    /// bursts still work, so the collector degrades rather than looping.
    private var monitorStoodDown = false
    /// Set while a one-shot `requestLocation()` is outstanding — to the
    /// trigger its answer should carry — because that answer arrives through
    /// the same delegate method as a significant change, and an arrival must
    /// not be mistaken for setting off on a journey and start a burst.
    private var pendingFix: String?
    /// The outstanding fix is also wanted as the departure geofence's anchor.
    private var pendingAnchorFix = false

    // Use `shared`. One instance per process is not a style preference here:
    // CLMonitor crashes if a second monitor with the same name is created, and
    // a second background URLSession with the same identifier is equally
    // unwelcome.

    // MARK: - lifecycle

    /*
     * Called SYNCHRONOUSLY from application(_:didFinishLaunchingWithOptions:).
     *
     * This is the classic significant-location-change bug and the reason it is
     * not created lazily from the webview coordinator: when iOS relaunches a
     * terminated app for a location event, the event is delivered to a
     * CLLocationManager delegate that must ALREADY EXIST by the time
     * didFinishLaunching returns. A manager created later gets nothing, and
     * the symptom is a collector that works in the foreground and never wakes.
     *
     * (The old signal for that launch path, launchOptions[.location], is
     * deprecated as of iOS 26 — Apple's replacement advice is exactly this:
     * create the delegate and let Core Location deliver. So it is not read.
     * Re-arming happens on every launch regardless of why we launched, which
     * is both simpler and what the deprecation note asks for.)
     */
    func start() {
        /*
         * COUNT THE LAUNCH BEFORE TOUCHING ANYTHING THAT CAN DIE.
         *
         * Not after `manager.delegate = self`, which is what arms the delegate
         * callbacks, and not after the uploader is prepared: if any of that
         * killed the process the count would never be written and the loop
         * would be invisible for the same reason it was invisible on
         * 2026-11-29. This line is first on purpose.
         */
        let launches = CollectorGuards.noteLaunch()
        guard launches <= CollectorGuards.launchBurstCap else {
            /*
             * At least four launches in a row, none of them followed by
             * anybody opening the app. Something on this path is killing us
             * and iOS is relaunching for an event we never handle. Arm
             * nothing at all — no delegate, no uploader, no monitor — so the
             * next relaunch has nothing left to die in, and the loop ends.
             *
             * This is the guard for the bugs that have not been found yet. It
             * knows nothing about geofences.
             */
            crashLoopStandDown = true
            NSLog("%@", "casa collector: \(launches) launches in \(Int(CollectorGuards.windowSeconds / 60)) minutes — standing down for the rest of this window")
            publishStatus()
            return
        }
        attach()

        rearm(reason: "launch")
    }

    /// Everything `start()` used to do inline. Separated only so that a
    /// process which stood down can still come up when a person opens the app.
    private func attach() {
        guard !attached else { return }
        attached = true
        manager.delegate = self
        UIDevice.current.isBatteryMonitoringEnabled = true
        /* Not before the first unlock after a reboot: UserDefaults' file is
           unreadable then too, and writing the envelope into a store we could
           not read first is how other keys (the departure anchor, the origin)
           risk being lost. `rearm` writes it once it can arm. */
        if !CollectorCredential.lockedBeforeFirstUnlock { refreshDeviceState() }

        // Captures nothing: it is called from a network thread, so it hops to
        // the main actor and goes through the singleton rather than holding a
        // reference to a main-isolated object across that boundary.
        CollectorUploader.shared.onUnauthorized = {
            DispatchQueue.main.async {
                MainActor.assumeIsolated { CollectorController.shared.credentialRefused() }
            }
        }
        CollectorUploader.shared.prepare()

        /*
         * THE ACTIVATION HOOK — VIA THE NOTIFICATION, NOT ONLY THE DELEGATE.
         *
         * `AppDelegate.applicationDidBecomeActive(_:)` DOES NOT FIRE IN THIS
         * APP. It adopts SwiftUI scenes (`WindowGroup` plus
         * `@UIApplicationDelegateAdaptor`), and UIKit stops calling the
         * app-delegate activation callbacks once an app adopts scenes; the
         * scene equivalents replace them.
         *
         * Found on 2026-11-29 from a one-byte file in a CI container listing:
         * after six launches the launch counter was still on disk, and the
         * only thing that deletes it is this hook. Nothing had ever noticed,
         * because until the counter existed nothing depended on it firing —
         * and a guard whose reset never runs is not a guard, it is a kill
         * switch with no off position. It would have stood the collector down
         * permanently on every phone after four launches.
         *
         * `UIApplication.didBecomeActiveNotification` IS still posted in a
         * scene-based app, so that is the trigger. The delegate method is kept
         * as a second path in case this app ever stops adopting scenes. Both
         * call the same method and that method is idempotent — `noteForeground`
         * deletes files, the two flags are assignments, `attach`, `rearm` and
         * `drain` are each already guarded — so two triggers firing are
         * indistinguishable from one.
         *
         * `queue: .main` means the block runs on the main queue, which is what
         * makes the isolation assertion true here; it is the same shape as the
         * `onUnauthorized` hop above.
         */
        _ = NotificationCenter.default.addObserver(
            forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main
        ) { _ in
            MainActor.assumeIsolated { CollectorController.shared.applicationDidBecomeActive() }
        }
        /*
         * THE FIRST UNLOCK AFTER A REBOOT (2026-12-04, heartbeat audit).
         *
         * A location relaunch before the first unlock cannot read the
         * credential, so `rearm` waits instead of arming. Without this the
         * process that waited would keep dropping significant changes
         * (`didUpdate` is gated on the spine) until the next wake or
         * foreground. Fires on every unlock; only an unarmed collector acts.
         */
        _ = NotificationCenter.default.addObserver(
            forName: UIApplication.protectedDataDidBecomeAvailableNotification, object: nil, queue: .main
        ) { _ in
            MainActor.assumeIsolated {
                let c = CollectorController.shared
                if !c.spineRunning { c.rearm(reason: "unlocked") }
            }
        }
        /* Health rides on every batch (CollectorHeartbeat.health), so a change
           of either is written when it happens, not at the next unrelated
           refresh. Low Power Mode and Background App Refresh are what suppress
           the server's check-in probe and the BG refresh fallback. */
        for name in [Notification.Name.NSProcessInfoPowerStateDidChange,
                     UIApplication.backgroundRefreshStatusDidChangeNotification] {
            _ = NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { _ in
                MainActor.assumeIsolated {
                    let c = CollectorController.shared
                    if CollectorCredential.isHeld { c.refreshDeviceState() }
                }
            }
        }
    }

    /// The foreground is where the web layer re-mints the credential and hands
    /// the place list down, and it is the cheapest moment to drain.
    func applicationDidBecomeActive() {
        /*
         * A PERSON IS LOOKING AT THIS. That is what resets both guards.
         *
         * iOS never relaunches an app into the foreground by itself, so a
         * foreground is proof the loop is broken — and it is also the one
         * moment when trying the fatal line again is honest, because if it
         * dies now it dies in front of somebody instead of in a background
         * launch nobody can see. Moving the crash from the invisible path to
         * the visible one is the whole point; it is not a side effect.
         */
        /* This also clears the monitor sentinel, including one belonging to a
           construction still in flight. That is safe for the same reason the
           retry is: activation means a person is here, and iOS does not
           relaunch a foreground app. A BACKGROUND relaunch never activates, so
           the sentinel survives exactly where it has to. */
        CollectorGuards.noteForeground()
        crashLoopStandDown = false
        monitorStoodDown = false
        attach()
        refreshDeviceState()
        rearm(reason: "foreground")
        /* After `rearm`, which is what starts the network observer. A person
           holding the phone at home, on the house wifi, is the most reliable
           learning moment there is. */
        learnPlaceNetworkIfParked()
        /* A person is here: the one moment motion may PROMPT (the query on an
           undecided phone is what raises iOS's dialog), the one moment a NEW
           background session may legitimately begin, and a good moment to
           review a running burst and re-anchor the departure geofence. */
        if spineRunning, CollectorCredential.isHeld, manager.authorizationStatus == .authorizedAlways {
            CollectorMotion.shared.sample(mayPrompt: true) { [self] motion in
                decide(.foreground, fix: manager.location, motion: motion)
                refreshDeviceState()
                publishStatus()
            }
        }
        CollectorUploader.shared.drain()
    }

    // MARK: - the bridge

    /*
     * What the web layer hands down, on each foreground:
     *
     *   { type: "collector", enabled: Bool, credential: "casa1.<id>.<secret>"?,
     *     origin: "https://home.devswartz.com", places: [{id, lat, lon, radius}]? }
     *
     * `enabled: false` is the off switch and it is destructive on purpose: the
     * server revokes the credential when a member is switched back to
     * HA-sourced positions, so anything still queued can never be delivered.
     * A missing `credential` with `enabled: true` means "nothing new" and
     * leaves the stored one alone — the page only has a secret in the moment
     * the server mints one.
     */
    func apply(enabled: Bool, credential: String?, origin: String?, places: [[String: Any]]?) {
        if let origin, Self.allowedOrigins.contains(origin) {
            CollectorDefaults.origin = origin
        } else if let origin {
            // A page that asks the collector to post somewhere else is either
            // broken or hostile; either way the answer is no.
            NSLog("%@", "casa collector: refusing an origin outside the allowlist: \(origin)")
        }

        guard enabled else {
            NSLog("casa collector: the server says this member does not collect; standing down")
            CollectorCredential.clear()
            CollectorStore.shared.clearQueue()
            CollectorStore.shared.setPlaces([])
            CollectorDefaults.reset()
            /* Including the learned wifi networks and their salt. A collector
               that has been switched off must not keep a record of the
               household's networks, salted or not. */
            CollectorPlaceNetworks.forget()
            stop(reason: "disabled by the server")
            publishStatus()
            return
        }

        if let credential, !credential.isEmpty {
            if CollectorCredential.save(credential) {
                CollectorDefaults.failures = 0
                CollectorDefaults.backoffUntil = 0
                NSLog("casa collector: credential stored")
            } else {
                NSLog("casa collector: the web layer handed down something that is not a credential")
            }
        }

        if let places {
            let parsed: [CollectorPlace] = places.compactMap { raw in
                guard let id = raw["id"] as? String,
                      let lat = (raw["lat"] as? NSNumber)?.doubleValue,
                      let lon = (raw["lon"] as? NSNumber)?.doubleValue
                else { return nil }
                let radius = (raw["radius"] as? NSNumber)?.doubleValue ?? 100
                guard abs(lat) <= 90, abs(lon) <= 180, radius >= 20, radius <= 20_000 else { return nil }
                return CollectorPlace(id: id, lat: lat, lon: lon, radius: radius)
            }
            let kept = Array(parsed.filter { $0.id != Self.departureId }.prefix(maxPlaces))
            CollectorStore.shared.setPlaces(kept)
            /* A deleted place must not leave its learned networks behind. */
            CollectorPlaceNetworks.prune(toPlaces: Set(kept.map { $0.id }))
            if kept.count > CollectorBurstPolicy.placeBudget {
                NSLog("%@", "casa collector: \(kept.count) places; geofencing the nearest \(CollectorBurstPolicy.placeBudget) (Apple's budget, one region kept for departure)")
            }
        }

        rearm(reason: "bridge")
        CollectorUploader.shared.drain()
    }

    /*
     * The permission prompts, split in two because iOS gives exactly one shot
     * at each and a prompt with no context is a "Don't Allow".
     *
     * The web layer shows its own plain-language screen first and then asks for
     * ONE step at a time — never both in the same breath. Nothing here prompts
     * on a cold start.
     */
    func requestAuthorization(step: String) {
        switch step {
        case "whenInUse":
            guard manager.authorizationStatus == .notDetermined else {
                publishStatus()
                return
            }
            manager.requestWhenInUseAuthorization()
        case "always":
            guard manager.authorizationStatus == .authorizedWhenInUse else {
                publishStatus()
                return
            }
            // iOS 13+ answers this with a PROVISIONAL Always: it behaves like
            // Always, and iOS decides for itself when to confirm it with the
            // user — showing a map of where the app has used location, with
            // Keep / Change. There is no way to suppress that and no point
            // trying; the explanation screen before this call is what makes
            // the answer "Keep".
            manager.requestAlwaysAuthorization()
        default:
            break
        }
    }

    /// What the person detail page needs to tell three states apart:
    /// collecting; permission lost; collector silent and HA covering.
    ///
    /// `has_credential` is also what the page sends back up to the server as
    /// `has_credential` on `POST /api/v1/devices`, so that a foreground does
    /// not mint a replacement and `401` an upload that was already in flight.
    /// It is the same `CollectorCredential.isHeld` the arming path gates on —
    /// one notion of "we hold one", not a second opinion. It is reported
    /// separately from `enabled` on purpose: they happen to agree today, and
    /// a page that read the mint decision off a key named `enabled` would
    /// break silently the day they stop.
    func status() -> [String: Any] {
        let held = CollectorCredential.isHeld
        var out: [String: Any] = [
            "available": true,
            "enabled": held,
            "has_credential": held,
            "authorization": Self.label(manager.authorizationStatus),
            "precise": manager.accuracyAuthorization == .fullAccuracy,
            "queued": CollectorStore.shared.count,
            "places": CollectorStore.shared.places().count,
            "monitoring": spineRunning,
            "bursting": burst.running,
            /*
             * Whether the arrival and departure edges are actually being
             * watched. Reported separately from `monitoring` because they fail
             * separately: the spine can be running perfectly while the
             * geofences are stood down, and a card that read "on" off
             * `monitoring` alone would call that healthy.
             *
             * False until a construction has RETURNED, not until one has been
             * attempted — `monitorFailures` is cleared by success only.
             */
            "geofences": geofencesUp,
            /*
             * Whether a monitor object exists right now. A maintainer's fact,
             * not a reader's, and NOT the same question as `geofences`.
             *
             * It exists because `geofences` is TRUE before construction has
             * even been attempted — nothing has failed yet — so waiting on
             * `geofences` to learn that construction returned would pass
             * instantly and prove nothing. This one is false until the object
             * is assigned, which is the signal the UI test waits for.
             */
            "monitor_live": monitor != nil,
            /* drive-detection: whether motion can help, whether a departure
               geofence is armed, and how much telemetry is waiting. */
            "motion": CollectorMotion.access.rawValue,
            "departure": CollectorDefaults.departureAnchor != nil,
            "regions": monitoredRegions,
            "events_queued": CollectorStore.shared.eventCount,
        ]
        if let started = burst.startedAt {
            out["burst_started_ts"] = Int(started.timeIntervalSince1970)
        }
        if let reason = burst.reason { out["burst_reason"] = reason }
        /* The two numbers that tell a thin trail apart from a dead stream.
           `burst_stalls` being non-zero is the collector saying out loud that
           it had to heal itself — which is the state Devon's risk posture
           asks to be visible rather than quietly absorbed. */
        out["burst_stalls"] = burst.stalls
        if let live = burst.lastUpdateAt {
            out["last_live_update_ts"] = Int(live.timeIntervalSince1970)
        }
        if let trigger = lastTrigger { out["last_trigger"] = trigger }
        if CollectorDefaults.lastUploadAt > 0 {
            out["last_upload_ts"] = Int(CollectorDefaults.lastUploadAt)
        }
        if let err = CollectorDefaults.lastError { out["last_error"] = err }
        return out
    }

    /// The monitor is up, or not stood down: what `status()` and the envelope
    /// both report as `geofences`.
    private var geofencesUp: Bool {
        !monitorStoodDown && !crashLoopStandDown && CollectorGuards.monitorFailures == 0
    }

    private func publishStatus() {
        let s = status()
        #if DEBUG
        /* Under the UI-test launch argument only, every publication is also
           appended to a file. The degraded state is published during
           `start()`, BEFORE any view exists, and a foreground then buys an
           immediate retry that erases it — so the screen can never show it in
           a foreground launch and a UI test cannot observe it. The file can.
           CI reads it to prove the guard actually fired. */
        CollectorGuards.recordStatusForUITest(s)
        #endif
        NotificationCenter.default.post(name: .casaCollectorStatus, object: s)
    }

    // MARK: - arming and disarming

    private func rearm(reason: String) {
        guard !crashLoopStandDown else {
            publishStatus()
            return
        }
        guard CollectorCredential.isHeld else {
            if CollectorCredential.lockedBeforeFirstUnlock {
                /* Rebooted, not yet unlocked: the credential is there but
                   unreadable. Disarm NOTHING — the system-held CLMonitor
                   conditions, the spine's registration and the anchor in
                   UserDefaults are all still right — and arm on the unlock
                   (the observer in `attach`). */
                NSLog("%@", "casa collector: keychain locked before first unlock (\(reason)) — waiting for the unlock")
                publishStatus()
                return
            }
            if spineRunning { stop(reason: "no credential") } else { releaseServiceSession() }
            NSLog("%@", "casa collector: no credential (\(reason)) — nothing to do")
            publishStatus()
            return
        }

        /*
         * The whole collector needs Always. Significant-location-change does
         * not deliver to a when-in-use app in the background, and that is the
         * spine. Rather than run something that looks alive and reports
         * nothing, stop and let the status say so — the silent downgrade from
         * Always to When In Use is iOS's own doing and is invisible from the
         * inside unless somebody reports it.
         */
        guard manager.authorizationStatus == .authorizedAlways else {
            if spineRunning { stop(reason: "authorization is \(Self.label(manager.authorizationStatus))") } else { releaseServiceSession() }
            publishStatus()
            return
        }

        /* BEFORE the spine, the monitor and anything else: Apple says to
           re-take the session "immediately upon launch in the background",
           and Core Location only remembers the old one for a few seconds. */
        holdServiceSession()
        if !spineRunning {
            guard CLLocationManager.significantLocationChangeMonitoringAvailable() else {
                NSLog("casa collector: significant-location-change is unavailable on this device")
                publishStatus()
                return
            }
            manager.startMonitoringSignificantLocationChanges()
            spineRunning = true
            NSLog("%@", "casa collector: armed (\(reason))")
        }
        startMonitorLoop()
        /*
         * THE NETWORK OBSERVER STARTS HERE, NOT IN `attach()`.
         *
         * `attach()` runs on every launch that did not stand down, including
         * one with no credential — and this collector ships dark: "no prompts,
         * no monitoring, no network, no retries" on a phone where nothing has
         * been switched on. An NWPathMonitor is monitoring. By this line the
         * credential is held and the authorization is Always, which is exactly
         * the state in which the collector is allowed to observe anything.
         *
         * Idempotent, because `rearm` runs on launch, on foreground, on a
         * bridge message and on an authorization change.
         */
        CollectorNetworkObserver.shared.start()
        /* The first path and the first network name arrive AFTER this method
           returns, so learning has to be told rather than asked. Idempotent:
           it is the same closure every time, capturing nothing. */
        CollectorNetworkObserver.shared.onNetworkIdentified = {
            CollectorController.shared.learnPlaceNetworkIfParked()
        }
        refreshDeviceState()
        publishStatus()
    }

    /*
     * Disarms everything, and deliberately does NOT tear the CLMonitor down.
     *
     * A CLMonitor name may exist once per process — creating a second monitor
     * with the same name crashes with "Monitor named … is already in use" —
     * and whether dropping the last reference has released the name yet is not
     * something to race on an off-by-one restart. So the monitor and its event
     * loop are created once and live for the life of the process; what
     * stopping means is that its conditions are removed and the events it does
     * deliver are ignored. An idle monitor with no conditions costs nothing.
     */
    private func stop(reason: String) {
        NSLog("%@", "casa collector: standing down (\(reason))")
        manager.stopMonitoringSignificantLocationChanges()
        spineRunning = false
        endBurst(reason: "stopped")
        /* The system resource and its queue, released where everything else is
           released. NOT in `endBurst`: the network state is read when no burst
           is running, to decide whether to start one, so tearing it down per
           burst would leave it unknown — and therefore inert — for the rest of
           the process. */
        CollectorNetworkObserver.shared.cancel()
        if let monitor {
            Task { for id in await monitor.identifiers { await monitor.remove(id) } }
        }
        CollectorDefaults.departureAnchor = nil
        monitoredRegions = 0
        monitoredPlaceCount = 0
        releaseServiceSession()
    }

    // MARK: - the service session (iOS 18+)

    /*
     * WHY A LONG-LIVED CLServiceSession(authorization: .always), HELD WHENEVER
     * THE COLLECTOR IS ARMED (2026-12-01).
     *
     * The first drive on build 61 recorded `burst_diag service_session_required`
     * at 05:39:06 and then fifteen minutes of a burst with no location in it.
     * Apple, WWDC24 session 10212 "What's new in location authorization":
     *
     *   "Core Location does not assume your app will need always
     *    authorization. So if you really do, you'll need to take an explicit
     *    CLServiceSession with .always as its goal whenever you may wish to use
     *    the extra access it grants. Note that starting this year, Always
     *    authorization will only be effective when you hold one of these, and
     *    you can only start holding one when your app is in the foreground."
     *
     *   "if your app is Always authorized, liveUpdates and CLMonitor.events
     *    won't yield results when it is not in use, unless a session which was
     *    started in the foreground, or while another one was in effect asserts
     *    that continued interest."
     *
     *   "[Core Location] does so for only a few seconds after the app is
     *    launched again ... make sure that your process launch logic ...
     *    re-takes session objects ... as soon as it can."
     *
     * And the documentation, "Handling location updates in the background":
     * "Create a CLServiceSession requiring the relevant form of authorization
     * (whenInUse or always). Create the session while your app is in the
     * foreground. If your app terminates, you must recreate the
     * CLServiceSession immediately upon launch in the background."
     *
     * So a per-burst session ALONE cannot work: most bursts start from a
     * background wake, where a new session may only be taken "while another
     * one was in effect". The collector's feature span is "armed with Always",
     * so that is the session's span — WWDC24: "Tie session life directly to
     * feature span". It is taken in `rearm`, which runs synchronously from
     * didFinishLaunching on every launch (background relaunches included), on
     * every foreground and on every authorization change; and released in
     * `stop`. It is a declaration, not a location service: it turns nothing
     * on, costs no power and shows no indicator, and because it is only taken
     * when Always is ALREADY granted it has nothing to prompt for.
     *
     * Each burst also holds its own, layered on top (WWDC24: "think about
     * layering them, not replacing them"), created before `liveUpdates()` is
     * iterated and released with the burst. Legal from the background because
     * this one is already in effect.
     *
     * The CLMonitor half of the same quote may also be why the 06:55 geofence
     * edges (Work arrival, Home exit) reached the app only when it was opened,
     * an hour late. Unproven; the edge events will show it.
     */
    private func holdServiceSession() {
        guard #available(iOS 18.0, *) else { return }
        guard serviceSession == nil else { return }
        let session = CLServiceSession(authorization: .always)
        serviceSession = session
        record("session_held", "always")
        /* Its diagnostics, recorded when one turns on, so "Always is not in
           effect" is a row on the server and not an inference from gaps. */
        serviceSessionTask = Task { [weak self] in
            var seen: Set<String> = []
            do {
                for try await d in session.diagnostics {
                    guard let self else { return }
                    let flags: [(Bool, String)] = [
                        (d.alwaysAuthorizationDenied, "always_authorization_denied"),
                        (d.insufficientlyInUse, "insufficiently_in_use"),
                        (d.authorizationDenied, "authorization_denied"),
                        (d.serviceSessionRequired, "service_session_required"),
                    ]
                    for (on, name) in flags {
                        if on, !seen.contains(name) {
                            seen.insert(name)
                            self.record("session_diag", name)
                        } else if !on {
                            seen.remove(name)
                        }
                    }
                }
            } catch {
                self?.record("session_diag", "ended: " + String(error.localizedDescription.prefix(100)))
            }
        }
    }

    private func releaseServiceSession() {
        serviceSessionTask?.cancel()
        serviceSessionTask = nil
        if #available(iOS 18.0, *), let s = serviceSession as? CLServiceSession {
            s.invalidate()
            record("session_released", nil)
        }
        serviceSession = nil
    }

    /// A burst's own layered session, or nil before iOS 18.
    private func makeBurstServiceSession() -> AnyObject? {
        guard #available(iOS 18.0, *) else { return nil }
        return CLServiceSession(authorization: .always)
    }

    /// 401/403 from the server. The credential is gone; the queue is not. The
    /// web layer mints a new one on the next foreground if the server still
    /// allows it — there is deliberately no retry here, because a credential
    /// the server refused will keep being refused.
    private func credentialRefused() {
        stop(reason: "the server refused the credential")
        publishStatus()
    }

    // MARK: - edges (CLMonitor)

    private func startMonitorLoop() {
        guard monitorTask == nil else {
            // Already running for this process. Only the condition set can
            // have changed, so reconcile that and leave the loop alone.
            reconcilePlaces()
            return
        }
        if CollectorGuards.monitorAttemptUnfinished {
            /*
             * The last process began constructing this monitor and did not
             * live to see it finish. Do not try again here: a crash on this
             * line is reached from a background relaunch, so trying again is
             * what turns one crash into a loop that only a reboot ends.
             *
             * The spine and the bursts need none of this, so the collector
             * keeps reporting movement and loses only the crisp arrival and
             * departure instants — which `status()` then says out loud rather
             * than looking healthy. The sentinel is cleared here so that the
             * next FOREGROUND gets exactly one clean attempt, in front of
             * somebody.
             *
             * A jetsam inside the construction window reads identically to a
             * crash in it, and that is accepted: the cost of being wrong is
             * place edges until the app is next opened, and the cost of
             * guessing the other way is the phone Devon had to reboot.
             */
            CollectorGuards.noteMonitorAttemptFailed()
            monitorStoodDown = true
            NSLog("casa collector: no geofences this launch — the last one died building them")
            publishStatus()
            return
        }
        CollectorGuards.beginMonitorAttempt()
        let name = monitorName
        monitorTask = Task { [weak self] in
            guard let self else { return }
            let monitor = await CLMonitor(name)
            /* Survived it. Clears the sentinel and the failure count, so the
               screen stops saying the collector is degraded. */
            CollectorGuards.endMonitorAttempt()
            self.monitor = monitor
            /* And this launch is no longer the stood-down one: the retry that
               cleared it is not always a foreground (an authorization change
               rearms too), so clearing it only there left `geofences` false
               for the life of a process whose monitor was in fact live. */
            self.monitorStoodDown = false
            self.publishStatus()
            await self.syncConditions(monitor)
            do {
                /*
                 * `await monitor.events` because CLMonitor is an actor, and
                 * `for try await` because the sequence can fail. Subscribe
                 * exactly once per monitor: events are handed out between
                 * subscribers, so a second loop silently steals half of them.
                 */
                for try await event in await monitor.events {
                    self.handle(event)
                }
            } catch {
                NSLog("%@", "casa collector: the geofence event stream ended: \(error.localizedDescription)")
            }
        }
    }

    /// The condition set is persisted by the system, so this reconciles rather
    /// than re-registers: identifiers that are gone from casa's places are
    /// removed, the rest are added (adding over an existing identifier
    /// replaces it, which is how a moved place is handled).
    private func syncConditions(_ monitor: CLMonitor) async {
        /* THE REGION BUDGET. 20 per app; one is reserved for the departure
           geofence, and the saved places get the rest, nearest the phone
           first. See CollectorBurstPolicy.monitoredPlaces. */
        let all = CollectorStore.shared.places().filter { $0.id != Self.departureId }
        let places = CollectorBurstPolicy.monitoredPlaces(all, near: manager.location?.coordinate)
        let anchor = CollectorDefaults.departureAnchor
        var wanted = Set(places.map { $0.id })
        if anchor != nil { wanted.insert(Self.departureId) }
        let existing = await monitor.identifiers
        for id in existing where !wanted.contains(id) {
            await monitor.remove(id)
        }
        /* The departure condition is persisted by the system like the rest,
           so it is only re-added when the monitor does not already hold it —
           re-adding would reset its state and could swallow an exit. */
        if let anchor, !existing.contains(Self.departureId) {
            let condition = CLMonitor.CircularGeographicCondition(
                center: CLLocationCoordinate2D(latitude: anchor.lat, longitude: anchor.lon),
                radius: anchor.radius)
            await monitor.add(condition, identifier: Self.departureId, assuming: .satisfied)
        }
        monitoredPlaceCount = places.count
        monitoredRegions = places.count + (anchor != nil ? 1 : 0)
        for place in places {
            /*
             * Only add what is new or moved. Every rearm (every foreground,
             * every bridge message) used to re-add every place with
             * `assuming: .unsatisfied`, which resets the condition — so a
             * phone sitting inside Work got a fresh `satisfied` "arrival"
             * each time, which ended any burst and wrote a `place` point for
             * an edge that never happened (12:44:53 at Work on 2026-11-30 has
             * that shape). An unchanged condition is left alone now.
             */
            if existing.contains(place.id),
               let held = await monitor.record(for: place.id)?.condition as? CLMonitor.CircularGeographicCondition,
               held.center.latitude == place.lat, held.center.longitude == place.lon,
               held.radius == place.radius {
                continue
            }
            let condition = CLMonitor.CircularGeographicCondition(
                center: CLLocationCoordinate2D(latitude: place.lat, longitude: place.lon),
                radius: place.radius
            )
            // `assuming: .unsatisfied` so the first real edge is reported.
            // Without it the initial state is `.unknown` and the first event
            // is an uninformative transition out of it.
            await monitor.add(condition, identifier: place.id, assuming: .unsatisfied)
        }
    }

    /// Pushes the current place list at the monitor that already exists.
    private func reconcilePlaces() {
        guard let monitor else { return }
        Task { [weak self] in await self?.syncConditions(monitor) }
    }

    private func handle(_ event: CLMonitor.Event) {
        /*
         * An event can arrive after the collector has been switched off, or
         * while the authorization is no longer Always — the conditions are
         * removed on the way down but the system may already have one in
         * flight. Capturing a point we can never upload is worse than missing
         * one, because it sits in the queue looking like data.
         */
        guard spineRunning else { return }
        if event.identifier == Self.departureId {
            /* The departure geofence. Only its EXIT means anything: it was
               armed around the phone, so `.satisfied` is just its resting
               state. Spent on exit; re-armed at the next resting spot. */
            if case .unsatisfied = event.state {
                NSLog("casa collector: left the departure geofence")
                record("edge", "departure_exit", radius: CollectorDefaults.departureAnchor?.radius)
                CollectorDefaults.departureAnchor = nil
                captureCurrent(trigger: "departure")
                considerBurst(.departureExit, fix: nil)
            } else if case .unmonitored = event.state {
                /* iOS will not watch it (precise location off, region
                   monitoring unavailable). Until 2026-12-04 this was silently
                   ignored and the envelope kept saying `departure: true` for a
                   circle nothing was watching. Now it is unarmed out loud; the
                   next resting spot tries again, and `anchor_inaccurate` says
                   why if the fixes are approximate. */
                NSLog("casa collector: the departure geofence is not being monitored")
                record("departure_unarmed", "unmonitored", radius: CollectorDefaults.departureAnchor?.radius)
                CollectorDefaults.departureAnchor = nil
                let id = Self.departureId
                if let monitor { Task { await monitor.remove(id) } }
                monitoredRegions = monitoredPlaceCount
                refreshDeviceState()
            }
            CollectorUploader.shared.drain()
            publishStatus()
            return
        }
        switch event.state {
        case .satisfied:
            /* A STALE ARRIVAL, ignored but recorded (2026-12-01). See
               CollectorBurstPolicy.arrival: a fresh fix that says the phone
               is still driving, or is plainly outside the place, overrules a
               `satisfied` that CLMonitor delivered late. It does not end the
               burst, move the departure geofence or teach a network. */
            if case .ignore(let why) = arrivalVerdict(for: event.identifier) {
                NSLog("%@", "casa collector: ignored an arrival at \(event.identifier) (\(why))")
                record("edge", why, fix: freshestFix(), place: event.identifier)
                break
            }
            // An arrival. The edge itself is the point the timeline is built
            // from, so it is never throttled away — and the drive is over, so
            // the burst ends.
            NSLog("%@", "casa collector: arrived at \(event.identifier)")
            /* The edge is RECORDED as an event before anything else, because
               its point can be lost (see captureCurrent) and the edge must
               not be. */
            record("edge", "arrive", place: event.identifier)
            captureCurrent(trigger: "place")
            endBurst(reason: "arrived")
            /* Also when no burst was running, so an arrival on the spine alone
               still moves the departure geofence here. A no-op if endBurst
               already armed it at this spot. */
            armDeparture(from: nil, why: "arrived")
            /* The arrival instant is the most certain "inside this place" this
               app ever gets, so it is the best moment to learn the network —
               though joining a wifi network takes seconds and this will often
               be too early. The foreground and significant-change paths pick
               up whatever this misses. */
            learnPlaceNetworkIfParked()
        case .unsatisfied:
            NSLog("%@", "casa collector: left \(event.identifier)")
            record("edge", "exit", place: event.identifier)
            captureCurrent(trigger: "place")
            considerBurst(.placeExit(event.identifier), fix: nil)
        case .unknown:
            break
        case .unmonitored:
            NSLog("%@", "casa collector: \(event.identifier) is not being monitored (over the region budget?)")
            record("edge", "unmonitored", place: event.identifier)
        @unknown default:
            break
        }
        CollectorUploader.shared.drain()
        publishStatus()
    }

    // MARK: - spine (significant location change)

    /*
     * The three CLLocationManagerDelegate methods below are `nonisolated` so
     * they witness a nonisolated protocol requirement exactly, and each
     * asserts main-actor isolation at the boundary instead of hopping. The
     * assertion holds because the manager is created on the main thread in
     * didFinishLaunching, and Core Location delivers to the delegate on the
     * thread the manager was initialized on. If that ever stopped being true
     * this would trap at the boundary, which is what you want — the
     * alternative is state corrupted from two threads with nothing failing.
     */
    nonisolated func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        MainActor.assumeIsolated { self.didUpdate(locations) }
    }

    private func didUpdate(_ locations: [CLLocation]) {
        guard spineRunning else { return }
        guard let last = locations.last else { return }
        noteSeen(last)
        let answering = pendingFix
        let anchoring = pendingAnchorFix
        pendingFix = nil
        pendingAnchorFix = false
        for location in locations {
            capture(location, trigger: answering ?? "slc", forced: true)
        }
        if answering != nil {
            /* The answer to our own one-shot request — an edge's point or a
               departure anchor — is not evidence of setting off. It is
               recorded, because a real significant change landing while a
               request is outstanding is swallowed here, and that is exactly
               the kind of quiet refusal the server has to be able to see. */
            if anchoring { armDeparture(from: last, why: "requested_fix") }
            record("burst_refused", "answering_request", fix: last)
        } else if last.horizontalAccuracy < 0 {
            record("burst_refused", "invalid_fix")
        } else {
            // Real movement, and the app may well have just been relaunched
            // for it. Every decision is now CollectorBurstPolicy's, reached
            // through `considerBurst`, which also reviews a running burst.
            considerBurst(.significantChange, fix: last)
        }
        learnPlaceNetworkIfParked(from: last)
        CollectorUploader.shared.drain()
        publishStatus()
    }

    nonisolated func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        MainActor.assumeIsolated { self.authorizationChanged() }
    }

    private func authorizationChanged() {
        NSLog("%@", "casa collector: authorization is now \(Self.label(manager.authorizationStatus))")
        refreshDeviceState()
        rearm(reason: "authorization changed")
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        MainActor.assumeIsolated { self.failed(error) }
    }

    private func failed(_ error: Error) {
        // Log and nothing else. A failed fix is routine (a tunnel, a cold
        // start indoors) and retrying it by hand is how a collector turns into
        // a battery drain. The one-shot flag is cleared, or the next real
        // significant change would be mistaken for its answer.
        let wasPending = pendingFix != nil
        pendingFix = nil
        pendingAnchorFix = false
        NSLog("%@", "casa collector: location error: \(error.localizedDescription)")
        if wasPending { record("location_error", String(error.localizedDescription.prefix(120))) }
    }

    // MARK: - shape (bounded bursts)

    /*
     * THE ONE DOOR INTO A BURST DECISION (drive-detection, 2026-11-30).
     *
     * Every wake that might mean "a drive is starting" comes through here: a
     * significant change, a saved place's exit, the departure geofence's exit,
     * a foreground. It asks CoreMotion for the recent activity log first (two
     * seconds at most — CollectorMotion answers without it after that), then
     * reviews any running burst BY WALL CLOCK, then asks the pure policy, then
     * does what it says and RECORDS what it said. See CollectorBurstPolicy for
     * the order and why it is the order.
     *
     * Before this, the start decision lived inline in `didUpdate` behind
     * `!burst.running`, so a burst that had died without anything noticing
     * (its timers are `Task.sleep`s and do not run while the app is suspended)
     * silently swallowed every later wake, and nothing anywhere said so. Now
     * that case is a review that ends the dead burst, or an `already_running`
     * refusal on the server carrying how long the running burst has been quiet.
     */
    private func considerBurst(_ trigger: CollectorBurstPolicy.Trigger, fix: CLLocation?) {
        /* Ships dark: with no credential there is nowhere to send a record. */
        guard CollectorCredential.isHeld else { return }
        guard manager.authorizationStatus == .authorizedAlways else {
            record("burst_refused", "not_always", fix: fix)
            return
        }
        CollectorMotion.shared.sample { [self] motion in
            decide(trigger, fix: fix, motion: motion)
        }
    }

    private func decide(_ trigger: CollectorBurstPolicy.Trigger, fix: CLLocation?,
                        motion: CollectorMotionSummary) {
        guard spineRunning else { return }
        if burst.running { reviewBurst(fix: fix, motion: motion) }
        if burst.running {
            record("burst_refused", "already_running", fix: fix, motion: motion,
                   age: burstLastLiveUpdate.map { Int(Date().timeIntervalSince($0)) })
            captureWakeFix(fix, trigger)
            return
        }
        var e = evidence(fix: fix, motion: motion)
        if trigger == .significantChange, let fix { e.wakeFixAge = Date().timeIntervalSince(fix.timestamp) }
        let answer = policy.shouldStart(trigger, e)
        if trigger == .foreground {
            /* A foreground starts a burst only on POSITIVE evidence of travel.
               Opening the app in a café is not a journey, and before this
               change a foreground never started one at all. It is also the
               one moment Apple allows a NEW background session to begin. */
            if answer == .start("speed") || answer == .start("motion_automotive") {
                startBurst(reason: "foreground_" + answer.reason, fix: fix, motion: motion)
            } else {
                captureWakeFix(fix, trigger)
                armDeparture(from: fix, why: "foreground")
            }
            return
        }
        switch answer {
        case .start(let why):
            startBurst(reason: why, fix: fix, motion: motion)
        case .refuse(let why):
            record("burst_refused", why, fix: fix, motion: motion)
            /* A stale fix says nothing about where the phone is now, so it
               is not a resting spot either. */
            if why == "stale_fix" { return }
            captureWakeFix(fix, trigger)
            /* The policy just called this phone at rest. That is a resting
               spot, so the departure geofence moves here. */
            armDeparture(from: fix, why: why)
        }
    }

    /*
     * THE WAKE FIX IS A POINT TOO (2026-12-14, docs/investigations/
     * map-lag-ymca-2026-12-14.md, fix 3).
     *
     * A refused wake — `already_running`, an at-rest refusal, a foreground
     * that starts nothing — used to put its fix on the `burst_refused` EVENT
     * only. Events carry the moment of the DECISION, not the fix's own time,
     * so the server cannot promote them to points without acting on data of
     * unknown age; and nothing else stored it. Vida's walk from the car into
     * the YMCA (22:16:08, ~45 m on) and Devon's at 22:16:47 both reached casa
     * that way and the Map kept showing the parked car.
     *
     * Now the fix also goes through `capture(…, forced: false)`, so it is a
     * normal point stamped with ITS OWN timestamp, judged by the cadence
     * (with SETTLING right after a drive) and then by the server's existing
     * 25 m / 60 s throttle. No new server path; nothing of unknown age.
     *
     * Only a fresh fix (`policy.freshFix`, the same bound that lets a fix
     * speak for speed): the foreground hands over `manager.location`, which
     * can be hours old after a relaunch. A significant change's fix is already
     * a forced point by the time it gets here, so this is a no-op for it.
     */
    private func captureWakeFix(_ fix: CLLocation?, _ trigger: CollectorBurstPolicy.Trigger) {
        guard let fix, fix.horizontalAccuracy >= 0,
              Date().timeIntervalSince(fix.timestamp) <= policy.freshFix else { return }
        capture(fix, trigger: trigger == .foreground ? "foreground" : "wake", forced: false)
        /* The foreground's own drain ran before CoreMotion answered. */
        CollectorUploader.shared.drain()
    }

    /// What the policy reads. Every fix must now be FRESH to speak for speed,
    /// the one that woke us included — the cached fix a relaunch is handed is
    /// an hour old as easily as a second (2026-12-01, 06:55 and 07:22).
    private func evidence(fix: CLLocation?, motion: CollectorMotionSummary) -> CollectorBurstPolicy.Evidence {
        let f = fix ?? freshestFix()
        return CollectorBurstPolicy.Evidence(
            now: Date(),
            speed: validSpeed(f),
            insideAKnownPlace: f.map { insideAKnownPlace($0) } ?? false,
            /* A TIEBREAKER AND NOTHING MORE — the policy reads it last, and
               only for a phone whose valid speed already says it is at rest. */
            onWifi: CollectorNetworkObserver.shared.state.onWifi,
            motion: motion
        )
    }

    /// A VALID speed, or nil. -1 is "I do not know", never "stopped". Any fix
    /// must be fresh to speak for now — the one that woke us included, since
    /// 2026-12-01 (it used to count whatever its age; see THE STALE WAKE in
    /// CollectorBurstPolicy).
    private func validSpeed(_ fix: CLLocation?) -> CLLocationSpeed? {
        guard let fix, fix.horizontalAccuracy >= 0, fix.speed >= 0 else { return nil }
        if Date().timeIntervalSince(fix.timestamp) > policy.freshFix { return nil }
        return fix.speed
    }

    /// The burst's id on the wire: its start, in epoch seconds. Equal to the
    /// envelope's `burst_started_ts`, and stamped on every point it captured.
    private var currentBurstId: Int? {
        guard burst.running, let started = burst.startedAt else { return nil }
        return Int(started.timeIntervalSince1970)
    }

    /*
     * REVIEW A RUNNING BURST. Wall clock, every wake, every tick, every live
     * update. The decisions are CollectorBurstPolicy.review; this applies them.
     */
    private func reviewBurst(fix: CLLocation?, motion: CollectorMotionSummary) {
        guard burst.running, let started = burst.startedAt else { return }
        let running = CollectorBurstPolicy.Running(
            chainStartedAt: burstChainStartedAt ?? started,
            startedAt: started,
            lastUpdateAt: burstLastLiveUpdate,
            stationarySince: burstStationarySince
        )
        switch policy.review(running, evidence(fix: fix, motion: motion)) {
        case .keep:
            return
        case .end(let why):
            endBurst(reason: why)
        case .restart(let why, let resetsCap):
            if !resetsCap {
                /* A stall or a never-yielded stream spends the budget; ANY
                   live update buys it back. Past it, stop retrying — a stream
                   that is really dead is not revived by asking a fourth time. */
                burst.noteStall()
                if burst.consecutiveStalls > maxStallRestarts {
                    endBurst(reason: "stalled_out")
                    refreshDeviceState()
                    publishStatus()
                    return
                }
            }
            restartBurst(reason: why, keepChain: !resetsCap)
        }
        refreshDeviceState()
        publishStatus()
    }

    private func startBurst(reason: String, fix: CLLocation? = nil, motion: CollectorMotionSummary? = nil) {
        guard burstTask == nil, burstSession == nil, !burst.running else {
            record("burst_refused", "already_running", fix: fix, motion: motion)
            return
        }
        guard CollectorCredential.isHeld else { return }
        guard manager.authorizationStatus == .authorizedAlways else {
            record("burst_refused", "not_always", fix: fix, motion: motion)
            return
        }
        /* A NEW chain gets a fresh stall budget. Before this the budget only
           reset on a live update, so one dead stream poisoned every later one. */
        burst.resetStallBudget()
        /*
         * CLBackgroundActivitySession is what keeps live updates coming in the
         * background — and it is also what puts the blue indicator in the
         * status bar while it runs. That is honest: something IS using
         * location continuously for these minutes.
         *
         * READ THIS BEFORE TRUSTING IT FROM A BACKGROUND WAKE. Apple, WWDC23
         * session 10180: "If you don't have an outstanding session, then you
         * must start the new session from the foreground, but you can only
         * rejoin an existing one from the background." And an Apple engineer,
         * developer forums thread 767460: "A new CLBackgroundActivitySession
         * can only be started from Foreground. From background only an
         * existing running CLBAS session can be continued." Most bursts here
         * are started from background wakes. The `burst_diag` events below
         * (`insufficiently_in_use` on iOS 18+) are how a device will say
         * whether this is what happened; the classic-API switch waits on them.
         */
        /* The layered service session FIRST, then the activity session, then
           the stream. */
        let service = makeBurstServiceSession()
        beginBurst(reason: reason, session: CLBackgroundActivitySession(), service: service,
                   chainStartedAt: Date(), fix: fix, motion: motion)
    }

    /*
     * A RESTART CREATES THE NEW SESSION BEFORE IT INVALIDATES THE OLD ONE.
     *
     * Per the Apple quotes on `startBurst`, a background process may only
     * continue a session that is still running. Ending first and then
     * creating would be a cold start from the background; creating first
     * means there is never a moment with no live session. Whether iOS counts
     * that as a rejoin is unverified — it is the cheapest arrangement that
     * does not rule it out, and the per-burst diagnostics will say.
     */
    private func restartBurst(reason: String, keepChain: Bool) {
        let chain = keepChain ? (burstChainStartedAt ?? Date()) : Date()
        let service = makeBurstServiceSession()
        let replacement = CLBackgroundActivitySession()
        endBurst(reason: reason, armAtRest: false)
        beginBurst(reason: "restart_" + reason, session: replacement, service: service, chainStartedAt: chain)
    }

    private func beginBurst(reason: String, session: CLBackgroundActivitySession, service: AnyObject?,
                            chainStartedAt: Date,
                            fix: CLLocation? = nil, motion: CollectorMotionSummary? = nil) {
        let generation = burst.begin(reason: reason, at: Date())
        burstSession = session
        burstServiceSession = service
        burstChainStartedAt = chainStartedAt
        burstStationarySince = nil
        burstLastLiveUpdate = nil
        burstDiagnostics = []
        record("burst_start", reason, fix: fix, motion: motion)
        NSLog("%@", "casa collector: burst \(generation) started (\(reason))")

        /* The watchdog is now a REVIEW TICK. It no longer owns the cap or the
           stall; it just gives the wall-clock review a chance to run while the
           process is alive, with a fresh motion reading each time. When the
           process is suspended it does not run — which is why every wake
           reviews too. */
        let tick = watchdogTick
        burstWatchdog = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: UInt64(tick) * 1_000_000_000)
                if Task.isCancelled { return }
                guard let self else { return }
                guard generation == self.burst.generation, self.burst.running else { return }
                CollectorMotion.shared.sample { [self] motion in
                    guard generation == self.burst.generation else { return }
                    self.reviewBurst(fix: nil, motion: motion)
                }
            }
        }

        let configuration = liveConfiguration
        refreshDeviceState()
        burstTask = Task { [weak self] in
            guard let self else { return }
            do {
                for try await update in CLLocationUpdate.liveUpdates(configuration) {
                    if Task.isCancelled { break }
                    /* FIRST, before anything can `return` or `continue`: the
                       review's whole job is to tell a stream that has gone
                       quiet apart from one that is delivering updates we
                       happen to throw away. */
                    self.noteLiveUpdate(update, generation: generation)
                    if let location = update.location {
                        self.capture(location, trigger: "burst", forced: false)
                        self.drainIfDue()
                    }
                    if generation == self.burst.generation {
                        self.reviewBurst(fix: update.location, motion: CollectorMotion.shared.last)
                    }
                }
            } catch {
                NSLog("%@", "casa collector: live updates ended: \(error.localizedDescription)")
                if generation == self.burst.generation {
                    self.record("burst_error", String(error.localizedDescription.prefix(120)))
                }
            }
            self.burstFinished(generation: generation)
        }
    }

    /*
     * WHICH DELIVERY RATE TO ASK CORE LOCATION FOR.
     *
     * `liveUpdates()` with no argument is `.default`, which is the most
     * aggressively power-managed configuration there is — and on 2026-11-30
     * it delivered GPS-grade fixes to a moving car roughly once every five
     * minutes. The configuration is fixed for the life of a stream, so it is
     * chosen here from the best speed we already hold, and a long trip picks
     * a fresh one when the 45-minute cap rolls over.
     *
     * `.automotiveNavigation` only when the phone is already moving at a
     * vehicle's pace: it is the right model for a road and the wrong one for a
     * walk, and asking for it while parked is how a collector becomes a
     * battery complaint.
     *
     * UNVERIFIED FROM THIS SIDE. This is the one change in this file whose
     * EFFECT nobody here can measure — it needs a phone, and what it does to
     * delivery rate is Apple's business. If it turns out to change nothing,
     * the morning's five-minute GPS cadence is unexplained and the next thing
     * to read is the unified log (`log show --predicate 'process == "Casa"'`),
     * not the crash reports.
     */
    private var liveConfiguration: CLLocationUpdate.LiveConfiguration {
        guard let fix = manager.location, fix.speed >= automotiveSpeed,
              Date().timeIntervalSince(fix.timestamp) <= 120
        else { return .default }
        return .automotiveNavigation
    }

    /*
     * THE STREAM YIELDED SOMETHING.
     *
     * The stationary flag is now read the way Apple sends it. WWDC23 10180:
     * "When pause is triggered, we will send an update with a non-nil location
     * and isStationary flag marked as True" — ONE such update, and then
     * nothing until the device moves, when "we will send isStationary marked
     * as False". The old `noteStationary` waited for a SECOND stationary
     * update 300 s after the first, which by that description never comes; it
     * was unreachable, which is why a burst sat parked at Work for 94 minutes.
     * Now the first stationary update starts the grace clock, the wall-clock
     * review ends the burst when it runs out, and the silence that follows is
     * understood as the pause rather than restarted as a stall.
     *
     * (`isStationary` rather than `stationary`: Apple renamed it in iOS 18 and
     * deprecated this spelling, but the new one is 18.0-only and the
     * deployment target is 17.0. The warning is the cost of the 17.0 floor.)
     */
    /*
     * ONLY A LOCATION IS LIVENESS (2026-12-01). An update with no location is
     * iOS saying why it has nothing to give, and counting it as liveness is
     * what told the server `already_running` with `age` 0 at three wakes
     * across fifteen minutes of a burst that delivered nothing. Its
     * diagnostics are still recorded. And it may not end a pause either: at
     * 07:28:32 one did exactly that (`burst_resumed` with no fix) and kept a
     * parked burst alive at Work.
     */
    private func noteLiveUpdate(_ update: CLLocationUpdate, generation: Int) {
        guard generation == burst.generation, burst.running else { return }
        if #available(iOS 18.0, *) { noteDiagnostics(update) }
        guard let location = update.location else { return }
        let now = Date()
        noteSeen(location)
        burst.noteUpdate(at: now)
        burstLastLiveUpdate = now
        if update.isStationary {
            if burstStationarySince == nil {
                burstStationarySince = now
                record("burst_paused", "stationary", fix: location)
            }
        } else if burstStationarySince != nil {
            burstStationarySince = nil
            record("burst_resumed", nil, fix: location)
        }
    }

    /// Remembers the newest valid fix this process has seen, from any source.
    private func noteSeen(_ location: CLLocation) {
        guard location.horizontalAccuracy >= 0 else { return }
        if let seen = lastSeenFix, seen.timestamp >= location.timestamp { return }
        lastSeenFix = location
    }

    /// The newest fix we hold: the stream's, the spine's, or the manager's cache.
    private func freshestFix() -> CLLocation? {
        switch (lastSeenFix, manager.location) {
        case let (a?, b?): return a.timestamp >= b.timestamp ? a : b
        case let (a?, nil): return a
        case let (nil, b): return b
        }
    }

    /// The policy's verdict on a `satisfied` edge for one of casa's places.
    private func arrivalVerdict(for placeId: String) -> CollectorBurstPolicy.Arrival {
        guard let place = CollectorStore.shared.places().first(where: { $0.id == placeId }) else { return .honour }
        let edgeFix = freshestFix().map { f in
            CollectorBurstPolicy.EdgeFix(
                age: Date().timeIntervalSince(f.timestamp),
                accuracy: f.horizontalAccuracy,
                speed: f.speed >= 0 ? f.speed : nil,
                distance: f.distance(from: CLLocation(latitude: place.lat, longitude: place.lon)))
        }
        return policy.arrival(placeRadius: place.radius, fix: edgeFix)
    }

    /*
     * iOS 18's OWN WORD ON WHY A STREAM IS NOT DELIVERING.
     *
     * These flags ride on CLLocationUpdate from iOS 18. `insufficientlyInUse`
     * is the one that matters: it is how iOS says an app is not entitled to
     * background updates right now — exactly the "a session started from a
     * background wake gets no powers" question. Each is recorded once per
     * burst, so a dead burst says WHY on the server.
     */
    @available(iOS 18.0, *)
    private func noteDiagnostics(_ u: CLLocationUpdate) {
        let flags: [(Bool, String)] = [
            (u.insufficientlyInUse, "insufficiently_in_use"),
            (u.serviceSessionRequired, "service_session_required"),
            (u.locationUnavailable, "location_unavailable"),
            (u.authorizationDenied, "authorization_denied"),
            (u.authorizationDeniedGlobally, "authorization_denied_globally"),
            (u.authorizationRestricted, "authorization_restricted"),
            (u.authorizationRequestInProgress, "authorization_request_in_progress"),
            (u.accuracyLimited, "accuracy_limited"),
        ]
        for (on, name) in flags where on && !burstDiagnostics.contains(name) {
            burstDiagnostics.insert(name)
            record("burst_diag", name, fix: u.location)
        }
    }

    /*
     * SHOULD A RUNNING BURST END WHEN THE PHONE GOES STATIONARY-ON-WIFI?
     * STILL NO (decided 2026-11-30, unchanged by drive-detection).
     *
     * Wifi is not an input to `CollectorBurstPolicy.review` at all. A car at a
     * long red light on its own hotspot reports itself stationary, on wifi,
     * mid-journey; ending there drops the rest of the drive to the spine. The
     * stationary ends that now exist come from the stream's own pause notice
     * and from CoreMotion — and CoreMotion reports a stopped car as
     * `automotive`, which the summary refuses to count as rest.
     */

    /// Whether a fix sits inside one of casa's own places. Geometry against
    /// the list the web layer handed down — no API call, and no dependence on
    /// the CLMonitor having been built, because this has to be answerable on a
    /// launch whose monitor stood down.
    private func insideAKnownPlace(_ location: CLLocation) -> Bool {
        placeContaining(location) != nil
    }

    /// Which place, for the one caller that needs its id: the wifi learner.
    private func placeContaining(_ location: CLLocation) -> CollectorPlace? {
        CollectorStore.shared.places().first { place in
            location.distance(from: CLLocation(latitude: place.lat, longitude: place.lon)) <= place.radius
        }
    }

    /*
     * LEARNING WHICH WIFI NETWORK BELONGS TO WHICH OF CASA'S PLACES.
     *
     * The network name is never uploaded and never stored; what is stored is a
     * salted hash, on this phone, under the place's id. See
     * CollectorPlaceNetworks for the shape and for what that is and is not
     * worth. The server only ever sees the boolean `network_at_place`.
     *
     * WHY THE GUARD IS "NOT POSITIVELY TRAVELLING" RATHER THAN "POSITIVELY AT
     * REST". The stricter guard would almost never fire: a cached fix inside
     * the home geofence routinely carries an invalid speed, and learning would
     * then depend on catching the phone with a fresh GPS fix while parked,
     * which is the one state this collector works hard not to be in.
     *
     * The cost of the looser guard is admitted rather than argued away: a car
     * driven slowly through its own driveway, phone on the car's hotspot, can
     * teach this store that the hotspot is a "home" network. That is survivable
     * for exactly one reason — a learned network is NOT an input to any burst
     * decision. It is observed and reported so that the question "would this
     * signal have been safe?" can be answered from the server data instead of
     * from an argument here.
     *
     * The geofence is the authority wherever the two disagree, by construction:
     * a learned network cannot create an edge, cannot suppress one, and cannot
     * claim a place the geometry denies.
     */
    private func learnPlaceNetworkIfParked(from fix: CLLocation? = nil) {
        guard CollectorNetworkObserver.shared.state.onWifi else { return }
        guard let fix = fix ?? manager.location,
              fix.horizontalAccuracy >= 0,
              Date().timeIntervalSince(fix.timestamp) <= 300
        else { return }
        guard !travellingNow() else { return }
        guard let place = placeContaining(fix) else { return }
        CollectorNetworkObserver.shared.learn(placeId: place.id)
    }

    /// Our best belief about whether the phone is travelling right now, from
    /// whatever fix we already hold. Deliberately conservative: an absent or
    /// stale fix answers "no".
    private func travellingNow() -> Bool {
        guard let fix = freshestFix(), Date().timeIntervalSince(fix.timestamp) <= 120 else { return false }
        return cadence.travelling(speed: fix.speed >= 0 ? fix.speed : nil)
    }

    /// Ends whatever burst is running. Safe when none is. Records why, and —
    /// when the reason means the phone is at rest — re-arms the departure
    /// geofence where it stopped.
    private func endBurst(reason: String, armAtRest: Bool = true) {
        guard burst.running || burstTask != nil || burstSession != nil || burstServiceSession != nil else { return }
        let id = currentBurstId
        let age = burst.startedAt.map { Int(Date().timeIntervalSince($0)) }
        NSLog("%@", "casa collector: burst \(burst.generation) ended (\(reason))")
        burst.endCurrent()
        burstWatchdog?.cancel()
        burstWatchdog = nil
        burstTask?.cancel()
        burstTask = nil
        burstSession?.invalidate()
        burstSession = nil
        if #available(iOS 18.0, *), let s = burstServiceSession as? CLServiceSession { s.invalidate() }
        burstServiceSession = nil
        burstStationarySince = nil
        burstLastLiveUpdate = nil
        burstChainStartedAt = nil
        record("burst_end", reason, burstId: id, age: age)
        refreshDeviceState()
        CollectorUploader.shared.drain()
        if armAtRest, Self.endsAtRest(reason) {
            armDeparture(from: nil, why: "burst_end_" + reason)
        }
    }

    /// The end reasons that mean "the phone has stopped here".
    static func endsAtRest(_ reason: String) -> Bool {
        ["stationary", "motion_stationary", "cap", "arrived"].contains(reason)
    }

    /*
     * The stream ended on its own (authorization lost, the system stopped it)
     * — or ended long ago and is only now getting round to saying so.
     *
     * THE GENERATION IS THE WHOLE POINT OF THIS METHOD. It used to ask
     * `burstTask != nil`, which is "is SOME burst running", so a cancelled
     * task waking up minutes later would end the burst that had replaced it
     * and drop the collector onto the spine with nothing logged as a failure.
     * `CLLocationUpdate.Updates` is not documented to honour cancellation
     * promptly and the loop's own `Task.isCancelled` check can only run when
     * the stream next yields, so that delay is unbounded.
     */
    private func burstFinished(generation: Int) {
        guard generation == burst.generation else {
            NSLog("%@", "casa collector: a late completion from burst \(generation) was ignored; burst \(burst.generation) is current")
            return
        }
        guard burst.running else { return }
        endBurst(reason: "stream_ended")
    }

    // MARK: - the departure geofence

    /*
     * A CIRCLE AROUND WHEREVER THE PHONE LAST SETTLED (drive-detection).
     *
     * Saved places have had exit geofences since build 28, and the data says
     * those exits do start bursts. Everywhere else — a shop, a friend's house,
     * work before Work was saved — the only signal of setting off was the
     * significant-change spine, ~500 m and minutes into the drive. So whenever
     * the phone is judged at rest (a burst ends stationary, a refusal calls it
     * at rest, an arrival, a foreground) a circle is drawn around it, and
     * leaving the circle starts a burst at once. Re-armed at each resting
     * spot by replacing the one condition under a fixed identifier.
     *
     * Radius and region budget: CollectorBurstPolicy. Identifier: plain
     * lowercase letters only, for the same reason the monitor's name is —
     * a dot crashed the phone, and nothing else has been proven safe. A place
     * slug can only ever be lowercase-and-hyphens, and a place that somehow
     * had this id is filtered out of the place set rather than allowed to
     * collide.
     */
    static let departureId = "casadeparture"

    private func armDeparture(from fix: CLLocation?, why: String) {
        guard spineRunning, CollectorCredential.isHeld else { return }
        guard let monitor else {
            /* Geofences stood down after a crash, or the monitor is still
               being built. Visible rather than silent. */
            record("departure_unarmed", "no_monitor", fix: fix)
            return
        }
        guard let f = fix ?? freshestFix(), f.horizontalAccuracy >= 0,
              Date().timeIntervalSince(f.timestamp) <= 300
        else {
            /* Nothing recent enough to anchor at. Ask for one fix; the answer
               comes back through `didUpdate`, which arms it. One request at a
               time — an edge's request answers this too. */
            if pendingFix == nil {
                pendingFix = "anchor"
                manager.requestLocation()
            }
            pendingAnchorFix = true
            return
        }
        guard let radius = policy.departureRadius(forAccuracy: f.horizontalAccuracy) else {
            record("departure_unarmed", "anchor_inaccurate", fix: f)
            return
        }
        if let a = CollectorDefaults.departureAnchor, a.radius == radius,
           f.distance(from: CLLocation(latitude: a.lat, longitude: a.lon)) < 25 {
            return   // already armed here
        }
        CollectorDefaults.departureAnchor = CollectorAnchor(
            lat: f.coordinate.latitude, lon: f.coordinate.longitude,
            radius: radius, ts: Int(Date().timeIntervalSince1970))
        let condition = CLMonitor.CircularGeographicCondition(center: f.coordinate, radius: radius)
        let id = Self.departureId
        /* `assuming: .satisfied` — the phone is inside the circle it was just
           drawn around, so the first real event is the exit. */
        Task { await monitor.add(condition, identifier: id, assuming: .satisfied) }
        monitoredRegions = min(CollectorBurstPolicy.regionBudget, monitoredPlaceCount + 1)
        record("departure_armed", why, fix: f, radius: radius)
        refreshDeviceState()
    }

    // MARK: - check-in self-heal (CollectorHeartbeat)

    /*
     * A CHECK-IN WAKE DOUBLES AS A RE-ARM (2026-12-04).
     *
     * Called by CollectorHeartbeat on a silent-push probe or a BG refresh,
     * before the check-in is built, so the envelope it carries is current and
     * already reflects the heal. Cheap: `rearm` is idempotent, and the heal
     * costs at most one `requestLocation()`.
     *
     * The gap it closes: the departure circle is re-armed only when the phone
     * is judged at rest on some wake. A process that dies mid-burst (burst
     * 1796129705, 2026-12-01) leaves it UNARMED, and a parked phone then makes
     * no wake at all — so the next departure was only seen by the spine,
     * ~500 m in. Rearm after an Always->WhenInUse->Always round trip made in
     * Settings has the same shape: `stop` cleared the anchor and nothing
     * re-armed it until the app was opened.
     */
    func prepareCheckin(reason: String) async {
        guard attached, !crashLoopStandDown else { return }
        rearm(reason: "checkin_" + reason)
        /* A cold launch from the push is still building its monitor. */
        for _ in 0..<6 where monitor == nil && monitorTask != nil && !monitorStoodDown {
            try? await Task.sleep(nanoseconds: 500_000_000)
        }
        if healDeparture(why: "heal_" + reason) {
            /* One fix was requested; its answer arms the circle through
               `didUpdate`. Wait briefly so the check-in can say so. */
            let deadline = Date().addingTimeInterval(CollectorHeartbeat.anchorWait)
            while CollectorDefaults.departureAnchor == nil, pendingAnchorFix, Date() < deadline {
                try? await Task.sleep(nanoseconds: 500_000_000)
            }
        }
        refreshDeviceState()
    }

    /// Arms the departure circle if it should be armed and is not, or replaces
    /// one the phone has plainly left without an exit being seen. Returns
    /// whether a fix was requested to anchor it.
    private func healDeparture(why: String) -> Bool {
        guard spineRunning, CollectorCredential.isHeld, !burst.running, monitor != nil else { return false }
        /* A travelling phone is not at rest; the spine and the bursts own it. */
        if travellingNow() { return false }
        if let a = CollectorDefaults.departureAnchor {
            /* ARMED, BUT IS THE CLAIM TRUE? An anchor the phone is well outside
               of (by a fresh, accurate fix) means its exit was never delivered
               — so `departure: true` was a promise nothing kept. Re-anchor. */
            guard let f = freshestFix(), f.horizontalAccuracy >= 0, f.horizontalAccuracy <= 100,
                  Date().timeIntervalSince(f.timestamp) <= 300,
                  f.distance(from: CLLocation(latitude: a.lat, longitude: a.lon)) > a.radius + f.horizontalAccuracy
            else { return false }
            record("departure_unarmed", "stale_anchor", fix: f, radius: a.radius)
            CollectorDefaults.departureAnchor = nil
        }
        armDeparture(from: nil, why: why)
        return pendingAnchorFix
    }

    // MARK: - telemetry

    /*
     * Record one decision for the server. See CollectorEvent. Local-only work
     * (a file append); the uploader carries it with the next batch. Nothing
     * reads these back to decide anything — they are the explanation, not an
     * input.
     */
    private func record(_ kind: String, _ reason: String? = nil, fix: CLLocation? = nil,
                        motion: CollectorMotionSummary? = nil, place: String? = nil,
                        radius: Double? = nil, burstId: Int? = nil, age: Int? = nil) {
        guard CollectorCredential.isHeld else { return }
        let m = motion ?? CollectorMotion.shared.last
        var e = CollectorEvent(id: UUID().uuidString,
                               ts: Int((Date().timeIntervalSince1970 * 1000).rounded()),
                               kind: kind)
        e.reason = reason
        e.burst = burstId ?? currentBurstId
        if let fix, fix.horizontalAccuracy >= 0 {
            e.accuracy = fix.horizontalAccuracy
            e.lat = fix.coordinate.latitude
            e.lon = fix.coordinate.longitude
            if fix.speed >= 0 { e.speed = fix.speed }
        }
        e.place = place
        e.radius = radius
        e.age = age
        e.motion = m.current
        e.motionAccess = CollectorMotion.access.rawValue
        CollectorStore.shared.appendEvent(e)
        NSLog("%@", "casa collector: event \(kind) \(reason ?? "")")
    }

    /// Hands a running burst's points to the uploader, at most once every
    /// `drainInterval`. `drain()` is already a no-op when there is nothing
    /// queued, an upload in flight, or a backoff standing, so the only thing
    /// this adds is a clock.
    private func drainIfDue() {
        let now = Date()
        if let last = lastDrainAt, now.timeIntervalSince(last) < drainInterval { return }
        lastDrainAt = now
        refreshDeviceState()
        CollectorUploader.shared.drain()
    }

    // MARK: - capture

    /// The one place a fix becomes a queued point.
    ///
    /// `forced` is for the edges — an arrival, a departure, a significant
    /// change. Those are the points the whole timeline is derived from and
    /// they are never thrown away by the throttle, which mirrors the server's
    /// own rule that a place change short-circuits everything else.
    private func capture(_ location: CLLocation, trigger: String, forced: Bool) {
        guard location.horizontalAccuracy >= 0 else { return }   // negative means the fix is invalid

        let speed: CLLocationSpeed? = location.speed >= 0 ? location.speed : nil
        /* Every valid fix, kept or not and forced or not, may move the
           settling clock: the drive's last burst fix is what starts it. */
        if cadence.travelling(speed: speed),
           lastTravelledAt.map({ location.timestamp > $0 }) ?? true {
            lastTravelledAt = location.timestamp
        }

        if !forced, let previous = lastKept {
            let elapsed = location.timestamp.timeIntervalSince(previous.timestamp)
            let moved = location.distance(from: previous)
            /* Speed is handed over only when Core Location says it is valid.
               A negative speed is "I do not know", not "stopped", and
               CollectorCadence infers motion differently in that case. */
            guard cadence.keep(elapsed: elapsed, moved: moved, speed: speed,
                               settling: cadence.settling(
                                   sinceTravelled: lastTravelledAt.map { location.timestamp.timeIntervalSince($0) }),
                               uncertainty: location.horizontalAccuracy + max(previous.horizontalAccuracy, 0))
            else { return }
        }

        let battery = batterySnapshot()
        let fix = CollectorFix(
            // Rounded ONCE, here. See CollectorFix.
            ts: Int(location.timestamp.timeIntervalSince1970.rounded()),
            lat: location.coordinate.latitude,
            lon: location.coordinate.longitude,
            accuracy: location.horizontalAccuracy,
            speed: speed,
            course: location.course >= 0 ? location.course : nil,
            battery: battery,
            trigger: trigger,
            burst: currentBurstId
        )
        if CollectorStore.shared.append(fix) {
            lastKept = location
            lastTrigger = trigger
        }
    }

    /// A fix for right now, for an edge that arrived without one.
    private func captureCurrent(trigger: String) {
        /*
         * THE EDGE THAT VANISHED (2026-11-30). This used to capture
         * `manager.location` unconditionally — the CACHED fix, which during a
         * burst or right after a significant change is the very fix that was
         * just enqueued. CollectorStore.append drops any fix whose second is
         * not newer than the last one enqueued, so the edge's point was
         * silently discarded on the phone, before the server's
         * UNIQUE(person, ts, source) was ever reached. Home exit 15:32 (SLC at
         * 15:32:51), YMCA 15:37 and Home 16:22 all line up with an SLC fix at
         * the same moment and no `place` row.
         *
         * Now: a cached fix is used only if it is fresh AND newer than the
         * queue's watermark; otherwise one fresh fix is requested. And the
         * edge itself is recorded as a telemetry event by the caller first,
         * which no watermark can drop.
         */
        if let location = manager.location,
           Date().timeIntervalSince(location.timestamp) <= 30,
           Int(location.timestamp.timeIntervalSince1970.rounded()) > CollectorDefaults.lastEnqueuedTs {
            capture(location, trigger: trigger, forced: true)
            return
        }
        // requestLocation() delivers exactly one through the delegate and
        // then stops by itself, which is the cheapest way to turn an edge
        // into a point.
        pendingFix = trigger
        manager.requestLocation()
    }

    // MARK: - device state

    /// Publishes the phone's own state to the store, where the uploader can
    /// read it from a network thread. Written here, on the main actor, because
    /// both UIDevice and CLLocationManager's authorization are main-actor
    /// reads; the store is the thread-safe seam between the two sides.
    private func refreshDeviceState() {
        let battery = CollectorHeartbeat.batteryStateLabel(UIDevice.current.batteryState)
        /*
         * THE DIAGNOSTIC ENVELOPE, AND WHY IT CARRIES THE COLLECTOR'S OWN
         * STATE AND NOT JUST THE PHONE'S.
         *
         * On 2026-11-30 the whole question was "was a burst running?", and
         * NOTHING that reached the server could answer it: `trigger` was
         * local-only, so the answer had to be reverse-engineered from the
         * `accuracy` column. It cost a morning and is still not certain.
         *
         * Two things were added that day and they answer different halves.
         * `CollectorFix.trigger` now goes out PER POINT, which says what each
         * fix was: it is the one that tells "no burst ran" from "a burst ran
         * and its stream was duty-cycled". These keys are PER BATCH and say
         * what the machinery believed about itself at the moment it posted —
         * which burst, since when, why it started, and whether the spine is
         * even armed. Neither replaces the other.
         *
         * IT IS DIAGNOSTIC AND NOTHING MAY DEPEND ON IT. Nothing about
         * authorization, minting, or whether a point is accepted reads any of
         * this; it is a client's self-report, which is exactly why it is
         * allowed to be detailed. The server records it and shows it.
         *
         * PLIST-SAFE, WHICH IS WHY THE NULLS ARE NOT HERE. This dictionary
         * goes through UserDefaults, which cannot store a nil or an NSNull
         * inside a dictionary — the whole `set` would fail and the envelope
         * would go out stale. So a key with no value is OMITTED here and
         * CollectorUploader.body(for:) puts the JSON `null` in. The wire
         * contract is "integer or null", and it is kept there.
         */
        var envelope: [String: Any] = [
            "authorization": Self.label(manager.authorizationStatus),
            "precise": manager.accuracyAuthorization == .fullAccuracy,
            "battery_state": battery,
            "collector": "casa:ios",
            "bursting": burst.running,
            "spine": spineRunning,
            "launches": CollectorGuards.launchesInWindow(),
        ]
        if let started = burst.startedAt {
            envelope["burst_started_ts"] = Int(started.timeIntervalSince1970)
        }
        if let reason = burst.reason { envelope["burst_reason"] = reason }
        if let trigger = lastTrigger { envelope["last_trigger"] = trigger }
        /*
         * THE NETWORK, AS DIAGNOSTICS AND NOTHING ELSE.
         *
         *   network           the interface TYPE, or absent -> null when no
         *                     path has arrived yet. Absent and `false` are
         *                     different facts here, as everywhere in this
         *                     envelope.
         *   network_known     whether a path has arrived. Always written, like
         *                     `bursting` and `spine`, so absence can only mean
         *                     an envelope an older build left behind.
         *   network_at_place  whether this wifi network is one learned inside
         *                     a saved place. Absent -> null means "on wifi and
         *                     could not identify it"; `false` means "positively
         *                     not one of ours". NEVER the network's name, and
         *                     never its hash: the name is turned into a salted
         *                     hash on arrival and only this boolean leaves the
         *                     phone.
         */
        let net = CollectorNetworkObserver.shared.state
        envelope["network_known"] = net.known
        if let kind = net.kind { envelope["network"] = kind.rawValue }
        if let atPlace = net.atPlace { envelope["network_at_place"] = atPlace }
        /*
         * DRIVE DETECTION, AS DIAGNOSTICS (2026-11-30).
         *
         *   motion            CoreMotion ACCESS: authorized / denied /
         *                     restricted / notDetermined / unavailable. Not
         *                     `authorized` means motion is not a decision
         *                     input and the policy is the pre-motion one —
         *                     reported so that is visible, not inferred.
         *   motion_activity   the activity in effect at the last reading, or
         *                     absent -> null.
         *   departure         whether a departure geofence is armed.
         *   departure_radius  its radius in metres, or absent -> null.
         *   regions           conditions the monitor is watching (budget 20).
         *   events_queued     telemetry events still on the phone.
         *   events_dropped    telemetry events ever trimmed from a full queue.
         */
        envelope["motion"] = CollectorMotion.access.rawValue
        if let activity = CollectorMotion.shared.last.current { envelope["motion_activity"] = activity }
        let anchor = CollectorDefaults.departureAnchor
        envelope["departure"] = anchor != nil
        if let anchor { envelope["departure_radius"] = Int(anchor.radius.rounded()) }
        envelope["regions"] = monitoredRegions
        envelope["events_queued"] = CollectorStore.shared.eventCount
        envelope["events_dropped"] = CollectorDefaults.eventsDropped
        /*
         * HEALTH WITH EVERY CONTACT (2026-12-04). What lets the server tell a
         * resting phone from one that cannot report: Low Power Mode and
         * Background App Refresh (which suppress the check-in probe and the BG
         * refresh), battery, whether the geofences are up, and where and since
         * when the departure circle is armed. `heartbeat` and `app_version`
         * are added on the way out (CollectorUploader.completedDeviceEnvelope).
         */
        envelope.merge(CollectorHeartbeat.health(
            lowPower: ProcessInfo.processInfo.isLowPowerModeEnabled,
            backgroundRefresh: UIApplication.shared.backgroundRefreshStatus,
            batteryLevel: UIDevice.current.batteryLevel,
            batteryState: UIDevice.current.batteryState,
            anchor: anchor,
            geofences: geofencesUp)) { _, new in new }
        CollectorDefaults.deviceEnvelope = envelope
    }

    private func batterySnapshot() -> Int? {
        let level = UIDevice.current.batteryLevel
        guard level >= 0 else { return nil }   // -1 when monitoring is off
        return Int((level * 100).rounded())
    }

    // MARK: - small helpers

    /// The only hosts a credential may be posted to. The webview's navigation
    /// policy has the same list for the same reason.
    private static let allowedOrigins: Set<String> = [
        "https://home.devswartz.com",
        "https://demo.devswartz.com",
    ]

    private static func label(_ status: CLAuthorizationStatus) -> String {
        switch status {
        case .notDetermined: return "notDetermined"
        case .restricted: return "restricted"
        case .denied: return "denied"
        case .authorizedAlways: return "always"
        case .authorizedWhenInUse: return "whenInUse"
        @unknown default: return "unknown"
        }
    }
}

extension Notification.Name {
    static let casaCollectorStatus = Notification.Name("casaCollectorStatus")
}
