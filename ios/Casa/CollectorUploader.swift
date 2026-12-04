import Foundation
import UIKit

/*
 * Getting the queue to the server, and failing quietly when that is not
 * possible.
 *
 * Two paths, in this order:
 *
 *  1. A direct POST, wrapped in a background task assertion so a wake that
 *     lasts a few seconds is long enough. On a working network this finishes
 *     in well under a second and the queue is empty again.
 *  2. On a transport failure, hand the batch to a BACKGROUND URLSession, which
 *     the system will finish (and relaunch the app for) on its own schedule. A
 *     background session CANNOT take a data body — only a file — which is why
 *     the body is written to the outbox first.
 *
 * What it must never do is hammer. The server has no rate limiting today
 * beyond what is being added for this route, the phone's wakes are the only
 * clock, and a retry loop on a long-lived credential is the one way this
 * client could write unboundedly. So: at most one upload in flight, a
 * persisted backoff that a fresh process respects, a cap on chunks per pass,
 * and 429 handled as "keep the points and wait" rather than "try harder".
 */
final class CollectorUploader: NSObject, URLSessionDataDelegate {
    static let shared = CollectorUploader()

    /// The route answers 413 above 200 points rather than truncating, so this
    /// is a hard ceiling, not a preference.
    private let chunkSize = 200
    /// Telemetry per request. The server keeps at most 200 per batch.
    private let eventChunkSize = 100
    /// Ten chunks is 2000 points per pass, and with the 60-second gap below it
    /// keeps the client an order of magnitude inside the 60-requests-per-five-
    /// minutes bucket the ingest route is getting. A day offline is eight
    /// chunks, so a normal catch-up finishes in one pass anyway.
    private let maxChunksPerPass = 10
    private let passGap: TimeInterval = 60

    private let backgroundIdentifier = "com.devswartz.casa.collector.upload"
    private let q = DispatchQueue(label: "com.devswartz.casa.collector.upload")

    /// Called when the server rejects the credential, so the controller can
    /// stop and wait for the web layer to mint a new one. Deliberately a
    /// plain, non-`@Sendable` function type: it is invoked from a network
    /// thread, and the controller supplies a closure that captures nothing
    /// and hops to the main actor itself.
    var onUnauthorized: () -> Void = {}

    /// Held for `application(_:handleEventsForBackgroundURLSession:…)`.
    var backgroundEventsCompletion: (() -> Void)?

    private var inFlight = false
    private var direct: URLSession!
    private var background: URLSession!

    /// Use `shared`. One instance per process: a second one would mean a
    /// second background session with the same identifier.
    override init() {
        super.init()
        let d = URLSessionConfiguration.default
        /*
         * No cookies, either way. The webview's session cookie lives in
         * WebKit's own store and would not be attached here anyway, but
         * saying so explicitly is the point: this client carries one
         * single-purpose bearer and nothing that could open a door. (If a
         * cookie ever were attached, the server's CSRF check would answer 403
         * for the missing x-casa header — a loud failure, not a quiet one.)
         */
        d.httpShouldSetCookies = false
        d.httpCookieAcceptPolicy = .never
        d.httpCookieStorage = nil
        d.timeoutIntervalForRequest = 20
        d.waitsForConnectivity = false
        direct = URLSession(configuration: d)
    }

    /// Call once, synchronously, at launch. Recreating the background session
    /// with its identifier is what reattaches the delegate to a task the
    /// system finished while the app was dead — without it the completion is
    /// never seen and the points are uploaded a second time later.
    func prepare() {
        q.sync {
            guard background == nil else { return }
            let b = URLSessionConfiguration.background(withIdentifier: backgroundIdentifier)
            b.sessionSendsLaunchEvents = true
            // Not discretionary: a location trail that arrives tomorrow is a
            // location trail nobody can act on.
            b.isDiscretionary = false
            b.httpShouldSetCookies = false
            b.httpCookieAcceptPolicy = .never
            b.httpCookieStorage = nil
            background = URLSession(configuration: b, delegate: self, delegateQueue: nil)
        }
    }

    // MARK: - draining

    /// Safe to call from anywhere, as often as anything likes. It returns
    /// immediately and does nothing at all when there is no credential, no
    /// queue, an upload already in flight, or a backoff still standing.
    func drain() {
        q.async { [weak self] in
            guard let self else { return }
            guard !self.inFlight else { return }
            guard !CollectorDefaults.uploadInFlight else { return }
            guard Date().timeIntervalSince1970 >= CollectorDefaults.backoffUntil else { return }
            guard CollectorCredential.isHeld else { return }
            /* Points OR telemetry. A drive whose burst never started may
               have no new points at all — and its refusal events are exactly
               what has to reach the server. */
            guard CollectorStore.shared.count > 0 || CollectorStore.shared.eventCount > 0 else { return }
            self.inFlight = true
            Task { await self.pass() }
        }
    }

