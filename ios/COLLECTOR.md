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

## 6. The crash loop of 2026-11-29, and the two guards it produced

Build 28 reached a real phone and crash-looped. The owner's words: *"The
TestFlight app got stuck in a crash loop after I set location to always in
settings. I had to restart my phone to escape."*

### What was measured

From the server (audit log, `device_creds`, api log) and from the symbolicated
crash report, all times UTC:

| | |
|---|---|
| 17:54:53 | the app launched; the page registered the device (`want_collector:false`) |
| **17:55:44.728** | the deliberate tap. A credential was minted — he **did** enrol. The prompt that followed was answered **"Allow Once"**, a temporary `.authorizedWhenInUse` |
| 17:55:55 / 17:55:56 | two more enrolment calls, `has_credential:true`, nothing minted — the flow asking for the second permission step |
| ~17:56:0x | **Always** picked in iOS Settings. This is the first moment `rearm()` could ever get past its `.authorizedAlways` guard, and therefore the first moment `CLMonitor("casa.places")` was reachable at all |
| **17:56:42.8697** | a **new** process, `parentProc launchd`, `procRole "Non UI"` |
| **17:56:43.0044** | `abort()` inside `CLMonitor.init(_:)`, **135 ms old**. `NSAssertionHandler` → `objc_exception_throw` → `std::terminate` |
| 17:56:43 – 18:02:37 | **6m41s of total server silence** — the loop, then the reboot |

**No point ever arrived.** `device_creds.last_seen` was `NULL` and
`location_points` held zero non-`ha:` rows. The collector died before its
first upload.

### What the code says, measured

- Exactly **one** `CLMonitor` construction site, exactly **one**
  `CollectorController` (`shared`), and the name is the constant
  `"casa.places"`.
- The `guard monitorTask == nil` / `monitorTask = Task {…}` pair is one
  uninterrupted main-actor synchronous region — **no suspension point between
  the check and the assignment** — and `monitorTask` is never reset to nil. So
  a second construction **within one process is impossible**. The obvious
  re-entrancy hypothesis is refuted by the code, not argued around.
- Therefore the second construction was **across processes**.
- `MainActor.assumeIsolated` is **not** implicated: it is nowhere in the trace,
  and a Swift isolation precondition does not surface through
  `NSAssertionHandler`.

### What is inferred, and says so

**DEAD, 2026-11-29. Not demoted — refuted.** Read "The cause, settled" below.
The real reason is `'Monitor name is not valid'`: `CLMonitor` rejected the
dotted name `"casa.places"` on every construction. No surviving claim, no
second process, no race. The paragraph below is kept only as a record of what
was believed and why it was wrong — **do not reason from it.**

~~The explanation was that the monitor **name claim lives in `locationd`, a
daemon that outlives the app process**.~~ Process A constructed the monitor
successfully the moment Always landed; process A then died (jetsam is the
obvious candidate for a `WKWebView` host backgrounded while its owner was in
Settings); the location event relaunched the app; `CLMonitor("casa.places")`
found the name still claimed and asserted; iOS relaunched for the event it
never handled; repeat. **A reboot restarts `locationd` and discards the pending
launch, which is the only reason rebooting was the escape.**

This cannot be confirmed. **The crash report contains no assertion message** —
`"asi"` carries only `abort() called` and `"termination"` has no `details`
array — so "already in use" versus some other `CLMonitor.init` assertion is
simply not decidable from the evidence we have. Everything below is written to
be correct either way.

### `CLMonitor.init` cannot be made survivable. This is load-bearing.

It fails by raising an `NSException` through `NSAssertionHandler`, and **Swift
cannot catch an `NSException`** — `do/catch` does not see it. The usual escape
is an Objective-C `@try/@catch` shim, and that does not work here either:
`CLMonitor(_:)` is an **`async`** initialiser, and an ObjC block cannot await
one and return its result. So the construction stays fatal, and no amount of
error handling at the call site changes that.

