import XCTest

/*
 * THE TWO SHAPES OF THE BUG THAT COST DEVON A MORNING.
 *
 * On 2026-11-29 build 28 crash-looped on a real iPhone. The decisive facts
 * from the crash report: the process was launched by `launchd` with
 * `procRole: "Non UI"` and died 135 ms later, inside `CLMonitor.init`. A
 * background relaunch — so nobody saw a crash, nothing reached the server, and
 * the only escape was restarting the phone.
 *
 * No test here can reproduce that. Two things it CAN do:
 *
 *   1. `testNormalRelaunchesDoNotTripTheGuard` — launch, wait for the monitor
 *      to actually exist, terminate, relaunch, five times over, insisting the
 *      app comes up every time. This is the happy path, and it is also the
 *      assertion that the new guard does not fire during ordinary use.
 *   2. `testALeftoverSentinelIsSurvivedAndRecoveredFrom` — the one that
 *      matters. A sentinel is injected, which is exactly the state a process
 *      that died mid-construction leaves behind. The app must SURVIVE that
 *      launch rather than repeating the death, and must then recover.
 *
 * Without (2), everything here would prove only that the happy path is happy.
 * The guard exists for the unhappy one.
 *
 * NO SLEEPS. Both wait on `casa.collector.monitor_live`, an invisible probe
 * carrying the app's own answer, with a timeout — so a hang fails loudly
 * instead of flaking. A fixed sleep would do the opposite: flake on a slow
 * runner and pass on a hang.
 *
 * WHAT NEITHER PROVES — repeated here and not only in COLLECTOR.md, because
 * this is the file somebody will read when they want to believe the collector
 * is tested:
 *
 *   · CORRECTED 2026-11-29: the simulator DOES reproduce it. Run 34 caught
 *     CLMonitor.init asserting, frame-for-frame with Devon's device, on a
 *     first construction in a fresh container. A green run is still not proof
 *     the bug is fixed, but a red one is direct evidence about the bug.
 *     See ios/COLLECTOR.md, "The simulator reproduces it".
 *   · `terminate()` is a clean exit, not an abort, and (2) writes the
 *     leftover state directly rather than crashing to produce it. The
 *     PRECONDITION is real; the way it arises is not.
 *   · Every launch here is a FOREGROUND launch — the one kind iOS never
 *     performs by itself, and the opposite of the launch that crashed.
 *   · There is no casa server, so no credential is real and no point is ever
 *     uploaded.
 */
final class CollectorLaunchLoopTests: XCTestCase {
    /// Must match the count CI asserts in the harness launch log (1 + this).
    static let relaunches = 5

    /// Generous: a cold launch on a loaded runner is slow, and the point of a
    /// timeout is to catch a hang, not to race one.
    static let settle: TimeInterval = 30

    override func setUp() {
        super.setUp()
        continueAfterFailure = false
    }

    // MARK: - helpers

    private func probe(_ app: XCUIApplication, _ name: String) -> XCUIElement {
        app.staticTexts["casa.collector.\(name)"]
    }

