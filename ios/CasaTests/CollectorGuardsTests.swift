import XCTest
@testable import Casa

/*
 * The crash-loop guards.
 *
 * These are the first Swift tests in this repo. Until 2026-11-29 `ios/` had
 * never been executed anywhere — not on a device, not in a simulator, not in
 * CI — and the way we found out was build 28 crash-looping on a real phone
 * during a background relaunch, which its owner escaped by restarting the
 * device.
 *
 * WHAT THESE ARE FOR. The thing that turned one crash into a brick was that
 * the second attempt happened at all. `CollectorGuards` is what makes a
 * second attempt impossible without a human foreground in between, so its
 * arithmetic is the part worth pinning down: it is pure, it is deterministic,
 * and it is the only part of that story a machine here can check.
 *
 * WHAT THEY ARE NOT FOR. They say nothing about CoreLocation, nothing about
 * whether `CLMonitor.init` asserts, and nothing about whether a file written
 * one line before an `abort()` has really landed on a real phone. See
 * ios/COLLECTOR.md.
 *
 * ISOLATION. These tests run inside the host app, so they share its
 * container with it. `endMonitorAttempt()` + `noteForeground()` together
 * remove every file this type owns, so that is the reset — expressed through
 * the type's own API rather than by deleting paths, so a renamed file cannot
 * leave the reset silently doing nothing.
 */
final class CollectorGuardsTests: XCTestCase {
    override func setUp() {
        super.setUp()
        reset()
    }

    override func tearDown() {
        reset()
        super.tearDown()
    }

    private func reset() {
        CollectorGuards.endMonitorAttempt()   // sentinel + failure count
        CollectorGuards.noteForeground()      // launch counter
    }

    // MARK: - the launch window

    func testLaunchesInsideTheWindowAccumulate() {
        let t = Date()
        XCTAssertEqual(CollectorGuards.noteLaunch(now: t), 1)
        XCTAssertEqual(CollectorGuards.noteLaunch(now: t.addingTimeInterval(1)), 2)
        XCTAssertEqual(CollectorGuards.noteLaunch(now: t.addingTimeInterval(2)), 3)
    }

    func testStampsOlderThanTheWindowArePruned_theOnlyResetThisGuardHas() {
        /*
         * THE PROPERTY THE WHOLE SHAPE EXISTS FOR.
         *
         * A counter needs something to clear it, and this change has been
         * wrong twice about which lifecycle callback fires. A window clears
         * itself because time passes, and time passing is the one thing that
         * can be relied on. Nothing is called here between the two
         * assertions — only the clock moves.
         */
        let t = Date()
        for i in 0..<5 { CollectorGuards.noteLaunch(now: t.addingTimeInterval(Double(i))) }
        XCTAssertEqual(CollectorGuards.launchesInWindow(now: t.addingTimeInterval(5)), 5)

        /* `windowSeconds + 1` was wrong and the code was right: asking at
           t+301 puts the cutoff at t+1, so the stamps at t+2..t+4 legitimately
           survive and the answer is 3, not 0. The window has to be cleared
           past the NEWEST stamp, not past the oldest. */
        let later = t.addingTimeInterval(CollectorGuards.windowSeconds + 10)
        XCTAssertEqual(CollectorGuards.launchesInWindow(now: later), 0,
                       "stamps outside the window survived, so this guard needs a reset after all")
        XCTAssertEqual(CollectorGuards.noteLaunch(now: later), 1,
                       "a launch after the window did not start a fresh count")
    }

    func testTheCapIsTwentyAndTheTwentyFirstLaunchTripsIt() {
        XCTAssertEqual(CollectorGuards.launchBurstCap, 20)
        XCTAssertEqual(CollectorGuards.windowSeconds, 300)
        let t = Date()
        for i in 1...20 {
            XCTAssertLessThanOrEqual(
                CollectorGuards.noteLaunch(now: t.addingTimeInterval(Double(i))),
                CollectorGuards.launchBurstCap,
                "launch \(i) was treated as a loop")
        }
        XCTAssertGreaterThan(CollectorGuards.noteLaunch(now: t.addingTimeInterval(21)),
                             CollectorGuards.launchBurstCap,
                             "the twenty-first launch in the window was not treated as a loop")
    }

    func testALoopTripsItAndOrdinaryUseNeverDoes() {
        /*
         * Rate semantics, asserted as rates rather than as counts — because
         * the point of the window is that it distinguishes a loop from a long
         * day of driving, which a counter cannot.
         *
         * A crash loop: a death every two seconds.
         * Ordinary use: a significant-location-change every two minutes, for
         * an hour. Far more launches in total, and it must never trip.
         */
        var t = Date()
        var tripped = false
        for _ in 0..<40 {
            if CollectorGuards.noteLaunch(now: t) > CollectorGuards.launchBurstCap { tripped = true }
            t = t.addingTimeInterval(2)
        }
        XCTAssertTrue(tripped, "a death every two seconds did not trip the guard")

        reset()
        t = Date()
        var healthyTripped = false
        for _ in 0..<30 {
            if CollectorGuards.noteLaunch(now: t) > CollectorGuards.launchBurstCap { healthyTripped = true }
            t = t.addingTimeInterval(120)
        }
        XCTAssertFalse(healthyTripped,
                       "thirty launches two minutes apart tripped the guard — ordinary driving would stand the collector down")
    }