    private enum Outcome {
        case ok(stored: Int)
        case unauthorized
        case rateLimited(retryAfter: TimeInterval?)
        /// A refusal retrying cannot fix: the body itself is wrong. The
        /// chunk is dropped, because a poison batch at the head of the queue
        /// otherwise blocks every point behind it forever.
        case permanent(String)
        /// The server will not take these points from this credential — the
        /// member is not switched on, or the user maps to no person. KEEP the
        /// points and wait a long time; dropping them here would silently
        /// delete a trail over a server-side setting.
        case refused(String)
        /// No answer. Keep the points and hand them to the background session.
        case transport(String)
    }

    private func pass() async {
        defer { q.async { self.inFlight = false } }
        guard let credential = CollectorCredential.load(), let url = ingestURL() else { return }

        var chunks = 0
        while chunks < maxChunksPerPass {
            let chunk = CollectorStore.shared.head(chunkSize)
            let events = CollectorStore.shared.eventsHead(eventChunkSize)
            if chunk.isEmpty && events.isEmpty { return }

            // A wake can be a few seconds long. The assertion is what makes
            // the difference between an upload that completes and one iOS
            // suspends halfway through — and it has to be taken on the main
            // actor, which is where UIApplication lives.
            let task = await beginBackgroundTask()
            let outcome = await post(chunk, events: events, credential: credential, url: url)
            if task != .invalid { await endBackgroundTask(task) }
            chunks += 1

            switch outcome {
            case .ok(let stored):
                CollectorStore.shared.drop(chunk.count)
                CollectorStore.shared.dropEvents(events.count)
                CollectorDefaults.failures = 0
                CollectorDefaults.backoffUntil = 0
                CollectorDefaults.lastUploadAt = Date().timeIntervalSince1970
                CollectorDefaults.lastError = nil
                NSLog("%@", "casa collector: uploaded \(chunk.count) points, server stored \(stored)")

            case .unauthorized:
                /*
                 * The credential is dead (revoked, or the member was switched
                 * back to HA-sourced positions). Discard it and stop — the web
                 * layer mints a new one on the next foreground if the server
                 * still allows it. KEEP THE QUEUE: the points are still valid
                 * and the next credential belongs to the same person.
                 */
                CollectorCredential.clear()
                CollectorDefaults.lastError = "unauthorized"
                NSLog("casa collector: credential refused; stopping until a new one is issued")
                onUnauthorized()
                return

            case .rateLimited(let retryAfter):
                let wait = retryAfter ?? backoffSeconds()
                CollectorDefaults.backoffUntil = Date().timeIntervalSince1970 + wait
                CollectorDefaults.lastError = "rate_limited"
                NSLog("%@", "casa collector: rate limited, holding \(CollectorStore.shared.count) points for \(Int(wait))s")
                return

            case .refused(let why):
                CollectorDefaults.backoffUntil = Date().timeIntervalSince1970 + 3600
                CollectorDefaults.lastError = "refused: " + why
                NSLog("%@", "casa collector: server refused the batch (\(why)); keeping \(CollectorStore.shared.count) points")
                return

            case .permanent(let why):
                CollectorStore.shared.drop(chunk.count)
                /* An events-only body sent to a server older than the
                   telemetry change is a 400. Dropping is the only way out of
                   that loop; the server is meant to be deployed first. */
                CollectorStore.shared.dropEvents(events.count)
                CollectorDefaults.lastError = "rejected: " + why
                NSLog("%@", "casa collector: server refused \(chunk.count) points permanently (\(why)); dropped them")

            case .transport(let why):
                CollectorDefaults.lastError = why
                handOff(chunk, events: events, credential: credential, url: url)
                return
            }
        }

        // More to go. Come back on a clock rather than spinning, so a long
        // catch-up cannot turn into a burst of requests.
        if CollectorStore.shared.count > 0 || CollectorStore.shared.eventCount > 0 {
            q.asyncAfter(deadline: .now() + passGap) { [weak self] in self?.drain() }
        }
    }

