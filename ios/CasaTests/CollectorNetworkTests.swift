import CoreLocation
import XCTest
@testable import Casa

/*
 * WIFI, AND THE ONE TRAP THAT MAKES IT DANGEROUS.
 *
 * Devon asked on 2026-11-30 whether the app knows when it is on wifi, to save
 * battery, and then: "I think wifi may be useful - let's add it." The same day,
 * the collector's cadence was fixed because his commute drew a point every
 * five minutes.
 *
 * THOSE TWO FACTS ARE IN TENSION AND THAT IS WHAT THIS FILE IS FOR. Cars have
 * wifi hotspots. So do buses, trains and passengers' phones. If "on wifi" were
 * ever allowed to mean "stationary", the five-minute commute would come
 * straight back — and the next report of it would look identical to the one
 * that was just fixed, while the cause had moved somewhere nobody would look.
 * `testCarWifiCannotSuppressADrive` and its two siblings are the point of the
 * exercise; everything else here is support for them.
 *
 * WHAT THESE DO NOT COVER, said plainly rather than implied by a green tick.
 * There is no Swift toolchain on the box where they were written, so they have
 * never been executed anywhere but CI. And nothing here touches
 * `NWPathMonitor` or `NEHotspotNetwork`: an `NWPath` cannot be constructed by
 * hand and `fetchCurrent` needs a real phone with the entitlement, a real
 * network, and location authorization. That is precisely why every DECISION
 * takes a `Bool` or a `CollectorNetworkState` and never an `NWPath` — the
 * observation is impure and untestable here, the decision is neither.
 */
final class CollectorNetworkTests: XCTestCase {

    private let cadence = CollectorCadence.standard

    // MARK: - THE TRAP

    func testCarWifiCannotSuppressADrive() {
        /*
         * THE WHOLE RISK OF THE WIFI CHANGE, IN ONE TEST.
         *
         * State: on a wifi network, doing 25 m/s. That is a phone on a car's
         * CarPlay hotspot on the motorway, and it must behave exactly as it did
         * before wifi existed in this app.
         */
        let onWifi = CollectorNetworkState(kind: .wifi)
        XCTAssertTrue(onWifi.onWifi, "the fixture is wrong and this test is proving nothing")

        // 1. The burst is still armed — outside a place and inside one.
        XCTAssertTrue(cadence.shouldStartBurst(speed: 25, insideAKnownPlace: false,
                                               onWifi: onWifi.onWifi),
                      "being on a car's hotspot stopped a motorway drive from opening a burst")
        XCTAssertTrue(cadence.shouldStartBurst(speed: 25, insideAKnownPlace: true,
                                               onWifi: onWifi.onWifi),
                      "a drive leaving a saved place was suppressed by the car's own wifi")

        // 2. Wifi changes NOTHING about the answer at any travelling speed.
        for speed in [1.5, 2.0, 8.0, 15.0, 25.0, 33.0] as [CLLocationSpeed] {
            XCTAssertEqual(cadence.shouldStartBurst(speed: speed, insideAKnownPlace: false, onWifi: true),
                           cadence.shouldStartBurst(speed: speed, insideAKnownPlace: false, onWifi: false),
                           "at \(speed) m/s wifi changed the burst decision")
            XCTAssertTrue(cadence.shouldStartBurst(speed: speed, insideAKnownPlace: false, onWifi: true))
        }

        // 3. The DENSE BRANCH still applies. `keep` takes no network input at
        //    all — by construction, which is the strongest form this can take —
        //    so the cadence of a drive on a car's hotspot is the cadence of a
        //    drive, measured here rather than asserted.
        XCTAssertTrue(cadence.keep(elapsed: 10, moved: 250, speed: 25),
                      "the ten-second driving cadence stopped applying")
        XCTAssertTrue(cadence.keep(elapsed: 20, moved: 500, speed: 25))
        XCTAssertTrue(cadence.travelling(speed: 25),
                      "a phone on wifi at 25 m/s was not judged to be travelling")

        // 4. And the speed test is what decided it: the SAME state with a
        //    valid at-rest speed is the only thing wifi may act on.
        XCTAssertFalse(cadence.shouldStartBurst(speed: 0, insideAKnownPlace: false, onWifi: true),
                       "then wifi is inert and the change bought nothing")
    }