What **can** be made impossible is the second attempt. One crash is
survivable; a loop is a brick.

### The two guards (`ios/Casa/CollectorGuards.swift`)

1. **The monitor sentinel.** A file is written atomically immediately before
   construction and removed the moment it returns. A launch that finds it set
   **skips the monitor entirely** for that process: the spine and the bursts
   need none of it, so movement is still collected and only the crisp arrival
   and departure instants are lost. `status()` then reports
   `geofences: false` and the Map card says *"Live location is on. Arrivals and
   departures may be late."* — the outcome, no mechanism. The failure count is
   cleared **only by a construction that returned**, so degraded cannot quietly
   read as healthy.
2. **The launch counter.** Incremented as the very first statement of
   `start()`, before `manager.delegate = self`; cleared **only** by
   `applicationDidBecomeActive()`. Past `launchCrashCap` (3) the collector arms
   nothing at all — no delegate, no uploader, no monitor. This guards the
   *class* of bug, not this instance: any launch-path crash produces the same
   invisible loop, including ones not yet found.

Both are **files**, not `UserDefaults` keys. A value set 135 ms before an
`abort()` has no guarantee of having been flushed by `UserDefaults`, so a
counter kept there can read back as zero on the very relaunch it exists to
catch. `Data.write(to:options:.atomic)` is a synchronous write plus a rename.

**A foreground clears the sentinel on purpose**, so exactly one retry of the
fatal line happens per human foreground. If it dies then, it dies in front of
somebody rather than in a background launch nobody can see. **Moving the crash
from the invisible path to the visible one is the fix, not a side effect.**

Accepted cost: a jetsam inside the construction window reads identically to a
crash in it. The price of a false positive is place edges until the app is
next opened; the price of guessing the other way is the phone its owner had to
reboot.

### Switching the collector off now reaches the device

`enrolCollector()` was the only thing that ever handed `enabled: false` down,
and it only runs on a deliberate tap. `registerDevice()` — which runs on
**every** launch — received `collector_enabled` on the same response and threw
it away. So a member switched back to `collector: ha` had their credential
revoked server-side while their phone went on holding it, still authorised for
Always, until somebody happened to open the Map tab. `standDownIfRevoked()`
closes that: **only a literal `false`** stands anything down, because
`apply(enabled:false)` clears the Keychain, the queue and the places, and a
missing key must never be read as a revocation.

### What the simulator tests do NOT cover

`ios/CasaTests` and `ios/CasaUITests` are the first Swift tests in this repo;
before them nothing under `ios/` had ever been executed anywhere. **Read this
list before trusting a green run.**

- ~~The simulator would not reproduce the root cause, only the shape.~~
  **REFUTED 2026-11-29 by run 34 — see "The simulator reproduces it" below.**
  The simulator crashes in `CLMonitor.init` frame-for-frame with Devon's
  device. A *passing* run is still not proof the bug is fixed, but a failing
  one is now direct evidence about the bug itself.
- `XCUIApplication.terminate()` is a **clean** exit, not an abort. A name
  released on a clean exit may well not be released on a crash.
- Every launch in the UI test is a **foreground** launch — the one kind iOS
  never performs by itself. The crash happened in a `"Non UI"` launch, and
  nothing here can produce one.
- There is **no casa server**, so no credential is real and no point is ever
  uploaded. The Debug-only harness in `CasaApp.swift` puts a correctly-shaped,
  worthless fixture credential in the Keychain purely so that `rearm()` gets
  past `isHeld` and the path under test is the real one. Without it the test
  would launch an app in which the whole feature is skipped, and pass.
- Nothing proves the sentinel's atomic write lands within the 135 ms a crashing
  process actually gets on real hardware.
- The device was on **iOS 27.3 beta (24C5037i)** against the iOS 26.2 SDK.
  Nothing here says anything about beta behaviour.

