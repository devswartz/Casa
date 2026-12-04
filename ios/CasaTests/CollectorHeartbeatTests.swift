import UIKit
import XCTest
@testable import Casa

/*
 * HEALTH WITH EVERY CONTACT, AND THE CHECK-IN'S WIRE SHAPE (2026-12-04).
 *
 * The server tells "resting normally" from "actually disconnected" by reading
 * these keys and by matching a check-in's `ref` to the probe it sent. Both are
 * contracts the server half was written to exactly, so the shapes are pinned
 * here: an unknown value must be OMITTED (the envelope goes through
 * UserDefaults, which refuses NSNull), and a check-in has no `points`.
 *
 * WHAT THESE DO NOT COVER: delivery. Whether iOS delivers the silent push or
 * runs the BGAppRefreshTask is iOS's decision and needs a real phone; see
 * ios/COLLECTOR.md §10 and ios/HEARTBEAT-AUDIT.md.
 */
final class CollectorHeartbeatTests: XCTestCase {

    private let anchor = CollectorAnchor(lat: 30.25, lon: -97.75, radius: 150, ts: 1_796_200_000)

    private func health(battery: Float = 0.42, anchor: CollectorAnchor? = nil,
                        refresh: UIBackgroundRefreshStatus = .available) -> [String: Any] {
        CollectorHeartbeat.health(lowPower: false, backgroundRefresh: refresh, batteryLevel: battery,
                                  batteryState: .unplugged, anchor: anchor, geofences: true)
    }

    // MARK: - the health keys

    func testBatteryLevelIsOmittedWhenUnknown() {
        XCTAssertNil(health(battery: -1)["battery_level"], "an unknown battery went out as a number")
        // Positive control through the same call.
        XCTAssertEqual(health(battery: 0.42)["battery_level"] as? Int, 42)
        XCTAssertEqual(health(battery: 1.0)["battery_level"] as? Int, 100)
        XCTAssertEqual(health(battery: 0)["battery_level"] as? Int, 0)
    }

    func testBackgroundRefreshLabels() {
        XCTAssertEqual(CollectorHeartbeat.backgroundRefreshLabel(.available), "available")
        XCTAssertEqual(CollectorHeartbeat.backgroundRefreshLabel(.denied), "denied")
        XCTAssertEqual(CollectorHeartbeat.backgroundRefreshLabel(.restricted), "restricted")
        XCTAssertEqual(health(refresh: .denied)["background_refresh"] as? String, "denied")
    }

    func testDepartureCoordinatesAreOmittedWhenUnarmed() {
        let unarmed = health(anchor: nil)
        XCTAssertNil(unarmed["departure_lat"])
        XCTAssertNil(unarmed["departure_lon"])
        XCTAssertNil(unarmed["departure_armed_ts"])
        let armed = health(anchor: anchor)
        XCTAssertEqual(armed["departure_lat"] as? Double, 30.25)
        XCTAssertEqual(armed["departure_lon"] as? Double, -97.75)
        XCTAssertEqual(armed["departure_armed_ts"] as? Int, 1_796_200_000)
    }

    func testHealthCarriesTheAlwaysPresentKeysAndIsPlistSafe() {
        let h = health(battery: -1, anchor: nil)
        XCTAssertEqual(h["low_power"] as? Bool, false)
        XCTAssertEqual(h["geofences"] as? Bool, true)
        XCTAssertEqual(h["battery_state"] as? String, "unplugged")
        // It is merged into the envelope, which is stored in UserDefaults: a
        // non-plist value would make that write fail silently and go stale.
        XCTAssertTrue(PropertyListSerialization.propertyList(health(anchor: anchor), isValidFor: .binary))
    }

    func testTheCompletedEnvelopeSaysThisBuildAnswersCheckins() {
        let out = CollectorUploader.completedDeviceEnvelope([:], queued: 0)
        XCTAssertEqual(out["heartbeat"] as? Int, 1)
        XCTAssertNotNil(out["app_version"] as? String)
        XCTAssertEqual(CollectorHeartbeat.appVersion(["CFBundleShortVersionString": "1.0.2",
                                                      "CFBundleVersion": "80"]), "1.0.2 (80)")
    }