    func testALearnedPlaceNetworkCannotSuppressADriveEither() {
        /*
         * THE SHARPER SIBLING. `network_at_place` is the boolean that says
         * "this is a network I have seen inside one of casa's places" — and a
         * car hotspot CAN become one of those, because a car parked in Devon's
         * driveway is inside the home geofence with its hotspot on. No hash
         * tells that apart from the house router.
         *
         * So it may not suppress anything either, and the structural reason is
         * that it is not a parameter of the decision at all.
         */
        let learned = CollectorNetworkState(kind: .wifi, learnedPlaceNetwork: true)
        XCTAssertEqual(learned.atPlace, true, "the fixture is wrong")

        XCTAssertTrue(cadence.shouldStartBurst(speed: 25, insideAKnownPlace: false,
                                               onWifi: learned.onWifi),
                      "a learned place network suppressed a 25 m/s drive")

        // Identical to an unrecognised network at the same speed: the learned
        // flag is not, and must not become, an input.
        let strange = CollectorNetworkState(kind: .wifi, learnedPlaceNetwork: false)
        for speed in [nil, 0, 0.4, 1.4, 1.5, 25] as [CLLocationSpeed?] {
            XCTAssertEqual(cadence.shouldStartBurst(speed: speed, insideAKnownPlace: false,
                                                    onWifi: learned.onWifi),
                           cadence.shouldStartBurst(speed: speed, insideAKnownPlace: false,
                                                    onWifi: strange.onWifi),
                           "recognising the network changed the decision at speed \(String(describing: speed))")
        }
    }

    func testAPassengersHotspotWithAFamiliarNameIsStillJustSpeed() {
        /*
         * The nastiest shape of all: a passenger's phone hotspot happens to
         * share a name with a network learned at a saved place — the same
         * default router name, say — so the fingerprint matches while the car
         * is doing 25 m/s. The speed test must be the only thing that matters.
         */
        let lookalike = CollectorNetworkState(kind: .wifi, learnedPlaceNetwork: true)
        XCTAssertTrue(cadence.shouldStartBurst(speed: 25, insideAKnownPlace: false,
                                               onWifi: lookalike.onWifi))
        XCTAssertTrue(cadence.travelling(speed: 25, elapsed: 10, moved: 250))
        // And the displacement half, for a fix whose speed Core Location calls
        // invalid: 2.5 km in 100 s is travel no matter what network it is on.
        XCTAssertTrue(cadence.travelling(speed: nil, elapsed: 100, moved: 2_500))
        XCTAssertTrue(cadence.keep(elapsed: 100, moved: 2_500, speed: nil))
    }

    func testASpeedlessFixOnWifiInOpenCountryStillEarnsABurst() {
        /*
         * THE QUIET FORM OF THE TRAP, and the clause most likely to be
         * "simplified" away by somebody who reads the rule as "on wifi and not
         * moving".
         *
         * iOS relaunches the app mid-journey for a significant change. The fix
         * carries no usable speed — Core Location reports -1 — and the phone is
         * on the car's hotspot. An invalid speed is an ABSENCE OF EVIDENCE, not
         * a judgement of "not travelling", so wifi may not act on it, and this
         * case must behave exactly as it did before wifi existed.
         */
        for state in [CollectorNetworkState(kind: .wifi),
                      CollectorNetworkState(kind: .wifi, learnedPlaceNetwork: true),
                      CollectorNetworkState(kind: .wifi, learnedPlaceNetwork: false)] {
            XCTAssertTrue(cadence.shouldStartBurst(speed: nil, insideAKnownPlace: false,
                                                   onWifi: state.onWifi),
                          "a relaunched drive with no speed reading lost its burst to wifi")
        }
        // Which is the pre-wifi behaviour, asserted against the pre-wifi call.
        XCTAssertEqual(cadence.shouldStartBurst(speed: nil, insideAKnownPlace: false, onWifi: true),
                       cadence.shouldStartBurst(speed: nil, insideAKnownPlace: false),
                       "wifi changed the answer for a fix with no valid speed")
    }

