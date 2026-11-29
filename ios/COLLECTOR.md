# casa's own location collector — the iOS half

What the native shell does, what Devon has to tap, and how to tell whether it
is actually working. The design it implements is
`docs/design/collector/proposal.md` and `plan.md`; this file is the operational
half of it and the only thing that needs handing to a person.

**Status: compiles, archives and validates, as of CI run 26 (build 26) on
`main`. Never run on a device.** See
*What is proven, and what is not* at the end before trusting anything here —
the distinction matters, because "it builds" and "it works" are very different
claims for a collector whose whole job happens while nobody is looking.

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

### Page → server, on every foreground

Two different callers, and the difference matters.

`registerDevice()` in `web/assets/app.js` posts on **every foreground** and
only ever **reports**, so that nothing rotates a credential out from under an
upload:

```js
POST /api/v1/devices
{ token: '<apns hex>', name: 'iPhone',
  has_credential: true }       // does the SHELL already hold one?
```

`enrolCollector()` in `web/assets/map-view.js` posts on a **deliberate tap** —
Map tab → your own card → **Turn on live location** — and is the only caller
that asks to be enrolled, because it is the only one that can hand the answer
down:

```js
POST /api/v1/devices
{ token: '<apns hex>', name: 'iPhone',
  want_collector: true,        // ask to be issued one
  has_credential: false }
```

The consequence is deliberate: a phone that loses its credential to a `401`
does **not** silently get a new one on the next foreground — it needs one tap.
Minting from the foreground path would issue a credential that path cannot
hand down, which is a credential issued and dropped, once per launch.

**`has_credential` is the shell's answer, not the page's guess.** The page asks
for it with `{ type: 'collectorStatus' }` and reads `has_credential` off the
`window.casaCollector` the shell pushes back; the shell decides it with
`CollectorCredential.isHeld`, which is `looksLikeCredential` and nothing else —
one notion of "we hold one", shared with the arming path and the uploader.

What the server does with it:

- **`has_credential: true`** → it does **not** mint and does **not** rotate.
  `collector_enabled` still comes back, so a phone that is happily collecting
  still learns the moment its roster entry is switched off. The `credential`
  key is **omitted, not null** — the same "nothing new, keep what you have"
  the rules below already describe.
- **`has_credential: false`, or absent, or anything that is not a literal
  `true`** → it mints, exactly as it always did.

**Why, and it is not about saving a row.** Minting revokes the row it replaces,
so minting on every foreground meant any background upload in flight across a
foreground came back `401`. The client handles that correctly — it discards the
credential and keeps the queue — and that is the problem: a log full of
**expected** auth failures is where a genuine credential fault hides, and in
this house faults have to stay visible.

**The claim is not verified server-side, and does not need to be.** The server
cannot tell *which* credential a phone is holding, only how many live rows the
user has. A phone whose credential has since been revoked or expired gets one
`401`, clears it (§4), and reports `has_credential: false` on the next
foreground — so a stale claim costs one round trip and heals itself, and no
claim can keep alive a credential this server has revoked. The flag's default
is `false` in both directions, page and server: an older shell, or a bridge
that does not answer in time, is minted one as before. The failure direction is
deliberate — defaulting the other way would leave a phone holding nothing, and
silently.

### Page → shell

Over the existing `window.webkit.messageHandlers.casa`:

```js
// On each foreground, after the POST above.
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

### Shell → page

`window.casaCollector` is set and a `casa:collector` event is dispatched, on
every state change as well as on request:

```js
{ available: true, enabled: true, authorization: 'always',   // notDetermined |
  has_credential: true,                                      //  whenInUse |
  precise: true, queued: 0, places: 1, monitoring: true,     //  denied | restricted
  bursting: false, last_upload_ts: 1764300000,
  last_error: null }
