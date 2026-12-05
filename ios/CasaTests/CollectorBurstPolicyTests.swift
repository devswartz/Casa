import CoreLocation
import XCTest
@testable import Casa

/*
 * The drive-detection policy (2026-11-30): when a burst starts, when it ends,
 * the departure geofence's radius and the region budget. Pure values, so the
 * whole decision table runs here without a phone.
 *
 * Written on a box with no Swift toolchain; CI is the first thing that runs
 * them. What they CANNOT say: whether CoreMotion classifies a real drive the
 * way these fixtures do, whether a geofence exit fires at 150 m, and whether
 * a CLBackgroundActivitySession started from a background wake gets any
 * updates at all. The telemetry events exist for those.
 */
final class CollectorBurstPolicyTests: XCTestCase {

    private let policy = CollectorBurstPolicy.standard
    private let t0 = Date(timeIntervalSince1970: 1_796_000_000)

    private func motion(_ access: CollectorMotionAccess = .authorized, automotive: Bool = false,
                        stationaryFor: TimeInterval? = nil, at now: Date) -> CollectorMotionSummary {
        CollectorMotionSummary(access: access, current: automotive ? "automotive" : (stationaryFor != nil ? "stationary" : nil),
                               currentConfidence: 2, automotive: automotive,
                               stationarySince: stationaryFor.map { now.addingTimeInterval(-$0) })
    }

    private func evidence(speed: Double?, inside: Bool = false, wifi: Bool = false,
                          motion m: CollectorMotionSummary? = nil, at now: Date? = nil,
                          wakeFixAge: TimeInterval? = nil) -> CollectorBurstPolicy.Evidence {
        let n = now ?? t0
        return .init(now: n, speed: speed, insideAKnownPlace: inside, onWifi: wifi,
                     motion: m ?? .unavailable(.denied), wakeFixAge: wakeFixAge)
    }

    // MARK: - degrade, never invent

    /// With motion off, the policy IS the pre-motion rule — every combination.
    func testWithoutMotionThePolicyIsExactlyTheOldRule() {
        let speeds: [Double?] = [nil, 0, 0.5, 1.4, 1.5, 3, 10.6, 16.8, 25]
        for access in [CollectorMotionAccess.denied, .unavailable, .notDetermined, .restricted] {
            for s in speeds { for inside in [false, true] { for wifi in [false, true] {
                let old = CollectorCadence.standard.shouldStartBurst(speed: s, insideAKnownPlace: inside, onWifi: wifi)
                let new = policy.shouldStart(.significantChange,
                                             evidence(speed: s, inside: inside, wifi: wifi,
                                                      motion: .unavailable(access))).started
                XCTAssertEqual(new, old, "speed \(String(describing: s)) inside \(inside) wifi \(wifi) access \(access)")
            } } }
        }
    }

    /// The three wakes of 2026-11-30 that produced no burst: the POLICY says
    /// start on every one. Whatever stopped them was not this decision.
    func testTheThreeMissedWakesWouldAllHaveStarted() {
        for s in [16.8, 10.6, 10.4] {
            XCTAssertEqual(policy.shouldStart(.significantChange, evidence(speed: s)), .start("speed"))
            XCTAssertEqual(policy.shouldStart(.significantChange, evidence(speed: s, wifi: true)), .start("speed"),
                           "a car hotspot suppressed a moving phone")
        }
    }

    // MARK: - the order

    func testSpeedWinsOverMotionStationaryAndWifi() {
        let m = motion(stationaryFor: 3600, at: t0)
        XCTAssertEqual(policy.shouldStart(.significantChange, evidence(speed: 12, inside: true, wifi: true, motion: m)),
                       .start("speed"))
    }

    func testAutomotiveOutranksWifiAndASavedPlace() {
        let m = motion(automotive: true, at: t0)
        XCTAssertEqual(policy.shouldStart(.significantChange, evidence(speed: 0.4, wifi: true, motion: m)),
                       .start("motion_automotive"), "wifi beat automotive — the car-hotspot trap")
        XCTAssertEqual(policy.shouldStart(.significantChange, evidence(speed: nil, inside: true, motion: m)),
                       .start("motion_automotive"))
    }

    func testAutomotiveCountsOnlyWhenAuthorized() {
        var m = motion(automotive: true, at: t0)
        m.access = .denied
        XCTAssertEqual(policy.shouldStart(.significantChange, evidence(speed: 0.4, wifi: true, motion: m)),
                       .refuse("wifi_at_rest"))
    }