    func testAnInvalidSpeedThatSlipsThroughUnconvertedIsStillNotStopped() {
        /*
         * BELT AND BRACES ON THE TRAP. `capture`/`didUpdate` convert Core
         * Location's -1 to nil before the rule sees it, so this case should be
         * unreachable — but -1 means "I do not know", and a caller that forgot
         * that conversion while the phone was on a car's hotspot would
         * suppress an entire drive. One missed `>= 0` is all it would take.
         */
        XCTAssertTrue(cadence.shouldStartBurst(speed: -1, insideAKnownPlace: false, onWifi: true),
                      "an unknown speed (-1) on wifi was read as stopped")
        XCTAssertFalse(cadence.travelling(speed: -1),
                       "the fixture is wrong: -1 must not read as travelling either")
    }

    // MARK: - the gap wifi is actually for

    func testAPhoneParkedOnWifiOutsideASavedPlaceDoesNotOpenABurst() {
        /*
         * THE ONE THING THIS CHANGE BUYS. Parked at a shop, a friend's house, a
         * trailhead — nowhere casa knows — with a valid speed of about zero and
         * the local wifi joined. Before this, "a slow fix in open country still
         * earns a burst" spent 45 minutes of GPS there.
         */
        for speed in [0, 0.2, 0.9, 1.4] as [CLLocationSpeed] {
            XCTAssertFalse(cadence.shouldStartBurst(speed: speed, insideAKnownPlace: false, onWifi: true),
                           "a phone parked on wifi at \(speed) m/s opened a 45-minute GPS session")
            // And without wifi the old behaviour is intact: a slow fix in open
            // country is a phone that may be in a car, and still earns one.
            XCTAssertTrue(cadence.shouldStartBurst(speed: speed, insideAKnownPlace: false, onWifi: false),
                          "the pre-wifi behaviour for a slow fix in open country was changed")
        }
        // 1.5 m/s is `movingSpeed`: at and above it, travelling wins.
        XCTAssertTrue(cadence.shouldStartBurst(speed: 1.5, insideAKnownPlace: false, onWifi: true),
                      "the threshold moved; walking on wifi stopped earning a burst")
    }

    func testTheSavedPlaceBehaviourIsUntouchedByWifi() {
        // The 2026-11-29 driveway sessions. Wifi must not change this branch in
        // either direction — it was already correct.
        for onWifi in [true, false] {
            XCTAssertFalse(cadence.shouldStartBurst(speed: nil, insideAKnownPlace: true, onWifi: onWifi))
            XCTAssertFalse(cadence.shouldStartBurst(speed: 0, insideAKnownPlace: true, onWifi: onWifi))
            XCTAssertFalse(cadence.shouldStartBurst(speed: 0.4, insideAKnownPlace: true, onWifi: onWifi))
            XCTAssertTrue(cadence.shouldStartBurst(speed: 7, insideAKnownPlace: true, onWifi: onWifi))
        }
    }

    // MARK: - unknown is not "no wifi", and is certainly not "wifi"

    func testAnUnknownPathIsNeverReadAsWifi() {
        /*
         * The collector is launched in the background for location events and
         * may live about 135 ms. `NWPathMonitor`'s first callback is not
         * guaranteed to land inside that. Defaulting unknown to "on wifi" would
         * suppress tracking on EVERY cold launch — a silent collector, which is
         * the failure mode this house treats as a defect in its own right.
         */
        let unknown = CollectorNetworkState()
        XCTAssertFalse(unknown.known, "a state with no path claimed to know one")
        XCTAssertFalse(unknown.onWifi, "an unknown path was read as wifi")
        XCTAssertNil(unknown.atPlace, "an unknown path answered the place question")
        XCTAssertTrue(cadence.shouldStartBurst(speed: 0, insideAKnownPlace: false,
                                               onWifi: unknown.onWifi),
                      "a cold launch suppressed its own burst before it knew anything")
    }

