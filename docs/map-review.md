# Casa Map review: compared with Life360, Find My, Google and the rest

Status: **review only**. No feature code was changed. Written 2026-12-04 by
worker fa9225ad on branch `casa/fa9225ad-map-review-vs-top-locati`.

- **Code reviewed:** `bab6dda`, which is `origin/main` (`062c672`) plus the
  maintenance-layer docs commits. None of those commits touch the Map.
- **In flight, treated as such:**
  - Person-to-person messages (branch `d043a9f2`, no commits yet).
  - Photo avatars replacing emoji (branch `93ca73a2`, commit `6a1a777` "a
    person is their photo or an initials disc").
  - Vida's live location and the MQTT publisher (`e8d7f946`).
- **Screenshots:** under `/home/agent/map-shots-review/` (paths below are
  relative to it).
  - Most come from the existing `tools/map-render/*` harnesses.
  - `review/` comes from a one-off harness, `/home/agent/map-shots-review/review-shots.mjs` (copy into `tools/map-render/` of a built checkout to run)
    (not committed). It draws the same mock household (Devon, Vida, Miley,
    Home, Work, Vida's Work, Dog park) over **real map art**. The committed
    harnesses 404 every tile, so their maps are blank grey.
  - The mock coordinates are invented and are not the household's.

---

## 0. Verdict in one screen

Casa's Map is already **better than Life360 Free and Silver** at what this
household actually uses:

- Location history is kept forever. Life360 keeps 2 days on Free, 7 on
  Silver and 30 on Gold and Platinum.
- Arrive and leave alerts are unlimited and per place. Life360 Free allows 2
  places and Silver 5.
- There are drive summaries with distance and top speed, a day replay, a
  weekly recap with superlatives, and smart "about 5 min from Home" and
  "hasn't left" nudges.
- Battery and charging are shown, and so is live speed.
- The collar sits on the same map as the people.
- Failures are honest: "Miley's collar hasn't reported since…".

The data model is careful (`trips.ts`, the visit machine, stale and fuse
thresholds), and much of it would survive a Life360 product review.

Where it falls short is **presentation and reach**, not data:

1. **It is laid out for a group, and this household is two people and a
   dog.** The main screen is a member list with your own row first. The
   question it should answer at a glance is "where is *the other one*, and
   Miley", and that answer sits in a list row, sometimes under the sheet. See
   §2.
2. **Nothing exists outside the web view.** There is no widget, no Live
   Activity, no Watch app, no Siri or Shortcut, and no lock-screen surface.
   Find My and Life360 live there. The single highest-value premium feeling
   is a **partner widget / Live Activity: "Vida · 12 min from Home · 38 mph"**.
3. **Miley is a second-class citizen.** You cannot "Ask" the collar, start
   Tractive live mode, or ring its buzzer. There is no "Miley left Home
   without anyone" alert, and the 30-minute collar cadence is hidden.
   Life360 shipped a pet GPS in Oct 2025, with pet tags and "Zoomies Alerts"
   in Aug 2026. Tractive itself has had live mode and virtual fences for
   years.
4. **The map chrome is generic and slightly broken in places:**
   - Six unlabelled 34 px icon buttons.
   - A magnifier icon that does not search.
   - The partner's pin framed under the dock or the control rail.
   - Pins colliding at Home, which is the most common state of all.
   - Settings scattered across four screens built as grids of per-person ×
     per-place checkboxes.

---

## 1. What Casa's Map does today (audit)

### 1.1 Where locations come from

| Source | Who | Cadence | Notes |
|---|---|---|---|
| `casa:ios`, CasaHub's own collector (`ios/Casa/Collector*.swift`, `ios/COLLECTOR.md`) | Devon; Vida in flight (`e8d7f946`) | Significant-change spine (~1 min while moving on the spine alone), **10–20 s bursts while driving**, a `place` fix on geofence crossings of Casa's own places, and a 5-min heartbeat while parked | Burst while travelling, quiet while parked. Learns the wifi at a place on the phone and never sends the network name. |
| HA companion app (legacy fallback) | Vida until cut over | No periodic trigger on iOS. Measured p90 gap: 95 min (Devon) and 218 min (Vida) | `Ask` fixes this: a silent `request_location_update` push through `notify.mobile_app_*`. |
| Tractive collar via HA (`device_tracker.tracker_myxphexp`) | Miley | Hard **30 min** at home (collar power-saving zone) | Battery comes from `sensor.<id>_battery` and charging from its own `binary_sensor`. `canAsk` excludes pets (`map-view.js:579`). |

How the pieces fit:

- **Store:** `src/people.ts`. One write path (`ingest`) feeds
  `location_points`, then the visit machine writes `place_visits`.
- **Retention:** forever by default (`CASA_LOCATION_KEEP_DAYS=0`, `people.ts:3069`).
- **Freshness:** a 20 s poll, plus a WebSocket "nudge" (`src/nudge.ts`) so the
  dot moves as soon as a point lands.
- **Three silence thresholds**, each deliberate and documented at the top of
  `map-view.js`:
  - `stale` (45 min, server) marks a fix as not fresh.
  - The visit fuse (2 h) ends a stay and records a hole.
  - `SILENT_MS` (24 h, browser) raises the fault bar.
- **To Home Assistant:** `src/ha-mqtt.ts` publishes `device_tracker.casa_<key>`
  over MQTT discovery. **Pause publishes "unavailable", never a stale point.**
  See `docs/ha-location-source.md`.

### 1.2 The live map (`#map`, `web/assets/map-view.js`, 3.3k lines)

- **Leaflet, vendored.** Tiles go through Casa's own proxy (`/api/v1/tiles`),
  so no tile host sees the household's viewport.
  - Base layers: OSM drawn dark with a CSS invert/hue-rotate filter, or Esri
    satellite, remembered per device.
  - No third-party geocoder. Inside a place the map shows the place name;
    outside it shows "4.2 mi from home". This is a deliberate privacy choice.
- **Markers:**
  - An emoji / photo / initials glyph in a hue ring.
  - A label cuff reading "Devon · 55 mph · now", or "Paused until 9:50 AM".
  - A hollow "old" style once a fix is stale.
  - A fan-out for people standing at the same spot.
  - A pet badge, a pause badge, a status bubble ("🍕 Pizza night"), and
    mood classes (driving, zzz late at Home, an arrival ring).
- **Dock (bottom sheet)**, with a grab handle and detents:
  - A household line, "Vida is 3.1 mi away · straight line · 4 min ago".
  - One row per member: avatar, name with a "YOU" chip, status chip, where
    line, speed chip, age, and battery % with a bar and a "charging" bolt
    (red at 20% or below when not charging).
  - An `Ask` pill on stale rows.
- **Fault bar** (top), plain text, at most one alarm:
  - "N locations from Vida's phone couldn't be used".
  - A presence fault worded by the server.
  - "Miley's collar hasn't reported since Tuesday".
  - "Not updating since 4:12 PM" when the page itself is offline.
- **Right-hand rail**, top to bottom: my icon/photo, Place alerts, Fun,
  History, Layer, Show everyone (drawn as a **magnifier**). A Places button
  sits top-left.
- **Person card** (tap a row or pin), all inside the same sheet:
  - The map follows the person ("Following Vida ✕").
  - Header: name, where, speed and age.
  - The household distance line, then a **day scrubber** (‹ Today ›, date
    picker).
  - Stats: stops, trips, travelled.
  - The day's visits and trips, including the trip card ("From Home · 8:24
    AM – now · 7.6 mi · 10 min · avg 47 mph · top 76 mph").
  - Fun card: status and streaks.
  - Actions:
    - Name this spot.
    - Turn on live location (own card, iOS shell only).
    - Pause sharing (1 h / until tomorrow morning / until I resume).
    - Change status.
    - Change icon or photo.

### 1.3 History (`#map/history`, `history-view.js`, `src/history.ts`, `src/trips.ts`)

- **One person, one day.** The view shows:
  - The trail, with direction arrows.
  - Start and end pins.
  - A stop marker for each stop, with the place and how long.
  - A 24-second **replay** that walks a dot along the trail with a clock.
  - Totals: drives, miles, time on the road, top speed.
  - The stops and trips as a list.
- **Segmentation** uses the same `segmentTrips()` as the drive-summary push,
  so the page and the push cannot disagree.
- **Failures are visible:**
  - An error draws no trail and shows a Retry button.
  - An empty day says so.
- **Drive-summary push toggle** ("Push a summary after Vida's drives") sits on
  this page.

### 1.4 Places and alerts

- **Places** (`places.js`, Places sheet):
  - A name, a kind glyph (home, work, school, gym, church, family, store,
    town, food) and a radius.
  - Either person can add one (Devon, 2026-11-28).
  - "Name this spot" turns the current fix into a place.
- **Place alerts** (`src/place-alerts.ts`, Map → bell):
  - Arrive and leave, per viewer × person × place, **default off**.
  - Quiet hours.
  - Four gates: dwell debounce, stale/implausible/duplicate judge,
    permission, and delivery stats.
  - **Arrived together** (Devon and Vida, within 150 m / crossed in within
    3 min): neither arrival is pushed; decided instantly, no delay. See
    `docs/place-alerts.md`.
  - Example copy: "🦊 Vida just rolled into Home 🏠".
- **Smart alerts** (`src/smart-alerts.ts`, Map → bell → Smart alerts):
  - **"about N min from Home"**. It needs at least 3 fresh, closing,
    on-heading fixes at driving speed, agreed twice, and fires once per trip.
  - **Hasn't left by** a set time.
  - **Somewhere new**: stopped 15 min or more at a place not visited in N
    days.
  - **Phone gone quiet / back online.**
  - **Not home by** a set time.
- **Drive summary push** (`src/drive-summary.ts`): "Vida made it to Work 🚗 —
  12.4 mi in 21 min, top speed 61 mph". It fires only after the drive ends
  and only if that was within 20 min.

### 1.5 Fun (`src/fun.ts`, `fun-text.ts`, `fun-view.js`, Map → 🎉)

- **Statuses:** presets plus custom text of 30 characters or less, for 1 h or
  today. A "🚗 Driving" auto-status is on by default and can be switched off.
- **Place badges, guessed from names.**
- **Streaks:** "4 days in a row at YMCA" and "Home by 10 PM · 9 days
  running". Opt-in.
- **Week in review:**
  - Household miles, drives and favourite spot.
  - Superlatives: Road warrior, Long hauler, Homebody, Explorer.
  - A per-person table: miles, drives, longest, top speed, hours at Home.
  - An optional weekly push.
- **Homecoming:** in-app confetti and toast, plus an optional cheer appended to
  the Home-arrival push ("Back from a 132-mile adventure 🎉").
- **Privacy rules:**
  - Paused time is cut out of every aggregate.
  - Anyone can hide their own stats.

### 1.6 Privacy and permission model

- **Visibility:** each person has `visible_to: [roles]` in `config/people.yaml`
  (gitignored). The viewer's role must also open the `people` surface.
  **Visibility is by role, not by person.**
- **Pause sharing:**
  - Choices are 1 h, until tomorrow morning, or until resumed.
  - While paused there is no location, no status, no streaks, no recap line
    and no alerts.
  - HA sees `unavailable`.
- **Pushes carry no coordinate, street, speed or distance.** The recap names
  saved places only.
- **Photos are never in the repo.** They are served only through the
  authenticated `/api/v1/people/:key/photo`.

### 1.7 Measured on the render

| Check | Result |
|---|---|
| `run.mjs` (speed, distance, trip card) | all PASS |
| `units-shots`, `alerts-shots` (no overflow at 390/820/1568), `smart-alerts` | all PASS |
| `fun-shots`, `pause-shots`, `history-shots` | rendered |
| `avatars-shots` | **did not run**: it needs `tools/map-render/devon.jpg`, a private photo that is not in the repo (in flight anyway) |
| First render with real tiles, review harness (mock server, local) | ≈2.7 s to tiles settled, 274 DOM nodes on phone. Not a device measurement. |
| Tap targets under 44 px (review harness, phone **and** desktop) | **All six map rail buttons are 34×34**: Places, Place alerts, Fun, History, Layer, Show everyone. The bottom nav is 41 px tall. |

---

## 2. Two-person design

> Devon's framing: the Map will only ever be used by **Devon and Vida, plus
> Miley**. Build it around *"track the OTHER person (and the dog)"* for each
> of the two, not a group/circle model.

### 2.1 What that simplifies

- **No circles, no circle switcher, no member management, no invites.**
  Life360's whole Circle UI, Find My's People list and Google's share-with
  picker are irrelevant. The roster is fixed in `people.yaml` and that is
  correct.
- **"Me" is not a subject.** You know where you are. Your own row exists only
  so you can pause sharing, set a status and check whether your phone is
  reporting. It belongs behind your avatar, not as the first row of the list.
- **Every relationship metric has exactly one pair**, so it can be a headline
  rather than a table:
  - The distance to your partner.
  - Their ETA to Home.
  - Who is closer to Home.
  - Time apart today.
  - The weekly comparison.
- **Per-direction privacy is just two switches.** "Vida sees me" and "Devon
  sees me" stand in for an ACL matrix. Today's role-based `visible_to` (§1.6)
  is a group model wearing a two-person costume. It works, but a person
  cannot see or change it from the app.
- **Alert settings collapse.** The Smart alerts screen is a person × place ×
  kind matrix with three near-identical blocks (Vida, Miley, You; see
  `smart-alerts/smart-alerts-phone-02-screen.png`, a page 7,000 px tall on a
  phone). For two people it should be **one screen about your partner and one
  about Miley**, each with about 6 switches.
- **The weekly recap stops being a leaderboard.** Superlatives like "Road
  warrior" or "Homebody of the week" are designed for a circle, where someone
  wins. With two people, every superlative is one of you "beating" the other.
  Make it a **shared** story: "Together this week: 263 mi, 3 evenings out
  together, Miley 9 walks".

### 2.2 What it enables (things a circle app can't do well)

| Idea | What it is | Data it needs (already present?) |
|---|---|---|
| **Partner headline** | The top of the sheet is always the other person, in one sentence: *"Vida · driving home · ~12 min · 38 mph"*, *"Vida · at Work since 8:12"*, *"Vida · 3.1 mi away · 4 min ago"* | Yes: `whereLine`, `liveSpeedMps`, smart-alert ETA maths |
| **Always-on ETA to Home** while the partner is heading home | The arriving-soon logic already computes it. Show it continuously and humbly ("~12 min"), not only as a push | `smart-alerts.ts` ETA: yes |
| **Who's closer to Home / to Miley** | "You're closer to Home (2.1 mi vs 6.8 mi)". It answers "who lets the dog out", which is the actual household question | Yes: two distances |
| **Meet in the middle** | Midpoint pin plus the nearest saved place to it ("Hy-Vee is 1.4 mi from each of you") | Yes: places + 2 fixes. No routing needed for v1; straight-line is honest if labelled |
| **Together / apart** | "Together since 6:40 PM" when both are within ~100 m, and both pins merge into one couple marker. Time-together stats for the recap | Yes: both tracks. New derivation in `fun.ts` |
| **"On my way" (one tap)** | One tap shares *my* live ETA to Home or to your partner with your partner. It is a Live Activity on their lock screen and stops on arrival (see §5 B1) | Needs iOS work |
| **Dog-handoff awareness** | "Miley is home alone since 1:10 PM" / "Miley is with Vida" (collar within ~50 m of a person, moving together) | Yes: collar + phones. New derivation |
| **Symmetric places** | Places are shared by default (both see Home, Work, Vida's Work). Alerts are per viewer. Already true. Keep it, and drop "my places / their places" thinking | Yes |

### 2.3 Competitor features that become irrelevant here

- **Circles and all their UI:** invites, roles, admin, multiple circles,
  temporary circles.
- **Life360 safety upsells:** crash detection, emergency dispatch, SOS,
  roadside, ID-theft cover, stolen-phone protection. Devon has ruled these out.
- **Driver scoring aimed at teen drivers:** hard braking, phone use, speeding
  alerts. Between two adults this is surveillance, not safety. The top speed
  Casa already shows in the app (never pushed) is the right ceiling.
- **Leaderboards and social discovery:** Snap Map friends and Place Loyalty
  percentiles, Jagat's country leaderboards, Bump's friend graph.
- **Kid-safety features:** school-mode schedules, the Find My Kids SOS button.
- **"Fake location / spoof" privacy.** With one partner it is a trust problem,
  not a feature. Pause (honest "Paused") is the right tool, and Casa already
  has it. A *fuzzy* mode is still worth considering (see §5 B6).

### 2.4 Where Casa still assumes a larger group

| Where | Assumption | Two-person fix |
|---|---|---|
| `dockListHtml` (`map-view.js` ~l.1070) | A list of N rows, **your own row first**, each with full chrome (age, battery, speed, chevron) | Partner hero card + compact Miley row. Your own state goes into a small "you" chip (avatar top-right) |
| `apartHtml` "Vida is 3.1 mi away · straight line · 4 min ago" | Fine. But when **Vida's** card is open it still says "Vida is 3.1 mi away", and the age shown is the **older of the two fixes** (Devon's 6 min), which reads as Vida's age (`review/phone-02-vida-card.png`) | Phrase it as *you ↔ Vida*, with each age beside its own person, or drop it from the partner's own card |
| `faultOf` plural branch: "3 phones haven't reported" | A household of N phones | Fine to keep. The singular branch already fires here |
| `peopleInitials` two-letter disambiguation, `HUES` palette of 6, `fanOffsets` for N stacked people | N members | Keep (cheap). But design the Home state for exactly three glyphs (see §4.3) |
| Smart alerts screen: a block per person including **"You"**, each with every place × Soon / Hasn't left | Matrix | One "Vida" card and one "Miley" card. Place alerts for "You" go under a disclosure |
| Week in review superlatives (`SUPERLATIVES` in `fun-text.ts`) | Someone wins and someone loses | Shared "us" recap. Per-person numbers stay in the small table |
| History person chips "Devon / Vida" | Pick from a list | Default to *the partner* (and Miley), with a toggle to "both on one map" (two trails, one day) |
| `visible_to` as **roles** in `people.yaml` | Role-based ACL for a group | Per-direction switches, visible in the app (read-only is fine if the yaml stays the source of truth) |
| "Pause their sharing" (`pauseActsHtml`; `can_pause` = yourself **or an admin**, people only, `routes.ts:1314`) | An admin can pause (and clear the status of) another person, a circle-admin idea. In this house it means Devon can pause Vida | Only the person pauses themselves. Admin powers over the partner's sharing have no place in a two-person, two-adult model (the collar is the only thing either of you manages) |

### 2.5 The two-person main screen (concrete layout)

Phone, rest state. The map frames **partner + Miley + Home**, not "everyone":

```
┌────────────────────────────────────────┐
│ [fault bar, only if something is wrong]│
│                               (D) ⏸ 54%│ ← you: tiny avatar chip;
│      map: Vida pin, Miley pin, Home    │   tap = your own sheet
│                                        │
│                                 [◎][≡] │ ← two buttons: Recenter, More
├──────────── ▬ ─────────────────────────┤
│ (V)  Vida · driving home               │ ← partner hero, 72 px
│      ~12 min · 38 mph · 18% 🔋 · now   │
│      [Ping] [Message] [History]        │   (Message = d043a9f2)
├────────────────────────────────────────┤
│ (M)  Miley · Home · 22 min ago · 41%   │ ← compact row, 56 px
│      [Locate now]                      │
└────────────────────────────────────────┘
```

- **Partner hero line, by state.** It always uses the most useful fact for
  that state:
  - **driving:** ETA to the likely destination (Home, or the saved place they
    are closing on), then speed.
  - **at a place:** "at Work since 8:12 AM".
  - **away, unnamed:** "3.1 mi from you · 1.3 mi from Home".
  - **stale:** "last seen 9:40 AM near Home", with the Ask button inline.
  - **paused:** "Paused until 9:50 AM".
- **Who's closer:** a single quiet line in the hero when both of you are away
  and Miley is home: "You're closer to Home".
- **Your own sheet** opens from your avatar chip and holds: pause, status,
  photo, live-location health ("Live location is on · last sent 20 s ago"),
  and your own history.
- **Desktop:** the same layout with the hero and Miley in the right panel.
  The empty bottom two-thirds of that panel (`pause-shots/map-pause-desktop-01-household-list.png`)
  becomes the partner's **today timeline**, always visible. On a 1440×900
  screen there is room for it, so the History round-trip is unnecessary.

---

## 3. Feature comparison

Legend:

- **Casa:** ✅ have · 🟡 partial · ❌ missing · ➖ deliberately not wanted.
- **Life360 tiers:** F = Free, S = Silver ($9.99/mo), G = Gold ($16.99),
  P = Platinum ($24.99). These are US prices from a third-party tracker
  checked 2026-11-09; life360.com refused automated fetches, so confirm them.
- Where a competitor cell says "?" the research could not confirm it.

| Feature | Life360 | Apple Find My | Google Maps / Find Hub | Others worth noting | Casa today |
|---|---|---|---|---|---|
| Real-time location | All tiers | Yes | Yes | Zenly, Bump: very fast | ✅ Burst while moving, honest ages, Ask to refresh |
| Battery level + charging | Yes | **No** for friends (Check In only) — best reading, unconfirmed | Yes, incl. charging | Zenly/Bump: yes | ✅ % + bar + ⚡, low = red ≤ 20% |
| Low-battery alert | Yes (tier ?) | No | No | — | ❌ (shown, never alerted) |
| Phone off / gone quiet alert | Partial | No | No | — | ✅ Smart "phone gone quiet / back online" |
| Driving detection + live speed | Yes | No | No | Bump: speed | ✅ Auto "🚗 Driving", mph chip |
| Crash / SOS / roadside | S/G/P | Crash detection on device | — | — | ➖ (Devon: skip) |
| Places with arrive/leave alerts | F: 2 places, S: 5, G/P: unlimited | Notify Me, 25-alert limit, recurring needs acceptance | Arrive/depart, 5 per person | — | ✅ Unlimited, per viewer, dwell-debounced, quiet hours |
| Place-visit timeline | Yes (history window) | No | Timeline, on-device only since 2025 | — | ✅ Day timeline on card + History |
| History length | F 2 d · S 7 d · G/P 30 d | None | 90 d on device after migration | Tractive Premium 365 d | ✅ **Forever** (configurable) |
| History playback | No real replay | — | — | — | ✅ 24 s replay |
| Trip / drive reports | G/P: weekly report, top speed, hard braking, phone use | — | — | — | 🟡 Per-drive push (distance, time, top speed), day totals. No braking/phone use (➖ fine) |
| ETA "when will X arrive" | ? (no confirmed live ETA) | Share ETA from Maps during navigation | Share trip progress, link with live ETA | Zenly instant ETAs; Bump: live ETA on lock screen | 🟡 Push "about 5 min from Home" once per trip. No on-screen live ETA |
| "On my way" sharing | — | Share ETA (needs navigation) | Trip progress | Glympse | ❌ |
| Check-in | — (replaced chat with Quick Notes) | **Check In** (timer / arrival, shares battery & route) | — | — | ❌ (in flight on `d043a9f2`?) |
| Messaging | Quick Notes; chat moved to phone apps | Messages | — | Zenly/Bump chat, emoji bursts | 🟡 In flight (`d043a9f2`). Status bubbles exist |
| Circles / groups | Core | People list | Share list | — | ➖ Fixed roster (correct for 2 + dog) |
| Pet tracking | **Pet GPS** (Oct 2025; $49.99, G/P at launch), QR tag $7.99, Zoomies alerts, care log (Aug 2026) | AirTag (Apple: not for pets) | Find Hub tags | Tractive: live mode 2–3 s, virtual fences, 365 d history; Fi; Halo | 🟡 Collar on map with battery/charging. **No live mode, no fence-escape alert, no buzzer/LED, no activity** |
| Item / Bluetooth finding | Tile integration | AirTag 2 (Jan 2026, ~1.5× precision range) | Find Hub | — | ➖ Use Find My. Not worth rebuilding |
| Temporary live link for non-users | **Yes, all plans** (Mar 2026: 1/4/8 h, end of day) | Share Item Location (items only) | Trip progress link | Glympse (core) | ❌ |
| Ghost / freeze / fuzzy | Bubbles (blurred radius, set time) | iOS 27: per-person Hide Location (silent) | Stop sharing | Zenly freeze/blur; Snap Ghost Mode | 🟡 **Pause** (honest, timed). No fuzzy mode |
| Fake location | — | — | — | Third-party spoofers | ➖ Against "fail visibly" |
| Schedule-based sharing | — | iOS 27 custom duration / until date | Duration | — | 🟡 "Until tomorrow morning" only |
| Weekly / yearly recap, "wrapped" | Weekly driving summary (tier disputed) | — | Year recap (through 2024) | Snap Footsteps; Jagat "Your World"; Bump scratch map | 🟡 **Week in review** + push. No month/year, no "wrapped" |
| Travel map / countries / explored % | — | — | Timeline recap | Bump scratch map, Jagat countries, Snap Footsteps | ❌ (data is there: forever history) |
| Steps / activity | Pet walks (Aug 2026) | Health | — | Tractive activity & sleep | ❌ (and only relevant for Miley) |
| Widgets / Live Activities / Lock Screen / Dynamic Island | ? (none confirmed) | Find My widget (items/people) | Android widgets | **Bump: live ETA on lock screen, widgets** | ❌ |
| Apple Watch | ? (support pages conflict) | Find People / Find My on Watch; iOS 27 Watch shares itself | Wear OS | — | ❌ |
| Siri / Shortcuts | — | "Where is Vida?" | Assistant | Bump: Siri shortcuts | ❌ |
| Home Assistant / automation | None native (community integration) | — | — | — | ✅ **Casa is HA's source** (MQTT `device_tracker.casa_*`), pause → unavailable |
| Offline / low-power behaviour | Opaque | Excellent (OS-level) | Good | — | 🟡 iOS collector bursts only while moving. Page shows "Not updating since". No server-side insight into Low Power Mode |
| Map styles (satellite, dark, 3D) | Standard + satellite | Apple Maps incl. 3D | Google layers | — | 🟡 OSM dark-by-filter + Esri satellite. No hybrid labels, no 3D |
| Saved places with categories / photos | Name + radius | — | Labelled places | — | 🟡 Kinds + glyph + radius. No photo, no notes |
| Route / commute prediction | — | Maps "Frequent locations" | Commute | — | ❌ (smart-alert ETA is heading-based, not learned) |
| Unusual activity alerts | — | — | — | — | ✅ Smart "somewhere new", "hasn't left", "not home by" |
| Recent premium extras | Temporary links, pet care log, Weekly Roundup | AirTag 2, iOS 27 Hide Location, Watch self-sharing | Find Hub rename | Snap Place Loyalty | — |

Summary of the table:

- **Casa has more depth than any of these** in history, alerts and failure
  honesty.
- **It has none of the surfaces:** widgets, Live Activities, Watch, Siri, a
  share link.
- **It is behind on the dog**, specifically against Tractive's own app and
  Life360's 2025–26 pet push.

---

## 4. UI/UX critique, with concrete tweaks

Screenshots are under `/home/agent/map-shots-review/`.

### 4.1 The partner disappears under the chrome (bug-grade)

- **What happens** (`review/phone-01-overview-osm.png`):
  - Vida is driving at 38 mph.
  - "Show everyone" frames Devon and the Dog park.
  - Vida's pin and "Driving" bubble sit **behind the dock and the right
    rail**. Only a sliver ("…ing") shows at the right edge.
- **Why** (`fitTo`, `map-view.js:2148`):
  - The bounds are padded by 34 px on the right.
  - The rail is about 70 px wide (34 px buttons plus margins).
  - The bottom pad uses `st.peek`, measured before the third row and the
    household line finish laying out.
- **The same thing on desktop:** a paused Devon's label is clipped by the map
  edge (`pause-shots/map-pause-desktop-01-household-list.png`).
- **Fixes:**
  - `paddingTopLeft: [16, 16 + topbarH]`.
  - `paddingBottomRight: [railW + 16, dockVisibleH + 16]`.
  - Re-fit once after the dock's ResizeObserver settles, if the user has not
    moved the map since.
  - Effort S.

### 4.2 Six unlabelled 34 px buttons, one of them lying

- **The rail is mystery meat.** Bell, party popper, replay arrow, layers and
  magnifier, plus a pin top-left. A first-time Vida has to tap each to learn
  it.
- **Measured:** all are **34×34**, under the 44 px minimum the Fun harness
  itself asserts for Fun controls.
- **"Show everyone" is a magnifier**, which universally means search.
- **Fixes:**
  - **Recenter** (◎ / location-arrow glyph): a 44 px button on its own.
    "Show everyone" becomes the default behaviour of tapping it twice.
  - **One "More" (≡) button** opening a small sheet with labelled rows:
    Places, Alerts, History, Fun & recap, Map style. This takes the rail from
    6 to 2.
  - Keep **Layer** only if Devon uses satellite a lot. Otherwise it goes into
    More.
  - Your own avatar chip replaces `map-myicon` and opens your own sheet (§2.5).
- **Effort:** S–M (web only).

### 4.3 Home is the most common state and the worst-drawn one

- **What happens** (`review/phone-04-everyone-home.png`):
  - With Vida and Miley at Home, the V and M glyphs overlap.
  - Miley's label "Miley 22m" covers Vida's.
  - The Home place marker sits under both.
- **Two people and one dog at Home** is the resting state of this household
  for most of each day.
- **Fix: when 2+ members are inside the same saved place, draw one grouped
  marker.**
  - The place glyph, with overlapping avatars clipped in a row ("🏠 Vida ·
    Miley").
  - One label: "Home · Vida, Miley".
  - Tapping it expands (the existing `fanOffsets`) or opens the hero.
- **Effort:** M.
- It also removes the "duplicate labels" problem in §4.4.

### 4.4 Redundant and contradictory chrome on the pin and card

- **On a driving person, "Driving" appears three times**: the status bubble
  above the pin, the 🚗 chip in the row, and the "38 mph" chip. That is
  before counting the label cuff "Vida · 38 mph · now" (`fun-shots/map-fun-phone-02-map-moods-badges.png`,
  `review/phone-02-vida-card.png`).
  - Fix: while auto-driving, **the speed chip is the driving indicator**.
  - Drop the auto "🚗 Driving" bubble and chip (keep it for a manual status).
- **"Name this spot" is offered at 38 mph** on Vida's card
  (`review/phone-02-vida-card.png`).
  - The code comment says "NOT while they are travelling".
  - But `moving` is derived only from an open `journey` visit in the day
    timeline (`map-view.js:1917`), not from the live speed already on screen.
  - Fix: `moving = openJourney || liveSpeedMps(p, now) != null`. Effort S.
  - Note: in this mock the timeline was empty. With real data an open journey
    usually exists, so this mainly bites while the timeline is still loading
    or on a stale timeline.
- **"Name this spot" on someone else's card** puts a place-creation action on
  your partner. It is allowed by policy, but it is the wrong default place
  for it. Keep it on your own card and in the Places sheet.
- **The own card is a wall of pills** (`fun-shots/map-fun-phone-03-own-card-streaks.png`):
  - Two status lines, two streak chips, then Change status, Clear status,
    Name this spot, Pause sharing and Change icon (five pills).
  - Then "No location for today yet." while the header says 54 mph.
  - Fix: one row of three actions, **Pause · Status · Photo**. Streaks go
    into the Fun / recap screen.
  - The empty-day line should not claim "no location" while a live fix is
    showing. Say "Today's trail will appear after a few minutes of movement",
    or hide it.
- **The pause glyph renders as "▮"** in the headless font
  (`fun-shots/map-fun-phone-03-own-card-streaks.png`,
  `pause-shots/map-pause-desktop-01-household-list.png`). It depends on the
  emoji font. Use the inline SVG `pause` icon like the other pills. Effort S.

### 4.5 The person card mixes "now" and "a day in the past"

- **What happens:** tap Vida and you get the live header, then immediately a
  day scrubber, then stats (Stops 1 · Trips 1 · Travelled 7.6 mi), then the
  timeline (`run/map-speed-04-card-devon-driving.png`).
  - Scrub back a day and the header still shows *live* speed.
  - The map shows yesterday's trail under today's pin.
- **There are two history UIs**: the in-card day scrubber, and Map → History
  with replay, its own map and person chips.
- **Recommendation:**
  - **The card is "now + today".** Header, hero facts, today's timeline, and a
    "History ›" link.
  - **Past days live only in History.** Delete the scrubber from the card.
  - This removes a whole state from `map-view.js` and makes the History page
    the one place for the past.
- **Effort:** M (mostly removal).

### 4.6 History page

- **Labels collide** (`history-shots/history-phone-01-day.png`): "Home 1 h 55
  min" overlaps "End 7:27 PM", and the start label sits on the stop label.
  - Fix: when start/end coincide with a stop, merge them into the stop label
    ("Home · left 7:00 AM · back 7:27 PM").
- **A settings checkbox sits above the content.** "Push a summary after Vida's
  drives" comes before the replay and the stats.
  - Move it into the alerts settings (§4.7), or to the bottom of the page.
- **The stop and trip list starts below the fold on a phone.**
  - The 4-tile stat row takes about 140 px.
  - Fix: make the stats one line ("3 drives · 29.1 mi · 43 min · top 69 mph")
    so the list gets the space.
- **Good:** the dark-inverted tiles read well here, and the replay is
  genuinely nice. Add **speed-coloured trail segments** (cool to warm) and a
  **2× / 4× / 8× speed** control; 24 s for a whole day is too fast for a
  long one.

### 4.7 Settings are scattered and matrix-shaped

- **Four places hold switches:**
  - Map → bell (place alerts).
  - Bell → Smart alerts.
  - History (drive-summary push).
  - Map → 🎉 Fun (recap push, celebrate, streaks, auto-driving, hide stats).
- **Quiet hours** are set in one place and used by three.
- **The Smart alerts page** is about 7,100 px tall on a phone (`smart-alerts/smart-alerts-phone-02-screen.png`)
  and truncates place names ("Lincoln Ele…").
- **Fix: one "Notifications" sheet, two cards, about Vida and about Miley.**
  This is the two-person version.
  - **Vida:**
    - Arrives / leaves: chips for the places you care about.
    - Heading home (ETA push).
    - Drive summaries.
    - Low battery (new).
    - Gone quiet.
    - Not home by \_\_.
  - **Miley:**
    - Left Home (fence).
    - Left Home *without either of you* (new).
    - Collar battery low.
    - Collar silent.
  - **Me (collapsed by default).**
  - **Quiet hours.**
  - **Weekly recap.**
- **Effort:** M (web only; the APIs exist).

### 4.8 Map style, dark mode, performance

- **Dark mode via `invert + hue-rotate` on OSM raster tiles** is clever and
  free.
  - In the shots, road labels stay legible and water reads as teal. Parks
    turn olive and land use turns purple-brown (`review/phone-02-vida-card.png`),
    and satellite at night is very bright beside the dark UI.
  - Acceptable. A proper dark vector style is a C-tier nicety (§5 C4).
- **Satellite has no labels.** At street zoom, with no street names, it is
  hard to say *where* Vida is.
  - Add a labels-only overlay (Esri World Boundaries and Places, or reference
    overlay tiles, through the same proxy) as a "Hybrid" option.
  - Effort S.
- **Performance:** about 2.7 s to tiles settled through the proxy (with a
  local mock server and remote tiles), 274 DOM nodes, nothing animated under
  reduced-motion (the Fun harness asserts this).
  - Nothing alarming.
  - The 20 s poll plus nudge is fine.
  - `map-view.js` is 3.3k lines in one module, imported eagerly by the
    History page for four helpers. Splitting the helpers out would trim
    History's load.

### 4.9 Empty and failure states (mostly excellent)

- **Good:**
  - "No recent locations · Ask the phones".
  - "Miley's collar hasn't reported since…".
  - A History error draws no trail.
  - "Not updating since 4:12 PM".
- **Gaps:**
  - **Stale partner, wrong look:** the hollow "old" pin plus "5 h ago" is
    correct, but the hero should **say** "last seen 9:40 AM near Home · Ask"
    instead of relying on a hollow ring.
  - **Collar cadence:** "Miley · 22 min ago" looks broken to a newcomer, but
    it is normal (30-min power save). Say "Miley · Home · collar checks in
    every 30 min at home".

---

## 5. Recommendations

Every item states why it matters for two people and a dog, effort (S ≤ 1 day,
M ≈ 2–5 days, L > 1 week), what it needs, privacy implications, and fit with
Casa's rules:

- per-person data separate;
- fail visibly / never act on bad data;
- no security hardening;
- credentials are Devon's.

### A. Quick wins and tweaks (web, no TestFlight)

| # | What | Why here | Effort | Needs | Privacy / rules |
|---|---|---|---|---|---|
| A1 | **Fix framing:** pad `fitTo` for the rail, top bar and the dock's real height, and re-fit after the dock settles (§4.1) | The partner is the subject and can currently be hidden | S | web | none |
| A2 | **Rail: 6 → 2 buttons** (Recenter 44 px + More sheet with labels). Replace the magnifier (§4.2) | Vida should not need a tour. Meets the 44 px rule Casa already tests elsewhere | S–M | web | none |
| A3 | **Partner-first dock:** order rows partner, Miley, me (or the hero layout of §2.5 as the bigger version) | The main screen answers "where is the other one" | S (reorder) / M (hero) | web | none |
| A4 | **De-duplicate "Driving"**: the speed chip is the driving signal; the auto-status bubble and chip go (§4.4) | Less noise on the one pin that matters | S | web + `fun.ts` default | none |
| A5 | **`moving` from live speed too** (hide "Name this spot" while driving), and keep "Name this spot" off the partner's card | A small correctness bug | S | web | none |
| A6 | **Pause glyph as SVG**, not ⏸ (§4.4) | Renders as ▮ without an emoji font | S | web | none |
| A7 | **"Who's closer to Home" line** when both are away (§2.2) | The dog question. Pure arithmetic on data already in the payload | S | web | none (no new data shown) |
| A8 | **Collar cadence wording** and **"last seen … · Ask" hero wording** for stale (§4.9) | Stops normal behaviour reading as broken | S | web | Fail visibly, improved |
| A9 | **Hybrid satellite** (labels overlay through the tile proxy) | Satellite without street names cannot answer "where" | S | server (proxy route) + web | Same proxy, so no new host sees the viewport |
| A10 | **Low-battery alert** for the partner and the collar ("Vida's phone 15%, not charging"), once per discharge cycle, after quiet hours | Life360 has it. Casa already shows the number. A dead phone at 11 PM is the classic "why didn't you answer" moment | S–M | server (`smart-alerts.ts` new kind `low_batt`) + web switch | Uses data already shared. Opt-in per viewer like the others. Never fires on a stale reading |
| A11 | **Merge History settings into alerts** and make the History stats one line (§4.6) | Content before settings | S | web | none |
| A12 | **Shared ("us") recap wording** in place of winners and losers (§2.1) | Two-person tone | S | `fun-text.ts` | none |

### B. Premium-feeling features worth building

| # | What | Why here | Effort | Needs | Privacy / rules |
|---|---|---|---|---|---|
| B1 | **Partner Live Activity + Lock Screen / Dynamic Island**: when your partner starts driving *toward Home* (the existing arriving-soon logic, relaxed to "heading home"), your phone shows "Vida · ~12 min · 38 mph" and ends on arrival | **The single most premium-feeling thing missing.** Bump has live ETA on the lock screen; Life360, Find My and Google do not do it for *partners* without navigation | L | iOS: ActivityKit widget extension, **push-to-start Live Activities via APNs** (casa already sends APNs), server: ETA updates as `liveactivity` pushes. **TestFlight rebuild (marketing 1.0.2+)** | Opt-in by the *viewer*. Ends on arrival or after 2 h. Fail visibly: if fixes go stale the activity says "no update since 6:02" and does not keep extrapolating. ETA labelled "~" |
| B2 | **Home Screen + Lock Screen widgets**: "Vida · at Work since 8:12 · 54%" and "Miley · Home · 41%" | Glanceable "where's the other one" without opening the app, which is most uses of this feature | M | iOS WidgetKit extension; a small `/api/v1/people/glance` JSON (or reuse `/people`) with the device credential the collector already holds; timeline refresh on silent push. **TestFlight** | Widget shows only what the app shows. Lock-screen variant should allow "hide place names" |
| B3 | **"On my way" one-tap**: share my live ETA to Home (or to Vida) with Vida. Starts B1 on her phone. Auto-stops on arrival | The symmetric twin of B1, started deliberately. Replaces "leaving now 🙂" texts. Pairs with messages (`d043a9f2`) | M (after B1) | server + web button; iOS for the Live Activity | Explicit, time-boxed sharing of *more* precision only while active |
| B4 | **Miley: "Find Miley now"** turns on Tractive **live tracking** (2–3 s updates) for 5–10 min, with **buzzer / LED** buttons | When the dog is actually missing, a 30-min-old dot is useless. Tractive's own app has it; Casa should not make you switch apps in that moment | M | server: call HA's Tractive switches (the HA `tractive` integration exposes live-tracking / buzzer / LED switches; **verify the entity ids on VM101**), surface live points, auto-off timer | No new data beyond the collar's. Fail visibly: if HA refuses the switch, say "Couldn't start live mode: <reason>" |
| B5 | **Miley fence alerts**: "Miley left Home" and **"Miley left Home without Devon or Vida"** (collar outside Home, neither phone within ~75 m and moving with her) | The dog-specific alert no generic app gives. With two adults, "she's with Vida on a walk" vs "she got out" is the whole question | M | server (`smart-alerts.ts` kinds `pet_left`, `pet_alone_out`), requires fresh collar + fresh phones; web switch | Never fire on a stale collar or stale phones (fail closed, show "can't tell, collar last seen 22 min ago") |
| B6 | **Fuzzy pause** ("Show my town only" for 1 h / today): the pin is replaced by a city-sized circle; alerts stop | A gentler option than full pause, like Life360 Bubbles. Useful for surprise gift shopping. Honest: the circle says "Approximate" | M | server: a pause variant that rounds stored *display* output (not the stored data), MQTT publishes `unavailable` (HA must not act on fuzzed data) | **Honest fuzz, never fake.** HA gets nothing. Per person, own switch only |
| B7 | **Together / apart + time together** in the recap ("3 evenings out together, 41 h together at home"), couple marker when within 100 m | A two-person stat no circle app optimises for | M | server (`fun.ts`), web | Derived from data both already share. Respect pause (paused time excluded, as today) |
| B8 | **Siri / Shortcuts / App Intents**: "Where's Vida?", "Where's Miley?", "When will Vida be home?" | Hands-free, in the car, from the Watch via Siri | M | iOS App Intents. **TestFlight** | Same visibility as the app |
| B9 | **Year in review ("Casa Wrapped")**: miles, new places, top places, nights away, trips by month, a heat-map of the year, Miley's walks | Forever history is Casa's unique asset. Google killed web Timeline and its recaps; Life360 keeps 30 days at most | M–L | server aggregation (derive on read, like `fun.ts`), web page | Hide-my-stats already exists; extend it. No push of locations |
| B10 | **Temporary share link for a non-user** (e.g. a dog-sitter, or a friend meeting you): 1 h / until arrival, read-only map of *one* person, auto-expires | Life360 added this for all plans in Mar 2026; Glympse is built on it | M | server: signed expiring token route + a minimal page; tile proxy must serve it | **This publishes a location outside the household.** It must be the person's own action, time-boxed, revocable, with a visible "Sharing with link until 6:40 PM" banner on their own card. Rule-wise: no hardening asked, but the token must not reuse session auth. Ask Devon before building |

### C. Ambitious ideas

| # | What | Why | Effort | Needs | Privacy / rules |
|---|---|---|---|---|---|
| C1 | **Apple Watch app / complication**: partner and Miley at a glance, plus a "Heading home" complication during B1 | Wrist glance while walking Miley | L | watchOS target, WidgetKit complications. **TestFlight** | Same as B2 |
| C2 | **Learned routines → better ETA and "late" detection**: learn typical commute times per weekday from history, and say "Vida usually leaves Work ~5:10 PM. Not left yet (5:45)" | Turns the fixed-time smart alerts into "unusual for *her*" | L | server statistics over `place_visits` | Per person, derived on read, opt-in; fail closed on thin data (fewer than 4 weeks: say so) |
| C3 | **Travel map / explored area**: places and towns visited over all time, countries and states, "X% of the Quad Cities explored", Bump-style scratch map | Fun, uses forever history | M–L | server tile-bucketing of points, web page | Private to the person by default; share-with-partner switch |
| C4 | **Proper dark vector basemap** (self-hosted PMTiles / Protomaps or OpenFreeMap style) served through Casa, with true dark and light styles and later 3D buildings | Nicer than an inverted raster; crisp on retina; offline-cacheable | L | server tile hosting (a regional extract, a few GB), MapLibre GL instead of Leaflet for the main map | Keeps "no tile host sees the viewport" if self-hosted |
| C5 | **Meet in the middle** with real routing (OSRM on the LAN) and "leave now to arrive together" | Cute, occasionally useful | M–L | OSRM container on the LAN | Self-hosted keeps it private |
| C6 | **Miley's activity**: walks per day (collar moving at walking speed with a person), "Miley walked 2.3 mi with Vida today", a weekly walks recap | Life360 added pet care logs and a Weekly Roundup in Aug 2026; Tractive has activity | M | server derivation from collar + phones (HA Tractive may also expose activity sensors; **verify**) | Dog data, low sensitivity |
| C7 | **Low Power Mode / location-permission health** from the collector: "Vida's live location is limited: Low Power Mode" / "Precise location is off" as a fault line | Fail visibly about the *cause* of staleness, not just the fact | M | iOS collector reports `ProcessInfo.isLowPowerModeEnabled` and authorization state; server fault wording. **TestFlight** | Health metadata only |

### Recommended order

1. **A1, A2, A3, A5, A6.** A day or two of web-only cleanup that makes the
   current Map read as built for two.
2. **A10 + B5** (alerts that matter: low battery, and Miley out without
   either of you), then **B4** (Find Miley now).
3. **B2 then B1/B3**, bundled into one TestFlight build (1.0.2 or later)
   together with C7's two collector fields.
4. Then **B9** (Wrapped) whenever a fun project is wanted.

---

## 6. Things deliberately not recommended

- **Crash detection, SOS, roadside, ID theft.** Devon has ruled these out.
- **Driver scoring** (hard braking, phone use, speeding pushes). Between
  adults, it is surveillance.
- **Item finding for keys and wallets.** Apple Find My and AirTag 2 do this
  better at OS level, and Casa cannot use the Find My network.
- **Circles, invites and roles UI.**
- **Fake location.** It conflicts with "fail visibly". Fuzzy pause (B6) is
  the honest version.
- **A third-party geocoder for street addresses.** It would leak the viewport.
  If addresses are ever wanted, self-host Nominatim (L).

## 7. Sources and uncertainty

Competitor facts come from a web research pass on 2026-12-04. Where a fact is
uncertain, the tables above say "?".

- **Life360 tiers, prices and limits:** recurdash.com/subscription-pricing/life360
  (checked 2026-11-09), plus Life360 page snippets. life360.com returned 403
  to automated fetches.
- **Life360 temporary sharing:** life360.com/blog/temporary-location-sharing
  (Mar 2026).
- **Life360 Pet GPS:** TechCrunch, 2025-10-22 and 2026-08-25.
- **Life360 Bubbles and Quick Notes:** support.life360.com articles.
- **Apple:** support.apple.com/105104 (sharing durations); personal-safety
  guides (Check In, Share ETA); MacRumors (Share Item Location, 2024-12-12;
  AirTag 2, 2026-01-26); 9to5Mac (iOS 27 Find My, 2026-06-12).
- **Google:** support.google.com/maps 7326816 and 11966807; 9to5Google
  (Timeline, Find Hub).
- **Zenly, Bump, Snap, Jagat:** TechCrunch (Zenly shutdown; Snap Place
  Loyalty, 2026-04-22); App Store listings for Bump and Jagat.
- **Pet trackers:** tractive.com/en-us/plans; 9to5Google / BusinessWire (Fi);
  Outdoor Life (Halo).

**Unconfirmed:**

- Life360: low-battery alert tier, Family Driving Summary tier, Apple Watch
  support, widgets and Live Activities.
- Whether Find My shows friends' battery (best reading: no).
- Google's official sharing durations.
- Glympse's maximum free duration.
- The exact HA Tractive switch entity ids on VM101. Check them before B4.

Casa facts are from the code at `bab6dda` and the harness renders listed in
§1.7. Nothing was measured on a real device, and no live data was read.
