import CoreLocation
import XCTest
@testable import Casa

/*
 * The cadence rule, and the burst's lifetime.
 *
 * WHAT THESE ARE FOR, written down because this repo has already found a test
 * that passed while the code was broken. Each of the first two sections
 * contains a test that FAILS against the pre-2026-11-30 code and PASSES
 * against this one, and its partner that does the reverse — so neither
 * direction of this change can be reverted with the suite still green.
 *
 * HOW FAR THAT GOES, AND NO FURTHER. There is no Swift toolchain on the box
 * where these were written: they have never been executed anywhere but CI,
 * and the "make it fail first" step was done by CONSTRUCTION rather than by
 * running it — `CollectorCadence.beforeTheCadenceFix` is the old tuning,
 * preserved as a value, and the tests assert what it could and could not do.
 * That is weaker than watching a test go red and then green, and it is said
 * out loud here rather than implied by a green tick.
 *
 * WHAT THEY SAY NOTHING ABOUT. Whether `CLLocationUpdate.liveUpdates()`
 * delivers at the rate we are assuming, whether `.automotiveNavigation`
 * changes that rate, and whether `CLLocationUpdate.Updates` honours task
 * cancellation. All three need a phone. See ios/COLLECTOR.md.
 */
final class CollectorCadenceTests: XCTestCase {

    private let now = CollectorCadence.standard
    private let old = CollectorCadence.beforeTheCadenceFix

    // MARK: - the defect, as a measurement

    /*
     * THE BUG, IN ONE ASSERTION.
     *
     * Devon drove to work at ~25 m/s and the trail drew a point every five
     * minutes. The old rule's first clause was a CONJUNCTION with a 60-second
     * time half, so twenty seconds into a motorway at 500 m covered — half a
     * kilometre of road — it had nothing to say, and the only clause left was
     * the five-minute heartbeat.
     *
     * This test FAILS if the old tuning is restored as the standard one, which
     * is the only reason it is worth having.
     */
    func testTheOldRuleCouldNotDrawATrailDenserThanOneAMinute() {
        // Twenty seconds at 25 m/s: 500 m of motorway, and the old rule
        // refused it.
        XCTAssertFalse(old.keep(elapsed: 20, moved: 500, speed: 25),
                       "the old rule kept a 20-second point; then the 300-second commute is unexplained")
        // Fifty-nine seconds and 1.4 km: still refused.
        XCTAssertFalse(old.keep(elapsed: 59, moved: 1_475, speed: 25))
        // Sixty seconds was the best it could ever do, with everything working.
        XCTAssertTrue(old.keep(elapsed: 60, moved: 1_500, speed: 25))
        // And when nothing reached it inside five minutes, the heartbeat was
        // the only thing keeping the trail alive — which is exactly the
        // 301/300/300 pattern in `location_points` for 2026-11-30 morning.
        XCTAssertTrue(old.keep(elapsed: 300, moved: 7_500, speed: 25))
    }

    func testTheNewRuleIsDenseWhileDriving() {
        // The same 20-second, 500-metre fix the old rule threw away.
        XCTAssertTrue(now.keep(elapsed: 20, moved: 500, speed: 25),
                      "a fix 500 m down the road was still thrown away")
        // And the target cadence: about every ten seconds in a car.
        XCTAssertTrue(now.keep(elapsed: 10, moved: 250, speed: 25))
        XCTAssertFalse(now.keep(elapsed: 9, moved: 225, speed: 25),
                       "the time floor is not holding, so a drive could upload faster than once per 10 s")
    }

    func testTheDrivingCadenceIsBetweenTenAndTwentySecondsAtEveryRealisticSpeed() {
        /*
         * Devon's requirement is a cadence, not a rule, so this asserts the
         * cadence directly: simulate a constant-speed journey delivering one
         * fix a second and measure the gaps the rule actually produces.
         */
        for speed in [2.0, 8.0, 15.0, 25.0, 33.0] as [CLLocationSpeed] {
            let gaps = gapsForAConstantSpeedJourney(speed: speed, cadence: now, seconds: 600)
            let worst = gaps.max() ?? .infinity
            XCTAssertLessThanOrEqual(worst, 20,
                "at \(speed) m/s the worst gap was \(worst) s — denser than one point per 20 s was the whole requirement")
            XCTAssertGreaterThanOrEqual(gaps.min() ?? 0, 10,
                "at \(speed) m/s a gap under the 10 s floor appeared, so the upload rate is unbounded")
        }
    }