    func testWifiIsReadLastAndOnlyOnAValidRestingSpeed() {
        XCTAssertEqual(policy.shouldStart(.significantChange, evidence(speed: 0.3, wifi: true)), .refuse("wifi_at_rest"))
        XCTAssertEqual(policy.shouldStart(.significantChange, evidence(speed: nil, wifi: true)), .start("speed_unknown"),
                       "an unknown speed on wifi is the relaunched-mid-drive phone on a car hotspot")
    }

    func testSustainedStationaryRefusesButABriefOneDoesNot() {
        XCTAssertEqual(policy.shouldStart(.significantChange,
                                          evidence(speed: nil, motion: motion(stationaryFor: 600, at: t0))),
                       .refuse("motion_stationary"))
        XCTAssertEqual(policy.shouldStart(.significantChange,
                                          evidence(speed: nil, motion: motion(stationaryFor: 60, at: t0))),
                       .start("speed_unknown"), "one minute of stillness is a red light")
    }

    func testEdgesStartWhateverTheEvidence() {
        let rest = evidence(speed: 0, inside: true, wifi: true, motion: motion(stationaryFor: 3600, at: t0))
        XCTAssertEqual(policy.shouldStart(.departureExit, rest), .start("departure_exit"))
        XCTAssertEqual(policy.shouldStart(.placeExit("home"), rest), .start("left_place"))
    }

    // MARK: - the motion summary

    func testAStoppedCarIsNotRest() {
        // CoreMotion reports a car at a light as automotive AND stationary.
        let s = [CollectorMotionSample(start: t0.addingTimeInterval(-900), stationary: true, automotive: true, confidence: 2)]
        let m = CollectorMotionSummary.summarize(s, now: t0, access: .authorized)
        XCTAssertTrue(m.automotive)
        XCTAssertNil(m.stationarySince)
        XCTAssertFalse(m.sustainedStationary(now: t0, for: 300))
        XCTAssertEqual(m.current, "automotive")
    }

    func testAutomotiveIsAnIntervalNotAStart() {
        // A drive that began twenty minutes ago and is still the current activity.
        let drive = [CollectorMotionSample(start: t0.addingTimeInterval(-1200), automotive: true, confidence: 1)]
        XCTAssertTrue(CollectorMotionSummary.summarize(drive, now: t0, access: .authorized).automotive)
        // A drive that ended ten minutes ago is not recent.
        let ended = drive + [CollectorMotionSample(start: t0.addingTimeInterval(-600), stationary: true, confidence: 2)]
        let m = CollectorMotionSummary.summarize(ended, now: t0, access: .authorized)
        XCTAssertFalse(m.automotive)
        XCTAssertEqual(m.stationarySince, t0.addingTimeInterval(-600))
    }

    func testLowConfidenceNeitherStartsNorEnds() {
        let s = [CollectorMotionSample(start: t0.addingTimeInterval(-60), automotive: true, confidence: 0)]
        XCTAssertFalse(CollectorMotionSummary.summarize(s, now: t0, access: .authorized).automotive)
        let r = [CollectorMotionSample(start: t0.addingTimeInterval(-3600), stationary: true, confidence: 2),
                 CollectorMotionSample(start: t0.addingTimeInterval(-120), stationary: true, confidence: 0)]
        XCTAssertNil(CollectorMotionSummary.summarize(r, now: t0, access: .authorized).stationarySince,
                     "a low-confidence reading extended a stationary run")
    }

    func testTheStationaryRunIsTheUnbrokenTail() {
        let s = [CollectorMotionSample(start: t0.addingTimeInterval(-3600), stationary: true, confidence: 2),
                 CollectorMotionSample(start: t0.addingTimeInterval(-1800), walking: true, confidence: 2),
                 CollectorMotionSample(start: t0.addingTimeInterval(-1500), stationary: true, confidence: 1),
                 CollectorMotionSample(start: t0.addingTimeInterval(-900), stationary: true, confidence: 2)]
        XCTAssertEqual(CollectorMotionSummary.summarize(s, now: t0, access: .authorized).stationarySince,
                       t0.addingTimeInterval(-1500))
    }

