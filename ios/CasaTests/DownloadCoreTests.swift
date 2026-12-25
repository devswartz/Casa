import XCTest
@testable import Casa

/// The download rules and records (ios/Casa/DownloadCore.swift). Runs on Linux too: ios/LinuxTests/downloads.sh.
final class DownloadCoreTests: XCTestCase {
    private let t0 = Date(timeIntervalSince1970: 1_800_000_000)
    private let lots: Int64 = 200_000_000_000

    private func rec(_ id: String, person: String = "devon", item: String? = nil, bytes: Int64 = 1_000_000_000) -> DownloadRecord {
        DownloadRecord.parse(["person": person, "item": item ?? "item-\(id)", "ticket": "t-\(id)", "title": "Film \(id)",
                              "estimated_bytes": bytes, "runtime_sec": 1000], now: t0, id: id)!
    }
    private func index(_ r: [DownloadRecord] = [], person: String? = "devon") -> DownloadIndex {
        var i = DownloadIndex(); i.person = person; i.records = r; return i
    }

    func testParseTakesThePagesRecordAndRefusesAnIncompleteOne() {
        let body: [String: Any] = ["person": "vida", "item": "a1", "ticket": "tk", "title": "Pilot", "series": "Show", "season": 1,
                                   "episode": 2, "runtime_sec": 2520.5, "position_sec": 30, "played": true, "copy": true, "height": 1080,
                                   "estimated_bytes": 1_220_000_000, "subtitle": ["title": "English - SRT", "language": "eng"], "year": NSNull()]
        let r = DownloadRecord.parse(body, now: t0)
        XCTAssertEqual(r?.name, "Show · S1 · E2")
        XCTAssertEqual(r?.subtitle, DownloadSubtitle(title: "English - SRT", language: "eng"))
        XCTAssertEqual(r?.state, .waiting)
        XCTAssertNil(r?.year)
        for k in ["person", "item", "ticket", "title", "estimated_bytes"] {
            var bad = body; bad[k] = nil
            XCTAssertNil(DownloadRecord.parse(bad, now: t0), k)
        }
    }

    func testEachPersonSeesOnlyTheirOwn() {
        var i = index([rec("1"), rec("2", person: "vida")])
        XCTAssertEqual(i.mine.map(\.id), ["1"])
        i.person = "vida"
        XCTAssertEqual(i.mine.map(\.id), ["2"])
        let items = i.pageState(free: 1, cellular: false)["items"] as! [[String: Any]]
        XCTAssertEqual(items.map { $0["id"] as! String }, ["2"])
        XCTAssertNil(items[0]["ticket"])
        i.person = nil
        XCTAssertTrue(i.mine.isEmpty)
        XCTAssertEqual(i.records.count, 2)       // signing out hides, it does not delete
    }

    func testAddRefusesOtherPeopleAndNoPerson() {
        var i = index()
        guard case .refused = i.add([rec("1", person: "vida")], free: lots) else { return XCTFail() }
        i.person = nil
        guard case .refused = i.add([rec("1")], free: lots) else { return XCTFail() }
        XCTAssertTrue(i.records.isEmpty)
    }

    func testSameFilmForBothIsStoredTwiceAndForOneOnce() {
        var i = index([rec("1", item: "f")])
        guard case .refused = i.add([rec("2", item: "f")], free: lots) else { return XCTFail() }
        i.person = "vida"
        XCTAssertEqual(i.add([rec("3", person: "vida", item: "f")], free: lots), .added(["3"]))
        i.update("3") { $0.state = .removed }
        XCTAssertEqual(i.add([rec("4", person: "vida", item: "f")], free: lots), .added(["4"]))
        XCTAssertEqual(i.records.map(\.id), ["1", "4"])
    }

    func testSpaceCountsTheQueueAndKeepsTwoGigabytes() {
        XCTAssertNil(DownloadRules.noRoom(need: 5, free: DownloadRules.keepFree + 5))
        XCTAssertNotNil(DownloadRules.noRoom(need: 6, free: DownloadRules.keepFree + 5))
        var i = index([rec("1", bytes: 4_000_000_000)])
        i.update("1") { $0.state = .downloading; $0.progress = 0.5 }
        guard case .refused(let why) = i.add([rec("2", bytes: 3_000_000_000)], free: 6_900_000_000) else { return XCTFail() }
        XCTAssertTrue(why.contains("5.0 GB") && why.contains("6.9 GB"), why)
        XCTAssertEqual(i.add([rec("2", bytes: 3_000_000_000)], free: 7_000_000_000), .added(["2"]))
    }

    func testOneAtATimeAndAPausedOneHoldsTheQueue() {
        var i = index([rec("1"), rec("2")])
        XCTAssertEqual(i.next(onCellular: false)?.id, "1")
        i.update("1") { $0.state = .downloading }
        XCTAssertNil(i.next(onCellular: false))
        i.update("1") { $0.state = .paused }
        XCTAssertNil(i.next(onCellular: false))
        i.update("1") { $0.state = .failed }
        XCTAssertEqual(i.next(onCellular: false)?.id, "2")
    }

    func testCellularAsksOnlyWhenLargeAllowedAndOnCellular() {
        var s = DownloadSettings()
        XCTAssertTrue(s.cellular)
        XCTAssertTrue(DownloadRules.asksFirst(bytes: 5_000_000_000, onCellular: true, settings: s))
        XCTAssertFalse(DownloadRules.asksFirst(bytes: 5_000_000_000, onCellular: false, settings: s))
        XCTAssertFalse(DownloadRules.asksFirst(bytes: 100_000_000, onCellular: true, settings: s))
        s.cellular = false
        XCTAssertFalse(DownloadRules.asksFirst(bytes: 5_000_000_000, onCellular: true, settings: s))
    }

