import BackgroundTasks
import Foundation
import UIKit

/*
 * HEALTH WITH EVERY CONTACT, AND A SPARSE "ARE YOU THERE?" (2026-12-04).
 *
 * A parked phone arms a 150 m departure geofence and then says nothing, by
 * design: that silence is the battery saving. The cost was that "resting
 * normally" and "actually disconnected" looked identical from the server. This
 * file is the difference, and it is deliberately NOT a heartbeat timer:
 *
 *   - every batch carries the phone's health (CollectorController writes it
 *     into the device envelope through `health(...)` below), so any contact
 *     the phone makes anyway also says whether it is still able to report;
 *   - the server may ask, RARELY, with a silent push (`casa.kind = checkin`);
 *     the phone answers with an ordinary ingest batch that has no points;
 *   - a BGAppRefreshTask at most every ~4 h is the fallback for when the
 *     server has not asked. iOS decides when (and whether) it runs.
 *
 * A resting phone answers the probe; a phone that cannot (offline, switched
 * off, force-quit, collector dead) does not — and that unanswered probe is the
 * server's "disconnected". Both wakes also run the collector's re-arm, so a
 * departure geofence that should be armed and is not gets armed (self-heal).
 *
 * The wire contract (server written to it exactly):
 *   POST /api/v1/ingest/location, existing device credential, body
 *   {"events":[{"id","ts"(epoch s),"kind":"checkin","reason":"push"|
 *    "bg_refresh"|"launch","ref"?}], "device":{…envelope…}}
 */
enum CollectorHeartbeat {
    /// Protocol version on every envelope. Its PRESENCE is what tells the
    /// server this build answers check-ins; an older build never sends it, so
    /// the server knows not to read that build's silence as disconnection.
    static let protocolVersion = 1
    /// Must match BGTaskSchedulerPermittedIdentifiers in Info.plist: registering
    /// an identifier missing there is an uncaught exception at launch.
    static let refreshTaskIdentifier = "com.devswartz.casa.heartbeat"
    /// SPARSE on purpose — battery saving stays. iOS treats it as "not before",
    /// and in practice runs it later (or never, under Low Power Mode).
    static let refreshInterval: TimeInterval = 4 * 3600
    /// A silent push gets ~30 s of background time; finish inside it, or iOS
    /// counts the wake against the app and throttles later pushes.
    static let budget: TimeInterval = 25
    /// How long a self-heal may wait for its one anchor fix before the
    /// check-in goes out anyway (saying `departure: false`, honestly).
    static let anchorWait: TimeInterval = 10

    // MARK: - pure helpers (CollectorHeartbeatTests)

    /*
     * The health keys of the device envelope, from plain values.
     *
     * Every value is plist-safe (Bool/Int/Double/String): the envelope goes
     * through UserDefaults, which silently refuses a dictionary holding a nil
     * or NSNull. So an unknown value is OMITTED, never nulled:
     *   battery_level      0...100, omitted while iOS reports -1 (unknown);
     *   departure_lat/lon  omitted when no departure geofence is armed;
     *   departure_armed_ts omitted when unarmed (the anchor carries its time).
     */
    static func health(lowPower: Bool,
                       backgroundRefresh: UIBackgroundRefreshStatus,
                       batteryLevel: Float,
                       batteryState: UIDevice.BatteryState,
                       anchor: CollectorAnchor?,
                       geofences: Bool) -> [String: Any] {
        var out: [String: Any] = [
            "low_power": lowPower,
            "background_refresh": backgroundRefreshLabel(backgroundRefresh),
            "battery_state": batteryStateLabel(batteryState),
            "geofences": geofences,
        ]
        if batteryLevel >= 0 {
            out["battery_level"] = min(100, max(0, Int((batteryLevel * 100).rounded())))
        }
        if let anchor {
            out["departure_lat"] = anchor.lat
            out["departure_lon"] = anchor.lon
            if anchor.ts > 0 { out["departure_armed_ts"] = anchor.ts }
        }
        return out
    }

    static func backgroundRefreshLabel(_ s: UIBackgroundRefreshStatus) -> String {
        switch s {
        case .available: return "available"
        case .denied: return "denied"
        case .restricted: return "restricted"
        @unknown default: return "restricted"
        }
    }