    func testUnauthorizedMotionSummarisesToNothing() {
        let s = [CollectorMotionSample(start: t0.addingTimeInterval(-60), automotive: true, confidence: 2)]
        for a in [CollectorMotionAccess.denied, .restricted, .unavailable, .notDetermined] {
            let m = CollectorMotionSummary.summarize(s, now: t0, access: a)
            XCTAssertFalse(m.automotive)
            XCTAssertNil(m.current)
            XCTAssertEqual(m.access, a)
        }
    }

    // MARK: - reviewing a running burst

    private func running(chain: TimeInterval, started: TimeInterval, last: TimeInterval?,
                         stationary: TimeInterval? = nil) -> CollectorBurstPolicy.Running {
        .init(chainStartedAt: t0.addingTimeInterval(chain), startedAt: t0.addingTimeInterval(started),
              lastUpdateAt: last.map { t0.addingTimeInterval($0) },
              stationarySince: stationary.map { t0.addingTimeInterval($0) })
    }

    /*
     * THE 94 MINUTES AT WORK, REPLAYED. Burst at 08:26 (t0). Apple's pause
     * notice arrives once at 08:30 and the stream goes silent. The old code
     * needed a SECOND stationary update to end, never got one, read the
     * silence as a stall at 08:40 and restarted — re-arming the cap.
     */
    func testTheParkedBurstEndsOnThePauseNoticeNotAfterIt() {
        let b = running(chain: 0, started: 0, last: 240, stationary: 240)
        // 08:32: inside the grace period.
        XCTAssertEqual(policy.review(b, evidence(speed: nil, at: t0.addingTimeInterval(360))), .keep)
        // 08:35: grace over — ends, with NO further update needed.
        XCTAssertEqual(policy.review(b, evidence(speed: nil, at: t0.addingTimeInterval(540))), .end("stationary"))
        // And if nothing ran until 08:40, the silence is the pause, not a stall.
        let late = running(chain: 0, started: 0, last: 240, stationary: nil)
        XCTAssertEqual(policy.review(late, evidence(speed: nil, at: t0.addingTimeInterval(900))),
                       .restart("stall", resetsCap: false), "control: a moving stream's silence IS a stall")
        let paused = running(chain: 0, started: 0, last: 240, stationary: 240)
        XCTAssertEqual(policy.review(paused, evidence(speed: nil, at: t0.addingTimeInterval(900))), .end("stationary"))
    }

    func testAStallRestartCannotResetTheCap() {
        // Three restarts later, the chain still began at t0.
        let b = running(chain: 0, started: 2400, last: 2500)
        XCTAssertEqual(policy.review(b, evidence(speed: nil, at: t0.addingTimeInterval(2700))), .end("cap"))
        XCTAssertEqual(policy.review(b, evidence(speed: 20, at: t0.addingTimeInterval(2700))),
                       .restart("cap_rollover", resetsCap: true), "a real drive past 45 min is stranded")
    }

    func testTheCapIsWallClockNotATimer() {
        // A suspended app reviewed five hours later: the verdict is immediate.
        let b = running(chain: 0, started: 0, last: 10)
        XCTAssertEqual(policy.review(b, evidence(speed: nil, at: t0.addingTimeInterval(5 * 3600))), .end("cap"))
    }

    func testMotionEndsAParkedBurstButNotInItsFirstMinutes() {
        let m = motion(stationaryFor: 1800, at: t0.addingTimeInterval(120))
        let fresh = running(chain: 0, started: 0, last: 100)
        XCTAssertEqual(policy.review(fresh, evidence(speed: nil, motion: m, at: t0.addingTimeInterval(120))), .keep,
                       "a departure-started burst was ended by motion that had not caught up yet")
        let older = running(chain: 0, started: 0, last: 590)
        let m2 = motion(stationaryFor: 1800, at: t0.addingTimeInterval(600))
        XCTAssertEqual(policy.review(older, evidence(speed: nil, motion: m2, at: t0.addingTimeInterval(600))),
                       .end("motion_stationary"))
        XCTAssertEqual(policy.review(older, evidence(speed: 14, motion: m2, at: t0.addingTimeInterval(600))), .keep,
                       "motion overruled a valid travelling speed")
    }

    func testAStreamThatNeverYieldedIsRestartedEarly() {
        let b = running(chain: 0, started: 0, last: nil)
        XCTAssertEqual(policy.review(b, evidence(speed: nil, at: t0.addingTimeInterval(60))), .keep)
        XCTAssertEqual(policy.review(b, evidence(speed: nil, at: t0.addingTimeInterval(95))),
                       .restart("no_first_update", resetsCap: false))
    }