    func testOnlyWifiIsEverATiebreaker() {
        for kind in [CollectorNetworkKind.cellular, .other, .offline] {
            let state = CollectorNetworkState(kind: kind)
            XCTAssertTrue(state.known)
            XCTAssertFalse(state.onWifi, "\(kind.rawValue) was treated as wifi")
            XCTAssertEqual(state.atPlace, false,
                           "\(kind.rawValue) did not positively answer the place question")
            XCTAssertTrue(cadence.shouldStartBurst(speed: 0, insideAKnownPlace: false,
                                                   onWifi: state.onWifi),
                          "a parked phone on \(kind.rawValue) was denied a burst")
        }
    }

    func testTheAtPlaceAnswerIsTriStateAndNeverGuesses() {
        // On wifi, name unidentified — no entitlement yet, a fetch that has not
        // answered, a fetch that answered nil, no salt before first unlock.
        // "Cannot say" must not collapse into "somewhere new".
        XCTAssertNil(CollectorNetworkState(kind: .wifi).atPlace)
        XCTAssertEqual(CollectorNetworkState(kind: .wifi, learnedPlaceNetwork: true).atPlace, true)
        XCTAssertEqual(CollectorNetworkState(kind: .wifi, learnedPlaceNetwork: false).atPlace, false)
        // And a learned flag left over from wifi cannot leak into a cellular
        // answer: the kind decides first.
        XCTAssertEqual(CollectorNetworkState(kind: .cellular, learnedPlaceNetwork: true).atPlace, false)
    }

    func testTheWireSpellingsAreTheOnesTheServerIsCodedAgainst() {
        /*
         * Four strings, written down on both sides of a contract. `offline` is
         * spelled `none` on the wire and `offline` in Swift, because a case
         * named `none` on a type used as an Optional collides with
         * `Optional.none` at every comparison site.
         */
        XCTAssertEqual(CollectorNetworkKind.wifi.rawValue, "wifi")
        XCTAssertEqual(CollectorNetworkKind.cellular.rawValue, "cellular")
        XCTAssertEqual(CollectorNetworkKind.other.rawValue, "other")
        XCTAssertEqual(CollectorNetworkKind.offline.rawValue, "none")
    }

    @MainActor
    func testAFreshObserverKnowsNothingAndCancellingOneIsHarmless() {
        // No `start()` here on purpose: this asserts the DEFAULT, which is the
        // load-bearing one, and starting a real NWPathMonitor in a test would
        // make the result depend on the machine's network.
        let observer = CollectorNetworkObserver()
        XCTAssertFalse(observer.state.known)
        XCTAssertFalse(observer.state.onWifi)
        observer.cancel()
        XCTAssertFalse(observer.state.known, "cancelling invented a path")
        XCTAssertFalse(observer.state.onWifi)
    }

    // MARK: - the envelope: what reaches the server, and what cannot

    func testTheNullableNetworkKeysGoOutAsJsonNullRatherThanAbsent() {
        /*
         * THE QUIETEST POSSIBLE FAILURE. A nullable key missing from
         * `nullableDeviceKeys` goes out ABSENT, the server reads absent as
         * "the app did not say", and a column is simply never written. Nothing
         * errors, nothing retries, nothing looks wrong. So the list is pinned.
         */
        XCTAssertTrue(CollectorUploader.nullableDeviceKeys.contains("network"),
                      "`network` would go out absent instead of null")
        XCTAssertTrue(CollectorUploader.nullableDeviceKeys.contains("network_at_place"),
                      "`network_at_place` would go out absent instead of null")

        let out = CollectorUploader.completedDeviceEnvelope([:], queued: 3)
        XCTAssertTrue(isJsonNull(out["network"]), "`network` went out absent, not null")
        XCTAssertTrue(isJsonNull(out["network_at_place"]), "`network_at_place` went out absent, not null")
        XCTAssertTrue(isJsonNull(out["burst_started_ts"]),
                      "the keys that were already nullable regressed")
        XCTAssertEqual(out["collector"] as? String, "casa:ios")
        XCTAssertEqual(out["queued"] as? Int, 3)
    }

