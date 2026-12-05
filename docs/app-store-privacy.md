# App Store Connect "App Privacy" checklist (Devon's step)

Written 2026-12-04 from the code, not from memory. **Portal step is Devon's:**
nothing here was changed in App Store Connect and nothing was submitted. The
labels live at App Store Connect → CasaHub → App Privacy. Privacy Policy URL:
`https://home.devswartz.com/privacy` (updated 2026-12-04; deploy it before
saying so in a submission).

The old label almost certainly says "Data Not Collected" or lacks Location.
Casa 1.0.2 collects location, so the label must change before 1.0.2 ships to
the store.

Apple's definition of "collect" is data sent off the device to a server. Casa's
server is the household's own, but Apple still counts it. Tracking = No
(nothing is combined with other companies' data or sold).

## Data types to declare

For each: **Linked to the user: Yes. Used for tracking: No.**

| Apple category | Declare | Purpose | Source in code |
|---|---|---|---|
| Location → **Precise Location** | Yes | App Functionality | collector fixes with accuracy/speed (`ios/COLLECTOR.md`, `src/people.ts`) |
| Location → **Coarse Location** | Yes (the widgets / glance / push show place names and ETAs, which are coarse) | App Functionality | `src/glance.ts`, `src/live.ts` |
| Contact Info → **Email Address** | Yes | App Functionality | Pocket ID sign-in; the server stores the email and user id |
| Identifiers → **User ID** | Yes | App Functionality | sign-in `sub` / user name |
| Identifiers → **Device ID** | Yes | App Functionality | APNs token, device credential id |
| User Content → **Photos or Videos** | Yes | App Functionality | profile photo avatar; photos/video attached in a chat |
| User Content → **Audio Data** | Yes, if attached video audio counts; Devon to confirm | App Functionality | chat video attach (microphone key) |
| User Content → **Other User Content** | Yes | App Functionality | notes between household members, chat text |
| Health & Fitness → **Fitness**? | **No.** Motion & Fitness is read on the phone only to detect drives. Only a "driving/walking/still" state is sent. Devon: this is a judgment call (Apple may count motion state as Other Data). | App Functionality | `NSMotionUsageDescription` |
| Other Data → **Other Data Types** | Yes: battery level and charging, Low Power Mode, background refresh, location permission level, app version, geofence armed | App Functionality | `ios/Casa/CollectorHeartbeat.swift`, `src/phone-health.ts` |
| Usage Data → **Product Interaction** | Yes: the household action log (who unlocked a door) | App Functionality | `src/audit.ts` |

### Added 2026-12-05: the OBD bridge (Bluetooth)

The app can relay an OBD-II adapter's text over Bluetooth LE to the household's
server (`docs/obd-bridge.md`). Opt-in: nothing is sent unless Devon opens the OBD
screen and turns the bridge on.

| Apple category | Declare | Linked | Tracking | Purpose | Source in code |
|---|---|---|---|---|---|
| Other Data → **Other Data Types** (vehicle diagnostic data: OBD-II readings, trouble codes, VIN, adapter name/firmware) | Yes | **No** (Devon's call in the brief: the data describes the car, and the server keeps it only in a 200-line memory buffer plus the CT105 shim's log files) | No | App Functionality | `ios/Casa/ObdBle.swift`, `src/obd-bridge.ts`, `scripts/obd-shim.mjs` |

Judgment call for Devon: the VIN identifies a vehicle he owns, and the phone side
authenticates with his device credential. If Apple's reviewer reads that as
linked, flip "Linked" to Yes; it does not change anything else on the form.
Bluetooth itself is not a data type; the `NSBluetoothAlwaysUsageDescription`
string in `ios/Casa/Info.plist` explains it to the user.

Not collected: browsing history, search history, purchases, financial info,
contacts, health records, sensitive info, advertising data, diagnostics (there is
no crash or analytics SDK in the repo; Apple's own TestFlight/App Store crash
reports are Apple's and are not "collected" by the app).

## Open questions for Devon before saving the form

1. Is the optional in-app assistant (Anthropic) enabled in the store build? The
   policy says it is not. If it is, add the chat text as User Content → Other and
   say third-party processing.
2. The Claude page (agent chat with attachments and dictation) is part of the
   web UI that the app shows. Dictation runs through Apple's speech service when
   it cannot run on the phone. Confirm the page is part of the store build.
3. Is the audiobook listening position worth declaring as Usage Data?

## Permission strings

`ios/Casa/Info.plist` location strings now say live location is opt-in, goes
only to the household's server and can be paused. If you change the policy,
change them together; `test/privacy.test.mjs` checks the policy page.
