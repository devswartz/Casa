# casa's own location collector — the iOS half

What the native shell does, what Devon has to tap, and how to tell whether it
is actually working. The design it implements is
`docs/design/collector/proposal.md` and `plan.md`; this file is the operational
half of it and the only thing that needs handing to a person.

**Status: written, not built.** There is no macOS runner outside CI, so none of
the Swift below has been compiled. See *What is unverified* at the end before
trusting anything here.

---

## 1. Devon's checklist — the permission prompts, in the order iOS shows them

Hand him this section and nothing else.

1. **Open TestFlight** and install the new CasaHub build when it appears. It
   arrives on its own; there is nothing to accept.
2. **Open CasaHub**, go to **People**, and tap your own card.
3. Tap **Turn on live location**. Read the short screen, then tap **Continue**.
4. iOS asks first, with three choices: *Allow Once / Allow While Using App /
   Don't Allow*. Tap **Allow While Using App**.
5. A moment later — not in the same breath — the app asks for background
   location. Tap **Allow**.
6. **Later that day, or the next, iOS will ask again by itself.** A box saying
   Casa has been using your location in the background, with a little map of
   where. Tap **Always Allow**.
   **This is the one that matters.** If you tap the other option, live location
   quietly stops working and nothing will look broken.
7. **From then on, every few days:** *"Casa has used your location N times in
   the past 3 days."* Tap **Keep**. There is no way to switch that reminder
   off; it is iOS being iOS.
8. You will see a **blue dot or pill in the status bar** while you are
   travelling. That is correct, and it only appears during a trip: the app
   takes a denser trail while you are moving and stops by itself when you get
   somewhere. It is not on all day.
9. **Leave *Offload Unused Apps* off** (Settings → App Store). An offloaded app
   collects nothing.
10. If the map ever looks stale, tap your own card. It says where the position
    came from and whether live location is still allowed on this phone. Send me
    that line rather than a description of it.

**What not to touch:** nothing in App Store Connect. Version 1.0 is in review
with build 22 attached. Changing the build attached to that version withdraws
the submission and loses both its place in the queue and the pending unlisted
distribution request. New TestFlight builds are safe; the submission is not.

---

## 2. Confirming it is actually running, and what day one looks like

**Measure on the server, not on the phone.** The phone can only tell you what
it believes it sent.

On the box:

- **Points arriving at all** — the newest `casa:ios` row for `devon` in
  `location_points`, and its age. Within a few minutes of a drive there should
  be one.
- **The edges** — a `place_visits` row for Home whose `arrived_ms` is within a
  minute or two of when he actually walked in. That delay is the number this
  whole project exists to move; the companion app's equivalent was minutes to
  tens of minutes.
- **Cadence** — the median gap between consecutive `casa:ios` points, split
  into moving and stationary. Expect roughly 1–2 minutes while a burst runs,
  3–15 minutes on the spine alone, and silence while parked at a named place.
- **No invented visits** — any `place_visits` row for him shorter than three
  minutes at a place he did not stop at is the pass-through-blip bug
  (`plan.md` §1.4), not a collector fault.
- **HA going quiet for him** — once `collector: casa` is on and his `casa:ios`
  feed is fresh, no new `ha:device_tracker.devons_iphone` points should land.
  That is §1.6's assertion, in production.

In the app, the person detail page distinguishes the three states that matter:
**collecting**; **permission lost** (iOS downgraded Always to When In Use —
which it does silently, and which is invisible from inside the app unless the
phone reports it, so the phone reports it on every upload); and **collector
silent, HA covering**.

With a Mac and the phone on a cable, `Console.app` filtered on
`casa collector:` prints one line for every arm, geofence edge, burst start and
stop, upload and refusal. The two lines worth looking for first:

- `casa collector: no credential (launch) — nothing to do` — the build is on
  the phone and inert. This is the **expected** state until the server half
  ships and the roster says `collector: casa`.
- `casa collector: armed (launch)` followed by `burst started` / `arrived at …`
  — it is live.

**Day one, honestly:** the arrival and departure instants should be obviously
better immediately. The trail between them will look sparse until he drives
somewhere, because the spine deliberately only reports every ~500 m. Battery:
expect ~2 %/day quiet and ~5–8 %/day on a driving day, and measure it rather
than argue about it (Settings → Battery → Last 24 Hours).

---

## 3. The bridge contract the web half has to match

The native side is **passive**. It mints nothing, asks for nothing, and starts
nothing until the page tells it to, which is what makes the build safe to ship
before the server is ready.

Page → shell, over the existing `window.webkit.messageHandlers.casa`:

```js
// On each foreground, after POST /api/v1/devices { want_collector: true }.
bridge.postMessage({
  type: 'collector',
  enabled: true,                       // false = stand down, destructively
  credential: 'casa1.<id>.<secret>',   // omit when the server minted nothing new
  origin: 'https://home.devswartz.com',
  places: [{ id: 'home', lat: 0, lon: 0, radius: 100 }],
});

// Only from a deliberate tap, and only after the explanation screen.
bridge.postMessage({ type: 'collectorPermission', step: 'whenInUse' });
bridge.postMessage({ type: 'collectorPermission', step: 'always' });

// Ask for the current state.
bridge.postMessage({ type: 'collectorStatus' });
```

Shell → page: `window.casaCollector` is set and a `casa:collector` event is
dispatched, on every state change as well as on request:

```js
{ available: true, enabled: true, authorization: 'always',   // notDetermined |
  precise: true, queued: 0, places: 1, monitoring: true,     //  whenInUse |
  bursting: false, last_upload_ts: 1764300000,               //  denied | restricted
  last_error: null }
```

Three rules the page must respect:

- **`enabled: false` is destructive.** It clears the credential, the queue and
  the geofences. Send it only when the server says this member does not
  collect — not as a default while a fetch is in flight.
- **Omitting `credential` means "nothing new"**, and leaves the stored one
  alone. The page only ever holds a secret in the instant the server mints one.
- **`origin` is checked against an allowlist** (`home.devswartz.com`,
  `demo.devswartz.com`) before it is stored. Anything else is refused and
  logged.

---

## 4. Rules the client already follows, and must keep following

These are not preferences; each one has a specific failure behind it.

- **Oldest first, strict order.** The queue appends at the tail and always
  drains from the head, and a fix that is not newer than the last one enqueued
  is dropped rather than sent. The store derives a visit only from a point
  newer than the newest one it holds, so an out-of-order upload is stored and
  derives *nothing*, permanently.
- **The timestamp is rounded once, at capture, to whole seconds**, persisted as
  an integer, and sent byte-identically on every retry. Dedupe is
  `UNIQUE(person, ts, source)`; a client that re-derives the timestamp writes
  two rows for one instant.
- **The throttle is on the client.** `CASA_LOCATION_MIN_METRES` and
  `CASA_LOCATION_MIN_SEC` are process-global: relaxing them for a dense burst
  would also admit more jitter from the companion app's coarse fixes for the
  two household members who are still on that path and gain nothing. Burst
  fixes are kept only at ≥60 s **and** ≥60 m, with a 5-minute heartbeat; edges
  (arrival, departure, significant change) are never throttled, mirroring the
  server's own rule that a place change short-circuits everything.
- **429 means keep the points and wait.** Never drop a batch. 401 discards the
  credential and keeps the queue. 404 means the server will not take these
  points from this credential (member not switched on, or the user maps to no
  person): hold them for an hour and try again, never delete them. Only a
  malformed-body refusal (400/413/422) drops a chunk, because a poison batch at
  the head of the queue blocks everything behind it forever.
- **Chunks of ≤200 points, sequentially.** The route answers 413 above 200
  rather than truncating. Ten chunks per pass with a 60-second gap keeps the
  client an order of magnitude inside the rate limit the ingest route is
  getting.

---

## 5. Deviations from the plan, and why

1. **`launchOptions[.location]` is not read.** `plan.md` §2.3 asks for it.
   Apple deprecated `UIApplication.LaunchOptionsKey.location` in iOS 26 with
   the message *"Adopt CLLocationUpdate or CLMonitor, or use
   CLLocationManagerDelegate from CoreLocation to handle expected location
   events after scene connection."* CI builds with the iOS 26 SDK, so reading
   it would warn. The requirement behind it is met in full and in the stronger
   way: the manager and its delegate are created **synchronously** in
   `didFinishLaunchingWithOptions` and monitoring is re-armed on every launch
   path, so there is nothing to detect.
2. **`distanceFilter` is implemented as a client-side gate.**
   `CLLocationUpdate.liveUpdates()` has no `distanceFilter` — that is a
   `CLLocationManager` property, and the plan rejects the `CLLocationManager`
   continuous-updates path. The 50–100 m filter the plan asks for is therefore
   enforced in `capture()` as "≥60 s and ≥60 m", which is the same intent and
   also satisfies "throttle on the client".
3. **The CLMonitor is created once per process and never torn down.** Stopping
   removes its conditions and ignores its events instead. A second
   `CLMonitor` with the same name crashes with *"Monitor named … is already in
   use"*, and whether dropping the last reference has released the name yet is
   not something to race on a switch-off-and-on.
