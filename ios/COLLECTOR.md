# casa's own location collector — the iOS half

What the native shell does, what Devon has to tap, and how to tell whether it
is actually working. The design it implements is
`docs/design/collector/proposal.md` and `plan.md`; this file is the operational
half of it and the only thing that needs handing to a person.

**Status: compiles, archives and validates, as of CI run 26 (build 26) on
`main`. Never run on a device.** The cadence and burst-lifetime work of
2026-11-30 (§7), and the wifi work of the same day (§7.6), have not been
through a compiler at all — they were written where Swift cannot be built. See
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
- **Cadence, split by `location_points.trigger`** — and split by it rather
  than guessed at, which is the whole lesson of §7. Expect **~10–20 s between
  `trigger='burst'` points while he is moving**, a minute or so between
  `trigger='slc'` points on the spine alone, `trigger='place'` on each arrival
  and departure, and a 5-minute heartbeat while parked. A column of NULL
  triggers means the phone is on a build older than 2026-11-30.
  **A commute made of `slc` rows, or of `burst` rows five minutes apart, is the
  bug of §7 and not a slow network** — §7.4 has the query and how to read it.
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
- `casa collector: armed (launch)` followed by `burst 1 started (…)` /
  `arrived at …` — it is live. Burst lines carry a generation number since
  2026-11-30, so `burst 7 ended (stalled)` and
  `a late completion from burst 6 was ignored` are both readable as the
  sequence they are.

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
- **The throttle is on the client, and it is SPEED-AWARE.**
  `CASA_LOCATION_MIN_METRES` and `CASA_LOCATION_MIN_SEC` are process-global:
  relaxing them for a dense burst would also admit more jitter from the
  companion app's coarse fixes for the two household members who are still on
  that path and gain nothing. The client rule lives in
  `ios/Casa/CollectorCadence.swift`:

  | the phone is | kept when | in practice |
  |---|---|---|
  | travelling (valid speed ≥ 1.5 m/s) | ≥10 s **and** ≥25 m | ~10 s in a car, ~16 s walking |
  | at rest | ≥60 s **and** ≥60 m | almost never; the heartbeat carries it |
  | either | ≥300 s | the heartbeat, so a red light still reads "alive" |

  A fix whose speed Core Location reports as invalid may only be called
  travelling from a displacement of **≥100 m** — a parked phone's fixes wander
  tens of metres, and inferring motion from that would put the collector on
  the 10-second cadence in a driveway all night.

  Edges (arrival, departure, significant change) are never throttled,
  mirroring the server's own rule that a place change short-circuits
  everything.

  **It used to be ≥60 s AND ≥60 m for everything, which capped the whole
  collector at one point a minute.** See *The five-minute commute* below.
- **Wifi is a tiebreaker and never a verdict.** Being on wifi may only ever
  stop a burst from STARTING, only on a phone that has reported a **valid**
  speed below 1.5 m/s, and only outside every saved place. It may not make a
  travelling phone look stationary, may not suppress an edge, and may not
  shorten or end a burst that is already running. **Cars have wifi hotspots**,
  so any rule that let "on wifi" mean "stationary" would reinstate the
  five-minute commute with the cause moved somewhere nobody would look. §7.6,
  and `CollectorNetworkTests.testCarWifiCannotSuppressADrive`.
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
   enforced in `capture()`, now via `CollectorCadence`. **It was a flat
   "≥60 s and ≥60 m" and that was the 2026-11-30 defect**: a single gate for a
   parked phone and a motorway, whose time half put a hard ceiling of one point
   per minute on the densest trail the app could ever draw. The filter is now
   ≥10 s / ≥25 m while travelling and the old rule while at rest.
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

## 7. The five-minute commute — 2026-11-30

> *"The tracking on the map. I drove to work this morning, and it's only
> showing points every few minutes instead of live tracking."* — Devon,
> 2026-11-30

The collector was delivering. `source = 'casa:ios'` rows exist for the whole
commute. The cadence was the problem, and it was the problem on the good days
too.

### What the data says, and the one thing it cannot say

Every number below is from `location_points` on CT117, `source='casa:ios'`,
times local (UTC−6).

