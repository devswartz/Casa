# Casa — iOS shell

A thin native wrapper whose only job is to give the web UI the three things iOS
withholds from a Home Screen web app:

1. **A URL scheme (`casa://`)** so a notification can open the app on the right
   screen. iOS grants Universal Links and custom schemes to compiled apps only;
   a link to a PWA's own domain opens a bare Safari tab instead.
2. **APNs push with image attachments.** iOS Declarative Web Push silently drops
   `image`, `actions`, `badge` and more — exactly the fields the Frigate person
   alert is built on.
3. **Background location**, later, so the companion app can finally be retired
   instead of kept installed as a beacon.

Everything you look at is the web UI served from `home.devswartz.com`, so the
interface is iterated and deployed from the homelab without touching Xcode. The
shell gets rebuilt only when it needs a new native capability.

## Audiobooks with the screen locked (2026-12-02)

`ios/Casa/BookAudio.swift` is a native AVQueuePlayer for the Audiobooks player.
The page (`web/assets/books-player.js`) hands it the book over the `casaAudio`
message handler whenever that handler exists, and keeps the UI and the
progress sync itself; browsers keep the web `<audio>` player. Info.plist has
the `audio` background mode, and AppDelegate sets a `.playback` category
(not activated) so WebKit's own media can keep playing too. The bridge
contract is in the header comment of `BookAudio.swift`; the page's half is
checked by `node tools/media-render/native.mjs`.
`localStorage['casa.books.native'] = '0'` in the app's web view makes the page
use the web player again.

## Build

```bash
brew install xcodegen
xcodegen generate
open Casa.xcodeproj
```

CI (`.github/workflows/ios.yml`) does the same on a GitHub macOS runner, which
is free on public repos.

## What is NOT done

- ~~**Signing.**~~ **DONE 2026-11-28.** Team `FK8FSAQ43V`, identifiers
  `com.devswartz.casa` (Push + Associated Domains) and
  `com.devswartz.casa.notifications`, and cloud signing through an App Store
  Connect API key — no certificate or provisioning profile is stored anywhere.
  CI produces a signed `.ipa`. It still falls back to an unsigned build when
  the four secrets are absent, so a clone is not broken.
- **Distribution.** The App Store Connect **app record** does not exist yet,
  and Apple's API cannot create one (`POST /v1/apps` → *"the resource 'apps'
  does not allow 'CREATE'"*), so `altool` refuses the upload with
  *"No suitable application records were found"*. That one step is manual, in
  App Store Connect → Apps → + → New App. Route decided: **unlisted App Store
  distribution**, which means Apple reviews the app.
- ~~**The `apple-app-site-association` file.**~~ **DONE 2026-11-28, and
  verified live on both hostnames** — `https://id.devswartz.com/` and
  `https://home.devswartz.com/.well-known/apple-app-site-association` both
  return `{"webcredentials":{"apps":["FK8FSAQ43V.com.devswartz.casa"]}}` as
  `application/json`. The relying party is Pocket ID's hostname and Pocket ID
  will not serve an arbitrary file, so CT102's cloudflared carries a
  **path-scoped rule** for exactly that path to casa-api; the IdP's own
  `/.well-known/openid-configuration` and JWKS were re-checked afterwards and
  still come from Pocket ID.
  Served from `CASA_APPLE_TEAM_ID`/`CASA_APPLE_BUNDLE_ID`, and the route 404s
  when they are unset rather than publishing a file naming no app, because
  Apple caches what it fetches.
  **Still unproven on a device**: the entitlement plus this file is what
  WebAuthn-in-a-WKWebView needs, but nothing has run on a phone yet. It
  remains the most likely thing to be wrong on a first install — just no
  longer for a known reason.

- **Native-side auth.** The spec calls for the OIDC ceremony to run in an
  `ASWebAuthenticationSession` with the refresh token in the Keychain, so the
  webview never touches a credential. Since 2026-11-26 the web UI holds no
  credential either: `/auth/login` → `/auth/callback` exchange on the server and
  the browser gets an opaque `casa_sid` cookie, so the webview carries a cookie
  rather than an id_token. That closes most of the original gap — what remains
  is that the WebAuthn ceremony itself runs in the webview, which is exactly
  what the associated-domains entitlement above is for.
- ~~**APNs push.**~~ **CONFIGURED AND PROVEN 2026-11-28.** Key `4X465CCX2M`
  (team-wide, no topic restriction), read from a file via
  `CASA_APNS_KEY_FILE`, topic `com.devswartz.casa`. Proven by sending to a
  deliberately invalid device token: Apple answered `400 BadDeviceToken`,
  which means the provider token was ACCEPTED — `InvalidProviderToken` would
  have meant the credentials were wrong. Nothing is delivered either way,
  which is what makes it a safe probe. The web half of the bridge
  (`registerDevice()` in `web/assets/app.js`) now exists too.
  **What remains is a real device token**, which needs an installed build.

- **Background location.** The companion app stays installed as the beacon
  until this lands. Keep *Offload Unused Apps* off, and watch the phone's
  own `*_location_permission` sensor for a silent downgrade from
  `Authorized Always` — iOS does that quietly, and the beacon stops
  reporting without anything failing.
  **The iOS half is now written** (unbuilt — see `ios/COLLECTOR.md` for the
  permission checklist Devon needs, the bridge contract the web layer has to
  match, and exactly what has not been compiled). It ships **dark**: the
  server refuses to mint a collector credential unless that member's roster
  entry says so, so a build that reaches a phone before the server half lands
  sits quietly and does nothing.
  Note that point 3 at the top of this file is wrong — this does **not**
  retire the companion app, because six HA presence automations key off
  `person.*` and casa only reads them. Whether retiring it is still the
  eventual goal is open question 7 in `docs/design/collector/`, which is
  Devon's to answer, so the sentence is left as it is for now.
