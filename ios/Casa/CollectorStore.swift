import Foundation

/*
 * One captured fix, exactly as it will be sent.
 *
 * `ts` IS ROUNDED ONCE, HERE, AT CAPTURE, TO WHOLE SECONDS, AND NEVER AGAIN.
 * The server's dedupe is UNIQUE(person, ts, source). Core Location timestamps
 * carry sub-millisecond fractions, so a client that re-derives the timestamp on
 * a retry — millis on one attempt, truncated seconds on the next — writes two
 * rows for one instant and doubles the trail it was retrying. Rounding at
 * capture and persisting the integer makes every retry byte-identical, which
 * is what makes a retry safe.
 *
 * Epoch SECONDS on the wire is deliberate and safe: the ingest route scales
 * anything under 1e11 by 1000, so seconds and milliseconds resolve to the same
 * stored value. It is precision drift that breaks dedupe, not the unit.
 */
struct CollectorFix: Codable {
    let ts: Int
    let lat: Double
    let lon: Double
    let accuracy: Double?
    let speed: Double?
    let course: Double?
    let battery: Int?
    /*
     * Why this fix was captured — `burst`, `slc` or `place`.
     *
     * ON THE WIRE SINCE 2026-11-30, AND IT USED NOT TO BE. The note here read
     * "local only … because provenance a client can choose is not provenance
     * and the server states the source itself". That reasoning is still right
     * about `source`, and it was wrong about this.
     *
     * What it cost: Devon's trail drew a point every five minutes on the
     * morning commute, and the two explanations — a burst running with a
     * duty-cycled stream, versus no burst at all and the
     * significant-location-change spine alone — are INDISTINGUISHABLE in the
     * database without this. Both produce ~300 s gaps; accuracy does not
     * separate them (forced spine points in that same dataset range from
     * 2.0 m to 67.9 m). A morning went into inferring it from gap arithmetic
     * and the answer is still not certain.
     *
     * The distinction that was being missed: `source` is an AUTHORITY claim
     * (which person's trail is this, may it be written) and must stay the
     * server's to make. `trigger` is a DIAGNOSTIC claim about the client's own
     * machinery, which only the client can possibly know. A phone lying about
     * it can mislead a diagnostics page and nothing else — it is stored in a
     * nullable column, nothing derives from it, and no authorization, minting
     * or acceptance decision reads it.
     *
     * NOT LOAD-BEARING IN EITHER DIRECTION. The server tolerates the key being
     * absent, because older builds do not send it; the client never reads it
     * back off the wire. If this line were deleted tomorrow, everything except
     * the diagnostics page would behave identically.
     */
    let trigger: String
    /*
     * Which burst this fix was captured during: the burst's start time in
     * epoch seconds, which is also the envelope's `burst_started_ts`, so a
     * point, its burst and the burst's telemetry events join on one integer.
     * Optional and absent-by-default, so a queue written by an older build
     * still decodes and an older server simply never reads it.
     */
    var burst: Int? = nil

    /// The wire shape. Built by hand rather than encoded from this struct so
    /// that adding a local field here can never start sending it — which is
    /// why `trigger` appearing below is one deliberate line rather than a
    /// side effect of the property existing.
    var wire: [String: Any] {
        var out: [String: Any] = ["ts": ts, "lat": lat, "lon": lon, "trigger": trigger]
        if let accuracy { out["accuracy"] = accuracy }
        if let speed { out["speed"] = speed }
        if let course { out["course"] = course }
        if let battery { out["battery"] = battery }
        if let burst { out["burst"] = burst }
        return out
    }
}