    func testTheEnvelopeKeepsTheTriStateBooleansAbsentRatherThanInventingFalse() {
        /*
         * "Did not say" and "said false" are different facts on this contract.
         * `network_known` is written by `refreshDeviceState()` on every pass,
         * exactly like `bursting` and `spine`, so its ABSENCE can only mean an
         * envelope an older build left in UserDefaults across an upgrade —
         * which is a thing the server is entitled to know rather than be lied
         * to about.
         */
        let out = CollectorUploader.completedDeviceEnvelope([:], queued: 0)
        XCTAssertNil(out["network_known"], "an older build was credited with saying the path was unknown")
        XCTAssertNil(out["bursting"], "a false `bursting` was invented")
        XCTAssertNil(out["spine"])
        XCTAssertFalse(CollectorUploader.nullableDeviceKeys.contains("network_known"),
                       "`network_known` became nullable, which conflates two different facts")
    }

    func testARealEnvelopePassesThroughUnchangedAndIsValidJson() {
        let raw: [String: Any] = [
            "authorization": "always", "precise": true, "battery_state": "unplugged",
            "collector": "casa:ios", "bursting": true, "spine": true, "launches": 1,
            "burst_started_ts": 1_796_037_295, "burst_reason": "left home",
            "last_trigger": "burst",
            "network": "wifi", "network_known": true, "network_at_place": true,
            /* drive-detection: a current build's full envelope also carries
               these, two of which are nullable and would otherwise be
               (correctly) completed to null. */
            "motion": "authorized", "motion_activity": "automotive",
            "departure": true, "departure_radius": 150, "regions": 4,
            "events_queued": 0, "events_dropped": 0,
        ]
        let out = CollectorUploader.completedDeviceEnvelope(raw, queued: 12)
        XCTAssertEqual(out["motion_activity"] as? String, "automotive")
        XCTAssertEqual(out["departure_radius"] as? Int, 150)
        XCTAssertEqual(out["network"] as? String, "wifi")
        XCTAssertEqual(out["network_known"] as? Bool, true)
        XCTAssertEqual(out["network_at_place"] as? Bool, true)
        XCTAssertEqual(out["burst_reason"] as? String, "left home")
        XCTAssertEqual(out["queued"] as? Int, 12)
        XCTAssertFalse(out.values.contains { isJsonNull($0) }, "a value that was present was nulled")
        // The uploader serialises this with JSONSerialization, which TRAPS
        // rather than throws on an object it cannot encode.
        XCTAssertTrue(JSONSerialization.isValidJSONObject(["points": [], "device": out]))
    }

    func testTheCompletedEnvelopeIsNotPlistSafe_whichIsWhyItIsBuiltAtUploadTime() {
        /*
         * THE MECHANICAL REASON THE NULLS ARE ADDED IN THE UPLOADER AND NOT IN
         * THE CONTROLLER, asserted instead of described.
         *
         * `CollectorDefaults.deviceEnvelope` goes through UserDefaults, a
         * PROPERTY LIST store. A dictionary containing an NSNull is not a valid
         * property list, so writing the completed envelope back would fail —
         * and the failure is the dangerous kind: the previous value stays and
         * every subsequent batch reports stale state with nothing logged.
         */
        let raw: [String: Any] = ["authorization": "always", "network_known": false]
        XCTAssertTrue(PropertyListSerialization.propertyList(raw, isValidFor: .binary),
                      "what the controller writes is not plist-safe, so the envelope cannot be stored at all")
        let completed = CollectorUploader.completedDeviceEnvelope(raw, queued: 0)
        XCTAssertFalse(PropertyListSerialization.propertyList(completed, isValidFor: .binary),
                       "the completed envelope became plist-safe, so this hazard — and this split — needs re-reading")
    }

    // MARK: - learning a place's network, on the device