```

`has_credential` and `enabled` are both `CollectorCredential.isHeld` today and
are still reported separately on purpose: the mint decision must be read off
the key that means it, so that the day they stop agreeing the page does not
break silently.

Four rules the page must respect:

- **`enabled: false` is destructive.** It clears the credential, the queue and
  the geofences. Send it only when the server says this member does not
  collect — not as a default while a fetch is in flight.
- **Omitting `credential` means "nothing new"**, and leaves the stored one
  alone. The page only ever holds a secret in the instant the server mints one.
- **`origin` is checked against an allowlist** (`home.devswartz.com`,
  `demo.devswartz.com`) before it is stored. Anything else is refused and
  logged.
- **Ask the shell for `has_credential`, every time; never cache it.** A `401`
  between two foregrounds clears the credential, so a value left over from the
  previous launch can be wrong in the direction that matters. If the shell does
  not answer, send `false`.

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

## What is proven, and what is not

**Conditional minting (`has_credential`), 2026-11-29: PROVEN BY CI RUN 26**
(build 26, on `main`, Xcode 26.3, iOS 26.2 SDK — the first run on `main`
rather than the branch). It was written where Swift cannot be compiled, so
until this run `CollectorCredential.isHeld`, the `has_credential` key in
`CollectorController.status()` and the four `load() != nil` gates it replaced
had never been through a compiler. Run 26 compiled all of it, to the same
standard as runs 24 and 25:

- **`** ARCHIVE SUCCEEDED **`, then `** EXPORT SUCCEEDED **`, signed, with
  ZERO `error:` lines** — and all six Swift files appear in the compile log,
  so the new code was built rather than skipped.
- **The warning set did not grow.** Exactly one Swift warning, the same
  deliberate one run 25 had:
  `'isStationary' is deprecated: renamed to 'stationary'`. **No Sendable or
  concurrency diagnostic of any kind** (grepped for, count zero), and no
  diagnostic naming `isHeld` or `CollectorCredential`. The pre-existing
  `No AppIntents.framework dependency found` notice also appears, as before.
- **`xcodegen generate` succeeded and `Casa/Info.plist` survived it.** All ten
  `ok` lines printed: the seven keys, **both** `UIBackgroundModes` entries,
  and the absence of the legacy iOS 10 key.
- **Apple validated the binary**: `VERIFY SUCCEEDED with no errors, 1 warning`
  — 90725, the April-2027 SDK-floor notice that applies to every build of this
  app, not to this change.
- **The keys reached the binary.** The signed `.ipa` was unpacked and
  `Payload/Casa.app/Info.plist` read directly:
  `UIBackgroundModes = ['remote-notification', 'location']`, both
  `NSLocation*UsageDescription` strings present, legacy key absent,
  `CFBundleShortVersionString 1.0`, `CFBundleVersion 26`.
- **No upload happened**, proven two ways: the step is gated on
  `inputs.upload`, which a `push` cannot set, and reported `skipped`; and
  `altool --upload-app` appears **zero** times across every log file in the
  run — no log file was produced for that step at all. Version 1.0 still has
  build 22 attached; nothing in App Store Connect was touched.

**Also proven, by CI run 25 on branch `ios-collector` (Xcode 26.3, iOS 26.2
SDK) — the run that compiled the isolation change below; run 24 was the first
green build and is identical on every point except the warning count:**

- `xcodegen generate` succeeded and **`Casa/Info.plist` survived generation** —
  the trap that silently discarded every key in it once before. The CI step
  printed `ok` for all seven keys, for **both** `UIBackgroundModes` entries,
  and for the absence of the iOS 10 legacy key.
- **The Swift compiles and links**: `** ARCHIVE SUCCEEDED **`, then
  `** EXPORT SUCCEEDED **`, signed, with **zero errors**.
- **Apple validated the binary**: `altool --validate-app` →
  `VERIFY SUCCEEDED with no errors, 1 warning`. The warning is 90725, the
  pre-existing SDK floor notice (from April 2027 builds must use the iOS 27
  SDK); it applies to every build of this app, not to this change.
- **The keys reached the binary, not just the repo file.** The signed `.ipa`
  was unpacked and `Payload/Casa.app/Info.plist` read directly:
  `UIBackgroundModes = ['remote-notification', 'location']`, both
  `NSLocation*UsageDescription` strings present, legacy key absent,
  `CFBundleShortVersionString 1.0`, `CFBundleVersion 25`. This is the check
  worth repeating on any future change to that file — "the key is in the repo"
  and "the key is in the app" have been different answers here before.
- No upload happened: the upload step is gated on `workflow_dispatch` input,
  reported `skipped`, and `altool --upload-app` appears nowhere in the log.

**NOT proven, and the gap that matters most:**

- **Nothing has ever run on a device.** Not one authorization prompt, not one
  geofence crossing, not one significant-location-change relaunch, not one
  upload. Every behavioural claim in sections 2 and 4 above is a claim about
  what the code is written to do, not an observation. The first real test is
  the one in Devon's pocket, and the things most likely to be wrong are the
  ones a compiler cannot see: whether the app is actually relaunched from
  terminated, whether a burst survives being backgrounded, and whether the
  queue drains in order after a genuine offline period.
- **The server half now exists and is live** (it shipped on `main` ahead of
  this file landing there), and is covered by `test/collector.test.mjs`. What
  has still never been exercised is the path *through a phone*: mint, post,
  store, derive a visit, end to end. **The page's enrolment half now exists**
  (Map tab → your own card → **Turn on live location**, §3) and is covered by
  `test/map.test.mjs`, but it has only ever run against a fake bridge and a
  fake server — never in the app, and no credential has ever been minted
  outside a test. Nobody's roster entry says `collector: casa`, so the state
  it has actually been exercised in is the switched-off one.
- **Known warnings at build time — exactly one, and it is deliberate** (down
  from six; the five others are discussed below):
  `CollectorController.swift:554:45: warning: 'isStationary' is deprecated:
  renamed to 'stationary'`. It is unavoidable at this deployment target: Apple renamed the property in iOS 18 and deprecated the iOS 17
  spelling, `stationary` is 18.0-only, the floor is 17.0, and an `#available`
  guard does not silence a deprecation. It becomes removable the day the floor
  moves to 18.
  Two unrelated pre-existing ones also appear and are not from this change:
  `appintentsmetadataprocessor … No AppIntents.framework dependency found`,
  and GitHub's own `Node.js 20 is deprecated` notice for the checkout and
  upload-artifact actions.