    func testWalkingIsDenseButNotAsDenseAsDriving() {
        // 1.4 m/s is the usual walking figure and `movingSpeed` sits under it.
        let gaps = gapsForAConstantSpeedJourney(speed: 1.6, cadence: now, seconds: 600)
        let worst = gaps.max() ?? .infinity
        XCTAssertLessThanOrEqual(worst, 20, "a walk was thinner than one point per 20 s")
        XCTAssertGreaterThan(worst, 10,
            "a walk was on the same cadence as a car; the distance half of the rule is not binding")
    }

    // MARK: - and the half that must NOT have got more expensive

    func testAParkedPhoneIsNoDenserThanItWasBefore() {
        /*
         * THE CONSTRAINT THAT MAKES THE REST ACCEPTABLE. Dense while driving
         * was asked for; dense while parked is the battery complaint. The rest
         * branch is the old rule unchanged, so this asserts the two rules
         * AGREE for a stationary phone rather than asserting a constant.
         */
        for (elapsed, moved) in [(1.0, 0.0), (10.0, 3.0), (30.0, 12.0), (59.0, 40.0), (120.0, 55.0)] {
            XCTAssertEqual(now.keep(elapsed: elapsed, moved: moved, speed: 0),
                           old.keep(elapsed: elapsed, moved: moved, speed: 0),
                           "the new rule disagrees with the old one for a parked phone at \(elapsed) s / \(moved) m")
            XCTAssertFalse(now.keep(elapsed: elapsed, moved: moved, speed: 0),
                           "a parked phone produced a point at \(elapsed) s")
        }
        // The heartbeat still fires, so a parked phone still reads as alive.
        XCTAssertTrue(now.keep(elapsed: 300, moved: 4, speed: 0))
    }

    func testGpsJitterFromAStandingPhoneIsNeverMistakenForTravel() {
        /*
         * The trap this rule's shape exists to avoid. A phone sitting in a
         * driveway reports an INVALID speed often enough, and its fixes wander
         * tens of metres. Inferring motion from that displacement would put
         * the collector on the ten-second cadence all night.
         */
        for moved in [5.0, 20.0, 45.0, 99.0] {
            XCTAssertFalse(now.travelling(speed: nil, elapsed: 10, moved: moved),
                           "\(moved) m of wander in 10 s was read as travel")
            XCTAssertFalse(now.keep(elapsed: 10, moved: moved, speed: nil),
                           "\(moved) m of wander in 10 s produced a point")
        }
        // A displacement too large to be jitter, at a travelling pace, is.
        XCTAssertTrue(now.travelling(speed: nil, elapsed: 10, moved: 250))
        XCTAssertTrue(now.keep(elapsed: 10, moved: 250, speed: nil))
    }

    func testANegativeSpeedIsNotReadAsStopped() {
        // Core Location's -1 means "unknown". The controller converts it to
        // nil before it gets here; this pins that nil and 0 are NOT the same
        // question, because treating -1 as 0 would silently use the rest rule
        // for an entire drive.
        XCTAssertFalse(now.travelling(speed: 0), "zero is stopped")
        XCTAssertFalse(now.travelling(speed: nil), "with no displacement, unknown has to answer no")
        XCTAssertTrue(now.travelling(speed: nil, elapsed: 10, moved: 400))
    }

    func testAnOutOfOrderFixIsNeverKept() {
        // A negative elapsed is a fix older than the last one kept. The store
        // would refuse it anyway; the rule must not invite it.
        XCTAssertFalse(now.keep(elapsed: -5, moved: 500, speed: 25))
        XCTAssertFalse(now.keep(elapsed: -600, moved: 500, speed: 25))
    }

    // MARK: - settling: the walk from the car to the door (2026-12-14)