    /// Waits for the app's own answer to become `expected`, and fails saying
    /// what it actually said. Polls the element's label rather than its
    /// existence, because "pending" is a real state and not an absence.
    @discardableResult
    private func waitFor(
        _ app: XCUIApplication, _ name: String, _ expected: String,
        _ why: String, file: StaticString = #filePath, line: UInt = #line
    ) -> Bool {
        let element = probe(app, name)
        /*
         * XCTNSPredicateExpectation, NOT a hand-rolled poll loop.
         *
         * The first version of this looped on
         * `element.waitForExistence(timeout: 0.5)` to pace itself — and that
         * call returns IMMEDIATELY when the element already exists, so the
         * loop span the CPU for thirty seconds issuing synchronous
         * accessibility queries into the app process. Every query crosses into
         * the app and runs on its main thread, which is also the thread that
         * has to deliver the activation notification and finish constructing
         * the monitor. The test starved the thing it was waiting for, and then
         * reported it as never having happened.
         *
         * This waits on the framework's own schedule instead.
         */
        let done = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "label == %@", expected), object: element)
        if XCTWaiter().wait(for: [done], timeout: Self.settle) == .completed { return true }
        let last = element.exists ? element.label : "<never appeared>"
        XCTFail("\(why) — \(name) was \"\(last)\", expected \"\(expected)\"",
                file: file, line: line)
        return false
    }

    // MARK: - 1. normal use does not trip the guard

    func testNormalRelaunchesDoNotTripTheGuard() {
        let app = XCUIApplication()

        /*
         * `-casa-reset-collector` ONLY on the first launch. The guards are the
         * thing under test: resetting them every time would hand each launch a
         * clean slate and the breaker could never fire, so this would pass on
         * an app with no breaker in it at all.
         */
        app.launchArguments = ["-casa-ui-test", "-casa-reset-collector"]
        app.launch()
        XCTAssertEqual(app.state, .runningForeground, "the app did not come up at all")
        waitFor(app, "monitor_live", "true", "the first launch never built a monitor")
        waitFor(app, "geofences", "true", "a first clean launch reported itself degraded")

        for i in 1...Self.relaunches {
            /*
             * Terminate only AFTER construction has returned. Terminating
             * inside the construction window leaves the sentinel set, which
             * makes the next launch degrade — correctly, since a clean exit
             * there is indistinguishable from an abort there. That is case 2's
             * subject, not this one's, and racing it here would make this test
             * assert that the app survives for milliseconds, which is not a
             * property anybody wants.
             */
            app.terminate()
            app.launchArguments = ["-casa-ui-test"]
            app.launch()
            XCTAssertEqual(app.state, .runningForeground,
                           "relaunch \(i) of \(Self.relaunches) did not come up — something on the launch path died")
            waitFor(app, "monitor_live", "true", "relaunch \(i) never built a monitor")
            waitFor(app, "geofences", "true", "relaunch \(i) reported itself degraded without anything having failed")
        }
    }

    // MARK: - 2. the guard fires, and firing is survivable

    func testALeftoverSentinelIsSurvivedAndRecoveredFrom() {
        let app = XCUIApplication()

        /*
         * THE LAUNCH THAT USED TO BE FATAL.
         *
         * The sentinel says a previous process began constructing the monitor
         * and did not live to see it finish. Before the guard, this launch
         * constructed it again — and on Devon's phone that aborted, iOS
         * relaunched for the event it never handled, and round it went.
         *
         * Now it must come up, skip the monitor, and keep going.
         */
        app.launchArguments = [
            "-casa-ui-test", "-casa-reset-collector", "-casa-leave-monitor-sentinel",
        ]
        app.launch()
        XCTAssertEqual(app.state, .runningForeground,
                       "a launch with a leftover sentinel did not survive — this is the crash loop")

        /*
         * …and then recovers, because a foreground hands back exactly one
         * clean retry. That retry is why `geofences: false` is not observable
         * from here: it is published inside `start()`, before any view exists,
         * and `applicationDidBecomeActive` clears the stand-down immediately
         * after. The degraded moment is real, correct, and over. CI reads it
         * out of the status file the app appends to, and asserts that the
         * guard did fire — see "Assert the guard fired and recovered" in
         * .github/workflows/ios.yml.
         *
         * What IS observable from here is the outcome: a monitor exists again.
         */
        waitFor(app, "monitor_live", "true",
                "the foreground did not buy the one clean retry the guard promises")
        waitFor(app, "geofences", "true",
                "the collector stayed degraded after a successful retry")

        // Still alive a moment later, rather than having come up and fallen
        // over. 135 ms was the real crash's whole lifetime.
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 5),
                      "the app was not running a moment after recovering")
    }
}