    static func batteryStateLabel(_ s: UIDevice.BatteryState) -> String {
        switch s {
        case .charging: return "charging"
        case .full: return "full"
        case .unplugged: return "unplugged"
        default: return "unknown"
        }
    }

    /// "1.0.2 (79)". From the bundle the code is running in, so it cannot be
    /// stale the way a value cached in UserDefaults by an older build can.
    static func appVersion(_ info: [String: Any]?) -> String {
        let short = info?["CFBundleShortVersionString"] as? String ?? "?"
        let build = info?["CFBundleVersion"] as? String ?? "?"
        return "\(short) (\(build))"
    }

    /// One `checkin` event. `ref` echoes the push's `casa.ref` so the server
    /// can match the answer to the probe; omitted (not null) when there is none.
    static func checkinEvent(id: String, ts: Int, reason: String, ref: String?) -> [String: Any] {
        var e: [String: Any] = ["id": id, "ts": ts, "kind": "checkin", "reason": reason]
        if let ref, !ref.isEmpty { e["ref"] = ref }
        return e
    }

    /// The whole body: NO `points` key, by contract.
    static func checkinBody(event: [String: Any], device: [String: Any]) -> [String: Any] {
        ["events": [event], "device": device]
    }

    /// A probe is `{"casa":{"kind":"checkin","ref":"…"}}`. Returns nil for any
    /// other push (which keeps doing what pushes always did).
    struct Probe: Equatable { let ref: String? }

    static func probe(_ userInfo: [AnyHashable: Any]) -> Probe? {
        guard let casa = userInfo["casa"] as? [String: Any],
              casa["kind"] as? String == "checkin" else { return nil }
        return Probe(ref: casa["ref"] as? String)
    }

    enum Outcome: Equatable {
        /// 2xx from the server.
        case sent
        /// Sent, or tried to, and it did not land in time.
        case failed
        /// Nothing to send: no credential (the collector ships dark).
        case nothing

        var fetchResult: UIBackgroundFetchResult {
            switch self {
            case .sent: return .newData
            case .failed: return .failed
            case .nothing: return .noData
            }
        }
    }

    static func outcome(forStatus status: Int?) -> Outcome {
        guard let status, (200...299).contains(status) else { return .failed }
        return .sent
    }

    // MARK: - the check-in

    /// One check-in in flight. `finish` is idempotent, so the response, the
    /// 25 s deadline and a BGTask expiry can all race to it safely.
    @MainActor
    final class Attempt {
        private var done = false
        fileprivate var task: URLSessionDataTask?
        private let completion: (Outcome) -> Void

        fileprivate init(_ completion: @escaping (Outcome) -> Void) { self.completion = completion }

        var finished: Bool { done }

        func finish(_ outcome: Outcome) {
            guard !done else { return }
            done = true
            task?.cancel()
            task = nil
            completion(outcome)
        }
    }

    /// No cookies either way, like the uploader's direct session: this client
    /// carries one single-purpose bearer and nothing else.
    private static let session: URLSession = {
        let c = URLSessionConfiguration.ephemeral
        c.httpShouldSetCookies = false
        c.httpCookieAcceptPolicy = .never
        c.httpCookieStorage = nil
        c.timeoutIntervalForRequest = 15
        c.waitsForConnectivity = false
        return URLSession(configuration: c)
    }()