    /*
     * MEASURED. docs/investigations/map-lag-ymca-2026-12-14.md: Vida's last
     * point was the parked car at 22:14:21 (±8.6 m); at 22:16:08 her phone
     * held a fix ~45 m on (±18.2 m), walking in, with no speed. 107 s and
     * 45 m: rest's 60 m refused it, and the Map showed the car for five
     * minutes. Her last travelling fix was 22:13:38 (3.5 m/s), 150 s before.
     */
    func testTheWalkFromTheCarIsKeptWhileSettling() {
        let settling = now.settling(sinceTravelled: 150)
        XCTAssertTrue(settling)
        XCTAssertFalse(now.keep(elapsed: 107, moved: 45, speed: nil),
                       "outside the settling window the rest gate still applies — this is the drop")
        XCTAssertTrue(now.keep(elapsed: 107, moved: 45, speed: nil,
                               settling: settling, uncertainty: 8.6 + 18.2))
        // Devon's, same afternoon: 112 s and 53 m after his parked point.
        XCTAssertTrue(now.keep(elapsed: 112, moved: 53, speed: nil,
                               settling: true, uncertainty: 4.5 + 10.0))
    }

    func testSettlingStillNeedsTheTravellingGate() {
        // Under 25 m, or under 10 s, is not a walk.
        XCTAssertFalse(now.keep(elapsed: 120, moved: 24, speed: nil, settling: true, uncertainty: 0))
        XCTAssertFalse(now.keep(elapsed: 9, moved: 40, speed: nil, settling: true, uncertainty: 0))
        XCTAssertTrue(now.keep(elapsed: 10, moved: 25, speed: nil, settling: true, uncertainty: 0))
    }

    func testSettlingJitterInsideTheCombinedAccuracyIsNotAWalk() {
        // A parked phone: an 8 m fix then a 30 m fix, 35 m apart. Jitter.
        XCTAssertFalse(now.keep(elapsed: 60, moved: 35, speed: 0, settling: true, uncertainty: 8 + 30))
        XCTAssertTrue(now.keep(elapsed: 60, moved: 39, speed: 0, settling: true, uncertainty: 8 + 30))
    }

    func testSettlingEndsTenMinutesAfterTheDrive() {
        XCTAssertTrue(now.settling(sinceTravelled: 0))
        XCTAssertTrue(now.settling(sinceTravelled: 600))
        XCTAssertFalse(now.settling(sinceTravelled: 601))
        XCTAssertFalse(now.settling(sinceTravelled: nil), "never seen travelling (a relaunch) is the rest gate")
        XCTAssertFalse(now.settling(sinceTravelled: -1), "a fix older than the drive is not settling")
        XCTAssertFalse(old.settling(sinceTravelled: 1), "the old tuning had no settling window")
        // Past the window the rest rule is exactly the old one, both ways.
        for (elapsed, moved) in [(107.0, 45.0), (59.0, 80.0), (61.0, 61.0), (300.0, 1.0)] {
            XCTAssertEqual(now.keep(elapsed: elapsed, moved: moved, speed: 0, settling: false, uncertainty: 0),
                           old.keep(elapsed: elapsed, moved: moved, speed: 0))
        }
    }

    // MARK: - when a significant change is worth opening the GPS for

    func testArmingTheSpineAtHomeDoesNotOpenAFortyFiveMinuteGpsSession() {
        /*
         * MEASURED, not hypothesised. Devon switched the collector on at 17:30
         * on 2026-11-29 while sitting at home, and `location_points` then
         * shows a point every ~300 s with NO speed until 18:08 — which only a
         * burst can produce from a stationary phone. The first fix the spine
         * delivers after arming looked, to the old code, exactly like setting
         * off on a journey.
         *
         * A fix with no valid speed, inside a known place, must not earn one.
         */
        XCTAssertFalse(now.shouldStartBurst(speed: nil, insideAKnownPlace: true),
                       "a speedless fix in the driveway opened a 45-minute GPS session")
        XCTAssertFalse(now.shouldStartBurst(speed: 0, insideAKnownPlace: true))
        XCTAssertFalse(now.shouldStartBurst(speed: 0.4, insideAKnownPlace: true),
                       "a phone shuffling about the kitchen opened a burst")
    }

    func testARealDepartureOrADriveStillEarnsABurst() {
        // Leaving: a travelling speed earns one even while still inside the
        // place's radius, because that is a car on the drive.
        XCTAssertTrue(now.shouldStartBurst(speed: 7, insideAKnownPlace: true))
        XCTAssertTrue(now.shouldStartBurst(speed: 25, insideAKnownPlace: false))
        /* And the case that must NOT be sacrificed to the rule above: iOS
           relaunches the app mid-journey for a significant change, the fix
           carries no usable speed, and there is no place anywhere near it.
           That is a drive, and refusing it would lose the shape of exactly the
           journey the burst exists for. */
        XCTAssertTrue(now.shouldStartBurst(speed: nil, insideAKnownPlace: false),
                      "a speedless fix in open country was refused a burst; a relaunched drive loses its shape")
    }