### The concurrency decision, and why it is not `@unchecked Sendable`

Run 24 also produced five `capture of 'self' with non-Sendable type
'CollectorController' in a '@Sendable' closure` warnings — warnings under the
pinned `SWIFT_VERSION: 5.10`, **errors under Swift 6 language mode**, so a real
problem rather than lint. They all came from one shape: a nonisolated class
whose state is main-only, with async tasks hopping back to it through
`DispatchQueue.main.async { self.… }`.

`CollectorController` is now **`@MainActor`**, which states the same invariant
`@unchecked Sendable` would have *asserted* — and has the compiler check it.
That matters because an assertion rots silently the first time somebody adds a
property touched off-main, whereas this fails at the point of the mistake.

It also removed code rather than adding it. An unstructured `Task` created in a
main-isolated method inherits that isolation, so the geofence loop and the
live-update loop now mutate state directly; **all five hops are gone**, and
event ordering is no longer re-interleaved by a hop. The 45-minute burst cap
became a `Task` with `Task.sleep` instead of a `DispatchWorkItem`, for the
same reason.

It propagates no further than this one file, which was checked rather than
assumed, against Apple's current documentation:

- `UIApplicationDelegate`, `WKScriptMessageHandler` and `WKNavigationDelegate`
  are all declared **`@MainActor`**, so the app delegate's and the webview
  coordinator's methods are already main-isolated and call into the controller
  with no ceremony and no change.
- `CLLocationManagerDelegate` and `CLLocationManager` are **not** isolated
  (verified: the documentation renderer does print `@MainActor` — it does for
  `UIApplication`, `UIDevice` and `UIViewController` — and prints none for
  these). So the three delegate methods stay `nonisolated`, witnessing the
  requirement exactly, and assert isolation at the boundary with
  `MainActor.assumeIsolated` (iOS 13+, and its operation is **not**
  `@Sendable`, so capturing `self` there is clean). That assertion is true
  because the manager is created on the main thread and Core Location delivers
  on the thread the manager was initialized on — and if it ever stops being
  true it traps at the boundary instead of corrupting state from two threads
  with nothing failing.
- The two things that genuinely are touched off-main no longer share any state
  with the controller: the device envelope moved into the store, where
  UserDefaults is thread-safe by design (deleting an `NSLock` and a shared
  dictionary), and the `onUnauthorized` callback now captures nothing and hops
  to the main actor itself.

**This worked, and it was checked rather than assumed.** Run 25 compiled it
with **zero errors**, and the warning set went from six to one: all five
`capture of 'self'` warnings are gone, and the log contains **no Sendable
diagnostic of any kind** — which is the thing worth confirming, because five
warnings disappearing could also have meant the compiler simply stopped
looking. The one survivor is the deliberate `isStationary` deprecation.

Three things about it could not be verified before that run, and all three
held: `static let shared` on a `@MainActor` class, `Task` isolation
inheritance doing the work the removed hops used to do, and the
`assumeIsolated` boundaries compiling as written.

Everything below was the pre-build verification, and is kept because it is why
the first run was green:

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
- Concurrency isolation was reasoned about rather than annotated on the first
  pass, which is what produced the five warnings discussed above. It is now
  expressed as `@MainActor` and checked by the compiler. File and network work
  stays on its own serial queues, and the two `UIApplication` calls are behind
  `@MainActor` helpers.
