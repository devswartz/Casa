import CoreLocation
import Foundation

/*
 * HOW DENSE THE TRAIL IS, AND WHO IS ALLOWED TO DECIDE.
 *
 * This file exists because the thinning rule and the burst's lifetime were
 * both buried inside @MainActor CollectorController, where nothing on a Linux
 * box or in a unit test can reach them. Both are pure arithmetic over numbers
 * the phone hands us; neither needs CoreLocation, UIKit, a main actor or a
 * simulator to be checked. So they live here, as values, and
 * CollectorCadenceTests pins them.
 *
 * WHAT WENT WRONG ON 2026-11-30, measured rather than argued.
 *
 * Devon drove to work and the map drew a point every five minutes. From
 * `location_points` on CT117, `source='casa:ios'`, local times:
 *
 *   05:14:55  acc 2.0 m  spd 13.6  crs 127
 *   05:19:56  acc 2.1 m  spd 26.8  crs  91     gap 301 s
 *   05:24:56  acc 2.1 m  spd 25.1  crs  91     gap 300 s
 *   05:29:56  acc 2.0 m  spd 15.0  crs  88     gap 300 s
 *
 * Two things in that table are load-bearing and neither is the gap:
 *
 *  1. **2.0 m accuracy with a valid speed and course is a GPS fix.** A
 *     significant-location-change fix is cell- and Wi-Fi-derived; the ones in
 *     the same table while parked at home read 6–17 m with no speed at all,
 *     and one on the move reads 67.9 m. So the GPS was on, which in this app
 *     only happens inside a burst. **A burst was running.** The trail was not
 *     thin because the burst machinery was wedged.
 *  2. **The gaps are 301/300/300 — exactly `heartbeat`.** The old rule was
 *
 *         (elapsed >= 60 && moved >= 60) || elapsed >= 300
 *
 *     so a point landing at exactly 300 s, three times running, is the
 *     heartbeat clause and nothing else. The first clause never fired.
 *
 * And the server did not eat the missing points. `shouldStore` in
 * `src/people.ts` is an **OR**: `|Δt| >= 60 s` OR `moved >= 25 m`. At 25 m/s a
 * phone covers 25 m in one second, so every point the client sends during a
 * drive is stored. What the database shows IS what the client sent.
 *
 * THE RULE IS THE DEFECT, NOT A SYMPTOM OF ONE. The old first clause is a
 * CONJUNCTION whose time half is 60 s, so **the densest trail this collector
 * could ever draw, with everything working perfectly, was one point a minute.**
 * At 25 m/s that is 1.5 km of road between consecutive dots. Devon asked for
 * live tracking; 60 s was the best case and 300 s was what he got.
 *
 * WHAT THE NEW RULE DOES. It asks what the phone is doing first and sets the
 * cadence from that, instead of using one gate for a parked phone and a
 * motorway:
 *
 *   travelling   kept at >= 10 s AND >= 25 m  — about every 10 s in a car,
 *                every 15–17 s walking, because the distance half is what
 *                binds at walking pace
 *   at rest      kept at >= 60 s AND >= 60 m  — the old rule, unchanged, so
 *                nothing about a stationary phone got more expensive
 *   either way   a 5-minute heartbeat, so a long red light still reads alive
 *
 * WHY "travelling" IS NOT JUST `speed > 0`. A parked phone's fixes wander:
 * tens of metres of jitter, and a speed of 0, -1 or a small positive number
 * depending on the fix. Treating that as travelling would put the phone on the
 * 10-second cadence in Devon's driveway all night, which is the one thing the
 * battery budget cannot absorb. So the speed has to be VALID and over a
 * walking threshold; and when it is not valid, motion may only be inferred
 * from a displacement too large for jitter to produce.
 */
struct CollectorCadence {
    /// The one the collector uses. A value, not a singleton, so a test can
    /// construct the OLD tuning and demonstrate what it could not do.
    static let standard = CollectorCadence()

    /// Below this the phone is treated as at rest. Slightly under a walking
    /// pace (1.4 m/s is the usual figure) so that walking counts as travelling.
    var movingSpeed: CLLocationSpeed = 1.5
    /// While travelling. Both halves must be met: the time half bounds the
    /// upload rate, the distance half stops a crawl in traffic from producing
    /// a point every 10 s with nothing between them.
    var movingMinInterval: TimeInterval = 10
    var movingMinMetres: CLLocationDistance = 25
    /// At rest. This is the rule the whole collector used until 2026-11-30.
    var restMinInterval: TimeInterval = 60
    var restMinMetres: CLLocationDistance = 60
    /// Never longer than this without a point while a burst runs.
    var heartbeat: TimeInterval = 300
    /// A displacement smaller than this can be GPS jitter from a phone sitting
    /// still, so it may never be used on its own as evidence of travel.
    var jitterCeiling: CLLocationDistance = 100
    /// SETTLING (2026-12-14): for this long after the phone last travelled, a
    /// phone at rest is kept on the TRAVELLING distance gate (25 m) instead of
    /// rest's 60 m. See `settling(sinceTravelled:)`.
    var settlingWindow: TimeInterval = 600

