import Foundation

/*
 * The two things that stop a collector bug from bricking a phone.
 *
 * On 2026-11-29 build 28 crash-looped on a real iPhone. The shape is worth
 * writing down because it is the shape, not the bug, that did the damage:
 *
 *   11:55:44  the credential is minted; the prompt is answered "Allow Once"
 *   11:55:56  the last tap; iOS Settings is then used to pick Always
 *   ~11:56:4x the first process reaches `.authorizedAlways` and constructs
 *             CLMonitor("casa.places") — the first time that line has ever
 *             been reachable, because rearm() refuses anything but Always
 *   11:56:42.8697  a NEW process is launched by launchd, procRole "Non UI"
 *   11:56:43.0044  it aborts inside CLMonitor.init, 135 ms old
 *   …then iOS relaunches it for the location event it never handled, and it
 *    aborts again, identically, until the phone is restarted.
 *
 * Nobody ever saw a crash. There is no UI in a "Non UI" launch and nothing
 * reaches the server from that path, so from the outside the app was simply
 * dead and the phone was hot. The owner escaped by rebooting.
 *
 * TWO LESSONS, ONE FILE:
 *
 *  1. CLMonitor.init cannot be made survivable. It fails by raising an
 *     NSException through NSAssertionHandler, and Swift cannot catch an
 *     NSException — `do/catch` does not see it. The usual escape is an
 *     Objective-C @try/@catch shim, which does not work here either, because
 *     `CLMonitor(_:)` is an `async` initialiser and an ObjC block cannot
 *     await one and return the result. So the construction stays fatal. What
 *     CAN be made impossible is the SECOND attempt — and one crash is
 *     survivable where a loop is not.
 *  2. A crash on a background-relaunch path is invisible BY CONSTRUCTION, so
 *     "fail loudly" does not hold there by default. Any launch-path crash
 *     produces the same loop, including ones not yet found. So the launch
 *     counter below guards the class, not this instance.
 *
 * WHY FILES AND NOT UserDefaults. Both of these have to be readable by a
 * process that starts after one died 135 ms into its own launch. UserDefaults
 * coalesces writes and gives no guarantee that a value set inside that window
 * ever reached the disk, so a counter kept there can read back as zero on the
 * very relaunch it exists to catch. `Data.write(to:options:.atomic)` is a
 * synchronous write plus a rename: once it has returned, the next process
 * sees it. That is the whole reason this is not three more CollectorDefaults
 * keys next to the others.
 *
 * WHAT NEITHER OF THESE CLAIMS. They do not prove the crash was CLMonitor
 * name reuse — the crash report carries the stack but no assertion message,
 * and that discriminator is simply not available. They are deliberately
 * written so that they are correct whatever the reason was: both treat "the
 * last process died while constructing the monitor" and "the last few
 * processes died on the launch path" as facts about OUR code's behaviour,
 * observed, rather than as a theory about CoreLocation's.
 */
enum CollectorGuards {
    /*
     * A LOOP IS A RATE, NOT A COUNT — so this is a sliding window and it
     * needs no reset mechanism at all.
     *
     * That is the whole reason for the shape. A counter needs something to
     * clear it, and this change has been wrong TWICE about which lifecycle
     * callback fires: `applicationDidBecomeActive` never fires in a
     * scene-based app, and `didBecomeActiveNotification` did not reach the
     * collector's observer in an XCUIApplication launch. A guard whose
     * off-switch depends on that is the wrong shape. **Time passing is the one
     * thing that can be relied on to fire.**
     *
     * It also fixes the hole a counter leaves. A counter reset by survival
     * misses a loop whose crashes happen later than the survival threshold; a
     * window catches a slow loop and a fast one alike, because both are rates.
     *
     * And a false positive SELF-HEALS. Twenty launches in five minutes stands
     * the collector down for the rest of that window and no longer — it cannot
     * brick a healthy phone, which is what made a second guard unacceptable
     * when it needed a second reliable reset.
     *
     * Twenty, not five: significant-location-change cannot plausibly deliver
     * twenty launches in five minutes (one every fifteen seconds), while a
     * process dying in 135 ms produces far more than that even with iOS's
     * relaunch backoff. The margin is deliberately on the side of never
     * standing down a working collector.
     */
    static let launchBurstCap = 20
    static let windowSeconds: Double = 300

    /// Where the guard files live.
    ///
    /// Not private: CasaTests deletes it to prove these are read from the
    /// filesystem on every access rather than cached in a static, which is
    /// the one property that makes them survive the process that wrote them.
    /// CI also reads it out of the simulator's app container after the UI
    /// test, to assert the expected COUNT of launches actually happened —
    /// a UI test that launched an app where none of this ran would otherwise
    /// pass while proving nothing.
    static var directory: URL {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        return base.appendingPathComponent("casa", isDirectory: true)
    }

    private static var dir: URL { directory }

    private static func url(_ name: String) -> URL {
        dir.appendingPathComponent(name)
    }

    private static func write(_ name: String, _ body: Data) {
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try? body.write(to: url(name), options: .atomic)
    }

    private static func remove(_ name: String) {
        try? FileManager.default.removeItem(at: url(name))
    }

    /// Append a line, creating the file if it is not there yet. Used only by
    /// the two debug-only records below.
    static func appendLine(_ name: String, _ text: String) {
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let data = Data((text + "\n").utf8)
        if let h = try? FileHandle(forWritingTo: url(name)) {
            h.seekToEndOfFile()
            try? h.write(contentsOf: data)
            try? h.close()
        } else {
            try? data.write(to: url(name), options: .atomic)
        }
    }