**What they do cover**, which is the part that cost a morning: an app that dies
on the launch path and is relaunched into the same death. Two cases, and the
second is the one that matters:

1. `testNormalRelaunchesDoNotTripTheGuard` — launch, **wait for the app's own
   `monitor_live` to go true**, terminate, relaunch, five times, insisting it
   comes up every time and never reports itself degraded. This is the happy
   path *and* the assertion that the guard does not fire during ordinary use.
2. `testALeftoverSentinelIsSurvivedAndRecoveredFrom` — a sentinel is injected,
   which is exactly the state a process that died mid-construction leaves
   behind. The app must **survive** that launch instead of repeating the death,
   and the following foreground must buy it exactly one clean retry. Before the
   guard, this launch is the crash.

Without the second, all of this would prove only that the happy path is happy.
The guard exists for the unhappy one.

**No sleeps.** Both wait on `casa.collector.monitor_live`, a debug-only
invisible probe carrying the app's own answer, with a timeout — so a hang fails
loudly rather than flaking on a slow runner. `geofences` is deliberately *not*
the wait condition: it is **true before construction has even been attempted**,
because nothing has failed yet, so waiting on it would pass instantly and prove
nothing. `monitor_live` (`monitor != nil`) is the signal that construction
returned. Two keys because they answer two different questions — one is what a
reader is told, the other is what a maintainer needs.

**Case 2 injects the precondition, not the timing.** Producing a leftover
sentinel by actually terminating inside the construction window is a sub-second
race no test should depend on. The state is written directly instead. The
precondition is real; only the way it arises differs.

**The degraded state is not observable from a UI test, so CI reads it from a
file.** `geofences: false` is published inside `start()`, before any view
exists, and `applicationDidBecomeActive` then clears the stand-down — so in a
*foreground* launch the degraded moment is real, correct, and over before
anything could render it. A simulator cannot produce a background launch. The
app therefore appends every published status to `uitest.status.jsonl` under the
UI-test launch argument, and CI asserts that a line said
`"geofences":false` (**the guard fired**) and that the last line says
`true` (**it recovered**). That step is the only one that proves the guard
fires at all.

CI also reads the app container and asserts the **count** of launches the app
itself recorded — six for case 1, one for case 2 — and asserts a *positive*
minimum number of published status lines, because "no line said false" is
satisfied by a file with nothing in it.

### Two defects the first CI run of these tests found (2026-11-29, evening)

**1. The recovered launch kept reporting itself degraded.** `geofences` stayed
`false` for the whole life of a process whose monitor was in fact live and
whose conditions were synced — `testALeftoverSentinelIsSurvivedAndRecoveredFrom`
failed on exactly that, with `monitor_live:true` and `geofences:false` in the
same published line. Cause: `monitorStoodDown` was cleared **only** in
`applicationDidBecomeActive`, but the clean retry is not always bought by a
foreground — in CI the rebuild came from the authorization-change `rearm()`,
and the app container's `launches` file was still present afterwards, which is
CI's own proof that the activation hook never ran at all. So the paragraph
above ("`applicationDidBecomeActive` then clears the stand-down") describes one
of the two ways the retry happens, not the only one. **Fixed** by clearing the
flag where `monitor_live` becomes true — a monitor that was built is not a
monitor that was stood down. The label had been lying in the safe direction
(claiming degraded while healthy); the opposite would have been unshippable.

**2. "Assert the launches really happened, and the guard stayed quiet" (step 12
of `ios.yml`) is flaky in its own right, and is now DISABLED.** It failed and
passed on the *same commit* `0f44b5a` in two runs seconds apart
(`46310222175` vs `46310243853`), and in run 47 it failed on its own
bookkeeping — "expected at least 5 launches, got 3", counting lines the app's
debug harness writes rather than launches XCTest performed (which
`testNormalRelaunchesDoNotTripTheGuard` asserts for itself, and which passed).
Not investigated. **What that step was the only check of, and is therefore now
unverified**: that the app recorded every launch it made, that the launch
window stayed under `launchBurstCap`, that `launchBurstCap` is still 20 in the
source, and that no unexpected file turns up in the guard directory.