/// A place to put a geofence around. Comes from the web layer over the bridge,
/// never from an API call: that is what keeps the device credential
/// single-purpose — it never needs read access to `places`.
/*
 * ONE THING THE COLLECTOR DECIDED, OR WAS TOLD — FOR THE SERVER TO KEEP.
 *
 * Added 2026-11-30 (drive-detection). Every burst start, every refusal and
 * which guard said no, every end and why, every live-update error or iOS
 * diagnostic, every geofence edge and every departure geofence armed. The
 * server persists these in `collector_events`, so "why didn't a burst start at
 * 15:32" is one query instead of an argument from the gaps.
 *
 * Built by hand on the wire like CollectorFix, so a local field can never
 * start being sent by accident. NO network name, BSSID or hash is ever a field
 * here: the server has no column for one, and a key it does not know lands in
 * that row's `unknown_keys` as a visible surprise.
 */
struct CollectorEvent: Codable {
    /// Random, so a re-sent batch is idempotent server-side.
    let id: String
    /// Epoch MILLISECONDS on the phone's clock. Milliseconds because a refusal
    /// and the start that follows it can land in the same second.
    let ts: Int
    let kind: String
    var reason: String? = nil
    var burst: Int? = nil
    var speed: Double? = nil
    var accuracy: Double? = nil
    var lat: Double? = nil
    var lon: Double? = nil
    var radius: Double? = nil
    var place: String? = nil
    var motion: String? = nil
    var motionAccess: String? = nil
    /// Seconds. What it measures depends on `kind`, e.g. for an
    /// `already_running` refusal: since the running burst's last live update.
    var age: Int? = nil

    var wire: [String: Any] {
        var out: [String: Any] = ["id": id, "ts": ts, "kind": kind]
        if let reason { out["reason"] = reason }
        if let burst { out["burst"] = burst }
        if let speed { out["speed"] = speed }
        if let accuracy { out["accuracy"] = accuracy }
        if let lat { out["lat"] = lat }
        if let lon { out["lon"] = lon }
        if let radius { out["radius"] = radius }
        if let place { out["place"] = place }
        if let motion { out["motion"] = motion }
        if let motionAccess { out["motion_access"] = motionAccess }
        if let age { out["age"] = age }
        return out
    }
}

/// Where the dynamic departure geofence is armed. Persisted, because CLMonitor
/// persists the condition itself across launches and the envelope should be
/// able to say so after a relaunch.
struct CollectorAnchor: Codable, Equatable {
    let lat: Double
    let lon: Double
    let radius: Double
    let ts: Int
}

struct CollectorPlace: Codable, Equatable {
    let id: String
    let lat: Double
    let lon: Double
    let radius: Double
}

/*
 * The queue, on disk.
 *
 * A background launch is a FRESH PROCESS. Anything held in memory between
 * wakes is gone, so the pending points live in a file in Application Support,
 * excluded from iCloud backup (a location trail is not something to copy into
 * somebody's backup silently).
 *
 * QUEUE DISCIPLINE, and the reason for it: append to the tail, always drain
 * from the head, never send the tail first. The store derives a visit only
 * from a point newer than the person's newest stored point
 * (`forward = ts >= st.last.ts`), so a point that arrives out of order is
 * stored and derives NOTHING — permanently. A client that posts its live fix
 * and then drains a day's backlog produces a complete-looking trail with no
 * visits in it. Hence also `append()` refusing a fix that is not newer than
 * the last one enqueued: dropping a redundant older fix costs a point, while
 * sending it costs the derivation.
 *
 * Whole-file atomic rewrites, not an append log. The file holds at most a few
 * thousand small records and is written at most once per captured fix (a fix a
 * minute at the very densest), so the simplicity is free — and a half-written
 * append line in a process iOS is about to kill is a corrupt queue.
 */
final class CollectorStore {
    static let shared = CollectorStore()

    /// Above this the oldest points are dropped. A day of dense collecting is
    /// ~1500 points; this is weeks of offline. The trim takes from the HEAD
    /// because the recent trail is the useful part — and it is logged, because
    /// a silent trim is a silent hole in a timeline.
    private let maxQueued = 10_000

