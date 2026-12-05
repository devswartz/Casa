import XCTest
@testable import Casa

/*
 * The phone's OBD gate against the SAME table the server's gate is tested
 * with (test/fixtures/obd-gate-vectors.json; this bundle carries a copy that
 * tools/obd-sim/swift-gate-check.sh keeps identical). The same checks also
 * run on Linux in that script, because CI is the only place these XCTests run.
 */
final class ObdGateTests: XCTestCase {
    private func vectors() throws -> [String: Any] {
        let url = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "obd-gate-vectors", withExtension: "json"),
                                "obd-gate-vectors.json is missing from the CasaTests bundle")
        return try XCTUnwrap(try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
    }

    func testEveryCaseOnAFreshGate() throws {
        let cases = try XCTUnwrap(try vectors()["cases"] as? [[String: Any]])
        XCTAssertGreaterThan(cases.count, 100, "the table lost its cases")
        for c in cases {
            var g = ObdGate()
            let line = try XCTUnwrap(c["line"] as? String)
            let v = g.check(line, writeActive: try XCTUnwrap(c["write"] as? Bool))
            XCTAssertEqual(v.ok ? "allow" : "deny", c["expect"] as? String, "\(line.debugDescription): \(v.reason)")
            XCTAssertEqual(v.cls.rawValue, c["cls"] as? String, line.debugDescription)
        }
    }

    func testSequencesCarryFramingState() throws {
        for s in try XCTUnwrap(try vectors()["sequences"] as? [[String: Any]]) {
            var g = ObdGate()
            for st in try XCTUnwrap(s["steps"] as? [[String: Any]]) {
                let line = try XCTUnwrap(st["line"] as? String)
                let v = g.check(line, writeActive: try XCTUnwrap(st["write"] as? Bool))
                XCTAssertEqual(v.ok ? "allow" : "deny", st["expect"] as? String, "\(s["name"] ?? "?"): \(line)")
            }
        }
    }

    func testSplitLines() throws {
        for s in try XCTUnwrap(try vectors()["split"] as? [[String: Any]]) {
            XCTAssertEqual(ObdRules.splitLines(try XCTUnwrap(s["text"] as? String)), s["lines"] as? [String])
        }
    }

    func testAllowedLineIsTheNormalisedOne() {
        var g = ObdGate()
        XCTAssertEqual(g.check(" 01 0c ", writeActive: false).line, "010C")
    }

    func testWriteModeExpiresWithoutATimer() {
        var w = ObdWriteMode()
        let t0 = Date(timeIntervalSince1970: 1_000_000)
        XCTAssertFalse(w.active(now: t0))
        w.turnOn(now: t0)
        XCTAssertTrue(w.active(now: t0.addingTimeInterval(599)))
        XCTAssertFalse(w.active(now: t0.addingTimeInterval(600)))
        XCTAssertTrue(w.expireIfDue(now: t0.addingTimeInterval(600)))
        XCTAssertFalse(w.isOn)
        w.turnOn(now: t0, duration: 99_999)
        XCTAssertEqual(w.remaining(now: t0), ObdWriteMode.maxDuration)
        w.turnOff()
        XCTAssertFalse(w.active(now: t0))
    }

    func testFramerStreamsAndEndsAtPrompt() {
        var f = ObdPromptFramer()
        XCTAssertEqual(f.feed(Data("41 00 BE".utf8)), .init(text: "41 00 BE", ended: false))
        XCTAssertEqual(f.feed(Data(" 1F\r\r>".utf8)), .init(text: " 1F\r\r>", ended: true))
        XCTAssertEqual(f.feed(Data("OK\r\r>junk".utf8)).text, "OK\r\r>")
        XCTAssertEqual(f.droppedAfterPrompt, 4)
    }

    /// CBCentralManager without this key is a crash, not a refusal. Read from the built app.
    func testTheBluetoothPurposeStringShipped() {
        let s = Bundle.main.object(forInfoDictionaryKey: "NSBluetoothAlwaysUsageDescription") as? String
        XCTAssertGreaterThan(s?.count ?? 0, 20, "NSBluetoothAlwaysUsageDescription is missing from the built app")
        let modes = Bundle.main.object(forInfoDictionaryKey: "UIBackgroundModes") as? [String] ?? []
        XCTAssertTrue(modes.contains("bluetooth-central"), "UIBackgroundModes lacks bluetooth-central: \(modes)")
        XCTAssertTrue(modes.contains("remote-notification"), "positive control: this read is not looking at the app's Info.plist")
    }

    func testMonitorCommandsHaveNoTimeout() {
        XCTAssertTrue(ObdRules.isMonitor("ATMA"))
        XCTAssertTrue(ObdRules.isMonitor("STMA"))
        XCTAssertTrue(ObdRules.isMonitor("AT MR 10"))
        XCTAssertFalse(ObdRules.isMonitor("0100"))
    }
}