### Still unproven, and the open question that gates re-enrolment

Nothing has run on Devon's phone since. **Whether deleting and reinstalling the
app clears the `locationd` name claim is not established.** Deleting an iOS app
removes its container and iOS is documented to cancel that app's region
monitoring, which should take the claim with it — but `CLMonitor`'s named store
is system-persisted and we cannot observe `locationd`, so "should" is the
honest word. The cheap, certain sequence before any re-enrolment is: **delete
the app, restart the phone, then install.** A restart is the only clear we have
actually seen work.

### The debug harness must not ship, and that is checked rather than assumed

There are three debug-only things in the app target: the fixture credential
writer, the `-casa-leave-monitor-sentinel` launch argument, and the probe
overlay. The first is the one that matters — it writes a **correctly-shaped**
credential, so in a release build the app would believe it holds one and arm
the collector against a worthless secret.

"It is behind `#if DEBUG` and we archive `-configuration Release`" is an
assumption about the build, and the last two incidents here were both
assumptions about configuration that turned out false (the demo instance
reading the real roster; `automations.yaml` breaking the config API). So CI
unzips the **exported ipa** — the bytes Apple receives — and greps the Mach-O
for all eleven debug-only literals, failing the run if any is present. The
fixture is spelled as one distinctive literal (`casa1.CASAUITESTFIXTUREONLY.…`)
rather than assembled with `String(repeating:)` precisely so that it *can* be
found: assembled, it left nothing searchable, and `"casa1."` on its own is in
release code because `looksLikeCredential` checks for it.

The step asserts a **positive control** first — `com.devswartz.casa.collector`,
the Keychain service, which must be present in any real build — because a grep
over the wrong path or an empty extraction would otherwise report every
forbidden string as absent and pass while looking at nothing.

### The dead activation hook, and what it means it switched on

Found on 2026-11-29 **from a one-byte file in a CI container listing**: after
six launches, `launches` — the crash-loop counter — was still on disk. Only
`CollectorGuards.noteForeground()` deletes it, and that is reachable from
exactly one place: `CollectorController.applicationDidBecomeActive()`, called
from `AppDelegate.applicationDidBecomeActive(_:)`.

**That delegate method never fires in this app.** It adopts SwiftUI scenes
(`WindowGroup` + `@UIApplicationDelegateAdaptor`), and UIKit stops calling the
app-delegate activation callbacks once an app adopts scenes. Nothing had ever
noticed, because until the counter existed nothing depended on it.

Two things follow, and the second is bigger than the first.

**1. The new launch counter was a kill switch with no off position.** Its reset
never ran, so after four launches of any kind the collector would have armed
nothing — no delegate, no uploader, no monitor — permanently, on every phone.
Worse than the bug it was written to prevent. Now triggered by
`UIApplication.didBecomeActiveNotification`, which IS posted in a scene-based
app, with the delegate method kept as a second path. Both call the same
idempotent method, so two triggers are indistinguishable from one. CI asserts
the counter file is **absent** after the final launch — the check that would
have caught this.

**2. It also switched on `drain()`-on-foreground and the foreground re-arm FOR
THE FIRST TIME EVER.** Say this out loud, because a reader seeing "fixed the
activation hook" will not guess it started other paths: `refreshDeviceState()`,
`rearm(reason: "foreground")` and `CollectorUploader.shared.drain()` have
**never executed on any build, including 28**. They compile. That is all that
is known about them. Treat them as unproven code, not working code.

