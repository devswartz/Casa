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
        return out
    }
}

/// A place to put a geofence around. Comes from the web layer over the bridge,
/// never from an API call: that is what keeps the device credential
/// single-purpose — it never needs read access to `places`.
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

    private init() {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSTemporaryDirectory())
        dir = base.appendingPathComponent("Collector", isDirectory: true)
        queueURL = dir.appendingPathComponent("queue.json")
        placesURL = dir.appendingPathComponent("places.json")
        outboxURL = dir.appendingPathComponent("outbox.json")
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

    static func reset() {
        for k in ["origin", "lastTs", "pending", "backoffUntil", "failures", "lastUploadAt",
                  "lastError", "device", "placeNetworks"] {
            d.removeObject(forKey: "casa.collector." + k)
        }
    }
}