    func testAHealthyDriveIsKept() {
        let b = running(chain: 0, started: 0, last: 1190)
        XCTAssertEqual(policy.review(b, evidence(speed: 25, motion: motion(automotive: true, at: t0),
                                                 at: t0.addingTimeInterval(1200))), .keep)
    }

    // MARK: - 2026-12-01: the first drive on build 61

    /*
     * 05:39:06, all in one second, 13.4 m/s, ~350 m from home: `burst_start
     * speed`, then CLMonitor's `edge arrive home`, which ended the burst at
     * age 0. Replayed: the start stands, the arrival is ignored and recorded,
     * and the review keeps the burst it would have killed.
     */
    func testTheMorningCommuteMovingArrivalDoesNotEndTheBurst() {
        let automotive = motion(automotive: true, at: t0)
        XCTAssertEqual(policy.shouldStart(.significantChange,
                                          evidence(speed: 13.4, motion: automotive, wakeFixAge: 0)),
                       .start("speed"))
        let fix = CollectorBurstPolicy.EdgeFix(age: 0, accuracy: 2, speed: 13.4, distance: 350)
        XCTAssertEqual(policy.arrival(placeRadius: 150, fix: fix), .ignore("ignored_moving"),
                       "a moving phone's late `arrive home` ended the burst at age 0")
        // The burst the arrival would have ended is still judged healthy.
        let b = running(chain: 0, started: 0, last: nil)
        XCTAssertEqual(policy.review(b, evidence(speed: 13.4, motion: automotive, at: t0.addingTimeInterval(1))), .keep)
    }

    func testAnArrivalFromOutsideThePlaceIsIgnoredEvenWhenStopped() {
        // A red light 350 m from home: speed 0, but plainly not home.
        let fix = CollectorBurstPolicy.EdgeFix(age: 3, accuracy: 5, speed: 0, distance: 350)
        XCTAssertEqual(policy.arrival(placeRadius: 150, fix: fix), .ignore("ignored_outside"))
        // An inaccurate fix is not "plainly" outside: 400 m ± 300 m could be home.
        let vague = CollectorBurstPolicy.EdgeFix(age: 3, accuracy: 300, speed: nil, distance: 400)
        XCTAssertEqual(policy.arrival(placeRadius: 150, fix: vague), .honour)
    }

    /// 06:55 at Work: the arrival came an hour late, to a phone genuinely
    /// stopped inside the place. It must still end a burst.
    func testALateArrivalAtAStoppedPhoneStillWorks() {
        let atWork = CollectorBurstPolicy.EdgeFix(age: 1, accuracy: 17, speed: nil, distance: 30)
        XCTAssertEqual(policy.arrival(placeRadius: 150, fix: atWork), .honour)
        let parked = CollectorBurstPolicy.EdgeFix(age: 1, accuracy: 5, speed: 0, distance: 30)
        XCTAssertEqual(policy.arrival(placeRadius: 150, fix: parked), .honour)
        // Rolling up the driveway, inside the place, below the moving speed.
        let driveway = CollectorBurstPolicy.EdgeFix(age: 0, accuracy: 5, speed: 3, distance: 120)
        XCTAssertEqual(policy.arrival(placeRadius: 150, fix: driveway), .honour)
    }

    /// No fresh evidence means the edge is the best there is: the old rule.
    func testWithoutAFreshFixTheArrivalIsHonoured() {
        XCTAssertEqual(policy.arrival(placeRadius: 150, fix: nil), .honour)
        // The 05:54 motorway fix, still cached at 06:55. An hour old.
        let stale = CollectorBurstPolicy.EdgeFix(age: 3660, accuracy: 3, speed: 15.1, distance: 440)
        XCTAssertEqual(policy.arrival(placeRadius: 150, fix: stale), .honour,
                       "an hour-old motorway fix vetoed a real arrival")
        let invalid = CollectorBurstPolicy.EdgeFix(age: 1, accuracy: -1, speed: 20, distance: 900)
        XCTAssertEqual(policy.arrival(placeRadius: 150, fix: invalid), .honour)
    }