    /*
     * Heal, then answer. The re-arm runs FIRST so the envelope the server gets
     * already says whether the departure geofence is now armed; the post is a
     * direct data task (not the uploader's queue, which may be backing off or
     * mid-pass) so it can finish inside a push's ~30 s. `completion` is called
     * exactly once, on the main actor, within `budget` seconds.
     */
    @discardableResult
    @MainActor
    static func checkIn(reason: String, ref: String?,
                        completion: @escaping (Outcome) -> Void) -> Attempt {
        let attempt = Attempt(completion)
        guard let credential = CollectorCredential.load(),
              CollectorCredential.looksLikeCredential(credential),
              let url = CollectorUploader.ingestEndpoint()
        else {
            /* Ships dark — or the Keychain is still locked before the first
               unlock after a reboot. Either way there is nothing to send with. */
            attempt.finish(.nothing)
            return attempt
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + budget) {
            MainActor.assumeIsolated { attempt.finish(.failed) }
        }
        Task { @MainActor in
            await CollectorController.shared.prepareCheckin(reason: reason)
            guard !attempt.finished else { return }
            let event = checkinEvent(id: UUID().uuidString, ts: Int(Date().timeIntervalSince1970),
                                     reason: reason, ref: ref)
            let device = CollectorUploader.completedDeviceEnvelope(CollectorDefaults.deviceEnvelope,
                                                                   queued: CollectorStore.shared.count)
            guard let data = try? JSONSerialization.data(withJSONObject: checkinBody(event: event, device: device))
            else { attempt.finish(.failed); return }
            var req = URLRequest(url: url)
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.setValue("Bearer " + credential, forHTTPHeaderField: "Authorization")
            req.httpBody = data
            let task = session.dataTask(with: req) { _, response, error in
                let status = (response as? HTTPURLResponse)?.statusCode
                DispatchQueue.main.async {
                    MainActor.assumeIsolated {
                        if status == 401 || status == 403 {
                            /* Same answer as the uploader's: the credential is
                               dead, the queue is not. */
                            CollectorCredential.clear()
                            CollectorDefaults.lastError = "unauthorized"
                            CollectorUploader.shared.onUnauthorized()
                        }
                        if let error, status == nil {
                            NSLog("%@", "casa collector: check-in (\(reason)) failed: \(error.localizedDescription)")
                        } else {
                            NSLog("%@", "casa collector: check-in (\(reason)) answered \(status ?? -1)")
                        }
                        attempt.finish(outcome(forStatus: status))
                    }
                }
            }
            attempt.task = task
            task.resume()
            /* Anything the heal recorded (departure_armed, …) goes too, on the
               uploader's own clock and background-task assertion. */
            CollectorUploader.shared.drain()
        }
        return attempt
    }

    // MARK: - BGAppRefreshTask fallback

    /// Call from didFinishLaunching, BEFORE it returns: iOS requires every
    /// launch handler to be registered by then, or the task is never delivered.
    static func register() {
        let ok = BGTaskScheduler.shared.register(forTaskWithIdentifier: refreshTaskIdentifier,
                                                 using: nil) { task in
            guard let refresh = task as? BGAppRefreshTask else {
                task.setTaskCompleted(success: false)
                return
            }
            handle(refresh)
        }
        if !ok { NSLog("casa collector: could not register the heartbeat refresh task") }
        /* Scheduled each time the app backgrounds. The notification is still
           posted in a scene-based app (unlike the app-delegate callbacks). */
        _ = NotificationCenter.default.addObserver(
            forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main
        ) { _ in scheduleRefresh() }
    }

    /// Replaces any pending request, so backgrounding often only pushes the
    /// date out. Nothing is scheduled without a credential (ships dark).
    static func scheduleRefresh() {
        guard CollectorCredential.isHeld else { return }
        let req = BGAppRefreshTaskRequest(identifier: refreshTaskIdentifier)
        req.earliestBeginDate = Date(timeIntervalSinceNow: refreshInterval)
        do {
            try BGTaskScheduler.shared.submit(req)
        } catch {
            // Simulator, Background App Refresh off, or too many pending.
            NSLog("%@", "casa collector: heartbeat refresh not scheduled: \(error.localizedDescription)")
        }
    }

    /// Runs on a background queue (registered with `using: nil`).
    private static func handle(_ task: BGAppRefreshTask) {
        /* The next one first, so an expiry or a crash below still leaves one
           queued — a refresh chain that breaks once never restarts by itself. */
        scheduleRefresh()
        /* Set before the hop, so there is never a moment with no handler: a
           task that expires without one gets the app killed and throttled. */
        task.expirationHandler = {
            DispatchQueue.main.async { MainActor.assumeIsolated { currentRefresh?.finish(.failed) } }
        }
        DispatchQueue.main.async {
            MainActor.assumeIsolated {
                currentRefresh = checkIn(reason: "bg_refresh", ref: nil) { outcome in
                    currentRefresh = nil
                    task.setTaskCompleted(success: outcome != .failed)
                }
            }
        }
    }

    /// The refresh check-in in flight, for its expiration handler.
    @MainActor private static var currentRefresh: Attempt?
}