**The server was not thinning anything.** `shouldStore` in `src/people.ts` is
an **OR** — `|Δt| ≥ CASA_LOCATION_MIN_SEC` (60) **or**
`moved ≥ CASA_LOCATION_MIN_METRES` (25). At 25 m/s a phone covers 25 m in one
second, so during a drive **every point the client sends is stored**. What the
table shows is what the client sent. (This is worth stating because "the
server ate them" is the first cheap explanation and it is wrong.)

**The 60-second client gate is visible in the data, hitting its floor.** The
two evening drives:

```
18:12:27  gap 61   acc 2.2   spd 19.7
18:13:28  gap 61   acc 2.3   spd 20.5
18:14:28  gap 60   acc 2.2   spd  8.9
18:15:29  gap 61   acc 2.7   spd 18.3
...
20:01:28  gap 60   acc 14.3  spd 32.7
20:02:29  gap 61   acc  4.3  spd 33.6
20:03:29  gap 60   acc 22.9  spd 34.4
20:04:30  gap 61   acc  2.1  spd 20.4
```

A run of gaps pinned to 60–61 s is not a delivery rate; it is a **gate**. The
stream was delivering faster than that and `capture()` was throwing the rest
away, because the rule required ≥60 s. **So on the evening Devon describes as
working, the collector was already at its ceiling. One point per minute was
the best this app could do with everything healthy** — 1.5 km of road between
dots at motorway speed. That is the defect, and nothing about it is
intermittent.

**The morning commute never reached that floor.**

```
05:14:55            acc 2.0   spd 13.6   crs 127
05:19:56  gap 301   acc 2.1   spd 26.8   crs  91
05:24:56  gap 300   acc 2.1   spd 25.1   crs  91
05:29:56  gap 300   acc 2.0   spd 15.0   crs  88
```

Under the old rule, **any** input ≥60 s apart with ≥60 m of movement was
kept — so the gaps in a healthy stretch equal the input intervals. 301/300/300
therefore means the input itself arrived about once every five minutes. The
gate was not what thinned this stretch; there was nothing to thin.

**And here is what the server data CANNOT say: which layer that input was.**
Both readings fit:

- a running burst whose `CLLocationUpdate.liveUpdates()` stream was
  duty-cycled by iOS down to ~5-minute delivery, or
- no burst at all, and the significant-location-change spine alone — whose
  documented floor is *also* about five minutes.

Accuracy does not settle it. 2.0 m looks like GPS, but forced spine points in
the same dataset range from 2.0 m to 67.9 m, so a 2 m fix proves nothing about
which layer produced it. **At the time, `CollectorFix.trigger` was not on the
wire** — "provenance a client can choose is not provenance" — so the one
column that would have answered it in a single query did not exist. That is
why this cost a morning, and **it is why the morning of 2026-11-30 itself
stays unestablished: the evidence that would settle it was never recorded and
cannot be recovered.** §7.3 puts `trigger` on the wire so the NEXT commute is
decidable; it does nothing for this one.

**What IS certain from the sub-60-second gaps.** The data also contains gaps of
27, 48, 54, 56, 57 and 58 s. A non-forced burst point could not be kept at
under 60 s under the old rule, and timestamp rounding moves a gap by at most
±1 s. So those points are **forced** — `slc` or `place` — interleaved with
the burst's own. The spine was contributing points at around a minute while
driving, which is more often than Apple documents.

### 7.1 A burst was being held open in the driveway

Arming the spine delivers a fix almost immediately, and `didUpdate` treated it
like any other significant change: it started a burst. Devon switched the
collector on at 17:30 on 2026-11-29 while at home — and the trail then shows a
point every ~300 s, **with no speed at all**, until 18:08. The same shape
appears at home from 21:35 to 22:13 and at `wolffs` from 18:21 to 18:31.

Nothing else in this app can produce a point from a stationary phone:
significant-location-change needs movement, and the geofences need an edge. So
those are burst heartbeats — a `CLBackgroundActivitySession` with the GPS open,
running its full 45 minutes, in a driveway. Twice.

`capture()`'s rest branch kept the cost down to one point per five minutes, so
nothing looked wrong in the trail. The cost was battery and the blue indicator,
which is the half of the budget that is not allowed to move: **driving dense is
acceptable, idling dense is not.**

`CollectorCadence.shouldStartBurst(speed:insideAKnownPlace:)` now gates it. A
travelling speed always earns a burst; without one, a fix inside one of casa's
own places does not, because the departure geofence is the thing that starts
the burst when he actually leaves. A speedless fix in open country still earns
one — that is a phone iOS relaunched mid-journey, and refusing it would lose
the shape of exactly the drive the burst exists for.

### 7.2 What changed, and the new cadence rule

- **`CollectorCadence`** — the thinning rule, extracted from the controller so
  that something other than a phone can check it. ≥10 s **and** ≥25 m while
  travelling, the old ≥60 s / ≥60 m while at rest, a 5-minute heartbeat either
  way. See the table in §4.
- **`CollectorBurstState`** — the burst's lifetime as a value with a
  **generation** on it. The old `burstFinished()` guarded on `burstTask != nil`,
  which asks *is some burst running*, not *is the burst I belong to still the
  current one*. `CLLocationUpdate.Updates` is not documented to honour task
  cancellation promptly, and the loop's own `Task.isCancelled` check can only
  run when the stream next yields — so a task cancelled by `endBurst` can wake
  up an unbounded time later and end **the burst that replaced it**, dropping
  the collector onto the spine with nothing logged as a failure. Not observed
  on a phone; a logic defect, now unreachable, and pinned by
  `testALateCompletionFromAnEndedBurstCannotEndTheOneThatReplacedIt`.
  *(The mirror-image race everybody suspects first — that the Task body could
  run before `burstTask = Task { … }` assigned it, poisoning the slot with a
  finished task forever — **cannot happen.** `Task.init` is
  `@_inheritActorContext`, so a Task created in a `@MainActor` method runs its
  operation on the main actor and cannot begin until that actor is next free,
  which is after the synchronous `startBurst()` has returned.)*
- **A watchdog.** A burst whose stream has gone quiet is indistinguishable from
  a healthy one: the task is alive, the session is alive, `bursting` says true,
  and only the spine is still producing points. A task started with each burst
  checks every 60 s whether anything — a location, a stationary flag, an
  authorization signal — has arrived in the last **600 s**, and restarts the
  burst if not. Ten minutes, not one, because `liveUpdates()` is allowed to be
  sparse and the 2026-11-30 evidence is consistent with 5-minute delivery; a
  watchdog that fires inside that window would rebuild a working session all
  day. Bounded to **two** restarts, and any live update buys the budget back.
- **The 45-minute cap rolls over.** It used to just stop, so a journey longer
  than 45 minutes finished on the spine alone — five-minute dots, the exact
  symptom being fixed. It now ends and immediately restarts while the phone is
  still moving, which is only safe because of the generation.
- **Points are drained while the burst runs**, at most once every 30 s. Nothing
  used to drain between geofence edges and significant changes, so a drive with
  neither arrived in one lump when the car stopped. A dense trail that lands
  all at once is not live tracking either.
- **Wifi became a tiebreaker** on the burst-start decision, and nothing more:
  `shouldStartBurst` gained an `onWifi` argument that is read only after
  `travelling(speed:)` has already said no, and only for a phone reporting a
  **valid** speed below walking pace. The network's name is read on the device,
  hashed, matched against networks learned inside saved places, and reported as
  one boolean — it is deliberately NOT a decision input. §7.6 is the whole of
  it, including why ending a running burst on wifi was considered and declined.
- **`liveUpdates(.automotiveNavigation)`** when the phone is already moving at
  ≥5 m/s, instead of the implicit `.default`. **This is the one change here
  whose effect nobody on the Linux side can measure**, and it is the one that
  would actually explain the morning if the burst *was* running: `.default` is
  the most aggressively power-managed configuration there is. The
  configuration is fixed for the life of a stream, which is why it is chosen
  at `startBurst` and re-chosen when the cap rolls over.

**Battery.** The GPS is already on for the whole of a burst; cadence changes
what is written and uploaded, not what the radio does. A 20-minute commute goes
from ~20 points to ~120, and a day of ordinary use from a few hundred to
roughly 650 — still under the "a day of dense collecting is ~1500 points" the
queue was sized for, still one upload per 30 s at worst, still ≥10 chunks a
pass. The driveway burst in §7.1 is removed, which is a battery *saving* and a
larger one than the denser trail costs. The at-rest branch is the old rule
unchanged, asserted as such by
`testAParkedPhoneIsNoDenserThanItWasBefore` — it compares the two rules rather
than a constant, so "nothing got more expensive while parked" is a test and not
a claim.

### 7.3 The device envelope now carries the collector's own state

`CollectorUploader.body(for:)` has always sent a `device` envelope beside each
batch. It carried `authorization`, `precise`, `battery_state` and `queued`, the
server ignored it, and **none of it could answer the only question that
mattered on 2026-11-30.** It now carries, as a fixed contract the server half
is written against:

| key | type |
|---|---|
| `collector` | `"casa:ios"`, constant |
| `bursting` | bool |
| `burst_started_ts` | epoch **seconds** integer, or null |
| `burst_reason` | short string, or null — e.g. `"left home"`, `"significant change"`, `"45 minute cap, still moving"`, `"restarted after a stall"` |
| `spine` | bool — is significant-location-change armed |
| `launches` | integer — `CollectorGuards.launchesInWindow()` |
| `last_trigger` | `"burst"` \| `"slc"` \| `"place"` \| `"departure"` \| `"foreground"` \| `"wake"`, or null |
| `network` | `"wifi"` \| `"cellular"` \| `"other"` \| `"none"`, or null |
| `network_known` | bool — has `NWPathMonitor` produced a path yet |
| `network_at_place` | bool, or null — is this wifi network one learned inside a saved place |

Two mechanical notes for anyone editing this:

- **The nulls are added in the uploader, not where the envelope is written.**
  The envelope is carried in `UserDefaults`, which is a property-list store: a
  dictionary containing a nil or an `NSNull` cannot be written at all, and the
  failure is **silent** — the old value stays and the batch reports stale
  state. So the controller omits a key it has no value for and
  `body(for:)` puts the JSON `null` in on the way out for the three nullable
  keys. `bursting`, `spine` and `launches` are left ABSENT rather than
  defaulted — the server half reads booleans as strictly tri-state so that
  "did not say" and "said false" stay different facts, and inventing a `false`
  here would be exactly the conflation it is guarding against.
  `refreshDeviceState()` always writes all three, so absence only happens for
  an envelope an older build left in UserDefaults across an upgrade.
- **It is diagnostic and nothing may depend on it.** No authorization, minting
  or acceptance decision reads any of it. It is a client's self-report, which
  is precisely why it is allowed to be this detailed.

**Each point also carries its own `trigger` now**, and the two answer
different halves. Per point:

| key | type |
|---|---|
| `trigger` | `"burst"` \| `"slc"` \| `"place"` (and since 2026-12-14 `"foreground"` / `"wake"`, see §11) — the value `CollectorFix.trigger` already held |

The envelope's `last_trigger` is the batch's last word, which is what you want
when a batch is a backlog and the question is what the phone is doing *now*;
the per-point `trigger` is what each fix actually was, which is what tells **"no
burst ran"** apart from **"a burst ran and its stream was duty-cycled"**. The
server stores it in a new nullable `location_points.trigger`, added by
`ALTER TABLE … ADD COLUMN`, so existing rows stay NULL and nothing re-derives.

**Why this was the right call and the old reasoning was wrong.** The note on
that property used to say it was local-only "because provenance a client can
choose is not provenance". That is still right about `source` and it was wrong
about this. `source` is an AUTHORITY claim — whose trail is this, may it be
written — and must stay the server's to make. `trigger` is a DIAGNOSTIC claim
about the client's own machinery, which **only the client can possibly know**. A
phone lying about it can mislead a diagnostics page and nothing else.

**It is load-bearing in neither direction.** The server tolerates the key being
absent, because older builds do not send it — and the ingest route reads named
fields off each point (`pt?.lat`, `pt?.accuracy`, …) rather than validating a
schema, so an unknown key was always ignored rather than refused. The client
never reads it back off the wire. It does not go through `UserDefaults` either:
it is per point, so it never meets the plist-cannot-hold-`NSNull` problem the
envelope does.

### 7.4 What settles the open question — now a SQL query, not a Mac

The question left open is whether the morning's five-minute input was a
duty-cycled burst or the spine alone. **For 2026-11-30 itself it stays open and
always will**: the column that answers it did not exist when those rows were
written, and nothing can reconstruct it from what was stored. What changed is
that the next commute is decidable, and Devon drives one every weekday.

1. **The database, from a build carrying `trigger`.** This is now the primary
   path and it needs no phone in hand and no Mac:

   ```sql
   SELECT datetime(ts/1000,'unixepoch','-6 hours') AS local,
          ts/1000 - LAG(ts/1000) OVER (ORDER BY ts) AS gap_s,
          trigger, round(accuracy,1) AS acc, round(speed,1) AS spd
   FROM location_points
   WHERE person='devon' AND source='casa:ios' AND ts > ?
   ORDER BY ts;
   ```

   Read it like this. A commute of `trigger='slc'` rows means **no burst ran** —
   the burst machinery is the thing to fix, and the cadence rule in §7.2 will
   not have helped Devon at all. A commute of `trigger='burst'` rows still
   ~300 s apart means **a burst ran and its stream was duty-cycled** — the
   cadence rule is not the constraint either, and
   `liveUpdates(.automotiveNavigation)` is the next lever. `trigger='burst'`
   rows ~10 s apart means it is simply fixed. **Rows with `trigger` NULL are
   from a build older than this change, not evidence of anything.**

   Pair it with the envelope for the same window: `bursting`, `burst_reason`
   and `spine` say what the machinery believed about itself while those points
   were being posted, and `spine = false` on its own would explain a thin
   trail.
2. **The unified log, now the second path rather than the only one.**
   `log show --predicate 'process == "Casa"' --last 2h` on a Mac with the phone
   attached. Every burst start, end, stall, late completion and live-update
   failure in this file is an `NSLog`, and `log show` is the only place they
   survive — the decisive evidence for the 2026-11-29 crash existed **only**
   there and never in the `.ips`. Reach for it when the database says a burst
   ran and you need to know what the stream was doing inside it.
3. **`burst_stalls` on the person card.** Non-zero means the watchdog had to
   heal the collector, which is the collector saying out loud that it degraded
   rather than absorbing it quietly.

### 7.5 What these changes do NOT prove

The cadence rule and the burst lifetime are arithmetic and are pinned by
`ios/CasaTests/CollectorCadenceTests.swift` (17 tests); the wifi rule, the
envelope's null handling and the place-network store are pinned by
`ios/CasaTests/CollectorNetworkTests.swift` (18 tests, two of which SKIP
rather than fail where there is no usable keychain). They were written on a
box with **no Swift toolchain**, so they have never been executed anywhere but
CI, and the "watch it fail, then watch it pass" step was done **by
construction** rather than by running it: `CollectorCadence.beforeTheCadenceFix`
preserves the old tuning as a value, and
`testTheOldRuleCouldNotDrawATrailDenserThanOneAMinute` asserts what it could and
could not do, so neither direction of this change can be reverted with the
suite still green. That is weaker than a red-then-green test and it is said
here rather than implied by a green tick.

Nothing here has been on a phone. Specifically unproven: the delivery rate of
`liveUpdates()`, whether `.automotiveNavigation` changes it, whether
`CLLocationUpdate.Updates` honours task cancellation, and whether the watchdog
ever fires. All four need a device.

### 7.6 Wifi — and why cars are the whole problem

> *"Does it know when it's on wifi, to save battery?… I think wifi may be
> useful - let's add it."* — Devon, 2026-11-30

**The gap it fills is not "am I home".** The saved-place geofences answer that
already, and they answer it for work too — `insideAKnownPlace` is the existing
half of `shouldStartBurst`. The hole left open on purpose was *a slow fix in
open country still earns a burst*, because that is usually a phone iOS
relaunched mid-journey. The phone **parked somewhere that is not a saved
place** — a shop, a friend's house, a trailhead — falls into the same branch
and gets 45 minutes of GPS for nothing. "On wifi and reporting itself at rest"
is a good proxy for exactly that case.

#### The trap, which is the whole risk of this change

**Cars have wifi hotspots.** So do buses, trains, and the passenger's phone in
the next seat. A phone on a car's hotspot is *on wifi at 25 m/s*. If "on wifi"
were ever allowed to mean "stationary", the five-minute commute of this very
morning comes straight back — and the next report of it would look identical
to the one that was just fixed, while the cause had moved somewhere nobody
would look. That is a worse outcome than not having the feature.

So the rule, in order, and the order **is** the design:

1. `travelling(speed:)` returns **first**. A travelling phone earns its burst
   before wifi is read at all. The speed/displacement test wins outright.
2. A saved place still declines, exactly as before. Wifi changes nothing there.
3. Wifi may decline only for a phone that has **positively reported itself at
   rest** — a *valid* speed below 1.5 m/s. An absent or invalid speed is an
   **absence of evidence**, not a judgement of "not travelling", and that is
   where the trap lives: the fix iOS hands a relaunched app mid-drive carries
   no usable speed and may well be on the car's hotspot. **That case behaves
   exactly as it did before wifi existed.**
4. Wifi never suppresses an edge (arrivals, departures and significant changes
   are `forced: true` and never consult it), and never ends, shortens or
   prevents a **running** burst.

`CollectorNetworkTests` pins all four, headed by
`testCarWifiCannotSuppressADrive`: "on wifi, 25 m/s" through the real decision
function, asserting the burst is still armed inside and outside a place, that
the answer is identical with and without wifi at every travelling speed, and
that the dense ≥10 s / ≥25 m branch still applies. Two siblings cover the
nastier shapes — a *learned* place network at 25 m/s, and a speedless fix on
wifi in open country.

#### Should a running burst end when the phone goes stationary-on-wifi? No.

Three reasons, in order of weight, and the decision is recorded in a comment
on `noteStationary` so it is not re-litigated by accident.

1. **That is the one path where a moving phone is already inside a burst**, so
   it is the one path where "on wifi" could end a drive. A car at a long red
   light on its own hotspot, a train in a tunnel, a bus in traffic — each
   reports itself stationary for a while, on wifi, mid-journey. The asymmetry
   decides it: declining to *start* a burst saves up to 45 minutes and risks
   nothing, because the departure geofence and the next significant change
   both still start one. Ending one early saves only the remainder and risks
   the rest of a drive.
2. **The path it would hang off looks dead.** `stationarySince` needs
   `update.isStationary` true twice, 300 s apart, with no intervening
   non-stationary update — and on 2026-11-29 a burst survived **38 minutes** in
   a driveway and was ended by the 45-minute cap, not by this. Whether iOS
   never set the flag or the grace kept being reset **is not established and
   cannot be established here**. Nothing was built on it. If it is revisited
   with a device, prove first that `log show --predicate 'process == "Casa"'`
   contains `burst N ended (stationary)` for a phone parked outside a saved
   place; until that line has been seen, that path is not a foundation.
3. There is no battery left to win: the 45-minute cap already bounds a leaked
   burst and only rolls over while `travellingNow()` is true.

#### The network NAME — the entitlement, and why the name never leaves the phone

Interface type needs nothing. The network's **name** needs
`com.apple.developer.networking.wifi-info` (ACCESS_WIFI_INFORMATION on the App
ID in Apple's portal) plus location authorization, which the collector holds as
Always. It is declared in `ios/project.yml` under
`targets.Casa.entitlements.properties`, because XcodeGen **generates**
`Casa/Casa.entitlements` from that block and there is no checked-in file to
edit. Read with `NEHotspotNetwork.fetchCurrent`; `CNCopyCurrentNetworkInfo` is
deprecated and returns nil on current iOS even with the entitlement.

**A build signed without the capability does not fail.** `fetchCurrent` simply
answers nil, which the collector already treats as "cannot say" — never as
"not home". Same for the simulator, and for a phone that has not yet been
re-provisioned.

**There is no new permission prompt, so nothing is added to §1.** iOS gates the
network name on the entitlement plus the location authorization the collector
already holds; it does not ask the user again. If Devon sees a new prompt after
this build, that is a finding and not an expectation.

**casa never learns the household's network names, and neither does this
repo** (which is public). The design is **on-device learning, per place**:

- When the phone is inside a saved place's geofence, on wifi, and not
  positively travelling, it records that network against that place as
  `SHA256(salt ‖ ssid)` truncated to 128 bits. The salt is 32 random bytes
  generated once and kept in the Keychain beside the collector credential,
  with the same `kSecAttrAccessibleAfterFirstUnlock` accessibility — a geofence
  wake happens with the phone locked in a pocket, and a salt that could not be
  read then would silently stop all matching.
- Seeing that hash again later is evidence of being at that place. Up to four
  networks per place (a 2.4 and a 5 GHz name, a guest network), newest first,
  so a router swap pushes the dead one out by itself.
- **Only a boolean ever goes on the wire**: `network_at_place`. No name, no
  hash, no place id.
- `apply(enabled: false)` forgets all of it, salt included. A deleted place
  takes its networks with it.

Chosen over a configured home SSID on the server because that needs a config
edit, puts a network name in reach of a public repo, only ever covers home, and
breaks the day Devon changes his router. **How much the hash is worth, said
honestly:** SSIDs are low-entropy, so anyone holding *both* the salt and the
hash can confirm a guess. It is not protection against the owner of the device
and does not pretend to be. What it buys is that the artefact in `UserDefaults`
— the thing that lands in a backup or a container dump — is not a readable list
of the household's networks. The real protection is architectural: the name
never goes on the wire at all.

#### `network_at_place` is reported and is NOT a decision input

Deliberate, and the reason is the trap again. **A car parked in Devon's
driveway is inside the home geofence**; with its hotspot on and the phone
joined, the store learns the car's hotspot as a "home" network, and no hash can
tell it from the house router. Letting that suppress a speedless mid-drive fix
would reinstate the 2026-11-30 bug exactly.

It could not help anyway: a learned place network is a strict **subset** of "on
wifi", so every case it would decline is declined already by rule 3 above; and
*requiring* it would narrow the suppression to uselessness, since a shop's wifi
is not a learned place network and the shop car park is the whole gap.

So **the geofence wins wherever the two disagree, by construction rather than
by a tiebreak** — the geofence is the only one of the two wired into a decision
at all. A learned network cannot create an edge, cannot suppress one, and
cannot claim a place the geometry denies. Promoting it to a decision input needs
evidence from the server data first: a week in which `network_at_place` is
never true on a `trigger = 'burst'` row during a drive. That would be a
signature change on `shouldStartBurst`, which is visible in review.

#### What §7.6 does not prove

Nothing here has been on a phone, and nothing here has been through a Swift
compiler. Specifically unproven and needing a device: that `NWPathMonitor`
delivers a path early enough in a background launch to be useful at all (the
collector may live ~135 ms, and "no path yet" is the designed answer when it
does not); that `NEHotspotNetwork.fetchCurrent` answers at all once the
capability is live; that the Keychain salt is readable on a locked-phone
geofence wake; and whether a learned network ever turns out to be a car's
hotspot in practice. The envelope keys are what make all four answerable from
the database rather than from a Mac.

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

## 8. Drive detection — 2026-11-30 (branch `drive-detection`)

Three changes Devon approved, after a day in which bursts failed to start on
three of five drives, one burst sat parked at Work for 94 minutes past a
45-minute cap, three geofence edges left no row, and the server could not say
why about any of it. Decisions live in `CollectorBurstPolicy.swift` (pure,
pinned by `CasaTests/CollectorBurstPolicyTests.swift`); the controller gathers
inputs, applies the answer, and records it.

### 8.1 What the data showed (read-only, `casa.db`, local = UTC-6)

- **The 94 minutes at Work were the stationary end being unreachable.**
  Apple's live updates send ONE `isStationary == true` update when they pause
  and then nothing until the device moves (WWDC23 session 10180, quoted in the
  controller). `noteStationary` needed a SECOND one 300 s later, so it never
  fired. The silence then tripped the watchdog's stall path, which restarted
  the burst — and every `startBurst` armed a fresh 45-minute cap, so the cap
  never bound. And all three timers were `Task.sleep`s, which do not run while
  the app is suspended. The burst rows at Work are 5–31 min apart with no
  speed: a session repeatedly resumed and paused, not a GPS left on.
- **The missing edges were dropped ON THE PHONE.** `captureCurrent` used the
  cached `manager.location`, which right after a significant change is the fix
  just enqueued; `CollectorStore.append` drops any fix whose second is not
  newer than the last one enqueued. Home exit (SLC 15:32:51), YMCA (SLC
  15:37:52) and Home arrival (SLC 16:22:55) each coincide with an SLC row and
  have no `place` row. The server's `UNIQUE(person, ts, source)` collision is
  real in principle (the client rounds to whole seconds) but the client
  watermark drops the duplicate first, so it is never reached. Fixed by
  recording every edge as a telemetry event first, and by using a cached fix
  only when it is fresh and newer than the watermark, otherwise requesting one.
- **Every place was re-added with `assuming: .unsatisfied` on every rearm**,
  which resets it, so a phone sitting inside Work got a fresh "arrival" on each
  foreground (12:44:53 at Work has that shape). Unchanged conditions are now
  left alone.
- **The missed bursts (14:19, 15:32, 16:17) are NOT explained by the decision**
  — the policy test `testTheThreeMissedWakesWouldAllHaveStarted` says start on
  each. What the rows do show: during each dead window the SLC fixes are
  GPS-grade (2.0 m, valid speed), so a GPS session existed while nothing
  reached the app; and the burst that finally ran at 14:30:02 is ~10 min after
  14:19:01, i.e. the stall RESTART. Apple says a new `CLBackgroundActivitySession`
  can only be STARTED in the foreground; from the background only a running one
  can be continued (WWDC23 10180; Apple engineer, developer forums thread
  767460). That fits, and is unproven. The telemetry below is built to settle
  it: iOS 18's `insufficientlyInUse` is recorded per burst as `burst_diag`.

### 8.2 The departure geofence

A circle around wherever the phone settles: a burst ending stationary /
motion-stationary / at the cap / on arrival, a refusal that judges the phone at
rest, an arrival, a foreground. Exiting it starts a burst at once. One
condition under the fixed identifier `casadeparture` (plain lowercase, the only
character class proven safe for CLMonitor), replaced at each resting spot.

- **Radius 150 m**, widened to twice the anchor's accuracy, capped at 400 m; no
  anchor from a fix worse than 200 m. 150 m matches casa's one place radius,
  stays clear of the ~100 m floor below which region monitoring is unreliable
  and a parked phone's jitter makes false exits (each one a GPS session), and
  still fires well before the significant-change spine's ~500 m.
- **Region budget 20**: one reserved for departure, the saved places get 19,
  nearest the phone first when there are more. `insideAKnownPlace` still uses
  every saved place (geometry has no budget).

### 8.3 Motion

`CMMotionActivityManager.queryActivityStarting` on every wake (the coprocessor
log is readable from a background wake; live activity updates are not),
summarised by the pure `CollectorMotionSummary`:

- **automotive**: an automotive activity at medium/high confidence in effect at
  any moment in the last 120 s. Starts a burst; outranks a saved place and
  outranks wifi. A stopped car (`automotive && stationary`) is automotive.
- **sustained stationary**: an unbroken medium/high, non-automotive,
  non-moving run reaching now, at least 300 s long. Refuses a start; ends a
  burst — but never in a session's first 300 s (the classifier lags the car),
  and never against a valid travelling speed.
- Prompting only in the foreground. Denied / restricted / unavailable /
  undetermined degrades to exactly the pre-motion rule (a test enumerates the
  equivalence) and is reported as `motion` on the envelope, on every event, and
  as a note on the Lab card. `NSMotionUsageDescription` is in Info.plist and a
  unit test reads it from the BUILT bundle.
- **The car-hotspot rule is unchanged**: speed is read first and wins; wifi is
  read last and only on a valid resting speed.

### 8.4 Telemetry: `collector_events`

Every decision goes to the server as `events` beside the points (an
events-only batch is now accepted; nothing-at-all is still 400). Kinds:
`burst_start` (reason: departure_exit, left_place, speed, motion_automotive,
speed_unknown, slow_outside_places, restart_*, foreground_*), `burst_refused`
(already_running with `age` = seconds since its last live update,
inside_place, motion_stationary, wifi_at_rest, not_always, invalid_fix,
answering_request), `burst_end` (stationary, motion_stationary, cap,
cap_rollover, stall, no_first_update, stalled_out, arrived, stream_ended,
stopped), `burst_error`, `burst_diag`, `burst_paused`/`burst_resumed`, `edge`
(arrive/exit/departure_exit/unmonitored), `departure_armed`/`departure_unarmed`,
`location_error`. Points carry `burst` (the burst's start, epoch seconds).

```sql
-- Why didn't a burst start at T? (ts is phone ms)
SELECT datetime(ts/1000,'unixepoch','-6 hours') t, kind, reason, burst,
       round(speed,1) spd, age_sec, motion, motion_access, place
  FROM collector_events
 WHERE person = 'devon' AND ts BETWEEN :T_ms - 600000 AND :T_ms + 600000
 ORDER BY ts, id;
```

Deploy order: **server first.** An events-only body sent to an older server is
a 400, which the client treats as permanent and drops.

## 9. The first drive on build 61 — 2026-12-01 (branch `burst-service-session`)

Read-only from `collector_events` / `location_points` on CT117, local = UTC-6.

### 9.1 What the data showed

- **05:39:06, 13.4 m/s, ~350 m from home, one second:** `burst_start speed`,
  then CLMonitor's `edge arrive home` ended it at age 0, `burst_start
  left_place` began another under the same id (ids are start-seconds), and the
  stream's first update said `burst_diag service_session_required`.
- **05:44 / 05:49 / 05:54:** significant-change wakes at 26–28 m/s each logged
  `already_running` with **`age` 0**, and no point carried the burst's
  `burst` trigger. Each wake did run the wall-clock review. It found nothing
  wrong because liveness was *any* yield, and a location-less update evidently
  arrived on each wake. At 07:28:32 a location-less yield is on record outright:
  `burst_resumed` with no fix, which also cancelled a pause at Work. So the
  watchdog did not "fail to fire". It ran, and it was lied to. Its 60 s tick
  does not run in a suspended app, but every wake reviews regardless.
- **06:55:04 (app opened at Work), and again at 07:22:32:** `burst_start
  speed` at **15.1 m/s, at 05:54's coordinates**. That was the cached 05:54
  motorway fix, which iOS hands a relaunched app when the spine is armed. The
  woken fix counted "whatever its age". Burst 1796129704 then ended on a
  genuine late `arrive work`. In the same second, an hour-late `exit home` and
  the old departure circle's exit started **burst 1796129705**.
- **Burst 1796129705 never ended in the data.** There is no `burst_end` and
  no point is tagged with it. The next event, at 07:22:32, is a fresh
  `burst_start` with no `already_running`, which needs `burst.running == false`.
  `endBurst` always records, so the process died between 06:55 and 07:22 and
  took the burst with it. This build cannot prove that, and the next one can:
  `session_held` is recorded once per process launch. The burst at 07:22
  (1796131352) paused at 07:24:19. A location-less yield un-paused it at
  07:28:32. As of 07:29 it was still open at Work.

### 9.2 What changed

1. **A long-lived `CLServiceSession(authorization: .always)`, held whenever
   the collector is armed**, plus a per-burst one layered on it. Sources and
   reasoning are in `CollectorController.holdServiceSession`. In short, WWDC24
   10212 says Always "will only be effective when you hold one of these, and
   you can only start holding one when your app is in the foreground", and
   that without one "liveUpdates and CLMonitor.events won't yield results when
   it is not in use". Apple's "Handling location updates in the background"
   says to "recreate the CLServiceSession immediately upon launch in the
   background". So the session is taken in `rearm`, which runs synchronously
   from `didFinishLaunching`. A per-burst session alone could not work, because
   bursts begin in background wakes. Its diagnostics are recorded as
   `session_diag`. `session_held` and `session_released` mark its life.
2. **A stale arrival is ignored while the phone is plainly not arriving**
   (`CollectorBurstPolicy.arrival`). The edge is ignored when the freshest fix
   is no more than 60 s old and either has a valid speed above 5 m/s
   (`edge ignored_moving`) or lies outside the place by more than its own
   accuracy (`edge ignored_outside`). An ignored edge does not end the burst,
   move the departure circle or teach a network. With no fresh fix the edge is
   honoured as before, so a late edge at a stopped phone still ends a burst.
   Motion `automotive` is deliberately not an input, because a car in the
   driveway is automotive.
3. **Only a location is liveness**, and the stall threshold is 90 s (was
   600 s). A burst with no location for 90 s that is not paused is restarted
   on the next wake, bounded by the stall budget and then `stalled_out`. So
   `already_running` is now only recorded for a burst that has delivered a
   location in the last 90 s, or one that is inside its pause grace. A
   location-less update can no longer clear a pause.
4. **A stale wake fix starts nothing.** A significant change whose fix is
   more than 120 s old is refused as `stale_fix`, and does not arm the
   departure circle. Every speed the policy reads must now be fresh. "Where is
   the phone" reads the newest fix seen from any source, because the live
   stream does not update `manager.location`.

Not changed, still open: a stale **exit** edge, like 06:55's `exit home`,
still starts a burst. Exits are rule 1 and nothing approved demotes them. The
review then ends such a burst on its own evidence, provided the process lives.
No classic `startUpdatingLocation` anywhere.

## 10. Health with every contact, the check-in probe, and the BG refresh fallback (2026-12-04)

A parked phone arms a 150 m departure circle and then stays silent, by
design. That silence is the battery saving, and it stays. Before this change
the server could not tell a phone at rest from one that cannot report. This
section adds that distinction without adding a heartbeat timer. The audit
behind it is `docs/heartbeat.md`.

**Health on every batch.** `refreshDeviceState` merges
`CollectorHeartbeat.health(...)` into the device envelope. It adds
`low_power`, `background_refresh` (`available` / `denied` / `restricted`),
`battery_level` (0–100, omitted when unknown), `geofences`, and
`departure_lat`, `departure_lon` and `departure_armed_ts` (omitted when the
circle is unarmed). The existing `battery_state`, `departure`,
`departure_radius`, `regions`, `authorization` and `precise` are unchanged.
`completedDeviceEnvelope` adds `heartbeat: 1` and `app_version`
(`"1.0.2 (80)"`) on the way out. They describe the binary that is posting,
so an envelope an older build left in UserDefaults cannot claim them. The
presence of `heartbeat` is how the server knows a build answers check-ins.

**The probe.** The server sends, rarely, a background push with apns-priority
5:
`{"aps":{"content-available":1},"casa":{"kind":"checkin","ref":"<id>"}}`.
It sends one at most every few hours while the phone rests, backing off, and
also when someone opens the Map. `AppDelegate.didReceiveRemoteNotification`
still reloads the widgets. For a check-in push it then calls
`CollectorHeartbeat.checkIn(reason: "push", ref:)`:

1. `CollectorController.prepareCheckin` re-arms, which is idempotent, and
   heals the departure circle if it should be armed and is not. That costs at
   most one `requestLocation()` and a 10 s wait.
2. It posts one points-less batch, `{"events":[{"id","ts","kind":"checkin","reason","ref"?}],"device":{…}}`,
   to `POST /api/v1/ingest/location` with the device credential. This is a
   direct data task, not the uploader's queue.
3. It completes with `.newData` on 2xx, `.failed` otherwise, and always
   within 25 s. With no credential it sends nothing and answers `.noData`.

Older builds only reload widgets and send nothing, which is expected. Their
envelopes lack `heartbeat`.

**The BG refresh fallback.** `BGAppRefreshTask` with identifier
`com.devswartz.casa.heartbeat`.

- It is registered in `didFinishLaunching`, before it returns.
- It is scheduled about 4 h out (`earliestBeginDate`) whenever the app
  backgrounds, and again at the start of each run. Without a credential
  nothing is scheduled.
- Each run sends a `bg_refresh` check-in and runs the same self-heal. It has
  an expiration handler and calls `setTaskCompleted` exactly once.
- Info.plist gains `fetch` in `UIBackgroundModes` and
  `BGTaskSchedulerPermittedIdentifiers`. If the plist lacks the identifier,
  registering it is an uncaught exception at launch.

**iOS limits.** These shape how the server should read silence:

- Silent pushes are throttled, coalesced and deferred by iOS. Delivery is
  best-effort, never guaranteed.
- `earliestBeginDate` is a floor. iOS runs the refresh when it chooses, based
  on usage, and sometimes not at all.
- Neither runs for an app the user force-quit until it is opened again.
- Low Power Mode and Background App Refresh being off suppress both. That is
  why `low_power` and `background_refresh` ride on every contact: an
  unanswered probe from such a phone means "probe suppressed", not
  "disconnected".
- Before the first unlock after a reboot the Keychain is locked. A check-in
  then sends nothing, and the collector waits for
  `protectedDataDidBecomeAvailable` to re-arm.

## 11. The walk from the car: wake fixes become points (2026-12-14)

Investigation: `docs/investigations/map-lag-ymca-2026-12-14.md` (fix 3).
After parking at the YMCA, Vida's and Devon's phones each held a fix ~45–53 m
on, walking in, about two minutes after their last point. Both reached casa
only on `burst_refused already_running` events (a foreground wake), so the Map
kept showing the parked car. Two causes, two changes, **phone side only**:

1. **The wake fix is now a point.** `decide()` runs the wake fix through
   `capture(…, forced: false)` (trigger `"foreground"` for a foreground,
   `"wake"` otherwise) at every refusal: `already_running`, an at-rest
   refusal, a foreground that starts nothing. Only a fix younger than
   `policy.freshFix` (120 s); not after `stale_fix`. The point carries the
   fix's **own** timestamp, so the server ingests it through its existing
   path and 25 m / 60 s throttle. Events still carry only the decision time
   and the server still never promotes an event's fix to a point (pinned in
   `test/collector.test.mjs`, "a wake fix moves the map only as a timestamped
   point, never from its event").
2. **Settling.** For `settlingWindow` (600 s) after the phone last held a
   fix with a valid travelling speed, a fix at rest is judged on the
   travelling gate (≥ 10 s and ≥ 25 m) instead of rest's 60 s / 60 m, and
   must also move further than the two fixes' accuracies added (so a parked
   phone's jitter does not pass). Keyed on "last travelled", not on an
   arrival edge: Vida's arrival was refused (`ignored_moving`), and a shop car
   park has no edge at all. In memory only; a relaunch falls back to the rest
   gate. `CollectorCadenceTests` "settling" section; runnable on Linux with
   `ios/LinuxTests/cadence.sh`.

Why not the alternative (a `fix_ts` on events, promoted by the server): it
needs a new server ingest path that turns diagnostic rows into map points,
and every build older than the field would have to be told apart from one
that sent a wrong value. Sending a normal point uses the path every other fix
already takes. **Ships only with an App Store release.**
