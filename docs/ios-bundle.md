# CasaHub 1.0.2 bundle: widgets, Live Activity, On my way, Siri, note actions

Branch `casa/7900cd75-ios-bundle-widgets-live`. Map-review items **B2** (widgets),
**B1** (partner Live Activity), **B3** (On my way), **B8** (Siri / App Intents),
plus the notification actions the Map's notes already ask for (`CASA_LOVE`,
`CASA_CHECKIN`). C7 (Low Power / permission health) is **not** in this bundle.

**State:** the server and web parts are built and tested (`npm test`). **None of
the Swift has been compiled**: this box has no iOS SDK. Every Swift file passes
`swiftc -parse` (syntax only). The first real compile is the next `ios.yml` run.
No TestFlight was triggered and nothing was deployed.

## New and changed files

| File | What |
|---|---|
| `src/glance.ts` | Glance words (pure): line, lock-screen `line_private`, Siri `say_where` / `say_home`, partner-first order |
| `src/live.ts` | Live Activity engine: opt-in, push-to-start and update tokens, heading-home detection (relaxed `etaTo`), On my way, updates, stale, end |
| `src/live-routes.ts` | `GET /api/v1/people/glance`, `GET /api/v1/live`, `PUT /api/v1/live/optin`, `POST /api/v1/live/tokens`, `POST`/`DELETE /api/v1/live/omw` |
| `src/devicecreds.ts` | Device-credential allowlist widened by five exact entries; `actingRole()` |
| `src/messages-routes.ts` | `/reply` accepts the device credential, acting as its user |
| `src/push.ts` | `sendLive()` sends the `liveactivity` push type with topic `<bundle>.push-type.liveactivity`; `apnsHeaders()` |
| `src/server.ts` | Wiring: `LiveActivities`, routes, `people.onChange`, a 30 s tick, health `live_activities` |
| `web/assets/on-my-way.js` | Map card: "🚗 On my way" (Home / to partner), Stop, the heading-home opt-in checkbox |
| `web/assets/map-view.js` | 5-line hook (import, create, `html(sel)`, `click(ev)`) |
| `test/live.test.mjs` | 17 tests: glance, engine with a fake APNs, routes, allowlist, reply as device, headers, web block |
| `test/collector.test.mjs` | Allowlist count test now scans `*-routes.ts` and expects exactly 6 open routes |
| `ios/Shared/CasaTripAttributes.swift` | `ActivityAttributes` (app + extension). Its keys must match `LiveState` in `src/live.ts` |
| `ios/Shared/Glance.swift` | Glance model, `GlanceClient` (fetch, App Group cache, device-credential POST), `SharedCredential` (App Group keychain mirror) |
| `ios/CasaWidgets/CasaWidgets.swift` | `WidgetBundle` |
| `ios/CasaWidgets/GlanceWidget.swift` | People widget: systemSmall/Medium, accessoryCircular/Rectangular/Inline; "Hide place names" option (`AppIntentConfiguration`) |
| `ios/CasaWidgets/TripLiveActivity.swift` | Lock Screen + Dynamic Island. Stale shows "No update since 6:02" with no ETA or speed. The ETA always has a "~" |
| `ios/CasaWidgets/Info.plist` | Widget extension plist |
| `ios/Casa/LiveActivityManager.swift` | Reports the push-to-start token (iOS 17.2+) and each activity's update token |
| `ios/Casa/CasaIntents.swift` | App Intents: Where is…, When will … be home?, On my way home, Stop sharing my ETA; `AppShortcutsProvider` |
| `ios/Casa/NotificationActions.swift` | `CASA_LOVE` → "Send a heart back", `CASA_CHECKIN` → "I'm okay"; failure posts a local "Reply not sent" |
| `ios/Casa/CasaApp.swift` | Registers categories, starts `LiveActivityManager`, routes actions, reloads widgets on activation and push |
| `ios/Casa/CollectorCredential.swift` | `save`/`clear` mirror the credential to the App Group |
| `ios/Casa/Info.plist` | `NSSupportsLiveActivities = YES` |
| `ios/project.yml` + `ios/variant-widgets.yml` | `CasaWidgets` target (embedded), `Shared` in both targets, App Group entitlement on app and extension, CFBundleVersion-matching post-build script: all in `variant-widgets.yml` since 2026-12-05 (see "Build variants") |