    /// The pre-2026-11-30 tuning, kept so a test can show what it could not do.
    /// Nothing but tests may use this.
    static let beforeTheCadenceFix = CollectorCadence(
        movingSpeed: .greatestFiniteMagnitude,   // nothing ever counted as travelling
        movingMinInterval: 60, movingMinMetres: 60,
        restMinInterval: 60, restMinMetres: 60,
        heartbeat: 300, jitterCeiling: 100, settlingWindow: 0
    )

    /// Is the phone travelling?
    ///
    /// `speed` is nil when Core Location reports a negative (invalid) speed.
    /// In that case motion is inferred from the displacement — but only from
    /// one too large to be jitter, because the cost of being wrong here is a
    /// dense trail from a parked phone.
    func travelling(speed: CLLocationSpeed?, elapsed: TimeInterval, moved: CLLocationDistance) -> Bool {
        if let speed, speed >= 0 { return speed >= movingSpeed }
        guard elapsed > 0, moved >= jitterCeiling else { return false }
        return moved / elapsed >= movingSpeed
    }

    /// When a speed is all there is — a cached fix, not a pair of them. An
    /// invalid speed answers "no" here, because there is no displacement to
    /// fall back on.
    func travelling(speed: CLLocationSpeed?) -> Bool {
        travelling(speed: speed, elapsed: 0, moved: 0)
    }

    /*
     * IS A SIGNIFICANT CHANGE WORTH OPENING A BURST FOR?
     *
     * MEASURED, 2026-11-29 EVENING. Arming the spine delivers one fix almost
     * immediately, `didUpdate` treats it like any other significant change,
     * and the old code started a burst for it unconditionally. Devon switched
     * the collector on at 17:30 while sitting at home — and
     * `location_points` then shows a point every ~300 s, with NO speed and
     * 4.6–17.5 m accuracy, until 18:08. Nothing else in this app can produce
     * a point from a stationary phone: significant-location-change needs
     * movement and the geofences need an edge. So that was a
     * CLBackgroundActivitySession with the GPS open, running its full
     * 45 minutes, in a driveway. It happened again at home from 21:35 to
     * 22:13.
     *
     * That is the exact half of the battery budget that is not allowed to
     * move: "driving dense is acceptable; idling dense is not."
     *
     * The rule: a travelling speed always earns a burst. Without one, a fix
     * that sits inside one of casa's OWN places does not — the phone is
     * parked somewhere it knows, and the departure geofence is the thing that
     * starts the burst when he actually leaves. A slow fix in open country
     * still earns one, because that is a phone with no speed reading that may
     * well be in a car, and the cost of being wrong there is one bounded
     * session rather than a lost drive.
     *
     * =================================================================
     * WIFI, ADDED 2026-11-30, AND WHY IT IS A TIEBREAKER AND NOTHING MORE
     * =================================================================
     *
     * THE GAP IT FILLS. Not "am I home" — `insideAKnownPlace` already answers
     * that, for work too. The hole left open above is the phone PARKED
     * SOMEWHERE THAT IS NOT A SAVED PLACE: a shop, a friend's house, a
     * trailhead. "A slow fix in open country still earns a burst" is what
     * spends 45 minutes of GPS there, and being on wifi is good evidence that
     * open country is in fact somebody's car park.
     *
     * THE TRAP, WHICH IS THE WHOLE RISK OF THIS PARAMETER: CARS HAVE WIFI
     * HOTSPOTS. A phone on a car's hotspot, a bus's, a train's or a
     * passenger's tether is on wifi at 25 m/s. If wifi could make a
     * travelling phone look stationary, the five-minute commute of
     * 2026-11-30 comes straight back, and the next report of it looks
     * identical while the cause has moved somewhere nobody would look.
     *
     * So, in order, and the order is the design:
     *
     *  1. `travelling(speed:)` returns FIRST. A travelling phone earns its
     *     burst before `onWifi` is read at all. The speed test wins outright.
     *  2. A known place still declines, exactly as before. Wifi changes
     *     nothing about that branch.
     *  3. Wifi may decline only for a phone that has POSITIVELY REPORTED
     *     ITSELF AT REST — a VALID speed below `movingSpeed`. An absent or
     *     invalid speed is an absence of evidence, not a judgement of "not
     *     travelling", and this is where the trap lives: the phone iOS
     *     relaunches mid-journey hands us a fix with no usable speed and may
     *     well be on the car's hotspot. That case behaves exactly as it did
     *     before wifi existed — it gets its burst.
     *
     * WHAT IS DELIBERATELY NOT HERE: `network_at_place`, the "this is a
     * network learned inside one of casa's places" boolean from
     * CollectorPlaceNetworks. It is observed, reported in the device
     * envelope, and NOT an input to this decision, for three reasons:
     *
     *   - It could not widen the suppression anyway. A learned place network
     *     is a strict subset of "on wifi", so every case it would decline is
     *     already declined by clause 3.
     *   - Requiring it would NARROW the suppression to the point of
     *     uselessness: a shop's wifi is not a learned place network, and the
     *     shop car park is the whole gap this exists for.
     *   - The only thing left for it to do is override clause 3's refusal to
     *     act on an unknown speed — and that is the trap in its purest form.
     *     A car parked in Devon's driveway, inside the home geofence, with
     *     its hotspot on, teaches the store that the car's hotspot is a
     *     "home" network; no hash can tell it from the house router. Letting
     *     that suppress a speedless mid-drive fix would reinstate the exact
     *     bug of 2026-11-30.
     *
     * So the geofence wins over the learned network wherever they disagree,
     * by construction rather than by a tiebreak: the geofence is the only one
     * of the two that is wired into a decision. Promoting the learned network
     * to an input needs evidence from the server data first — a week in which
     * `network_at_place` is never true on a `trigger = 'burst'` row during a
     * drive — and it would be a signature change here, which is visible.
     */
    func shouldStartBurst(speed: CLLocationSpeed?, insideAKnownPlace: Bool,
                          onWifi: Bool = false) -> Bool {
        /* FIRST, and before `onWifi` is read at all. */
        if travelling(speed: speed) { return true }
        if insideAKnownPlace { return false }
        /* A VALID, NON-NEGATIVE speed that `travelling` already rejected is
           the phone saying it is at rest. Only then may wifi break the tie.
           `>= 0` is belt and braces: the controller converts Core Location's
           -1 to nil before it gets here, but -1 means "I do not know" and a
           caller that forgot the conversion must not be read as "stopped" —
           that single mistake would suppress a whole drive on a car hotspot.
           A nil speed falls through and earns its burst, as it always has. */
        if onWifi, let speed, speed >= 0 { return false }
        return true
    }