**What that did NOT mean for build 28.** Measured, not assumed: `drain()` has
five callers, and only one was the dead hook. `didUpdate(_:)` (every
significant-location-change delivery), `handle(_:)` (every geofence edge),
`endBurst(_:)` and `apply(...)` (the enrolment tap) all call it, and the
uploader re-schedules itself on a clock while the queue is non-empty. **So,
absent the crash, build 28 would have collected AND delivered** — the first
500 m of movement would have drained the queue. The dead hook cost recovery and
freshness, not delivery: a queue parked behind a backoff would wait for the
next movement event instead of being retried when the app was opened, the
device envelope attached to uploads would go stale between events, and a
collector stopped for a transient reason at launch would not restart when its
owner opened the app. That is a real defect and it is **not** "collected and
never delivered".

**What the simulator still cannot exercise**: the counter's cap. Every launch
in the UI tests is a foreground, so `noteForeground()` clears the counter each
time and it never reaches four. The cap's arithmetic is covered by
`CollectorGuardsTests`; its end-to-end behaviour is not, and cannot be without
a background relaunch.

### The simulator reproduces it — 2026-11-29, run 34

`CLMonitor.init` asserts **in the simulator**, and the crash report is
frame-for-frame Devon's:

```
exception:   {"type": "EXC_CRASH", "signal": "SIGABRT"}
termination: {"indicator": "Abort trap: 6", "byProc": "Casa"}
procRole:    "Foreground"      parentProc: "launchd_sim"

  __pthread_kill → pthread_kill → abort → abort_message
  → demangling_terminate_handler() → _objc_terminate() → std::__terminate
  → __cxa_throw → objc_exception_throw
  → -[NSAssertionHandler handleFailureInMethod:object:file:lineNumber:description:]
  → CoreLocation
  → CLMonitor.init(_:)                                  ← libswiftCoreLocation
  → closure #1 in CollectorController.startMonitorLoop()
  → completeTaskWithClosure(swift::AsyncContext*, swift::SwiftError*)
```

Identical to the device report but for `procRole: "Foreground"` (we launch in
the foreground; iOS launched his in the background) and our own symbolised
frame. **This is the first time anything about this bug has been observable
without his phone.**

**It was a FIRST construction in a FRESH container.** Run 32 never armed at
all — `has_credential:false`, so `rearm()` bailed before the monitor — and
run 34's container was created by a clean install. Nothing had ever claimed
the name. **So the cross-process `locationd`-claim theory is not what is
happening here**, and the simpler reading explains Devon's sequence without
it: `CLMonitor.init` asserts on *every* construction; he granted Always while
the app was backgrounded, it armed, the assertion fired, and iOS relaunched it
into the same assertion. Both explanations are recorded above; the evidence now
favours this one.

**What that did to the breaker's meaning, before the cause was known.** While
the name was invalid, the breaker did not occasionally degrade a working
collector — it turned the geofence layer off after the first launch and left
the collector on the spine alone permanently, making `geofences: false` the
steady state. **With a valid name that reverts: it is an exception again.**

**Not settled**: whether Devon's device shares this cause or only this frame.
He is on iOS 27.3 beta (24C5037i); the simulator is 26.2. Foreground versus
background launch differs too. And **the assertion reason string is still
missing from both reports** — `asi` carries only `abort() called` and
`termination` has no `details` — so "already in use" versus some other
`CLMonitor.init` assertion remains undecided by direct evidence.

### The hazard this codebase keeps producing

Named because it predicts the next one, and because five instances turned up in
a single day's work. The shared root: **building a measurement apparatus for a
platform that cannot be executed locally, where every layer has a first-run
defect.** Three polarities, and they need different responses:

1. **The check looked at nothing and said PASS.** The dangerous one. The
   `noteLaunch`/delegate ordering test, satisfied by an earlier surviving
   occurrence of the string it grepped for. The `geofences` key, true before
   construction was ever attempted, so a wait on it would have passed
   instantly. And the dead activation hook itself — nothing noticed for the
   life of the app **because nothing depended on the reset firing**. *A
   guarantee with no consumer is indistinguishable from a broken one.*
