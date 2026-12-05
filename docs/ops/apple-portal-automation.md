# Apple portal automation for the CasaHub 1.0.2 bundle

Written 2026-12-05. No secrets here: names and ids only.

## Credentials and how builds use them

- **ASC API key `MT78TSW2J4`**, issuer `eb203253-…` (Admin role, created by Devon 2026-11-28 for CI). The
  private key is the Vaultwarden secure note `Authkey_MT78TSW2J4.p8` (notes field); the agent's own
  vault login is in `/home/agent/.vw_credentials`. CI has it as secrets `ASC_KEY_ID`, `ASC_ISSUER_ID`,
  `APPLE_TEAM_ID`, installed at `~/.appstoreconnect/private_keys/AuthKey_<id>.p8`.
- Helpers: `/home/agent/casa-work-jobs/asc/asc.mjs` (`ASC_KEY=<file> node asc.mjs METHOD /v1/path [json]`)
  and `state.mjs` (reads the .p8 on stdin).
- No Fastlane / match anywhere. `ios.yml` "Archive (signed)" runs
  `xcodebuild … -allowProvisioningUpdates -authenticationKeyPath/ID/IssuerID … archive`: Xcode automatic
  signing creates certificates and profiles itself.
- Role inferred from calls that succeeded: GET bundleIds/certificates/profiles/devices, POST bundleIds,
  POST bundleIdCapabilities all work, so it is Admin-level.

## What the API can and cannot do

| Step | API? |
|---|---|
| Create explicit App ID (`POST /v1/bundleIds`) | yes, done |
| Enable APP_GROUPS on an App ID (`POST /v1/bundleIdCapabilities`) | yes, done |
| Register the App Group identifier `group.com.devswartz.casa` | **no**: `GET /v1/appGroups` is 404; the ASC API has no App Group resource |
| Select that group on an App ID | **no**: APP_GROUPS can be enabled, but the group-to-App-ID assignment has no endpoint (`settings` is null) |

## Done on 2026-12-05 (before / after)

- Before: App IDs `com.devswartz.casa` (id WMY62C4PLX; caps IN_APP_PURCHASE, PUSH_NOTIFICATIONS,
  ACCESS_WIFI_INFORMATION, ASSOCIATED_DOMAINS) and `com.devswartz.casa.notifications` (2X9MB8TBJ9).
  No widgets App ID.
- Created `com.devswartz.casa.widgets` ("Casa Widgets", id 6Q4CM6WT45). It came with IN_APP_PURCHASE
  by default (Apple default; harmless).
- Enabled APP_GROUPS on `com.devswartz.casa` and on `com.devswartz.casa.widgets` (HTTP 201 each;
  re-read confirms: casa = IN_APP_PURCHASE, APP_GROUPS, PUSH_NOTIFICATIONS, ACCESS_WIFI_INFORMATION,
  ASSOCIATED_DOMAINS; widgets = IN_APP_PURCHASE, APP_GROUPS).
- Nothing else touched: no certificates, profiles, App Store versions or submissions.

## Still browser-only (Devon, developer.apple.com, 2FA)