    /*
     * SETTLING: THE WALK FROM THE CAR TO THE DOOR (2026-12-14).
     *
     * docs/investigations/map-lag-ymca-2026-12-14.md. Vida parked at the YMCA;
     * her last point was the parked car at 22:14:21. At 22:16:08 her phone
     * held a fix ~45 m on, walking in — 107 s later, so the time half of the
     * rest gate was met, but 45 m is under rest's 60 m and it was dropped. The
     * Map showed her pulling in for the next five minutes.
     *
     * For `settlingWindow` after the phone last reported a travelling speed,
     * a fix at rest is judged on the TRAVELLING gate (>= 10 s and >= 25 m)
     * instead. "Since it last travelled" rather than "since an arrival edge"
     * because her arrival was refused (`ignored_moving`, still at 5 m/s), and
     * because a car park that is not one of casa's places has no edge at all.
     *
     * The cost is bounded twice: it ends 10 minutes after the drive, so a
     * parked phone is back on the rest gate long before night; and the
     * distance must also beat the two fixes' combined accuracy, so a parked
     * phone's jitter (8 m fix, then 18 m fix) cannot pass as a walk.
     */
    /// Is the phone within `settlingWindow` of the last time it travelled?
    /// `sinceTravelled` is the fix's own time minus the last travelling fix's
    /// time; nil (never seen travelling, e.g. after a relaunch) and negative
    /// (a fix older than that) are both "no" — the conservative rest gate.
    func settling(sinceTravelled: TimeInterval?) -> Bool {
        guard let s = sinceTravelled, s >= 0 else { return false }
        return s <= settlingWindow
    }

    /// Whether a fix that is NOT an edge is worth keeping.
    ///
    /// Edges — arrival, departure, a significant change — never reach this:
    /// they are `forced` at the call site and are the points the timeline is
    /// derived from.
    ///
    /// `settling` and `uncertainty` (the two fixes' accuracies added) only
    /// change the answer for a phone at rest; see SETTLING above.
    func keep(elapsed: TimeInterval, moved: CLLocationDistance, speed: CLLocationSpeed?,
              settling: Bool = false, uncertainty: CLLocationDistance = 0) -> Bool {
        if elapsed >= heartbeat { return true }
        if travelling(speed: speed, elapsed: elapsed, moved: moved) {
            return elapsed >= movingMinInterval && moved >= movingMinMetres
        }
        if elapsed >= restMinInterval && moved >= restMinMetres { return true }
        guard settling else { return false }
        return elapsed >= movingMinInterval && moved >= movingMinMetres && moved > uncertainty
    }
}