    // MARK: - the burst lifetime, and the late completion that used to kill it

    /*
     * THE DEFECT THIS SECTION PINS.
     *
     * The old code asked `burstTask != nil` — "is SOME burst running" — in the
     * trailing cleanup of every burst task. A task cancelled by `endBurst`
     * stays suspended inside `CLLocationUpdate.Updates.next()` until the
     * stream next yields, which is unbounded; whenever it finally woke it
     * called that cleanup, and if a NEW burst had started in the meantime it
     * ended that one instead. The collector then ran on the spine alone, with
     * `bursting` reporting false and nothing logged as a failure.
     */
    func testALateCompletionFromAnEndedBurstCannotEndTheOneThatReplacedIt() {
        var burst = CollectorBurstState()
        let t = Date()

        let first = burst.begin(reason: "left home", at: t)
        XCTAssertTrue(burst.running)

        // An arrival, or the 45-minute cap: the burst is ended.
        XCTAssertTrue(burst.end(generation: first))
        XCTAssertFalse(burst.running)

        // A fresh drive starts.
        let second = burst.begin(reason: "significant change", at: t.addingTimeInterval(60))
        XCTAssertNotEqual(first, second, "the generation did not move, so the two bursts are indistinguishable")

        // NOW the first burst's stream finally wakes up and finishes.
        XCTAssertFalse(burst.end(generation: first),
                       "a late completion from the previous burst was allowed to end the current one")
        XCTAssertTrue(burst.running, "the collector was dropped onto the spine by a stale completion")
        XCTAssertEqual(burst.reason, "significant change")

        // And the real completion still works.
        XCTAssertTrue(burst.end(generation: second))
        XCTAssertFalse(burst.running)
    }

    func testEndingTwiceIsHarmlessAndEndingNothingIsHarmless() {
        var burst = CollectorBurstState()
        XCTAssertFalse(burst.endCurrent(), "ending a burst that was never started claimed to do something")
        let g = burst.begin(reason: "left home", at: Date())
        XCTAssertTrue(burst.endCurrent())
        XCTAssertFalse(burst.endCurrent())
        XCTAssertFalse(burst.end(generation: g))
    }

    func testAnEndThenStartInTheSameBreathIsSafe() {
        // What the 45-minute rollover does. Before the generation this was the
        // exact interleaving that could not be made safe.
        var burst = CollectorBurstState()
        let t = Date()
        let capped = burst.begin(reason: "left home", at: t)
        XCTAssertTrue(burst.end(generation: capped))
        let rolled = burst.begin(reason: "45 minute cap, still moving", at: t)
        XCTAssertTrue(burst.running)
        XCTAssertFalse(burst.end(generation: capped), "the rolled-over burst was ended by its predecessor")
        XCTAssertTrue(burst.running)
        XCTAssertEqual(burst.generation, rolled)
    }

    @MainActor
    func testATaskBodyCannotOutrunItsOwnAssignment() async {
        /*
         * THE RACE EVERYBODY SUSPECTS FIRST, AND WHY IT IS NOT REAL.
         *
         * The worry: `burstTask = Task { … }` assigns AFTER the Task is
         * created, so if the body ran immediately and completed, the trailing
         * cleanup would run before the assignment, no-op, and leave a FINISHED
         * task parked in the slot forever — after which every `startBurst()`
         * returns silently and the collector is spine-only until iOS relaunches
         * the process. It would explain the intermittency perfectly.
         *
         * It cannot happen. `Task.init` inherits the enclosing actor context,
         * so a Task created inside a `@MainActor` method runs its operation ON
         * the main actor and cannot begin until the main actor is next free —
         * which is after the synchronous method has returned and the
         * assignment has landed. This asserts the ordering rather than taking
         * it on trust, and it is the reason the fix in `burstFinished` is a
         * generation check and not a reordering of those two lines.
         *
         * The box is a class, not two local `var`s: a Task closure may not
         * mutate a captured local. `await task.value` is what lets the body
         * run at all — without it this test would assert nothing, which is
         * the failure mode this suite's header is about.
         */
        let box = AssignmentOrderBox()
        let task = Task {
            box.ran = true
            box.ranBeforeAssignment = !box.assigned
        }
        box.assigned = true
        await task.value
        /* The positive control first: a test that asserted only the FALSE
           below would pass just as well if the body had never run at all. */
        XCTAssertTrue(box.ran, "the Task body never ran, so this test proved nothing")
        XCTAssertFalse(box.ranBeforeAssignment,
                       "a main-actor Task body outran the assignment of its own handle")
    }