    // MARK: - the monitor attempt

    private static let attemptFile = "monitor.attempt"
    private static let failuresFile = "monitor.failures"

    /// True when a process began constructing the monitor and did not live to
    /// see it finish. It is NOT a claim that construction is what killed it —
    /// a jetsam inside that window reads the same, which is why the only cost
    /// of a false positive is place edges until the app is next opened.
    static var monitorAttemptUnfinished: Bool {
        FileManager.default.fileExists(atPath: url(attemptFile).path)
    }

    /// How many times an attempt has been found unfinished. Reported to the
    /// screen, and only ever cleared by a construction that actually returned
    /// — so "the collector is running without place edges" cannot quietly
    /// become "the collector is fine".
    static var monitorFailures: Int {
        Int(String(data: (try? Data(contentsOf: url(failuresFile))) ?? Data(), encoding: .utf8) ?? "") ?? 0
    }

    /// Called immediately before constructing the monitor.
    static func beginMonitorAttempt() {
        write(attemptFile, Data([1]))
    }

    /// Called the moment construction returns. Clears the sentinel AND the
    /// failure count: a monitor that was built is a monitor that works.
    static func endMonitorAttempt() {
        remove(attemptFile)
        remove(failuresFile)
    }

    /// Called when a launch finds the previous attempt unfinished. Clears the
    /// sentinel so that the next FOREGROUND gets a clean try, and records that
    /// it happened so the screen can say so.
    static func noteMonitorAttemptFailed() {
        remove(attemptFile)
        write(failuresFile, Data(String(monitorFailures + 1).utf8))
    }

    // MARK: - the launch counter

    private static let launchFile = "launches"

    /// Record this launch and return how many have happened inside the window.
    /// Stamps older than the window are pruned on the way past, which is the
    /// only "reset" this guard has.
    @discardableResult
    static func noteLaunch(now: Date = Date()) -> Int {
        let t = now.timeIntervalSince1970
        let cutoff = t - windowSeconds
        var stamps = stored().filter { $0 > cutoff }
        stamps.append(t)
        /* Bounded, so a pathological loop cannot grow a file without limit.
           Keeping the newest is correct: the oldest are the ones about to age
           out anyway. */
        if stamps.count > launchBurstCap * 4 {
            stamps = Array(stamps.suffix(launchBurstCap * 4))
        }
        write(launchFile, Data(stamps.map { String($0) }.joined(separator: "\n").utf8))
        return stamps.count
    }

    /// How many launches are currently inside the window, without recording
    /// one. Used by tests and by nothing else.
    static func launchesInWindow(now: Date = Date()) -> Int {
        stored().filter { $0 > now.timeIntervalSince1970 - windowSeconds }.count
    }

    private static func stored() -> [Double] {
        let text = String(data: (try? Data(contentsOf: url(launchFile))) ?? Data(), encoding: .utf8) ?? ""
        return text.split(separator: "\n").compactMap { Double($0) }
    }

    /*
     * THE SURVIVAL TIMER THAT USED TO LIVE HERE IS GONE, AND DELIBERATELY SO.
     *
     * It cleared the launch counter once a process had lived three seconds.
     * Against a sliding window that is not belt-and-braces, it is a HOLE: a
     * loop whose crashes land after three seconds would clear the window on
     * every pass and never trip the guard — exactly the slow loop the window
     * exists to catch. Two mechanisms that each weaken the other are worse
     * than one that stands alone.
     *
     * What carries the guarantee now is time passing. Nothing has to fire.
     */

    /// A person has the app in front of them.    /// A person has the app in front of them.
    ///
    /// This is the only thing that resets the counter, and that is the point:
    /// iOS never relaunches an app into the foreground by itself, so a
    /// foreground is proof that the loop is broken and that whatever happens
    /// next will be SEEN. It also clears the monitor sentinel, which moves one
    /// retry of the fatal line out of the invisible background path and onto
    /// the visible one.
    static func noteForeground() {
        remove(launchFile)
        remove(attemptFile)
    }
}

#if DEBUG
extension CollectorGuards {
    /*
     * THE UI TEST'S WINDOW INTO A STATE THE SCREEN CANNOT SHOW.
     *
     * `geofences: false` is published from inside `start()`, before any view
     * exists, and `applicationDidBecomeActive` then clears the stand-down and
     * buys one immediate retry — so in a FOREGROUND launch the degraded state
     * is real, correct, and over before anything could render it. A simulator
     * cannot produce a background launch, so without this file the one test
     * that proves the guard fires would have nothing to assert against.
     *
     * Gated on the launch argument as well as on `#if DEBUG`: a debug build
     * run by hand writes nothing. CI asserts this identifier is ABSENT from
     * the release binary.
     */
    static let uiTestStatusFile = "uitest.status.jsonl"

    static func recordStatusForUITest(_ status: [String: Any]) {
        guard ProcessInfo.processInfo.arguments.contains("-casa-ui-test") else { return }
        guard JSONSerialization.isValidJSONObject(status),
              let data = try? JSONSerialization.data(withJSONObject: status),
              let line = String(data: data, encoding: .utf8)
        else { return }
        appendLine(uiTestStatusFile, line)
    }
}
#endif
