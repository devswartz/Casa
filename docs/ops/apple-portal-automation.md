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
which makes the cert useless afterwards. Eleven such certs (not provably all Casa's: the team is
shared, see below) piled up on 2026-12-02/03 alongside the two
`Apple Distribution` certs, and then the account refused to create more.

**Cleanup.** Superseded: the name-based cleanup described here until 2026-12-05 revoked another
project's certificate. See "Shared team: revoke only what Casa created" below for what replaced it.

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
3. Until then: apply `docs/ops/ios-yml-cert-patch.diff` (below). Each run then revokes the one
   development certificate it minted, so the count stays flat and no cleanup is needed before a
   dispatch.

## Shared team: revoke only what Casa created

**Read this before revoking any certificate on team FK8FSAQ43V.**

Casa shares its Apple developer team **and its ASC API key `MT78TSW2J4`** with Notivelo (another
project with its own manager). Every development certificate minted through the API is named
`Apple Development: Created via API`, and its subject carries the key id
(`UID=MT78TSW2J4, CN=Apple Development: Created via API (MT78TSW2J4), OU=FK8FSAQ43V`), so **neither
the name nor the key id says which project made a cert.** Creation time does not either: on
2026-12-05 cert `68KYHBPJTB` appeared at 16:34:55Z while no Casa run was archiving.

### Incident, 2026-12-05

Notivelo keeps one reusable CI development certificate, `2K2B4WXJYJ` (minted 2026-12-03 23:39:15Z).
It was revoked at **2026-12-05T15:56:44Z** by Casa, not by Apple and not by the workflow: a Casa
release worker ran the old `/home/agent/casa-work-jobs/asc/cert-cleanup.mjs --apply` just before
dispatching ios.yml run 47539131023. That script chose what to revoke like this (quoted from the old
file, kept non-runnable as `cert-cleanup.name-based-UNSAFE-2026-12-05.txt`):

```js
const ci = all.filter((c) => ['DEVELOPMENT', 'IOS_DEVELOPMENT'].includes(c.attributes.certificateType)
  && c.attributes.name === 'Apple Development: Created via API')
  .sort((a, b) => b.attributes.expirationDate.localeCompare(a.attributes.expirationDate)); // newest first
…
const del = ci.slice(keep);
…
  const d = await api('DELETE', `/v1/certificates/${c.id}`);
```

Two Casa certs (`79DM6MT4NA`, `B7Q3BV8988`) were newer, so the "keep newest 2" rule revoked
Notivelo's older one. Its output: `deleted   2K2B4WXJYJ DEVELOPMENT "Apple Development: Created via
API" expires 2027-12-03T23:39:15.000+00:00`.

**`ios.yml` itself has no revoke step** (checked 2026-12-05 at main `5c30bae`): signing is the
`xcodebuild … -allowProvisioningUpdates -authenticationKeyPath/ID/IssuerID … archive` and
`-exportArchive` calls only. Xcode *mints* a development cert on each signed run (fresh keychain), and
when the team is full it fails with `Choose a certificate to revoke` rather than revoking anything.
Minting does still cost the shared team: every Casa run uses up one slot of a limit that Notivelo
hits too.

Separately, certs that Casa's runs minted on 2026-12-05 (`B7Q3BV8988`, `79DM6MT4NA`, and the one
from run 47542437808's 16:45Z archive) and ten older ones were revoked by something that is not on
CT105 (no Claude session transcript on CT105 shows those deletes). Probably Notivelo's own cleanup. Harmless for Casa (their
private keys died with the runners), but it means the other side may also be matching by name.

### The rule

A certificate is Casa's **only if a Casa run proved it at the time**: its DER bytes are exactly the
leaf certificate that signed that run's archive, **and** its id was absent from the team's
certificate list taken just before that run's archive step. Only such a cert may be revoked. Never
revoke by name, by `keep newest N`, by key id, by creation time, or by "all other `Created via API`".
A cert that cannot be proven Casa's is left alone, with a visible message saying why.

### What implements it

- **`scripts/asc-ci-cert.mjs`** (in the repo, run by ios.yml once the patch is applied):
  `snapshot` lists the team's cert ids before the archive; `identify` extracts the leaf cert that
  signed `Casa.xcarchive` (`codesign -d --extract-certificates`), finds the single API cert with the
  same SHA-256, and records it only if it is a development cert that was not in the snapshot;
  `revoke-own` re-reads that one id, re-checks its bytes, and revokes it. Every refusal is a
  `::warning::` and none fails the build. `node scripts/asc-ci-cert.mjs --self-test` covers the
  decision (7 cases, including "same name, another project's cert").
- **`docs/ops/ios-yml-cert-patch.diff`**: the workflow change. **Not applied**: our `gh` token lacks
  the `workflow` scope, so Devon (or someone with that scope) applies it with
  `git apply docs/ops/ios-yml-cert-patch.diff` on main. It adds, all gated on
  `steps.signing.outputs.enabled == 'true'` and `continue-on-error: true`:
  1. "Snapshot the team's certificates", before "Archive (signed)";
  2. "Record which certificate this run created" (`if: always()`), right after the archive;
  3. "Keep the signing-cert record": artifact `casa-signing-cert` (30 days);
  4. "Revoke the certificate this run created (only that one)", the last step, `if: always()`.
  The uploaded build is signed by the distribution identity at export, so revoking the run's own
  development cert afterwards does not affect it.
- **`/home/agent/casa-work-jobs/asc/cert-cleanup.mjs`** (CT105, outside the repo), only for leftovers
  where the workflow's own revoke failed. It revokes nothing unless the cert's id is in
  `/home/agent/casa-work-jobs/asc/casa-certs.json` **and** its bytes still match the SHA-256 recorded
  there. Entries get there only by importing a run's artifact; there is no way to add an id by hand.
  No state file means it refuses (exit 1). Dry run by default; certs younger than 90 minutes are
  skipped because a run may still be signing with them; `--keep` is gone.

  ```
  cd /home/agent/casa-work-jobs/asc
  node cert-cleanup.mjs --record-run <ios.yml run id>   # import that run's record (GitHub only)
  bash with-key.sh cert-cleanup.mjs                     # dry run (key piped from Vaultwarden)
  bash with-key.sh cert-cleanup.mjs --apply             # revoke recorded Casa certs only
  ```
  Runs from before the patch have no artifact, so none of today's certs can be recorded, and none
  will ever be revoked by this script. That is deliberate.

### Alternative considered: one stable Casa CI identity

The "Durable fix" above (import a `.p12` into the runner's keychain) means Casa never mints or
revokes a certificate at all: the least risk to the shared team, and the right end state. It needs
Devon to export a `.p12` and add two repository secrets (a credential step) plus a workflow edit, so
it cannot be done by an agent. The patch here works with what exists today, is safe on its own, and
stays correct after the `.p12` lands: `identify` sees the signing cert already in the snapshot,
records it as not this run's, and nothing is revoked.