    // MARK: - the watchdog

    func testABurstWhoseStreamGoesQuietIsReportedAsStalled() {
        var burst = CollectorBurstState()
        let t = Date()
        burst.begin(reason: "left home", at: t)

        // A burst that has never yielded anything must still be able to stall,
        // which is why `begin` seeds the liveness clock instead of leaving it
        // nil.
        XCTAssertFalse(burst.stalled(now: t.addingTimeInterval(599), after: 600))
        XCTAssertTrue(burst.stalled(now: t.addingTimeInterval(600), after: 600))

        // Any yield — a location, a stationary flag, an authorization signal —
        // is liveness.
        burst.noteUpdate(at: t.addingTimeInterval(590))
        XCTAssertFalse(burst.stalled(now: t.addingTimeInterval(600), after: 600),
                       "an update did not clear the stall clock")
        XCTAssertTrue(burst.stalled(now: t.addingTimeInterval(1_190), after: 600))
    }

    func testAFiveMinuteDeliveryRateIsNotTreatedAsAStall() {
        /*
         * The watchdog must not fight the system's own power management. The
         * 2026-11-30 evidence is consistent with `liveUpdates()` delivering
         * about once every five minutes in the background, and a watchdog that
         * tore the session down at that rate would burn battery and the blue
         * indicator and fix nothing.
         */
        var burst = CollectorBurstState()
        var t = Date()
        burst.begin(reason: "left home", at: t)
        for _ in 0..<12 {
            t = t.addingTimeInterval(300)
            XCTAssertFalse(burst.stalled(now: t, after: 600),
                           "a five-minute delivery rate was treated as a stalled stream")
            burst.noteUpdate(at: t)
        }
    }

    func testAStalledBurstIsRestartedABoundedNumberOfTimes() {
        /*
         * Self-healing without a relaunch, and bounded. Restarting a stream
         * that is genuinely dead forever is its own silent battery drain, and
         * a budget that nothing clears is a kill switch.
         */
        var burst = CollectorBurstState()
        let t = Date()
        burst.begin(reason: "left home", at: t)

        burst.noteStall()
        XCTAssertEqual(burst.consecutiveStalls, 1)
        burst.endCurrent()
        burst.begin(reason: "restarted after a stall", at: t.addingTimeInterval(600))
        XCTAssertEqual(burst.consecutiveStalls, 1, "a restart cleared the budget on its own")

        burst.noteStall()
        XCTAssertEqual(burst.consecutiveStalls, 2)
        burst.noteStall()
        XCTAssertEqual(burst.consecutiveStalls, 3, "the budget is not accumulating, so it cannot bound anything")
        XCTAssertEqual(burst.stalls, 3, "the process-lifetime count must keep counting for the status card")

        // One live update is proof the restart worked, and buys the budget back.
        burst.noteUpdate(at: t.addingTimeInterval(1_200))
        XCTAssertEqual(burst.consecutiveStalls, 0, "a working stream did not clear the restart budget")
        XCTAssertEqual(burst.stalls, 3, "the process-lifetime count was reset by a recovery")
    }

    // MARK: - the wire shape, and the provenance that was missing

    /*
     * `trigger` WENT ON THE WIRE ON 2026-11-30 AND THESE TESTS ARE WHY IT CAN
     * BE TRUSTED TO STAY THERE.
     *
     * It is the one column that tells "no burst ran" apart from "a burst ran
     * and its stream was duty-cycled", which is the question the morning
     * commute could not answer and which cost a morning of gap arithmetic. It
     * is also exactly the kind of key that gets silently dropped by a later
     * refactor of `wire`, because nothing on the client reads it back and
     * nothing fails when it is missing — the server tolerates its absence by
     * design. A test is the only thing that will notice.
     */
    func testEveryPointCarriesItsTriggerOnTheWire() {
        for trigger in ["burst", "slc", "place"] {
            let wire = fix(trigger: trigger).wire
            XCTAssertEqual(wire["trigger"] as? String, trigger,
                           "a \(trigger) point went out with no provenance; §7.4's query cannot be answered")
        }
    }

