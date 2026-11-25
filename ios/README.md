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
- **Native-side auth.** The spec calls for the OIDC ceremony to run in an
  `ASWebAuthenticationSession` with the refresh token in the Keychain, so the
  webview never touches a credential. This shell takes the simpler interim
  route: the web UI runs the code+PKCE flow itself and keeps the token in
  `sessionStorage` inside the webview. Functionally equivalent for a personal
  app on your own devices; strictly weaker than the design. Worth closing
  before the app is on anyone else's phone.
- **Background location.** The companion app stays installed as the beacon
  until this lands. Keep *Offload Unused Apps* off, and watch
  `sensor.phone_location_permission` for a silent downgrade from
  `Authorized Always`.