    private let io = DispatchQueue(label: "com.devswartz.casa.collector.store")
    private let dir: URL
    private let queueURL: URL
    private let placesURL: URL
    /// The outbox a background URLSession uploads from. A background session
    /// cannot take a data body, only a file.
    let outboxURL: URL
    private let eventsURL: URL
    /// Telemetry is a footnote on the trail and must not crowd it out.
    private let maxEvents = 2_000

    private init() {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSTemporaryDirectory())
        dir = base.appendingPathComponent("Collector", isDirectory: true)
        queueURL = dir.appendingPathComponent("queue.json")
        placesURL = dir.appendingPathComponent("places.json")
        outboxURL = dir.appendingPathComponent("outbox.json")
        eventsURL = dir.appendingPathComponent("events.json")
        var d = dir
        try? FileManager.default.createDirectory(at: d, withIntermediateDirectories: true)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? d.setResourceValues(values)
    }

    // MARK: - the queue

    /// Appends unless the fix is not newer than the last one enqueued.
    /// Returns whether it was kept, for the log.
    @discardableResult
    func append(_ fix: CollectorFix) -> Bool {
        io.sync { () -> Bool in
            let last = CollectorDefaults.lastEnqueuedTs
            if fix.ts <= last {
                /*
                 * Normally this is a cached fix arriving after a fresher one —
                 * drop it. But a device clock that jumped forward and back
                 * would otherwise poison the baseline and drop everything
                 * forever, so a fix that is current by the clock we have NOW
                 * and far older than the baseline resets the baseline instead.
                 */
                let nowTs = Int(Date().timeIntervalSince1970)
                let freshByCurrentClock = nowTs - fix.ts < 300
                let baselineImplausible = last - fix.ts > 3600
                guard freshByCurrentClock && baselineImplausible else { return false }
                NSLog("casa collector: clock moved backwards; resetting the queue baseline")
            }
            var all = loadQueueLocked()
            all.append(fix)
            if all.count > maxQueued {
                let dropped = all.count - maxQueued
                all.removeFirst(dropped)
                NSLog("%@", "casa collector: queue full, dropped \(dropped) of the oldest points")
            }
            writeQueueLocked(all)
            CollectorDefaults.lastEnqueuedTs = fix.ts
            return true
        }
    }

    /// The oldest `n`, in order. The only read the uploader is allowed.
    func head(_ n: Int) -> [CollectorFix] {
        io.sync { Array(loadQueueLocked().prefix(n)) }
    }

    /// Called only after the server has accepted them, or after a permanent
    /// refusal that retrying cannot fix.
    func drop(_ n: Int) {
        io.sync { () -> Void in
            var all = loadQueueLocked()
            guard n > 0, !all.isEmpty else { return }
            all.removeFirst(min(n, all.count))
            writeQueueLocked(all)
        }
    }

    var count: Int { io.sync { loadQueueLocked().count } }

    /// Switching the member back to `collector: ha` revokes the credential
    /// server-side, so anything still queued can never be delivered. Keeping
    /// it would mean a location trail sitting on the phone forever with
    /// nothing able to collect it.
    func clearQueue() {
        io.sync { () -> Void in
            try? FileManager.default.removeItem(at: queueURL)
            try? FileManager.default.removeItem(at: outboxURL)
            CollectorDefaults.lastEnqueuedTs = 0
            CollectorDefaults.pendingUpload = 0
            try? FileManager.default.removeItem(at: eventsURL)
            CollectorDefaults.pendingEvents = 0
        }
    }

    private func loadQueueLocked() -> [CollectorFix] {
        guard let data = try? Data(contentsOf: queueURL) else { return [] }
        return (try? JSONDecoder().decode([CollectorFix].self, from: data)) ?? []
    }

    private func writeQueueLocked(_ all: [CollectorFix]) {
        guard let data = try? JSONEncoder().encode(all) else { return }
        try? data.write(to: queueURL, options: .atomic)
    }

    // MARK: - the outbox (what a background upload is carrying)

    /// Writes the body a background upload task will send. Returns nil when it
    /// cannot be written, in which case the caller must not start a task.
    func writeOutbox(_ body: [String: Any]) -> URL? {
        io.sync { () -> URL? in
            guard let data = try? JSONSerialization.data(withJSONObject: body) else { return nil }
            do {
                try data.write(to: outboxURL, options: .atomic)
                return outboxURL
            } catch {
                NSLog("%@", "casa collector: could not write the outbox: \(error.localizedDescription)")
                return nil
            }
        }
    }

    // MARK: - telemetry events

    /// Appends, trimming the OLDEST past the cap and counting what was trimmed
    /// — a silent trim would be a hole in exactly the record that exists to
    /// explain holes. The count rides on the envelope as `events_dropped`.
    func appendEvent(_ event: CollectorEvent) {
        io.sync { () -> Void in
            var all = loadEventsLocked()
            all.append(event)
            if all.count > maxEvents {
                let dropped = all.count - maxEvents
                all.removeFirst(dropped)
                CollectorDefaults.eventsDropped = CollectorDefaults.eventsDropped + dropped
            }
            writeEventsLocked(all)
        }
    }

    func eventsHead(_ n: Int) -> [CollectorEvent] {
        io.sync { Array(loadEventsLocked().prefix(n)) }
    }

    func dropEvents(_ n: Int) {
        io.sync { () -> Void in
            var all = loadEventsLocked()
            guard n > 0, !all.isEmpty else { return }
            all.removeFirst(min(n, all.count))
            writeEventsLocked(all)
        }
    }

    var eventCount: Int { io.sync { loadEventsLocked().count } }

    private func loadEventsLocked() -> [CollectorEvent] {
        guard let data = try? Data(contentsOf: eventsURL) else { return [] }
        return (try? JSONDecoder().decode([CollectorEvent].self, from: data)) ?? []
    }

    private func writeEventsLocked(_ all: [CollectorEvent]) {
        guard let data = try? JSONEncoder().encode(all) else { return }
        try? data.write(to: eventsURL, options: .atomic)
    }

    // MARK: - places

    func places() -> [CollectorPlace] {
        io.sync { () -> [CollectorPlace] in
            guard let data = try? Data(contentsOf: placesURL) else { return [] }
            return (try? JSONDecoder().decode([CollectorPlace].self, from: data)) ?? []
        }
    }

    func setPlaces(_ places: [CollectorPlace]) {
        io.sync { () -> Void in
            guard let data = try? JSONEncoder().encode(places) else { return }
            try? data.write(to: placesURL, options: .atomic)
        }
    }
}