    func testAFalsePositiveSelfHeals() {
        /*
         * This is what made a stronger guard acceptable at all. A counter that
         * over-fires stays over-fired until something resets it; a window
         * recovers on its own, so the worst case is a quiet collector for the
         * rest of the window rather than a bricked one.
         */
        let t = Date()
        for i in 0...25 { CollectorGuards.noteLaunch(now: t.addingTimeInterval(Double(i))) }
        XCTAssertGreaterThan(CollectorGuards.launchesInWindow(now: t.addingTimeInterval(26)),
                             CollectorGuards.launchBurstCap)
        let healed = t.addingTimeInterval(CollectorGuards.windowSeconds + 30)
        XCTAssertEqual(CollectorGuards.launchesInWindow(now: healed), 0,
                       "the guard did not recover on its own")
    }

    func testAForegroundClearsTheWindowImmediately() {
        let t = Date()
        for i in 0..<5 { CollectorGuards.noteLaunch(now: t.addingTimeInterval(Double(i))) }
        CollectorGuards.noteForeground()
        XCTAssertEqual(CollectorGuards.launchesInWindow(now: t.addingTimeInterval(5)), 0,
                       "a person opening the app did not clear the window")
        // And it is not load-bearing: the window would have cleared itself.
    }

    func testTheStoredWindowIsBounded() {
        /* A loop must not grow a file without limit. */
        let t = Date()
        for i in 0..<500 { CollectorGuards.noteLaunch(now: t.addingTimeInterval(Double(i) * 0.1)) }
        XCTAssertLessThanOrEqual(CollectorGuards.launchesInWindow(now: t.addingTimeInterval(50)),
                                 CollectorGuards.launchBurstCap * 4,
                                 "the window file is unbounded")
    }

    // MARK: - the monitor sentinel

    func testTheSentinelIsSetAroundTheConstructionAndClearedBySuccess() {
        XCTAssertFalse(CollectorGuards.monitorAttemptUnfinished)
        CollectorGuards.beginMonitorAttempt()
        XCTAssertTrue(CollectorGuards.monitorAttemptUnfinished,
                      "a process that died here would not be noticed")
        CollectorGuards.endMonitorAttempt()
        XCTAssertFalse(CollectorGuards.monitorAttemptUnfinished)
        XCTAssertEqual(CollectorGuards.monitorFailures, 0)
    }

    func testAFailedAttemptIsCountedAndClearsItsOwnSentinel() {
        CollectorGuards.beginMonitorAttempt()
        // This is what the next launch does when it finds the sentinel set.
        CollectorGuards.noteMonitorAttemptFailed()
        XCTAssertFalse(CollectorGuards.monitorAttemptUnfinished,
                       "the sentinel survived, so the next FOREGROUND would be refused its one retry")
        XCTAssertEqual(CollectorGuards.monitorFailures, 1)

        CollectorGuards.beginMonitorAttempt()
        CollectorGuards.noteMonitorAttemptFailed()
        XCTAssertEqual(CollectorGuards.monitorFailures, 2, "failures do not accumulate")
    }

    func testOnlyASuccessClearsTheFailureCount() {
        /*
         * The one that keeps the screen honest. `monitorFailures` is what makes
         * the card say "Arrivals and departures may be late" — if a foreground
         * cleared it, a collector running with no place edges would report
         * itself healthy the moment somebody looked at it, which is the
         * comfortable half of the truth and the thing this house treats as a
         * defect in its own right.
         */
        CollectorGuards.beginMonitorAttempt()
        CollectorGuards.noteMonitorAttemptFailed()
        XCTAssertEqual(CollectorGuards.monitorFailures, 1)

        CollectorGuards.noteForeground()
        XCTAssertEqual(CollectorGuards.monitorFailures, 1,
                       "a foreground alone was enough to call the collector healthy again")

        CollectorGuards.endMonitorAttempt()
        XCTAssertEqual(CollectorGuards.monitorFailures, 0,
                       "a construction that returned did not clear the degraded state")
    }

    func testAForegroundClearsTheSentinelSoTheRetryHappensWhereItCanBeSeen() {
        CollectorGuards.beginMonitorAttempt()
        CollectorGuards.noteForeground()
        XCTAssertFalse(CollectorGuards.monitorAttemptUnfinished,
                       "a foreground did not hand back the one retry, so the collector would stay degraded forever")
    }

    // MARK: - the property that makes any of this work

    func testTheGuardsAreReadFromDiskAndNotFromAStatic() {
        /*
         * THE WHOLE POINT, in one assertion. These values are only useful to a
         * process that starts after the one that wrote them has died, so they
         * must be read back from the filesystem on every access. A cached
         * `static var` would pass every test above and be worthless in the
         * only situation it exists for.
         *
         * Deleting the directory out from under them is the only way to tell
         * the two apart from inside one process.
         */
        CollectorGuards.noteLaunch()
        CollectorGuards.beginMonitorAttempt()
        XCTAssertTrue(CollectorGuards.monitorAttemptUnfinished)

        try? FileManager.default.removeItem(at: CollectorGuards.directory)

        XCTAssertFalse(CollectorGuards.monitorAttemptUnfinished,
                       "the sentinel is cached in the process, not read from disk")
        XCTAssertEqual(CollectorGuards.monitorFailures, 0,
                       "the failure count is cached in the process, not read from disk")
        XCTAssertEqual(CollectorGuards.launchesInWindow(), 0,
                       "the launch window is cached in the process, not read from disk")
    }
}
