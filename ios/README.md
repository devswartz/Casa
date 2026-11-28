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

## Build

```bash
brew install xcodegen
xcodegen generate
open Casa.xcodeproj
```

CI (`.github/workflows/ios.yml`) does the same on a GitHub macOS runner, which
is free on public repos.

## What is NOT done

- **Signing and distribution.** Needs an Apple Developer team id, a registered
  bundle id, and an App Store Connect API key. CI builds unsigned until those
  secrets exist.
- **The `apple-app-site-association` file.** `project.yml` now claims
  `webcredentials:id.devswartz.com`, which is half of associated domains; the
  other half is Apple fetching
  `https://id.devswartz.com/.well-known/apple-app-site-association` and finding
  `{"webcredentials":{"apps":["<TEAMID>.com.devswartz.casa"]}}`. Blocked on the
  team id. Note that hostname is Pocket ID's, not casa's — the plan is a
  path-scoped cloudflared ingress rule sending just that one path to casa-api,
  since Pocket ID will not serve an arbitrary file.
  **Until this lands, assume passkey sign-in fails inside the shell.** It is
  the single most likely thing to be broken on the first install.

- **Native-side auth.** The spec calls for the OIDC ceremony to run in an
  `ASWebAuthenticationSession` with the refresh token in the Keychain, so the
  webview never touches a credential. Since 2026-11-26 the web UI holds no
  credential either: `/auth/login` → `/auth/callback` exchange on the server and
  the browser gets an opaque `casa_sid` cookie, so the webview carries a cookie
  rather than an id_token. That closes most of the original gap — what remains
  is that the WebAuthn ceremony itself runs in the webview, which is exactly
  what the associated-domains entitlement above is for.
- **Background location.** The companion app stays installed as the beacon
  until this lands. Keep *Offload Unused Apps* off, and watch the phone's
  own `*_location_permission` sensor for a silent downgrade from
  `Authorized Always` — iOS does that quietly, and the beacon stops
  reporting without anything failing.