    // MARK: - the check-in

    func testCheckinEventShapeWithRef() {
        let e = CollectorHeartbeat.checkinEvent(id: "u1", ts: 1_796_200_100, reason: "push", ref: "p-7")
        XCTAssertEqual(e["id"] as? String, "u1")
        XCTAssertEqual(e["ts"] as? Int, 1_796_200_100)
        XCTAssertEqual(e["kind"] as? String, "checkin")
        XCTAssertEqual(e["reason"] as? String, "push")
        XCTAssertEqual(e["ref"] as? String, "p-7")
        XCTAssertEqual(Set(e.keys), ["id", "ts", "kind", "reason", "ref"])
    }

    func testCheckinEventShapeWithoutRef() {
        let e = CollectorHeartbeat.checkinEvent(id: "u2", ts: 1, reason: "bg_refresh", ref: nil)
        XCTAssertNil(e["ref"], "a missing ref went out instead of being omitted")
        XCTAssertEqual(Set(e.keys), ["id", "ts", "kind", "reason"])
        XCTAssertNil(CollectorHeartbeat.checkinEvent(id: "u3", ts: 1, reason: "push", ref: "")["ref"])
    }

    func testCheckinBodyHasNoPointsAndIsValidJson() {
        let body = CollectorHeartbeat.checkinBody(
            event: CollectorHeartbeat.checkinEvent(id: "u", ts: 1, reason: "push", ref: nil),
            device: CollectorUploader.completedDeviceEnvelope(["departure": false], queued: 0))
        XCTAssertNil(body["points"], "a check-in carried a points key")
        XCTAssertEqual((body["events"] as? [[String: Any]])?.count, 1)
        XCTAssertTrue(JSONSerialization.isValidJSONObject(body))
    }

    func testProbeParsing() {
        XCTAssertEqual(CollectorHeartbeat.probe(["aps": ["content-available": 1],
                                                 "casa": ["kind": "checkin", "ref": "r1"]]),
                       CollectorHeartbeat.Probe(ref: "r1"))
        XCTAssertEqual(CollectorHeartbeat.probe(["casa": ["kind": "checkin"]]),
                       CollectorHeartbeat.Probe(ref: nil))
        XCTAssertNil(CollectorHeartbeat.probe(["aps": ["content-available": 1]]),
                     "an ordinary widget push was read as a probe")
        XCTAssertNil(CollectorHeartbeat.probe(["casa": ["kind": "live"]]))
    }

    func testOutcomeMapping() {
        XCTAssertEqual(CollectorHeartbeat.outcome(forStatus: 200), .sent)
        XCTAssertEqual(CollectorHeartbeat.outcome(forStatus: 204), .sent)
        XCTAssertEqual(CollectorHeartbeat.outcome(forStatus: 401), .failed)
        XCTAssertEqual(CollectorHeartbeat.outcome(forStatus: nil), .failed)
        XCTAssertEqual(CollectorHeartbeat.Outcome.sent.fetchResult, .newData)
        XCTAssertEqual(CollectorHeartbeat.Outcome.failed.fetchResult, .failed)
        XCTAssertEqual(CollectorHeartbeat.Outcome.nothing.fetchResult, .noData)
    }

    /// Registering a BGTask identifier missing from the plist is an uncaught
    /// exception at launch, so the two are pinned together, read from the
    /// built app like the other plist checks.
    func testTheRefreshIdentifierAndFetchModeShipped() {
        let ids = Bundle.main.object(forInfoDictionaryKey: "BGTaskSchedulerPermittedIdentifiers") as? [String] ?? []
        XCTAssertTrue(ids.contains(CollectorHeartbeat.refreshTaskIdentifier), "permitted identifiers: \(ids)")
        let modes = Bundle.main.object(forInfoDictionaryKey: "UIBackgroundModes") as? [String] ?? []
        XCTAssertTrue(modes.contains("fetch"), "UIBackgroundModes lacks fetch: \(modes)")
        // Positive control through the same read.
        XCTAssertTrue(modes.contains("remote-notification"), "this read is not looking at the app's Info.plist")
    }
}