    func testTheMovingThresholdIsStrict() {
        let at = { (s: Double) in CollectorBurstPolicy.EdgeFix(age: 0, accuracy: 5, speed: s, distance: 50) }
        XCTAssertEqual(policy.arrival(placeRadius: 150, fix: at(5)), .honour)
        XCTAssertEqual(policy.arrival(placeRadius: 150, fix: at(5.1)), .ignore("ignored_moving"))
    }

    /*
     * 05:44, 05:49, 05:54: significant-change wakes at 26–28 m/s each found
     * the burst "running" with `age` 0 although it had delivered no location
     * since 05:39:06. Liveness is now a location, so on the next wake the
     * review sees the silence and restarts — `already_running` is never
     * recorded for it.
     */
    func testAStaleRunningBurstIsRestartedOnTheNextWake() {
        let moving = evidence(speed: 26.1, motion: motion(automotive: true, at: t0.addingTimeInterval(300)),
                              at: t0.addingTimeInterval(300))
        // Never a location: the 05:39 burst, reviewed at 05:44.
        let never = running(chain: 0, started: 0, last: nil)
        XCTAssertEqual(policy.review(never, moving), .restart("no_first_update", resetsCap: false))
        // Located once, then silent for 290 s.
        let quiet = running(chain: 0, started: 0, last: 10)
        XCTAssertEqual(policy.review(quiet, moving), .restart("stall", resetsCap: false))
    }

    func testRunningMeansALocationInTheLastNinetySeconds() {
        let b = running(chain: 0, started: 0, last: 100)
        XCTAssertEqual(policy.review(b, evidence(speed: nil, at: t0.addingTimeInterval(189))), .keep)
        XCTAssertEqual(policy.review(b, evidence(speed: nil, at: t0.addingTimeInterval(190))),
                       .restart("stall", resetsCap: false))
    }

    /// The exception: after Apple's pause notice, silence is the pause.
    func testAPausedBurstIsNotAStallInsideItsGrace() {
        let b = running(chain: 0, started: 0, last: 100, stationary: 100)
        XCTAssertEqual(policy.review(b, evidence(speed: nil, at: t0.addingTimeInterval(300))), .keep)
        XCTAssertEqual(policy.review(b, evidence(speed: nil, at: t0.addingTimeInterval(400))), .end("stationary"))
        // Paused, but a fresh fix says it is driving again and nothing came: restart.
        XCTAssertEqual(policy.review(b, evidence(speed: 20, at: t0.addingTimeInterval(300))),
                       .restart("stall", resetsCap: false))
    }

    /// 06:55 and 07:22 at Work: a relaunch was handed the cached 05:54 fix
    /// (15.1 m/s) and started a burst in a parked car.
    func testAStaleWakeFixStartsNothing() {
        XCTAssertEqual(policy.shouldStart(.significantChange, evidence(speed: 15.1, wakeFixAge: 3657)),
                       .refuse("stale_fix"))
        XCTAssertEqual(policy.shouldStart(.significantChange, evidence(speed: nil, wakeFixAge: 3657)),
                       .refuse("stale_fix"), "a stale fix fell through to speed_unknown")
        XCTAssertEqual(policy.shouldStart(.significantChange, evidence(speed: 15.1, wakeFixAge: 2)),
                       .start("speed"), "control: a fresh one still starts")
        XCTAssertEqual(policy.shouldStart(.significantChange, evidence(speed: 15.1, wakeFixAge: nil)),
                       .start("speed"))
        // Only the significant-change wake is judged on its fix's age.
        XCTAssertEqual(policy.shouldStart(.departureExit, evidence(speed: nil, wakeFixAge: 3657)),
                       .start("departure_exit"))
    }

    // MARK: - the departure geofence

    func testDepartureRadius() {
        XCTAssertEqual(policy.departureRadius(forAccuracy: 5), 150)
        XCTAssertEqual(policy.departureRadius(forAccuracy: 100), 200)
        XCTAssertEqual(policy.departureRadius(forAccuracy: 200), 400)
        XCTAssertNil(policy.departureRadius(forAccuracy: 201), "anchored at a fix too poor to mean anything")
        XCTAssertNil(policy.departureRadius(forAccuracy: -1))
    }

