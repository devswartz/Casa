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

Unverified, and not run (no workflow was triggered). Xcode with `-allowProvisioningUpdates` does
register App Groups listed in an entitlement and attach them when it creates a profile, in the Xcode UI;
whether the same happens headless with an API key is not documented, so don't rely on it. If it does not,
expect the archive to fail with `error: Provisioning profile "iOS Team Provisioning Profile: …" doesn't
include the application-groups entitlement / "group.com.devswartz.casa"` or "No profiles for
'com.devswartz.casa' were found". Cheapest test: the manager runs the workflow; a failure at "Archive
(signed)" names the missing group, and nothing is uploaded. Doing the two browser steps first avoids
a wasted run.