## The device credential: what it can now reach

Still one scope (`ingest:location`) and an exact allowlist at the edge.
`denyScoped` → `deviceMayReach`:

| Method | Path | Why native-only |
|---|---|---|
| POST | `/api/v1/ingest/location` | unchanged |
| GET | `/api/v1/people/glance` | widgets and Siri run with no webview |
| POST | `/api/v1/messages/<digits>/reply` | notification action, in the background |
| POST | `/api/v1/live/tokens` | push-to-start wakes the app in the background |
| POST, DELETE | `/api/v1/live/omw` | Siri "On my way" |

On these routes the credential acts with **its user's role**, looked up on the
server (`actingRole`). Everywhere else it still carries the `device` role, which
no policy grants. Opt-in (`PUT /live/optin`) and `GET /live` stay session-only. If
the credential leaks, the damage is limited to: fake location points for one
person, read the coarse glance that person can already see, reply heart/okay to
their notes, and start or stop *their own* On my way.

The widget extension reads a **copy** of the credential from the App Group
keychain (`group.com.devswartz.casa`, service `com.devswartz.casa.shared`). The
app writes that copy on every save, clears it on every clear, and re-asserts it
on every activation. Phones that minted a credential before 1.0.2 therefore get
widgets without a re-mint. A phone whose user is not a collector holds no
credential, so its widget says "Open Casa once…". (Today the server mints only
for collecting members.)

## Server behaviour (tested)

- **Glance:** per viewer, built from the same `people` surface plus `visible_to`
  rule as `/api/v1/people`. It contains no coordinates. Order: partner, then
  trackers, then me. A stale reading shows "as of 7:12". A silence shows "No data
  since 10:04". A pause shows "Sharing paused" with no place. An ETA is never
  offered on a stale reading.
- **Heading home (B1):** needs the viewer's opt-in, a person the viewer may see,
  and `etaTo` with `HEADING_HOME` (closing ratio 0.5, cross-track 3 km, about
  10 mph). The verdict must hold on two different newest fixes. It fires once
  per away stretch per viewer.
- **On my way (B3):** goes to every partner who may see me, toward Home or toward
  a partner (arrival = within 150 m of them). It supersedes an open episode. If
  I'm paused, have no partner, my fix is stale or the partner's location is
  unknown, the response explains why.
- **APNs:** the start uses priority 10, `attributes-type: CasaTripAttributes`
  and `stale-date` = newest fix + 5 min. Routine updates use priority 5 and are
  sent at most every 30 s. Going stale is sent once, at priority 10, with the ETA
  and speed removed. The end carries `dismissal-date` +15 min. Episodes end on
  arrival, after 2 h, on a pause, when the viewer loses visibility, or on Stop.
  Dead tokens (410 / BadDeviceToken) are pruned. Other failures are counted.
- **Failing visibly:** if the phone has no token, or APNs is not configured,
  the episode is stored with `start_error`. `GET /api/v1/live` shows it, the On
  my way response and the card show it per partner, and so does health
  `live_activities.last_error`.

## Workflow change needed (cannot be made from here: no `workflow` scope)

In `.github/workflows/ios.yml`, step "Stamp the build number", add the widget plist:

```
for p in Casa/Info.plist CasaNotifications/Info.plist CasaWidgets/Info.plist; do
```

Until that change lands, the `CasaWidgets` post-build script copies the app's
stamped `CFBundleVersion` into the extension's built plist before signing. It is
designed to keep Apple from rejecting a mismatched extension build number, but
that is **unverified**. Check the build log line `CasaWidgets CFBundleVersion =
<run number>`. Optionally, add `NSSupportsLiveActivities` to the "Check the
Info.plist survived generation" key list.