    func testTheRegionBudgetReservesOneForDepartureAndKeepsTheNearest() {
        XCTAssertEqual(CollectorBurstPolicy.placeBudget, 19)
        let few = (0..<3).map { CollectorPlace(id: "p\($0)", lat: 41.5, lon: -93.6 + Double($0) * 0.01, radius: 150) }
        XCTAssertEqual(CollectorBurstPolicy.monitoredPlaces(few, near: nil), few)
        let many = (0..<25).map { CollectorPlace(id: "p\($0)", lat: 41.5, lon: -93.6 + Double($0) * 0.01, radius: 150) }
        let near = CLLocationCoordinate2D(latitude: 41.5, longitude: -93.6 + 24 * 0.01)
        let kept = CollectorBurstPolicy.monitoredPlaces(many, near: near)
        XCTAssertEqual(kept.count, 19)
        XCTAssertTrue(kept.contains { $0.id == "p24" })
        XCTAssertFalse(kept.contains { $0.id == "p0" }, "the farthest place took a slot from a near one")
        XCTAssertEqual(CollectorBurstPolicy.monitoredPlaces(many, near: nil).count, 19)
    }

    // MARK: - the plist, measured from the BUILT bundle

    /// Touching CoreMotion's activity API without this key is a crash, in a
    /// background wake. XcodeGen's `info:` key would regenerate the plist and
    /// drop it, so this reads the app the tests are hosted in, not the source.
    func testTheMotionPurposeStringShipped() {
        let s = Bundle.main.object(forInfoDictionaryKey: "NSMotionUsageDescription") as? String
        XCTAssertNotNil(s, "NSMotionUsageDescription is missing from the built app")
        XCTAssertGreaterThan(s?.count ?? 0, 20)
        // Positive control through the same read: a key that has always shipped.
        let modes = Bundle.main.object(forInfoDictionaryKey: "UIBackgroundModes") as? [String]
        XCTAssertEqual(Set(modes ?? []), ["remote-notification", "location", "audio", "fetch", "bluetooth-central"],
                       "this read is not looking at the app's Info.plist")
    }

    /// An audiobook stops a few seconds after the phone locks without the
    /// `audio` background mode (BookAudio.swift). Read from the built app.
    func testTheAudioBackgroundModeShipped() {
        let modes = Bundle.main.object(forInfoDictionaryKey: "UIBackgroundModes") as? [String] ?? []
        XCTAssertTrue(modes.contains("audio"), "UIBackgroundModes lacks audio: \(modes)")
        // Positive control through the same read.
        XCTAssertTrue(modes.contains("remote-notification"), "this read is not looking at the app's Info.plist")
    }

    /// The Claude page's attach button offers "Take Photo or Video". Without
    /// these keys iOS terminates the app the moment the camera opens (seen
    /// 2026-12-01). Read from the built app, like the motion key above.
    func testTheCameraAndMicrophonePurposeStringsShipped() {
        for key in ["NSCameraUsageDescription", "NSMicrophoneUsageDescription"] {
            let s = Bundle.main.object(forInfoDictionaryKey: key) as? String
            XCTAssertNotNil(s, "\(key) is missing from the built app")
            XCTAssertGreaterThan(s?.count ?? 0, 20)
        }
    }

    // MARK: - wire

    func testAnEventGoesOutWithOnlyTheFieldsItHas() {
        var e = CollectorEvent(id: "x", ts: 1_796_000_000_123, kind: "burst_refused")
        e.reason = "inside_place"
        e.motionAccess = "denied"
        let w = e.wire
        XCTAssertEqual(Set(w.keys), ["id", "ts", "kind", "reason", "motion_access"])
        XCTAssertTrue(JSONSerialization.isValidJSONObject(w))
    }

    func testAPointCarriesItsBurstOnlyWhenItHasOne() {
        let plain = CollectorFix(ts: 1, lat: 0, lon: 0, accuracy: nil, speed: nil, course: nil, battery: nil, trigger: "slc")
        XCTAssertNil(plain.wire["burst"])
        let tagged = CollectorFix(ts: 1, lat: 0, lon: 0, accuracy: nil, speed: nil, course: nil, battery: nil,
                                  trigger: "burst", burst: 1_796_000_000)
        XCTAssertEqual(tagged.wire["burst"] as? Int, 1_796_000_000)
        // A queue written by an older build, with no `burst`, still decodes.
        let old = #"[{"ts":1,"lat":0,"lon":0,"trigger":"slc"}]"#.data(using: .utf8)!
        XCTAssertEqual(try JSONDecoder().decode([CollectorFix].self, from: old).first?.burst, nil)
    }
}