    func testAPlaceNetworkIsLearnedAsASaltedHashAndNeverAsAName() throws {
        /*
         * THE KEYCHAIN IS A REAL DEPENDENCY HERE, so this test SKIPS rather
         * than fails when it cannot be used. A red CI run for an environment
         * that has no keychain would be a false alarm, and a false alarm that
         * recurs is how a suite stops being read.
         */
        CollectorPlaceNetworks.forget()
        defer { CollectorPlaceNetworks.forget() }

        guard let home = CollectorPlaceNetworks.fingerprint(of: "Swartz House") else {
            throw XCTSkip("no keychain in this environment, so no salt and no fingerprints")
        }
        XCTAssertEqual(home, CollectorPlaceNetworks.fingerprint(of: "Swartz House"),
                       "the fingerprint is not stable, so a network could never be recognised")
        XCTAssertNotEqual(home, CollectorPlaceNetworks.fingerprint(of: "Swartz House "),
                          "two different network names produced the same fingerprint")
        XCTAssertFalse(home.lowercased().contains("swartz"),
                       "the network NAME is recoverable from what gets stored")
        XCTAssertEqual(home.count, 32, "128 bits of hex was the shape chosen; something changed it")
        XCTAssertNil(CollectorPlaceNetworks.fingerprint(of: ""),
                     "an empty SSID produced a fingerprint, which would match every place")

        // Not learned until it has been seen inside a place.
        XCTAssertFalse(CollectorPlaceNetworks.isLearned(home))
        CollectorPlaceNetworks.learn(home, at: "home")
        XCTAssertTrue(CollectorPlaceNetworks.isLearned(home))
        XCTAssertEqual(CollectorPlaceNetworks.placeId(for: home), "home")

        // Learning twice does not duplicate, and a second network at the same
        // place is kept alongside the first — a 2.4 and a 5 GHz name.
        CollectorPlaceNetworks.learn(home, at: "home")
        guard let guest = CollectorPlaceNetworks.fingerprint(of: "Swartz House 5G") else {
            throw XCTSkip("no salt")
        }
        CollectorPlaceNetworks.learn(guest, at: "home")
        XCTAssertEqual(CollectorDefaults.placeNetworks["home"]?.count, 2)

        // A network seen at a NEW place moves rather than belonging to both:
        // the self-healing case, where a name is reused somewhere else.
        CollectorPlaceNetworks.learn(home, at: "wolffs")
        XCTAssertEqual(CollectorPlaceNetworks.placeId(for: home), "wolffs")
        XCTAssertEqual(CollectorDefaults.placeNetworks["home"], [guest])

        // A deleted place takes its networks with it.
        CollectorPlaceNetworks.prune(toPlaces: ["home"])
        XCTAssertFalse(CollectorPlaceNetworks.isLearned(home), "a pruned place kept its networks")
        XCTAssertTrue(CollectorPlaceNetworks.isLearned(guest))

        // And the off switch forgets everything.
        CollectorPlaceNetworks.forget()
        XCTAssertTrue(CollectorDefaults.placeNetworks.isEmpty)
    }

    /// `is NSNull` with the optional made explicit, so there is no question
    /// about whether a dynamic cast is looking through the Optional or at it.
    private func isJsonNull(_ value: Any?) -> Bool {
        guard let value else { return false }
        return value is NSNull
    }

    func testThePerPlaceCapHolds() throws {
        CollectorPlaceNetworks.forget()
        defer { CollectorPlaceNetworks.forget() }
        var hashes: [String] = []
        for i in 0..<(CollectorPlaceNetworks.maxPerPlace + 3) {
            guard let hash = CollectorPlaceNetworks.fingerprint(of: "net-\(i)") else {
                throw XCTSkip("no keychain in this environment")
            }
            hashes.append(hash)
            CollectorPlaceNetworks.learn(hash, at: "home")
        }
        XCTAssertEqual(CollectorDefaults.placeNetworks["home"]?.count,
                       CollectorPlaceNetworks.maxPerPlace,
                       "the per-place cap is not holding, so this store can grow without bound")
        // Newest first, so a router swap pushes the dead network out by itself.
        XCTAssertEqual(CollectorDefaults.placeNetworks["home"]?.first, hashes.last)
        XCTAssertFalse(CollectorPlaceNetworks.isLearned(hashes[0]),
                       "the oldest network survived the cap")
    }
}