## Build variants: with or without the widget extension (2026-12-05)

The widget extension and the App Group need Devon's portal steps (next
section). So that other features can ship to TestFlight before those steps, the project
has two variants. **The variant is chosen by ONE committed line in
`ios/project.yml`:**

```yaml
include: [variant-widgets.yml]      # FULL (default): CasaWidgets + App Group
include: [variant-nowidgets.yml]    # no widget extension, no App Group
```

**The manager toggles the `include:` line near the top of `ios/project.yml`**
by changing `variant-widgets.yml` to `variant-nowidgets.yml` (and back). It is
a one-line commit to main, then `gh workflow run ios.yml … --ref main` as usual.

How `ios.yml` picks it up, with no workflow edit: the step "Generate the
project" runs plain `xcodegen generate` in `ios/`. XcodeGen reads
`project.yml`, loads the file named by `include:`, merges the included file
FIRST and `project.yml` on top (dictionaries merge key by key, arrays append,
scalars replace), and generates the project from the result. Nothing in the
workflow names a target or entitlement that only one variant has. "Stamp the
build number" stamps only `Casa/Info.plist` and `CasaNotifications/Info.plist`,
and "Check the Info.plist survived generation" reads only `Casa/Info.plist`.

| | `variant-widgets.yml` (default) | `variant-nowidgets.yml` |
|---|---|---|
| `CasaWidgets` target, embedded in Casa | yes | no |
| `com.apple.security.application-groups` on the Casa app | yes | no |
| `SWIFT_ACTIVE_COMPILATION_CONDITIONS` += `CASA_APP_GROUP` (app + extension) | yes | no |
| `CASA_BUILD_VARIANT` build setting (shows in the log; nothing reads it) | `widgets` | `nowidgets` |
| Needs Devon's portal steps below | yes | no |

Without `CASA_APP_GROUP`, `ios/Shared/Glance.swift` uses the app's own keychain
group for the credential copy (`SharedCredential`) and the app's Caches
directory for the glance cache. Siri, note replies, Live Activity token
registration and On my way keep working. Live Activities have no UI, because
their UI is the widget extension. `WidgetCenter.reloadAllTimelines()` stays
compiled and does nothing when no widget exists. Nothing else in the app target
references the extension or the group (checked with
`grep casaAppGroup|group.com.devswartz|CasaWidgets` over `ios/Casa`).

Verified on Linux (no Xcode here): all three YAML files parse. A small script
that applies the documented XcodeGen merge rule to the full variant reproduced
the pre-split `project.yml` exactly, apart from the new flag and the dependency
order. The no-widgets merge has targets `Casa`, `CasaNotifications`,
`CasaTests` and `CasaUITests`, Casa depends only on `CasaNotifications`, and it
carries no App Group. **Not verified:** a real `xcodegen generate` and build of
either variant. The merge order and array-append behaviour come from XcodeGen's
documented `include` semantics, not from a run. Paths in the variant files are
relative to `ios/` because they sit next to `project.yml` (XcodeGen's
`relativePaths` default). Do not move them into a subdirectory.

Once Devon finishes the portal steps, keep (or flip back to)
`variant-widgets.yml`. That is the intended permanent state.

## Apple Developer portal: Devon's steps (credentials)

1. **App Group:** Identifiers → App Groups → **+** → `group.com.devswartz.casa`.
2. **App ID `com.devswartz.casa`:** enable **App Groups** and select the group.
   Push Notifications is already on. Broadcast push is not needed.
3. **New App ID `com.devswartz.casa.widgets`** (explicit): enable **App Groups**
   with the same group. The extension does not need push.
4. **Push key:** the existing APNs `.p8` (`CASA_APNS_KEY` etc. on CT117) also
   signs `liveactivity` pushes. Nothing new is needed unless the key was
   restricted to one topic. If it was, allow
   `com.devswartz.casa.push-type.liveactivity`. Note: push-to-start tokens
   from a **TestFlight** build are production tokens, so `CASA_APNS_SANDBOX`
   must stay off.
