import XCTest
@testable import Casa

/// The share hand-off contract (ShareCore/ShareLink.swift). Also run on Linux
/// by ios/LinuxTests/share.sh.
final class ShareLinkTests: XCTestCase {
    func testSafariLinkRoundTrip() throws {
        let p = SharePayload(id: "abc123", url: "https://example.com/recipes/pho?x=1&y=two words", text: nil, image: false)
        let link = try XCTUnwrap(ShareLink.deepLink(for: p))
        XCTAssertEqual(link.scheme, "casa")
        XCTAssertEqual(link.host, "share")
        let back = try XCTUnwrap(ShareLink.parse(link))
        XCTAssertEqual(back.id, "abc123")
        XCTAssertEqual(back.url, "https://example.com/recipes/pho?x=1&y=two words")
        XCTAssertNil(back.text)
        XCTAssertFalse(back.image)
    }

    func testWebPathIsAHashRouteWithEncodedValues() {
        let p = SharePayload(id: "abc123", url: "https://ex.com/a?b=c&d=e#f", text: "Grandma's soup & bread", image: false)
        let path = ShareLink.webPath(for: p)
        XCTAssertTrue(path.hasPrefix("/#kitchen/add?url="), path)
        XCTAssertTrue(path.contains("url=https%3A%2F%2Fex.com%2Fa%3Fb%3Dc%26d%3De%23f"), path)
        XCTAssertTrue(path.contains("text=Grandma%27s%20soup%20%26%20bread"), path)
        XCTAssertTrue(path.hasSuffix("&share=abc123"), path)
        XCTAssertFalse(path.contains("image="))
        // The whole thing is a loadable URL on the casa origin.
        XCTAssertNotNil(URL(string: "https://home.devswartz.com" + path))
        // Decoded the way the page will (URLSearchParams ~ URLComponents).
        let q = String(path.split(separator: "?", maxSplits: 1)[1])
        let items = URLComponents(string: "x:?" + q)?.queryItems ?? []
        XCTAssertEqual(items.first { $0.name == "url" }?.value, "https://ex.com/a?b=c&d=e#f")
        XCTAssertEqual(items.first { $0.name == "text" }?.value, "Grandma's soup & bread")
    }

    func testImageCarriesItsIdToThePage() {
        let p = SharePayload(id: "img9", url: nil, text: nil, image: true)
        XCTAssertEqual(ShareLink.webPath(for: p), "/#kitchen/add?image=img9&share=img9")
    }

    func testInstagramCaptionLiftsTheLinkAndKeepsTheText() {
        let caption = "Best ever tacos 🌮 recipe: https://www.instagram.com/p/C0ffee/?igsh=xyz. Try it!"
        let p = SharePayload(url: nil, text: caption, image: false)
        XCTAssertEqual(p.url, "https://www.instagram.com/p/C0ffee/?igsh=xyz")
        XCTAssertEqual(p.text, caption)
    }

    func testTextThatIsOnlyTheLinkIsNotRepeated() {
        let p = SharePayload(url: nil, text: "  https://example.com/r/1  ", image: false)
        XCTAssertEqual(p.url, "https://example.com/r/1")
        XCTAssertNil(p.text)
    }

    func testOnlyWebURLsAreHandedOn() {
        XCTAssertNil(SharePayload(url: "file:///etc/passwd", text: nil, image: false).url)
        XCTAssertNil(SharePayload(url: "javascript:alert(1)", text: nil, image: false).url)
        XCTAssertNil(SharePayload(url: "casa://share?id=x", text: nil, image: false).url)
        XCTAssertTrue(SharePayload(url: "javascript:alert(1)", text: nil, image: false).isEmpty)
    }

    func testPlainTextWithNoLink() throws {
        let p = SharePayload(id: "t1", url: nil, text: "2 eggs\n1 cup flour", image: false)
        XCTAssertNil(p.url)
        let back = try XCTUnwrap(ShareLink.parse(XCTUnwrap(ShareLink.deepLink(for: p))))
        XCTAssertEqual(back.text, "2 eggs\n1 cup flour")
    }

    func testLongTextIsCutOnTheLinkOnly() throws {
        let long = String(repeating: "a", count: 5000)
        let p = SharePayload(id: "t2", url: nil, text: long, image: false)
        XCTAssertEqual(p.text?.count, 5000)
        let back = try XCTUnwrap(ShareLink.parse(XCTUnwrap(ShareLink.deepLink(for: p))))
        XCTAssertEqual(back.text?.count, ShareLink.maxTextOnLink)
    }

    func testALinkCannotPickAFilePath() {
        XCTAssertNil(ShareLink.parse(URL(string: "casa://share?id=..%2F..%2Fx&url=https%3A%2F%2Fa.b")!))
        XCTAssertNil(ShareLink.parse(URL(string: "casa://share?url=https%3A%2F%2Fa.b")!), "no id")
        XCTAssertNil(ShareLink.parse(URL(string: "casa://share?id=abc")!), "nothing shared")
        XCTAssertNil(ShareLink.parse(URL(string: "casa://map?id=abc&url=https%3A%2F%2Fa.b")!), "not a share")
    }

    func testInboxPendingRoundTripAndExpiry() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("share-\(UUID().uuidString)")
        ShareInbox.rootOverride = dir
        defer { ShareInbox.rootOverride = nil; try? FileManager.default.removeItem(at: dir) }
        XCTAssertTrue(ShareInbox.available)
        let p = SharePayload(id: "p1", url: "https://a.b/c", text: "hi", image: false)
        try ShareInbox.savePending(p)
        XCTAssertEqual(ShareInbox.pending()?.id, "p1")
        XCTAssertNil(ShareInbox.pending(now: Date().addingTimeInterval(2 * 3600)), "an hour-old share is dropped")
        XCTAssertNil(ShareInbox.pending(), "and removed")
        try ShareInbox.savePending(p)
        ShareInbox.consume(id: "other")
        XCTAssertNotNil(ShareInbox.pending(), "consuming another id leaves it")
        ShareInbox.consume(id: "p1")
        XCTAssertNil(ShareInbox.pending())
        XCTAssertNil(ShareInbox.imageFile(id: "../x"))
    }
}