/*
 * The handful of scalars that have to survive a process death: where to post,
 * how long to wait before trying again, and how many points a background
 * upload is already carrying. UserDefaults rather than the Keychain — none of
 * it is secret, and it has to be readable on a background wake.
 */
enum CollectorDefaults {
    private static let d = UserDefaults.standard

    /// The origin that minted the credential. Persisted so a background launch
    /// with no webview knows where to post, and validated against the shell's
    /// own host allowlist before it is ever stored.
    static var origin: String? {
        get { d.string(forKey: "casa.collector.origin") }
        set { d.set(newValue, forKey: "casa.collector.origin") }
    }

    /// Monotonic watermark of what has been enqueued, so ordering survives a
    /// successful drain emptying the file.
    static var lastEnqueuedTs: Int {
        get { d.integer(forKey: "casa.collector.lastTs") }
        set { d.set(newValue, forKey: "casa.collector.lastTs") }
    }

    /// How many head-of-queue points a background upload task is carrying.
    /// Zero means none is in flight. Non-zero blocks a second upload, so one
    /// failed hand-off cannot fan out into a storm.
    static var pendingUpload: Int {
        get { d.integer(forKey: "casa.collector.pending") }
        set { d.set(newValue, forKey: "casa.collector.pending") }
    }

    /// Epoch seconds before which no upload may be attempted. Persisted
    /// because the process that set it will usually not be the process that
    /// has to respect it.
    static var backoffUntil: Double {
        get { d.double(forKey: "casa.collector.backoffUntil") }
        set { d.set(newValue, forKey: "casa.collector.backoffUntil") }
    }