    private func post(_ chunk: [CollectorFix], events: [CollectorEvent],
                      credential: String, url: URL) async -> Outcome {
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("Bearer " + credential, forHTTPHeaderField: "Authorization")
        req.httpBody = try? JSONSerialization.data(withJSONObject: body(for: chunk, events: events))
        guard req.httpBody != nil else { return .permanent("unencodable") }

        do {
            let (data, response) = try await direct.data(for: req)
            guard let http = response as? HTTPURLResponse else { return .transport("no response") }
            switch http.statusCode {
            case 200...299:
                return .ok(stored: storedCount(data) ?? chunk.count)
            case 401, 403:
                return .unauthorized
            case 404:
                return .refused("no person, or not permitted")
            case 429:
                let header = http.value(forHTTPHeaderField: "Retry-After")
                return .rateLimited(retryAfter: header.flatMap { Double($0) }.map { min(max($0, 1), 3600) })
            case 400, 413, 422:
                return .permanent("http \(http.statusCode)")
            default:
                return .transport("http \(http.statusCode)")
            }
        } catch {
            return .transport(error.localizedDescription)
        }
    }

    /// The phone's state rides along with the points so casa can say "live
    /// location is off on this phone" instead of just going quiet — the
    /// silent-downgrade trap. It is read from the thread-safe store rather
    /// than off UIDevice and CLLocationManager, which are main-actor types
    /// and are not reachable from here.
    private func body(for chunk: [CollectorFix], events: [CollectorEvent]) -> [String: Any] {
        var out: [String: Any] = [
            "points": chunk.map { $0.wire },
            "device": Self.completedDeviceEnvelope(CollectorDefaults.deviceEnvelope,
                                                   queued: CollectorStore.shared.count),
        ]
        /* Omitted when empty, so a points-only batch is byte-for-byte the
           shape every older server already accepts. */
        if !events.isEmpty { out["events"] = events.map { $0.wire } }
        return out
    }

    /*
     * THE KEYS WHOSE WIRE CONTRACT IS "VALUE OR null".
     *
     * A key in this list that the controller had no value for goes out as JSON
     * `null`. A key NOT in this list that the controller had no value for goes
     * out ABSENT — which the server reads as "the app did not say", a
     * different fact. So this list is the contract and it is spelled out once:
     * CollectorNetworkTests asserts its membership, because a nullable key
     * forgotten here fails in the quietest possible way. Nothing errors; a
     * column is simply never written.
     *
     * `network_known` is deliberately NOT here. It is always written by
     * `refreshDeviceState()`, like `bursting` and `spine`, so its absence can
     * only mean an envelope left in UserDefaults by an older build — and
     * "an older build" is exactly what null is for.
     */
    static let nullableDeviceKeys = [
        "burst_started_ts", "burst_reason", "last_trigger", "network", "network_at_place",
        /* drive-detection, 2026-11-30: null when there is no activity to
           name, or no departure geofence armed. */
        "motion_activity", "departure_radius",
    ]

    /*
     * THE ENVELOPE'S CONTRACT IS COMPLETED HERE, NOT WHERE IT IS WRITTEN.
     *
     * Two reasons, both mechanical:
     *
     *  - The envelope is carried in UserDefaults, which is a PROPERTY LIST
     *    store: a dictionary containing a nil or an NSNull cannot be written at
     *    all, and the failure is silent — the old value stays and the batch
     *    reports stale state. So the controller omits a key it has no value
     *    for, and the nullable keys get their JSON `null` here, on the way out.
     *  - `collector` is a fact about the binary doing the POSTing, so it
     *    belongs here rather than in a dictionary that could have been written
     *    by an older build and left in UserDefaults across an upgrade.
     *
     * WHAT THIS DELIBERATELY DOES NOT DO is invent a `false`. The server half
     * reads booleans as strictly tri-state — `true`, `false`, or null meaning
     * "the app did not say" — precisely so that an older build cannot be
     * accused of having reported a burst was not running. `bursting`, `spine`,
     * `launches` and `network_known` are therefore left ABSENT when the
     * envelope has no value for them, which reads as "not said".
     * `refreshDeviceState()` always writes all four, so in this build that
     * only happens for an envelope left behind by an older one.
     *
     * STATIC AND PURE so that a test can put an envelope through the real
     * function. It touches nothing and reads only the running bundle's version; `queued` is passed in
     * for the same reason.
     */
    static func completedDeviceEnvelope(_ raw: [String: Any], queued: Int) -> [String: Any] {
        var device = raw
        device["queued"] = queued
        device["collector"] = "casa:ios"
        /* Facts about the binary doing the POSTing, like `collector`: an
           envelope an older build left in UserDefaults must not lend its
           version, or claim to answer check-ins (CollectorHeartbeat). */
        device["heartbeat"] = CollectorHeartbeat.protocolVersion
        device["app_version"] = CollectorHeartbeat.appVersion(Bundle.main.infoDictionary)
        for key in nullableDeviceKeys where device[key] == nil {
            device[key] = NSNull()
        }
        return device
    }