4. **The collector runs only with `Always` authorization.** With When-In-Use it
   stops and reports the status rather than running something that looks alive
   and reports nothing — significant-location-change does not deliver to a
   when-in-use app in the background, and that is the spine.
5. **`ios/README.md` has not been edited.** Two sentences in it are now wrong
   or contested — the one saying background location lets the companion app
   "finally be retired" (it does not; six HA presence automations key off
   `person.*` and casa only reads), and the "What is NOT done" entry for
   background location. Which way the first one changes is open question 7,
   which is Devon's.

### Does this change the auth deviation already recorded in `ios/README.md`?

**No, and it does not widen it either.** That note is about the *user's* sign-in:
the OIDC and WebAuthn ceremony runs inside the WKWebView rather than in an
`ASWebAuthenticationSession`, which is what the associated-domains entitlement
is for. The collector does not touch that flow, does not read the session
cookie, and does not add a second thing the webview holds. It moves in the
opposite direction: the credential the native side now holds is a
**single-purpose bearer**, issued by the server, stored in the Keychain
(`kSecAttrAccessibleAfterFirstUnlock`, not iCloud-synced), and permitted
exactly one URL. Reading `casa_sid` out of `WKHTTPCookieStore` was explicitly
rejected — that cookie can open the front door and the garage with one
`POST /api/v1/action`, and a location collector has no business holding
something that can. Both upload sessions also set `httpShouldSetCookies =
false` so no cookie can be attached by accident.

---

## What is unverified, and what was done instead

**The Swift in `ios/Casa/Collector*.swift` has never been compiled.** There is
no Swift toolchain, no Xcode and no macOS on this box; CI is the only build
path. Nothing here may be described as building, let alone working, until a CI
run says so.

What was done instead:

- **Every Core Location symbol used was checked against Apple's current
  documentation**, for existence, exact signature, and availability against the
  project's deployment target — **iOS 17.0**, read from `project.yml`, not
  guessed. Confirmed at 17.0: `CLMonitor` (an `actor`, `init(_ name:) async`,
  `add(_:identifier:assuming:)`, `remove(_:)`, `identifiers`, `events`),
  `CLMonitor.CircularGeographicCondition(center:radius:)`,
  `CLMonitor.Event` (`identifier`, `state`, and the four states `.satisfied`,
  `.unsatisfied`, `.unknown`, `.unmonitored`), `CLBackgroundActivitySession()`
  / `invalidate()`, `CLLocationUpdate.liveUpdates(_:)` and
  `CLLocationUpdate.isStationary`.
- **Three properties were deliberately avoided as too new**:
  `CLLocationUpdate.stationary`, `.authorizationDenied` and
  `.insufficientlyInUse` are all iOS **18.0**, so `isStationary` (17.0) is used
  instead. `CLServiceSession` (18.0) is not used either.
- **One deprecation was found and designed around**:
  `UIApplication.LaunchOptionsKey.location`, deprecated at iOS 26 (see
  deviation 1).
- The async iteration spelling was checked against real-world usage as well as
  the docs: `for try await event in await monitor.events` (both awaits are
  needed — the sequence can fail and `CLMonitor` is an actor) and
  `for try await update in CLLocationUpdate.liveUpdates()`.
- **`Info.plist` was hand-edited only** and validated by a plist parser: it
  parses, `UIBackgroundModes` is `['remote-notification', 'location']` with the
  push entry intact, both `NSLocation*UsageDescription` strings are present,
  the iOS 10 `NSLocationAlwaysUsageDescription` is absent, and all four
  previously asserted keys survive. **Nothing was added to `project.yml`** — no
  `info:` key, no `properties:` block, and the comment explaining why is
  untouched.
- **`xcodegen` is not installed here, so project generation was NOT proven.**
  `project.yml` was confirmed to parse as YAML and to still have no `info:` key
  on the `Casa` target, and the new files need no project change at all because
  the target's `sources: [Casa]` takes the whole directory. The CI step that
  asserts the plist survived generation now also asserts both new keys, both
  background modes, and the absence of the legacy key — that step is the proof
  the trap did not recur, and it runs before anything is built.
- Concurrency-isolation diagnostics (`UIApplication`/`UIDevice` being
  main-actor isolated) are **warnings** under the pinned `SWIFT_VERSION: 5.10`
  language mode, not errors. The code is main-thread-correct by construction:
  every Core Location call and every piece of mutable state is touched on the
  main queue, file and network work is on its own serial queues, and the two
  `UIApplication` calls are behind `@MainActor` helpers.