    func testWatchingQueuesOneEventAndKeepsWatched() {
        var i = index([rec("1")])
        i.watched("1", position: 950, at: t0, event: "a")
        XCTAssertEqual(i.record("1")?.played, true)
        XCTAssertEqual(i.record("1")?.position, 0)
        i.watched("1", position: 100, at: t0.addingTimeInterval(9), event: "b")   // a rewatch, before casa heard of the first
        XCTAssertEqual(i.events.map(\.id), ["b"])
        XCTAssertEqual(i.events[0].played, true)
        XCTAssertEqual(i.record("1")?.position, 100)
        let sent = (i.progressBody()!["events"] as! [[String: Any]])[0]
        XCTAssertEqual(sent["ticket"] as? String, "t-1")
        XCTAssertEqual(sent["occurred_at"] as? String, "2027-01-15T08:00:09Z")
    }

    func testSyncAnswers() {
        var i = index([rec("1"), rec("2"), rec("3")])
        for id in ["1", "2", "3"] { i.watched(id, position: 10, at: t0, event: "e\(id)") }
        i.watched("3", position: 20, at: t0, event: "newer")
        i.synced([["event_id": "e1", "result": "applied"], ["event_id": "e2", "result": "gone"], ["event_id": "e3", "result": "applied"]])
        XCTAssertEqual(i.events.map(\.id), ["newer"])
        XCTAssertNil(i.record("1")?.note)
        XCTAssertTrue(i.record("2")!.note!.contains("No longer in the library"))
        i.records.removeAll()                      // deleted after watching: the position still goes out
        XCTAssertNotNil(i.progressBody())
    }

    func testStoppedAndRemovedAreSaid() {
        var i = index([rec("1"), rec("2"), rec("3")])
        i.update("1") { $0.state = .downloading }
        i.update("2") { $0.state = .downloading }
        i.update("3") { $0.state = .ready; $0.path = "Library/x.movpkg" }
        i.reconcile(running: ["2"])
        XCTAssertEqual(i.records.map(\.state), [.failed, .downloading, .ready])
        i.missing { _ in false }
        XCTAssertEqual(i.record("3")?.state, .removed)
        XCTAssertNotNil(i.record("3")?.reason)
    }

    func testShortFileIsNotComplete() {
        XCTAssertFalse(DownloadRules.complete(seconds: 1800, runtime: 7200))
        XCTAssertTrue(DownloadRules.complete(seconds: 7190, runtime: 7200))
        XCTAssertTrue(DownloadRules.complete(seconds: 5, runtime: 0))
    }

    func testSubtitleByNameThenLanguage() {
        let names = ["English - SRT", "English (SDH)"], langs: [String?] = ["en", "en"]
        XCTAssertEqual(DownloadRules.subtitleIndex(.init(title: "English (SDH)", language: "eng"), names: names, languages: langs), 1)
        XCTAssertEqual(DownloadRules.subtitleIndex(.init(title: "?", language: "eng"), names: names, languages: langs), 0)
        XCTAssertNil(DownloadRules.subtitleIndex(.init(title: "?", language: "spa"), names: names, languages: langs))
    }

    func testStoreKeepsAnUnreadableFileAndSaysSo() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let store = DownloadStore(folder: dir)
        XCTAssertNil(try store.load().problem)
        var i = index([rec("1")]); i.settings.cellular = false
        try store.save(i)
        XCTAssertEqual(try store.load().0, i)
        try Data("{".utf8).write(to: store.file)
        XCTAssertNotNil(try store.load().problem)
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: dir.path).filter { $0.contains("unreadable") }.count, 1)
        try FileManager.default.removeItem(at: dir)
    }

    func testOnCellularOneThatWaitsForWifiLetsAnotherGoFirst() {
        var a = rec("1"); a.wifiOnly = true
        var i = index([a, rec("2")])
        XCTAssertEqual(i.next(onCellular: true)?.id, "2")
        XCTAssertEqual(i.next(onCellular: false)?.id, "1")
        i.settings.cellular = false
        XCTAssertEqual(i.next(onCellular: true)?.id, "1", "nothing may go: the first is the one that says why")
    }

    func testPathIsKeptRelativeToHome() {
        let home = "/var/mobile/Containers/Data/Application/A1"
        for p in ["Library/x.movpkg", home + "/Library/x.movpkg", "/private" + home + "/Library/x.movpkg"] {
            XCTAssertEqual(DownloadRules.relative(p, home: home), "Library/x.movpkg")
            XCTAssertEqual(DownloadRules.relative(p, home: "/private" + home + "/"), "Library/x.movpkg")
        }
        XCTAssertEqual(DownloadRules.relative(home + "2/x", home: home), home + "2/x")
    }

    /// Before the first unlock after a restart the file is there and cannot be read.
    func testStoreLeavesAFileItCannotReadNow() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: dir) }
        let store = DownloadStore(folder: dir)
        try FileManager.default.createDirectory(at: store.file, withIntermediateDirectories: true)   // reading a folder fails
        XCTAssertThrowsError(try store.load())
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: dir.path), ["downloads.json"])
    }
}