    /// Consecutive failures, for the backoff curve. Reset by any success.
    static var failures: Int {
        get { d.integer(forKey: "casa.collector.failures") }
        set { d.set(newValue, forKey: "casa.collector.failures") }
    }

    static var lastUploadAt: Double {
        get { d.double(forKey: "casa.collector.lastUploadAt") }
        set { d.set(newValue, forKey: "casa.collector.lastUploadAt") }
    }

    static var lastError: String? {
        get { d.string(forKey: "casa.collector.lastError") }
        set { d.set(newValue, forKey: "casa.collector.lastError") }
    }

    /*
     * The phone's own state, as reported alongside every batch of points.
     *
     * It lives HERE, rather than being read off UIDevice and CLLocationManager
     * at upload time, because the upload runs on a network thread and both of
     * those are main-actor types. The controller writes this on the main
     * thread whenever the authorization or the battery state changes; the
     * uploader reads it from wherever it happens to be. UserDefaults is
     * thread-safe, which is the whole reason it is the seam: it replaces a
     * hand-rolled lock around a shared dictionary, and it means the collector
     * needs no shared mutable state of its own at all.
     */
    static var deviceEnvelope: [String: Any] {
        get { d.dictionary(forKey: "casa.collector.device") ?? [:] }
        set { d.set(newValue, forKey: "casa.collector.device") }
    }

    /*
     * The wifi networks learned inside casa's own places: place id -> salted
     * hashes, newest first. See CollectorPlaceNetworks, which owns the shape
     * and the salt; this is only where it is kept.
     *
     * PLIST-SAFE BY CONSTRUCTION. Strings in arrays in a dictionary, which is
     * the whole of it — no optionals, no NSNull, nothing that could make the
     * `set` fail silently the way the device envelope can.
     *
     * NEVER THE NETWORK NAME. The name is hashed on the main actor the moment
     * NEHotspotNetwork answers and is not kept anywhere, here or in memory.
     */
    static var placeNetworks: [String: [String]] {
        get { d.dictionary(forKey: "casa.collector.placeNetworks") as? [String: [String]] ?? [:] }
        set { d.set(newValue, forKey: "casa.collector.placeNetworks") }
    }

    /// Events a background upload task is carrying. Like `pendingUpload`, for
    /// the telemetry half of the same body.
    static var pendingEvents: Int {
        get { d.integer(forKey: "casa.collector.pendingEvents") }
        set { d.set(newValue, forKey: "casa.collector.pendingEvents") }
    }

    /// Whether ANY upload is in flight. An events-only body has
    /// `pendingUpload == 0`, so that alone is no longer the answer.
    static var uploadInFlight: Bool { pendingUpload > 0 || pendingEvents > 0 }

    /// Telemetry events trimmed from the head of a full queue, ever.
    static var eventsDropped: Int {
        get { d.integer(forKey: "casa.collector.eventsDropped") }
        set { d.set(newValue, forKey: "casa.collector.eventsDropped") }
    }

    /// The departure geofence, if armed. See CollectorAnchor.
    static var departureAnchor: CollectorAnchor? {
        get {
            guard let data = d.data(forKey: "casa.collector.departureAnchor") else { return nil }
            return try? JSONDecoder().decode(CollectorAnchor.self, from: data)
        }
        set {
            if let newValue, let data = try? JSONEncoder().encode(newValue) {
                d.set(data, forKey: "casa.collector.departureAnchor")
            } else {
                d.removeObject(forKey: "casa.collector.departureAnchor")
            }
        }
    }

    static func reset() {
        for k in ["origin", "lastTs", "pending", "backoffUntil", "failures", "lastUploadAt",
                  "lastError", "device", "placeNetworks", "pendingEvents", "eventsDropped",
                  "departureAnchor"] {
            d.removeObject(forKey: "casa.collector." + k)
        }
    }
}