    func testTheRestOfThePointShapeDidNotChange() {
        /*
         * The server reads named fields off each point rather than validating a
         * schema, so a key that quietly changed NAME would be ignored rather
         * than refused — the batch would be accepted and the column would be
         * null forever. Spelling is therefore load-bearing and is asserted.
         */
        let wire = fix(trigger: "burst").wire
        XCTAssertEqual(wire["ts"] as? Int, 1_796_037_295)
        XCTAssertEqual(wire["lat"] as? Double, 43.43966)
        XCTAssertEqual(wire["lon"] as? Double, -88.18548)
        XCTAssertEqual(wire["accuracy"] as? Double, 2.0)
        XCTAssertEqual(wire["speed"] as? Double, 13.6)
        XCTAssertEqual(wire["course"] as? Double, 127)
        XCTAssertEqual(wire["battery"] as? Int, 95)
        XCTAssertEqual(Set(wire.keys),
                       ["ts", "lat", "lon", "accuracy", "speed", "course", "battery", "trigger"],
                       "the point shape gained or lost a key")
        // And it is still JSON: the uploader serialises this with
        // JSONSerialization, which traps rather than throws on a bad object.
        XCTAssertTrue(JSONSerialization.isValidJSONObject(wire))
    }

    func testTheOptionalFieldsAreStillOmittedRatherThanSentAsNull() {
        /*
         * A spine fix has no speed and no course — Core Location reports -1 and
         * `capture()` converts that to nil. Those keys stay ABSENT rather than
         * being sent as null.
         *
         * NOT because the server would mishandle a null: `ingestNum` in
         * `src/routes.ts` guards `v === null` explicitly and answers null, so
         * either spelling would store the same thing. (An earlier version of
         * this comment claimed `Number(null)` would record a moving phone as
         * stationary. It was wrong — checked, not assumed.) The reason is the
         * queue's own rule: every retry of a point must be byte-identical,
         * because dedupe is `UNIQUE(person, ts, source)`, and the cheapest way
         * to guarantee that is for one fix to have exactly one encoding.
         *
         * What this test is really for is the LAST assertion: `trigger` is not
         * optional and must survive the case where everything else about the
         * point is missing — which is precisely the spine fix whose provenance
         * was the thing in doubt.
         */
        let spine = CollectorFix(ts: 1_796_039_622, lat: 43.46691, lon: -87.95339,
                                 accuracy: 16.2, speed: nil, course: nil,
                                 battery: 95, trigger: "slc")
        let wire = spine.wire
        XCTAssertNil(wire["speed"], "a speedless fix sent speed anyway")
        XCTAssertNil(wire["course"])
        XCTAssertEqual(wire["trigger"] as? String, "slc",
                       "provenance was dropped for exactly the points whose provenance was in doubt")
    }

    /// The first point of Devon's 2026-11-30 commute, as the phone had it.
    private func fix(trigger: String) -> CollectorFix {
        CollectorFix(ts: 1_796_037_295, lat: 43.43966, lon: -88.18548,
                     accuracy: 2.0, speed: 13.6, course: 127,
                     battery: 95, trigger: trigger)
    }

    // MARK: - helper

    /// One fix a second at a constant speed, run through the rule, returning
    /// the gaps between the points it kept. A cadence measured, not argued.
    private func gapsForAConstantSpeedJourney(
        speed: CLLocationSpeed, cadence: CollectorCadence, seconds: Int
    ) -> [TimeInterval] {
        var gaps: [TimeInterval] = []
        var lastKeptAt: TimeInterval = 0
        for t in 1...seconds {
            let elapsed = TimeInterval(t) - lastKeptAt
            if cadence.keep(elapsed: elapsed, moved: elapsed * speed, speed: speed) {
                gaps.append(elapsed)
                lastKeptAt = TimeInterval(t)
            }
        }
        return gaps
    }
}

/// See `testATaskBodyCannotOutrunItsOwnAssignment`. Main-actor isolated so the
/// Task that touches it inherits the same isolation, which is the property
/// under test.
@MainActor
private final class AssignmentOrderBox {
    var assigned = false
    var ran = false
    var ranBeforeAssignment = false
}
