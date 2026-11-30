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

    /// A burst is capped rather than trusted to end. Something has to stop it
    /// if neither an arrival nor a stationary phone does — but a cap that
    /// fires while the phone is still moving ROLLS OVER into a fresh burst
    /// rather than stranding the rest of the journey on the spine. The cap
    /// exists to bound a leaked session, not to stop a real drive.
    private let burstCap: TimeInterval = 45 * 60
    /// How dense the trail is. See CollectorCadence — the rule used to be
    /// "≥ 60 s AND ≥ 60 m" for everything, which made one point a minute the
    /// densest trail this collector could draw even when nothing was wrong.
    private let cadence = CollectorCadence.standard
    /// How long the phone has to report itself stationary before the burst is
    /// ended. One stationary update is a red light, not an arrival.
    private let stationaryGrace: TimeInterval = 300
    /*
     * THE WATCHDOG, AND WHY ITS THRESHOLD IS SO LONG.
     *
     * A burst whose `liveUpdates()` stream has silently stopped yielding is
     * indistinguishable from a healthy one: the task is alive, the session is
     * alive, `bursting` reports true, and the only thing that still produces
     * points is the spine. That is a silent degradation, which is the failure
     * mode this house treats as a defect in its own right — so something has
     * to notice, and it must not need an iOS relaunch to do it.
     *
     * Ten minutes, not one. `liveUpdates()` is ALLOWED to be sparse: the
     * system duty-cycles it, and the 2026-11-30 evidence is consistent with
     * five-minute delivery in the background. A watchdog that fires inside
     * that window would tear down and rebuild a working session all day,
     * which costs battery and the blue indicator and fixes nothing. Ten
     * minutes is past any delivery interval observed and still well inside a
     * commute.
     *
     * `maxStallRestarts` bounds the answer to two fresh sessions, and ANY
     * live update clears the budget — so a restart that works costs nothing,
     * and a stream that is genuinely dead stops being retried instead of
     * being retried forever.
     */
    private let burstStall: TimeInterval = 600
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
    /// Apple's budget is 20 regions per app. Home comes first; today it is the
    /// only place that exists.
    private let maxGeofences = 20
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
    /// The burst's lifetime, generation and liveness. See CollectorBurstState:
    /// the generation is what stops a LATE completion from a burst that is
    /// already over from ending the one that replaced it.
    private var burst = CollectorBurstState()
    private var burstWatchdog: Task<Void, Never>?
    /// A Task rather than a DispatchWorkItem: its body inherits this object's
    /// isolation, so it can simply end the burst. A DispatchWorkItem's block is
    /// not isolated and could not.
    private var burstTimeout: Task<Void, Never>?
    private var stationarySince: Date?
    private var lastKept: CLLocation?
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
    /// Set while a one-shot `requestLocation()` is outstanding, because its
    /// answer arrives through the same delegate method as a significant
    /// change — and an arrival must not be mistaken for setting off on a
    /// journey and start a burst.
    private var pendingSingleFix = false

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
        refreshDeviceState()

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
            let kept = Array(parsed.prefix(maxGeofences))
            CollectorStore.shared.setPlaces(kept)
            /* A deleted place must not leave its learned networks behind. */
            CollectorPlaceNetworks.prune(toPlaces: Set(kept.map { $0.id }))
            if parsed.count > maxGeofences {
                NSLog("%@", "casa collector: \(parsed.count) places, keeping the first \(maxGeofences) (Apple's budget)")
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
            "geofences": !monitorStoodDown && !crashLoopStandDown
                && CollectorGuards.monitorFailures == 0,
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
            if spineRunning { stop(reason: "no credential") }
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
            if spineRunning { stop(reason: "authorization is \(Self.label(manager.authorizationStatus))") }
            publishStatus()
            return
        }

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
        let places = CollectorStore.shared.places()
        let wanted = Set(places.map { $0.id })
        for id in await monitor.identifiers where !wanted.contains(id) {
            await monitor.remove(id)
        }
        for place in places {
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
        switch event.state {
        case .satisfied:
            // An arrival. The edge itself is the point the timeline is built
            // from, so it is never throttled away — and the drive is over, so
            // the burst ends.
            NSLog("%@", "casa collector: arrived at \(event.identifier)")
            captureCurrent(trigger: "place")
            endBurst(reason: "arrived at " + event.identifier)
            /* The arrival instant is the most certain "inside this place" this
               app ever gets, so it is the best moment to learn the network —
               though joining a wifi network takes seconds and this will often
               be too early. The foreground and significant-change paths pick
               up whatever this misses. */
            learnPlaceNetworkIfParked()
        case .unsatisfied:
            NSLog("%@", "casa collector: left \(event.identifier)")
            captureCurrent(trigger: "place")
            startBurst(reason: "left " + event.identifier)
        case .unknown:
            break
        case .unmonitored:
            NSLog("%@", "casa collector: \(event.identifier) is not being monitored (over the region budget?)")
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
        let answeringRequest = pendingSingleFix
        pendingSingleFix = false
        for location in locations {
            capture(location, trigger: answeringRequest ? "place" : "slc", forced: true)
        }
        // Real movement, and the app may well have just been relaunched for
        // it. Give the next stretch its shape — but not when this fix is the
        // answer to a one-shot request for an edge we already handled.
        if !answeringRequest, !burst.running, last.horizontalAccuracy >= 0,
           cadence.shouldStartBurst(speed: last.speed >= 0 ? last.speed : nil,
                                    insideAKnownPlace: insideAKnownPlace(last),
                                    /* A TIEBREAKER AND NOTHING MORE. False
                                       whenever the path is still unknown, and
                                       ignored entirely unless the fix carries
                                       a VALID speed below walking pace — see
                                       CollectorCadence.shouldStartBurst for
                                       the car-hotspot trap this ordering
                                       exists to close. */
                                    onWifi: CollectorNetworkObserver.shared.state.onWifi) {
            startBurst(reason: "significant change")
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
        pendingSingleFix = false
        NSLog("%@", "casa collector: location error: \(error.localizedDescription)")
    }

    // MARK: - shape (bounded bursts)

    private func startBurst(reason: String) {
        guard burstTask == nil, burstSession == nil, !burst.running else { return }
        guard CollectorCredential.isHeld, manager.authorizationStatus == .authorizedAlways else { return }

        /*
         * CLBackgroundActivitySession is what keeps live updates coming in the
         * background — and it is also what puts the blue indicator in the
         * status bar while it runs. That is honest: something IS using
         * location continuously for these minutes.
         */
        let generation = burst.begin(reason: reason, at: Date())
        burstSession = CLBackgroundActivitySession()
        stationarySince = nil
        NSLog("%@", "casa collector: burst \(generation) started (\(reason))")

        let cap = burstCap
        burstTimeout = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(cap) * 1_000_000_000)
            guard !Task.isCancelled else { return }
            self?.burstCapReached(generation: generation)
        }

        let tick = watchdogTick
        burstWatchdog = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: UInt64(tick) * 1_000_000_000)
                if Task.isCancelled { return }
                guard let self else { return }
                self.checkBurstProgress(generation: generation)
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
                       watchdog's whole job is to tell a stream that has gone
                       quiet apart from one that is delivering updates we
                       happen to throw away. */
                    self.noteLiveUpdate(generation: generation)
                    // `isStationary` rather than `stationary`: Apple renamed it
                    // in iOS 18 and deprecated this spelling, but the new one
                    // is 18.0-only and the deployment target is 17.0. An
                    // availability guard cannot silence a deprecation, so the
                    // warning is the correct cost of the 17.0 floor.
                    let stationary = update.isStationary
                    if let location = update.location {
                        self.capture(location, trigger: "burst", forced: false)
                        self.drainIfDue()
                    }
                    self.noteStationary(stationary, generation: generation)
                }
            } catch {
                NSLog("%@", "casa collector: live updates ended: \(error.localizedDescription)")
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

    /// The stream yielded something. Not necessarily a location — an
    /// authorization signal or a stationary flag counts, because what the
    /// watchdog needs to know is whether the STREAM is alive.
    private func noteLiveUpdate(generation: Int) {
        guard generation == burst.generation else { return }
        burst.noteUpdate(at: Date())
    }

    /*
     * SHOULD A RUNNING BURST END WHEN THE PHONE GOES STATIONARY-ON-WIFI?
     * DECIDED 2026-11-30: NO, AND NOTHING WIFI-DRIVEN WAS ADDED HERE.
     *
     * Three reasons, in order of weight.
     *
     *  1. THIS IS THE ONE PATH WHERE A MOVING PHONE IS ALREADY IN A BURST, so
     *     it is the one path where "on wifi" could end a drive. A car at a long
     *     red light on its own hotspot, a train in a tunnel, a bus in traffic:
     *     each reports itself stationary for a while, on wifi, mid-journey. End
     *     the burst there and the rest of the journey is the spine alone —
     *     five-minute dots, which IS the bug of 2026-11-30 with the cause moved
     *     somewhere nobody would look. The asymmetry decides it: declining to
     *     START a burst saves up to 45 minutes of GPS and risks nothing,
     *     because the departure geofence and the next significant change both
     *     still start one. Ending one early saves only the remainder and risks
     *     the whole rest of a drive.
     *  2. THE PATH IT WOULD HAVE TO HANG OFF LOOKS DEAD. `stationarySince`
     *     needs `update.isStationary` true twice, `stationaryGrace` (300 s)
     *     apart, with no intervening non-stationary update to reset it — and on
     *     2026-11-29 a burst survived 38 minutes in a driveway and was ended by
     *     the 45-minute cap, not by this. Whether iOS never set the flag or the
     *     grace kept being reset is NOT ESTABLISHED and cannot be established
     *     without a device. Hanging new behaviour off a path that has never
     *     been observed to execute would be a change that cannot be shown to
     *     work or to fail.
     *  3. There is no battery left to win. The 45-minute cap already bounds a
     *     leaked burst, and `burstCapReached` only rolls over while
     *     `travellingNow()` is true, so a burst on a genuinely parked phone
     *     already ends at the cap rather than continuing.
     *
     * If this is revisited with a device in hand, the thing to prove FIRST is
     * that `noteStationary` executes at all: `log show --predicate
     * 'process == "Casa"'` should show "burst N ended (stationary)" for a phone
     * parked outside a saved place. Until that line has been seen, this path is
     * not a foundation.
     */
    private func noteStationary(_ stationary: Bool, generation: Int) {
        guard generation == burst.generation, burst.running else { return }
        guard stationary else { stationarySince = nil; return }
        if let since = stationarySince {
            if Date().timeIntervalSince(since) >= stationaryGrace {
                endBurst(reason: "stationary")
            }
        } else {
            stationarySince = Date()
        }
    }

    /*
     * THE 45-MINUTE CAP, WHICH NOW ROLLS OVER INSTEAD OF STRANDING A DRIVE.
     *
     * The cap used to just stop. Nothing restarted the burst until the next
     * significant change or geofence edge, so a journey longer than 45 minutes
     * finished on the spine alone — five-minute dots, which is precisely the
     * symptom being fixed here.
     *
     * Ending and immediately starting is only safe because of the generation:
     * before it, the burst just ended could wake up at any later moment and
     * call `burstFinished()`, which would have ended the replacement.
     */
    private func burstCapReached(generation: Int) {
        guard generation == burst.generation, burst.running else { return }
        let stillTravelling = travellingNow()
        endBurst(reason: "45 minute cap")
        if stillTravelling {
            startBurst(reason: "45 minute cap, still moving")
        }
        publishStatus()
    }

    /*
     * THE SELF-HEAL. A burst that has stopped delivering is not a burst.
     *
     * Note what this does NOT do: it does not ask whether the phone is moving
     * before restarting. During a stall there is by definition no fresh fix to
     * ask, so a movement test here would answer "parked" for a stalled drive
     * — the exact case that has to recover. What bounds it instead is
     * `maxStallRestarts`, and a single live update clearing the budget.
     */
    private func checkBurstProgress(generation: Int) {
        guard generation == burst.generation, burst.running else { return }
        guard burst.stalled(now: Date(), after: burstStall) else { return }
        burst.noteStall()
        let quiet = Int(burstStall)
        if burst.consecutiveStalls > maxStallRestarts {
            NSLog("%@", "casa collector: burst \(generation) has delivered nothing for \(quiet)s and \(burst.consecutiveStalls) restarts have not helped — ending it and leaving the spine to it")
            endBurst(reason: "stalled, and restarting did not help")
        } else {
            NSLog("%@", "casa collector: burst \(generation) has delivered nothing for \(quiet)s — restarting it (stall \(burst.stalls))")
            endBurst(reason: "stalled")
            startBurst(reason: "restarted after a stall")
        }
        refreshDeviceState()
        publishStatus()
    }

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
        guard let fix = manager.location, Date().timeIntervalSince(fix.timestamp) <= 120 else { return false }
        return cadence.travelling(speed: fix.speed >= 0 ? fix.speed : nil)
    }

    /// Ends whatever burst is running. Safe when none is.
    private func endBurst(reason: String) {
        guard burst.running || burstTask != nil || burstSession != nil else { return }
        NSLog("%@", "casa collector: burst \(burst.generation) ended (\(reason))")
        burst.endCurrent()
        burstTimeout?.cancel()
        burstTimeout = nil
        burstWatchdog?.cancel()
        burstWatchdog = nil
        burstTask?.cancel()
        burstTask = nil
        burstSession?.invalidate()
        burstSession = nil
        stationarySince = nil
        refreshDeviceState()
        CollectorUploader.shared.drain()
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
        endBurst(reason: "the update stream ended")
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

        if !forced, let previous = lastKept {
            let elapsed = location.timestamp.timeIntervalSince(previous.timestamp)
            let moved = location.distance(from: previous)
            /* Speed is handed over only when Core Location says it is valid.
               A negative speed is "I do not know", not "stopped", and
               CollectorCadence infers motion differently in that case. */
            guard cadence.keep(elapsed: elapsed, moved: moved,
                               speed: location.speed >= 0 ? location.speed : nil)
            else { return }
        }

        let battery = batterySnapshot()
        let fix = CollectorFix(
            // Rounded ONCE, here. See CollectorFix.
            ts: Int(location.timestamp.timeIntervalSince1970.rounded()),
            lat: location.coordinate.latitude,
            lon: location.coordinate.longitude,
            accuracy: location.horizontalAccuracy,
            speed: location.speed >= 0 ? location.speed : nil,
            course: location.course >= 0 ? location.course : nil,
            battery: battery,
            trigger: trigger
        )
        if CollectorStore.shared.append(fix) {
            lastKept = location
            lastTrigger = trigger
        }
    }

    /// A fix for right now, for an edge that arrived without one.
    private func captureCurrent(trigger: String) {
        if let location = manager.location {
            capture(location, trigger: trigger, forced: true)
            return
        }
        // No cached fix. requestLocation() delivers exactly one through the
        // delegate and then stops by itself, which is the cheapest way to turn
        // an edge into a point.
        pendingSingleFix = true
        manager.requestLocation()
    }

    // MARK: - device state

    /// Publishes the phone's own state to the store, where the uploader can
    /// read it from a network thread. Written here, on the main actor, because
    /// both UIDevice and CLLocationManager's authorization are main-actor
    /// reads; the store is the thread-safe seam between the two sides.
    private func refreshDeviceState() {
        let battery: String
        switch UIDevice.current.batteryState {
        case .charging: battery = "charging"
        case .full: battery = "full"
        case .unplugged: battery = "unplugged"
        default: battery = "unknown"
        }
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