/*
 * THE BURST'S LIFETIME, AS A VALUE WITH A GENERATION ON IT.
 *
 * THE BUG THIS REMOVES. The old code tracked a running burst by whether
 * `burstTask` was non-nil, and the trailing line of every burst task was
 *
 *     self.burstFinished()            // guard burstTask != nil else { return }
 *
 * which asks "is SOME burst running", not "is the burst I belong to still the
 * current one". So a task that had already been cancelled by `endBurst` —
 * `CLLocationUpdate.Updates` is not documented to honour cancellation
 * promptly, and the loop's own `if Task.isCancelled { break }` can only run
 * when the stream next yields, which may be minutes later or never — would,
 * whenever it finally woke, call `burstFinished()` and END WHATEVER BURST WAS
 * CURRENT AT THAT MOMENT. One stale completion landing just after a fresh
 * `startBurst()` silently drops the collector back onto the spine, and the
 * next burst inherits the same shape, so it can repeat.
 *
 * (The mirror-image race — that the task's body could run BEFORE
 * `burstTask = Task { … }` had assigned it, poisoning the slot with a finished
 * task forever — cannot happen, and that is worth writing down because it is
 * the first thing anybody suspects. `Task.init` is `@_inheritActorContext`, so
 * a Task created inside a `@MainActor` method runs its operation ON the main
 * actor; it therefore cannot begin until the main actor is next free, which is
 * after the synchronous `startBurst()` has returned and the assignment has
 * landed. `testATaskBodyCannotOutrunItsOwnAssignment` pins it.)
 *
 * A generation makes both questions answerable and makes an end-then-start in
 * the same breath safe, which is what the 45-minute rollover needs.
 */
struct CollectorBurstState {
    /// Bumped by every `begin`. A completion carrying an older generation is a
    /// late arrival from a burst that is already over.
    private(set) var generation = 0
    private(set) var running = false
    private(set) var startedAt: Date?
    private(set) var reason: String?
    /// When the live-update stream last yielded ANYTHING — a location, a
    /// stationary flag, an authorization signal. This is the liveness signal
    /// the watchdog reads; a burst whose stream has gone quiet looks exactly
    /// like a healthy one from every other property here.
    private(set) var lastUpdateAt: Date?
    /// Stalls since this process started, and stalls since the stream last
    /// yielded anything. The second one is the budget: it bounds how many
    /// times a stall may be answered with a fresh session, and ANY live update
    /// clears it, so a restart that works buys the budget back.
    private(set) var stalls = 0
    private(set) var consecutiveStalls = 0

    /// Spelled out rather than synthesised. Every stored property above is
    /// `private(set)`, which makes the compiler's own initialiser private —
    /// and CollectorCadenceTests lives in another file.
    init() {}

    @discardableResult
    mutating func begin(reason: String, at now: Date) -> Int {
        generation += 1
        running = true
        startedAt = now
        self.reason = reason
        /* Seeded with `now`, not nil: a burst whose stream never yields once
           must still be able to stall. */
        lastUpdateAt = now
        return generation
    }

    /// Ends the burst identified by `generation`, and nothing else. Returns
    /// whether this call was the one that ended it, so a caller can tell a
    /// real end from a late completion it must ignore.
    @discardableResult
    mutating func end(generation g: Int) -> Bool {
        guard running, g == generation else { return false }
        running = false
        startedAt = nil
        reason = nil
        lastUpdateAt = nil
        return true
    }

    /// "Stop whatever is running" — an arrival, a stand-down, a lost
    /// credential. Safe to call when nothing is.
    @discardableResult
    mutating func endCurrent() -> Bool { end(generation: generation) }

    mutating func noteUpdate(at now: Date) {
        guard running else { return }
        lastUpdateAt = now
        consecutiveStalls = 0
    }

    /// A NEW chain (not a restart) starts with the whole stall budget. Before
    /// this the budget was only bought back by a live update, so one stream
    /// that never yielded left every later burst one stall from giving up.
    mutating func resetStallBudget() {
        consecutiveStalls = 0
    }

    mutating func noteStall() {
        stalls += 1
        consecutiveStalls += 1
    }

    /// A burst that is nominally running whose stream has yielded nothing for
    /// `after` seconds. Deliberately a long interval: `liveUpdates()` is
    /// allowed to be sparse, and a watchdog that fights the system's own power
    /// management is worse than no watchdog.
    func stalled(now: Date, after: TimeInterval) -> Bool {
        guard running, let last = lastUpdateAt else { return false }
        return now.timeIntervalSince(last) >= after
    }
}