1. Identifiers > App Groups > + : register `group.com.devswartz.casa`.
2. Identifiers > `com.devswartz.casa` > App Groups > Configure: tick the group. Same on
   `com.devswartz.casa.widgets`. (Apple login item in Vaultwarden: "Apple Developer account
   (team FK8FSAQ43V)", a plain login with no TOTP seed and no passkey stored, so the 2FA prompt needs
   Devon's own device.)

## Will CI's automatic signing do the group by itself?

**Answered 2026-12-05.** Devon did the two browser steps first. Run 47526891831 then archived, signed,
validated and uploaded build 89 (1.0.2) with the App Group entitlement on the app and on CasaWidgets,
and no signing error. Whether automatic signing would have registered the group by itself was never
tested. The text below is the pre-run note.

Unverified, and not run (no workflow was triggered). Xcode with `-allowProvisioningUpdates` does
register App Groups listed in an entitlement and attach them when it creates a profile, in the Xcode UI;
whether the same happens headless with an API key is not documented, so don't rely on it. If it does not,
expect the archive to fail with `error: Provisioning profile "iOS Team Provisioning Profile: …" doesn't
include the application-groups entitlement / "group.com.devswartz.casa"` or "No profiles for
'com.devswartz.casa' were found". Cheapest test: the manager runs the workflow; a failure at "Archive
(signed)" names the missing group, and nothing is uploaded. Doing the two browser steps first avoids
a wasted run.

## Certificate limit (recurs; checked 2026-12-05)

**Symptom.** "Archive (signed)" fails for all three targets with
`error: Choose a certificate to revoke. Your account has reached the maximum number of certificates.`
followed by `No profiles for 'com.devswartz.casa…' were found`. Compile and the XCTests still pass on
those runs. Every ios.yml run from 2026-12-03 15:10 (47135415421) through 2026-12-04 23:02
(47443414348) failed this way.

**Why it recurs.** Each run is a fresh macOS runner with an empty keychain. Xcode automatic signing
(`-allowProvisioningUpdates` + the API key) finds no usable signing identity, so it mints a new
`Apple Development: Created via API` certificate on every run. Its private key dies with the runner,
which makes the cert useless afterwards. Eleven of them piled up on 2026-12-02/03 alongside the two
`Apple Distribution` certs, and then the account refused to create more.

**Cleanup.** `/home/agent/casa-work-jobs/asc/cert-cleanup.mjs` (outside the repo, same key handling
as `state.mjs`, prints no secrets):

```
node cert-cleanup.mjs < AuthKey_MT78TSW2J4.p8            # dry run: lists what it would delete
node cert-cleanup.mjs --apply < AuthKey_MT78TSW2J4.p8    # delete
node cert-cleanup.mjs --apply --keep 0 < …               # delete every CI-minted one
```

It deletes only certs whose `certificateType` is DEVELOPMENT/IOS_DEVELOPMENT **and** whose name is
exactly `Apple Development: Created via API`, keeping the newest 2. Distribution, Developer ID, Mac
installer, push and any human-named cert are never touched. **Run it before every TestFlight run.**
On 2026-12-05 ~13:45 someone else had already revoked 10 of the 11 CI certs by the time it first ran
(dry run: 5 certificates left, 1 CI-minted). The script deleted nothing that day.

**Durable fix (needs a workflow edit; our `gh` token lacks `workflow` scope, so Devon or someone
with that scope has to make it).** Stop the runner from starting with an empty keychain:

1. Once, on a Mac: create one `Apple Development` and use one existing `Apple Distribution`
   identity, export both with their private keys as a single `.p12`, and add repository secrets
   `SIGNING_P12_BASE64` (base64 of the .p12) and `SIGNING_P12_PASSWORD`.
2. In `.github/workflows/ios.yml`, before "Archive (signed)", add a step (same `if:` as the
   archive) that imports them into a throwaway keychain:
   ```
   KC="$RUNNER_TEMP/signing.keychain-db"; PW=$(uuidgen)
   security create-keychain -p "$PW" "$KC"
   security set-keychain-settings -lut 21600 "$KC"
   security unlock-keychain -p "$PW" "$KC"
   echo "$SIGNING_P12_BASE64" | base64 --decode > "$RUNNER_TEMP/s.p12"
   security import "$RUNNER_TEMP/s.p12" -k "$KC" -P "$SIGNING_P12_PASSWORD" -T /usr/bin/codesign -T /usr/bin/security
   security set-key-partition-list -S apple-tool:,apple: -s -k "$PW" "$KC"
   security list-keychains -d user -s "$KC" $(security list-keychains -d user | tr -d '"')
   rm "$RUNNER_TEMP/s.p12"
   ```
   With a valid identity already in the keychain, automatic signing reuses it and keeps creating
   and refreshing *profiles* (cheap, unlimited, and App Group aware) instead of *certificates*. No
   change to `project.yml` is needed. Fully manual signing (`CODE_SIGN_STYLE=Manual` plus three
   stored App Store profiles) would also work, but the profiles would then have to be regenerated by
   hand whenever a capability or App Group changes.
3. Until then: run `cert-cleanup.mjs --apply` before each dispatch. Every run, including push-triggered
   ones that touch `ios/**`, uses up one certificate.