5. Cloud signing (`-allowProvisioningUpdates`) should mint the new extension's
   profile by itself once the App ID exists. If the archive fails at signing
   for `CasaWidgets`, the App ID or App Group is missing.
6. The Apple certificate limit: CI mints one development certificate per run.
   **The team is shared with Notivelo: never revoke a `Created via API` cert by name**; on
   2026-12-05 a name-based cleanup revoked Notivelo's CI cert. Only certs a Casa run proved it
   created may be revoked (`docs/ops/ios-yml-cert-patch.diff` makes each run revoke its own;
   `cert-cleanup.mjs` refuses everything else). Details: `docs/ops/apple-portal-automation.md`,
   sections "Certificate limit" and "Shared team: revoke only what Casa created".

## TestFlight test plan (1.0.2)

Prerequisites: both phones on iOS 17.2+, CasaHub 1.0.2 opened once with
notifications allowed, and Live Activities on for Casa (Settings → Casa).

1. **Build:** the `ios.yml` log shows `CasaWidgets CFBundleVersion = <run>` and
   validation passes. The ipa contains `PlugIns/CasaWidgets.appex`.
2. **Tokens:** after opening the app, `GET /api/v1/live` (web) shows
   `can_start: true` for each phone. The CT117 DB `live_start_tokens` has one
   row per phone.
3. **Widget (B2):** add People (small, then medium). Vida is first, Miley
   second, no "me". The line matches the web card. Lock Screen
   rectangular/circular: edit the widget, turn on **Hide place names**, and Work
   becomes "Out" while Home stays "Home". Airplane mode for 30+ min: the widget
   keeps the last copy plus an orange "as of …".
4. **Opt-in:** on Vida's Map card, tick "Live Activity when Vida heads home".
5. **Heading home (B1):** Vida drives toward Home. Within about 1–2 min Devon's
   Lock Screen shows "Vida · Heading home · 38 mph · ~12 min" and the Dynamic
   Island shows "~12 min". It updates about every 30 s while the numbers change.
   It ends with "Vida is home" on arrival and clears 15 min later.
6. **Stale:** during a drive, turn Vida's phone to airplane mode. Within about
   5 min the activity shows "No update since 6:02" with no ETA or speed.
7. **On my way (B3):** web Map, my card → 🚗 On my way → Home. Vida's phone shows
   "Devon · On the way to Home". Stop sharing ends it. Repeat with "To Vida" and
   drive to her: it ends within 150 m. With Siri: "Casa on my way".
8. **Siri (B8):** "Where is Vida in Casa", "When will Vida be home in Casa",
   "Casa where is Miley". With the server unreachable, Siri says why
   ("Couldn't reach Casa: …") and does not give an old answer.
9. **Note actions:** Vida sends "Thinking of you". Long-press the notification
   → **Send a heart back**, without opening the app, and Vida gets a heart. A
   check-in → **I'm okay**. With the server down, a local "Reply not sent"
   notification appears.
10. **Regression:** the collector still uploads (the Map stays fresh), camera
    pushes still show snapshots, and the audiobook player still works.

## Unverified / risks

- All Swift is uncompiled. The likely spots for compile errors are
  `AppIntentConfiguration`/`WidgetConfigurationIntent` signatures,
  `AppShortcut` phrase parameters (`\(\.$person)` needs
  `updateAppShortcutParameters()`, which the app calls on activation), and
  Swift 5.10 concurrency warnings in `LiveActivityManager`.
- The App Group keychain-access-group mirror relies on Apple's rule that app
  group ids count as keychain access groups on iOS. If that read fails in the
  extension, the widget shows "Open Casa once…" rather than wrong data.
- Push-to-start delivery depends on Apple's budget. A start that iOS throttles
  is not visible to the server: APNs returns 200.
- The heading-home thresholds (`HEADING_HOME`) are guesses tuned against
  synthetic drives, not real ones.