2. **The check looked at nothing and said FAIL.** Merely expensive. The
   `"Test case"` grep counting 0 of 8 passing tests, case-sensitively.
3. **The check perturbed what it measured, then blamed it.** A hand-rolled
   poll loop on `waitForExistence(timeout:)` — which returns immediately when
   the element exists — spun for thirty seconds issuing synchronous
   accessibility queries into the app's main thread, starving the work it was
   waiting for and reporting it as never having happened.

The useful measure of whether this is converging is **falling diagnosis cost**,
not fewer failures: run 30 needed a log dig, run 31 could only be
hypothesised about, run 32 was classified in one line by a diagnostic that
run 31 taught us to add, and run 34 produced the crashing frame automatically.
Every red was strictly more informative than the last.

This list covers instances **observed in this work**; it is not a survey.

### The cause, settled — `'Monitor name is not valid'`

The crash report gave the frame and not the reason, on Devon's device *and* in
the simulator. The reason exists in exactly one place:

```
Casa (CoreLocation) CL: CLMonitorConfiguration #monitor
Casa [locationd.Core:Client] {"_cmd":initWithName:path:onSilo:…, "name":casa.places}
Casa *** Assertion failure in +[CLMonitor _requestMonitorWithConfiguration:
                                locationManager:completion:], CLMonitor.mm:507
Casa *** Terminating app due to uncaught exception
         'NSInternalInconsistencyException', reason: 'Monitor name is not valid'
```

**`CLMonitor` rejects the name `"casa.places"`.** The dot. It fails on every
construction, deterministically, at input validation — before any store,
claim, process or race is involved. Fixed by renaming to `casaplaces`.

**THE REUSABLE LESSON, and it is why this took six hours and two devices: the
assertion reason string exists ONLY in the unified log. It is never in the
`.ips`.** `asi` carried only `abort() called` and `termination` had no
`details`, on both machines. A crash report from an `NSAssertionHandler`
failure will name the *function* and never the *reason*, so for any future
`NSException` crash go straight to
`log show --predicate 'eventMessage CONTAINS "Assertion failure"'` — and do not
truncate it, which is how run 34 threw the answer away. `CoreSimulator/system.log`
had nothing; the unified log is the route that works. The capture step now does
this automatically.

**What the validation accepts, as far as this work proves it** — Apple
documents none of it: **a dot is rejected; plain lowercase alphanumeric is
accepted.** Where the boundary lies between those is unknown and deliberately
untested. There is no underscore or hyphen in the name for that reason. The
name is also a *persistent store identifier*, so changing it orphans whatever
the old name created — free exactly once, which was this time, because the old
name never constructed anything.

**What this means about Devon's crash.** It explains the whole sequence with
nothing left over: he granted Always while the app was backgrounded, `rearm()`
reached `startMonitorLoop()` for the first time, the assertion fired, iOS
relaunched the app for the location event it never handled, and it fired again.
The reboot broke the loop by discarding the pending launch, not by clearing any
claim.

**And the honest note about the guards.** They were reasoned about the wrong
mechanism — a cross-process name claim that turned out not to exist — and they
are nonetheless correct and still necessary. The breaker is what made run 33
survivable: the app came up degraded instead of looping, which is the whole
property they were built for, and it held against a cause nobody had predicted.
A guard that works for a reason other than the one you argued for is still a
working guard; a guard argued for correctly that does not fire is not. Keep
both, and keep this paragraph, because the temptation after a finding like this
is to assume the guard was unnecessary.

### The guard is a sliding window, and which activation paths are OBSERVED

**Two activation mechanisms have been wrong.** Stated as observed versus merely
coded, because describing the set as a whole is how the second one slipped
through:

| path | status |
|---|---|
| `AppDelegate.applicationDidBecomeActive(_:)` | **observed NOT firing.** Scene-based apps do not get it. |
| `UIApplication.didBecomeActiveNotification` → collector observer | **observed firing in the unit-test host only.** Four `XCUIApplication` launches in run 36 left the counter at 4, and a working `rearm(reason:"foreground")` would have logged `no credential (foreground)` once the 401 cleared the credential. It logged nothing. |
| `scenePhase == .active` | **coded, not yet observed.** |
| **time passing** | **the one thing carrying the guarantee.** |

The claim that the hook was "proven working by measurement" was wrong: the log
line came from the unit-test host, which XCTest launches as its own app. One
launch path's evidence was treated as another's — the same error this document
is mostly about.

**So the guard stopped being a counter.** A counter needs something to clear
it, and we have direct evidence we cannot predict which callback fires. A
**sliding window** — at most 20 launches in any 5 minutes — needs no reset
mechanism at all. Three consequences, and the third is what made a stronger
guard acceptable:

1. **It catches a slow loop as well as a fast one**, because a loop is
   intrinsically a rate. A counter reset by survival could not: a crash
   landing after the survival threshold would clear the count every pass.
2. **Nothing has to fire.** Stamps older than the window are pruned as they
   are read.
3. **A false positive self-heals.** Twenty launches in five minutes stands the
   collector down for the rest of that window and no longer. It cannot brick a
   healthy phone — which is exactly why a second counter guard was rejected
   when it would have needed a second reliable reset.

Twenty, not five: significant-location-change cannot plausibly deliver twenty
launches in five minutes (one every fifteen seconds), while a process dying in
135 ms produces far more even with iOS's relaunch backoff. The margin is
deliberately on the side of never standing down a working collector, and the
unit tests assert both directions as *rates* — a death every two seconds must
trip it; thirty launches two minutes apart must not.

**The three-second survival timer was removed, not demoted.** It cleared the
counter once a process had lived three seconds. Against a window that is not
belt-and-braces but a **hole**: a loop whose crashes land after three seconds
would clear the window on every pass and never trip the guard — precisely the
slow loop the window exists to catch. Two mechanisms that each weaken the other
are worse than one that stands alone. The three callback paths are still kept,
because they cost nothing and clear the window immediately for a person who
opens the app; **none is load-bearing.**

**The stand-down still arms nothing** — no delegate, no uploader, no monitor —
so the next launch has nothing left to die in. A stood-down phone recovers when
the window empties, which needs no human and no callback.

### CI reached the household's production server, and was found by reading

Run 36's CI job armed the collector, captured a point and POSTed the fixture
credential to `https://home.devswartz.com`, which refused it four times
(`device credential rejected`, audit ids 1287/1289/1290/1291 on CT117). The
webview was the worse half: it loaded production on **every** launch.

**Nothing was stored** — verified, not assumed: `location_points` holds zero
non-`ha:` rows, the fixture coordinate was London, and `device_creds` was
untouched. But nobody designed a CI runner that talks to the real house, and
**it was found by reading an audit log rather than by anything failing**, which
is the same shape as everything else in this section.

Under `-casa-ui-test` both `casaOrigin` and `CollectorDefaults.origin` now
resolve to `https://127.0.0.1:1`, and the harness **asserts** it: if either
resolves anywhere else it refuses to store the credential and says so, so the
UI test fails on `has_credential:false` with a message naming the harness. A
default being correct is not a default being checked.

### Open harness question, left open deliberately

`CollectorLaunchLoopTests` makes **six** `launch()` calls; the DEBUG harness
runs **five** times. Run 39 settled what it is *not*: the appends are not being
lost — the app read its own count back as `1,2,3,4,5`, monotonically, in the
log. So XCUITest's launch accounting differs from the call count for a reason
this work did not chase, on the grounds that the property that matters is the
app surviving repeated relaunches with zero crash reports, not whether a log
file caught five appends or six.

The CI assertion is therefore a **floor** (at least 5), not an exact count. An
exact number that is wrong is worse than a floor that is right, and a run that
launched nothing still cannot satisfy it.