    /// `{ received, stored, results }` — the per-point array means one bad
    /// reading does not fail a batch, so the only thing worth reading back is
    /// how many landed.
    private func storedCount(_ data: Data) -> Int? {
        guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        return obj["stored"] as? Int
    }

    private func ingestURL() -> URL? { Self.ingestEndpoint() }

    /// Shared with CollectorHeartbeat: the device credential is only honoured
    /// on this one route, so a check-in is posted here too.
    static func ingestEndpoint() -> URL? {
        let origin = CollectorDefaults.origin ?? casaOrigin
        return URL(string: origin + "/api/v1/ingest/location")
    }

    @MainActor
    private func beginBackgroundTask() -> UIBackgroundTaskIdentifier {
        UIApplication.shared.beginBackgroundTask(withName: "casa.collector.upload")
    }

    @MainActor
    private func endBackgroundTask(_ id: UIBackgroundTaskIdentifier) {
        UIApplication.shared.endBackgroundTask(id)
    }

    /// 30s, 1m, 2m, 4m, 8m, 16m, 30m — then 30m forever. Jittered so a flaky
    /// network does not line up every wake on the same instant.
    private func backoffSeconds() -> TimeInterval {
        let n = min(CollectorDefaults.failures, 6)
        CollectorDefaults.failures = CollectorDefaults.failures + 1
        let base = min(30 * pow(2, Double(n)), 1800)
        return base + Double.random(in: 0...min(base / 4, 60))
    }

    // MARK: - the background session

    private func handOff(_ chunk: [CollectorFix], events: [CollectorEvent], credential: String, url: URL) {
        prepare()
        guard !CollectorDefaults.uploadInFlight else { return }
        guard let file = CollectorStore.shared.writeOutbox(body(for: chunk, events: events)) else { return }

        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("Bearer " + credential, forHTTPHeaderField: "Authorization")

        CollectorDefaults.pendingUpload = chunk.count
        CollectorDefaults.pendingEvents = events.count
        CollectorDefaults.backoffUntil = Date().timeIntervalSince1970 + backoffSeconds()
        background.uploadTask(with: req, fromFile: file).resume()
        NSLog("%@", "casa collector: handed \(chunk.count) points to the background session")
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        let pending = CollectorDefaults.pendingUpload
        let pendingEvents = CollectorDefaults.pendingEvents
        CollectorDefaults.pendingUpload = 0
        CollectorDefaults.pendingEvents = 0

        if let error {
            CollectorDefaults.lastError = error.localizedDescription
            NSLog("%@", "casa collector: background upload failed: \(error.localizedDescription)")
            return
        }
        guard let http = task.response as? HTTPURLResponse else { return }
        switch http.statusCode {
        case 200...299:
            CollectorStore.shared.drop(pending)
            CollectorStore.shared.dropEvents(pendingEvents)
            CollectorDefaults.failures = 0
            CollectorDefaults.backoffUntil = 0
            CollectorDefaults.lastUploadAt = Date().timeIntervalSince1970
            CollectorDefaults.lastError = nil
            NSLog("%@", "casa collector: background upload delivered \(pending) points")
            drain()
        case 401, 403:
            CollectorCredential.clear()
            CollectorDefaults.lastError = "unauthorized"
            onUnauthorized()
        case 429:
            let header = http.value(forHTTPHeaderField: "Retry-After")
            let wait = header.flatMap { Double($0) }.map { min(max($0, 1), 3600) } ?? backoffSeconds()
            CollectorDefaults.backoffUntil = Date().timeIntervalSince1970 + wait
            CollectorDefaults.lastError = "rate_limited"
        case 404:
            CollectorDefaults.backoffUntil = Date().timeIntervalSince1970 + 3600
            CollectorDefaults.lastError = "refused: http 404"
        case 400, 413, 422:
            CollectorStore.shared.drop(pending)
            CollectorStore.shared.dropEvents(pendingEvents)
            CollectorDefaults.lastError = "rejected: http \(http.statusCode)"
        default:
            CollectorDefaults.lastError = "http \(http.statusCode)"
        }
    }

    /// The system woke the app only to tell it this. Hand the token back or
    /// iOS treats the app as having hung.
    func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
        DispatchQueue.main.async { [weak self] in
            self?.backgroundEventsCompletion?()
            self?.backgroundEventsCompletion = nil
        }
    }
}
