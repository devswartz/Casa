# Apple build status: events, push, Lab card, Ship to TestFlight

Status: built 2026-12-10 on branch `casa/6e832964-casa-build-events-endpoi`, not deployed.
Design: homelab `docs/apple-build-workflow.md` §5 items 1–4 and 7.
Code: `src/builds.ts` (logic), `src/builds-routes.ts` (HTTP), `web/assets/builds-view.js` (card),
wiring in `src/server.ts` and `web/assets/app.js`. Tests: `test/builds.test.mjs`.

## What Devon must do (once)

1. **Shared secret** (32+ random characters), on CT117 only:
   `openssl rand -hex 32 > /opt/casa/secrets/builds-token && chmod 600 /opt/casa/secrets/builds-token`
   (or `CASA_BUILDS_TOKEN=…` in `/opt/casa/.env`). The file is read on every request, so no restart.
   Give the same value to apple-ci's `notify.sh` as its bearer (a GitHub secret, e.g. `CASA_BUILDS_TOKEN`).
2. **GitHub token** for the Ship button: a fine-grained token with **Actions: read and write** (and
   Contents: read, for the tag list) on the app repos only. Save it as
   `/opt/casa/secrets/github-dispatch-token` (or `CASA_GITHUB_DISPATCH_TOKEN` in `.env`). Until then the
   button is disabled and says "GitHub token not set".
3. **Apps**: add a `builds:` section to `/opt/casa/config/lab.yaml` (example in
   `config/lab.example.yaml`). Read on every request; no restart.
4. **Xcode Cloud webhook** (per app, in App Store Connect → Xcode Cloud → Settings → Webhooks), URL:
   `https://home.devswartz.com/api/builds/events?app=<key>&key=<app key>` where the app key is
   `printf 'xcode-cloud:<key>' | openssl dgst -sha256 -hmac "$(cat /opt/casa/secrets/builds-token)" | awk '{print $NF}'`
   Apple's Xcode Cloud webhooks have **no secret field and no signature** (Apple's docs, checked
   2026-12-10), so the per-app key in the URL is the credential. It speaks for that one app only
   and does not reveal the shared secret.
5. Optional: an **App Store Connect API webhook** (`POST /v1/webhooks`, signed) to the same URL with
   `?app=<key>` and the shared secret as its `secret` (or a separate one in
   `secrets/builds-webhook-secret` / `CASA_BUILDS_WEBHOOK_SECRET`).

Steps 1, 2 and 4 are credential steps: Devon's.

## The endpoint: `POST /api/builds/events`

No session. LAN (`http://192.168.12.151:3200/api/builds/events`) and tunnel
(`https://home.devswartz.com/api/builds/events`). `src/server.ts`'s session preHandler skips exactly this
method+path; the route checks one of three credentials:

| Sender | Credential | Body |
|---|---|---|
| apple-ci `notify.sh` | `Authorization: Bearer <shared secret>` | notify event (below) |
| Xcode Cloud webhook | `?app=<key>&key=<hex HMAC-SHA256(secret, "xcode-cloud:<key>")>` | Apple's payload |
| App Store Connect API webhook | `x-apple-signature: hmacsha256=<hex HMAC-SHA256 of the raw body>` | Apple's payload |

A request with `x-apple-signature` is always verified against the raw bytes; a mismatch is 401. The secret
unset or shorter than 24 characters: **503 with the reason, every event refused** (never "open").

### notify event (strict)

```json
{"app":"casahub","lane":"nightly","stage":"testflight","status":"success",
 "version":"1.0.3","build":"104","sha":"abcdef1","duration_s":840,
 "url":"https://github.com/devswartz/Casa/actions/runs/123","error":null}
```

- Required: `app` (configured key), `lane`, `stage` (lowercase words, `[a-z][a-z0-9-]{0,31}`),
  `status` = `queued|running|success|failure`.
- Optional: `version` (`1.0.3`), `build` (`104` or `412.7`, string or integer), `sha` (lowercase hex,
  7–64), `duration_s` (0–604800), `url` (https), `error` (≤ 500 chars; send the first lines).
- Any other key → 400. Each 400 says which field and why.

**"Reached TestFlight"** = `status: success` with `stage: testflight`, or `lane: testflight` with
`stage: upload|done`. Senders: report `stage: testflight` when the build is on TestFlight.

**Nightly runs that skip** (main did not move) should still post one event (e.g.
`{"lane":"nightly","stage":"skipped","status":"success"}`): it is how the card knows the nightly ran.

### Replies

| Code | When |
|---|---|
| 200 `{stored:true, duplicate, event_id, push}` | the event is on disk (fsynced, renamed) |
| 200 `{stored:false, ignored:true}` | an Apple event that is not a build state (ping, other types) |
| 400 | validation, unknown app, not JSON |
| 401 | bad/missing credential (audited once a minute, never the secret) |
| 500 `not_stored` | the write failed, or `data/builds.json` is unreadable (it is never overwritten) |
| 502 `push_failed` (`stored:true`) | notify event stored but the push it needed did not reach any device: `notify.sh` falls back to HA notify |
| 503 | the shared secret is not set |

A retried delivery (same content within 15 min) is not stored twice and returns the first `event_id`;
its push is attempted again if the first one failed.

### Apple mapping

Xcode Cloud: `BUILD_CREATED` → queued, `BUILD_STARTED` → running, `BUILD_COMPLETED` → success
(`SUCCEEDED`), failure (`FAILED`, `ERRORED`; error = the failing actions and their error counts),
canceled (`CANCELED`, `SKIPPED`; closes the run, never pushes). `lane: xcode-cloud`, `stage` = the
workflow name, `build` = `ciBuildRun.number` (the app's build number, §3.5), `sha` = the source
commit. An Xcode Cloud success is **not** "on TestFlight" (the orchestrator's `notify.sh` says that).
ASC `buildUploadStateUpdated`: `COMPLETE` → success at stage `upload`, `FAILED` → failure.
Signed Apple requests without `?app=` are placed by `asc_app_id` / `xcode_cloud_product` in lab.yaml.

## Storage

`<data>/builds.json` (`/opt/casa/data/builds.json`): the last **50 events per app** plus the push
dedupe record (30 days, ≤ 500 keys). Written to a temp file, fsynced, renamed, directory fsynced.

## Push (src/push.ts, to `CASA_BUILDS_PUSH_TO`, default `devon`)

- Every **failure**. **Success** only when the build reached TestFlight. Stages never push on their own.
- One push per build per kind: key = app + build number (else the sha). The same build failing at two
  stages, or reported by both `notify.sh` and Xcode Cloud, pushes once. The record is on disk, so a
  restart does not repeat a push.
- Text: "CasaHub 1.0.3 (104) on TestFlight, 14 min" / "CasaHub (106) build failed" + "validate
  (nightly): first error line". Tapping opens Lab → Builds (`casa://lab/builds`).
- HA notify is the fallback on the **sender** side: any non-2xx from casa (including 502 push_failed).

## Lab → Builds card

On the Lab overview under the panels (admin only, like Maintenance), and full page at `#lab/builds`
with the recent events. One row per app:

- last TestFlight build: version (build), age, lane, duration, link;
- **QUEUED / BUILDING** with stage and age while the newest event is queued/running (< 6 h);
- **STALE** when the app's `expected_hours` passed with no event (nightly apps: 26 h by default;
  none ever received counts too);
- a run that said queued/running and went silent for 6 h, and the last failure (until a later
  success), shown as faults;
- config problems, an unset shared secret, an unreadable store: each a red line on the card.

## Ship to TestFlight

`POST /api/builds/:app/dispatch {ref}` (admin session): GitHub `workflow_dispatch` on the app's
workflow (`apple.yml` by default) with `inputs: {testflight: "true"}` and the ref (default `main`;
the in-page sheet offers `main` + the repo's last 20 tags from `GET /api/builds/:app/refs`).
Refused, before GitHub is called, while the app has a build queued/running (409 `busy`), without a
token or repo (409 with the reason), or with a bad ref (400). GitHub's error comes back as 502 with
its message. A successful dispatch is recorded as a `queued` event (`lane: manual`, `stage:
dispatch`), so a second tap is refused until the pipeline reports. Audited.

## For agents: `GET /api/builds[?app=<key>]`

Read-only. Authorization: the runner's own bearer (`Bearer casarun1.<runner>.<secret>`, as every
agent API) or Devon's session. Without `app`: every app's row. With `app`: that row plus its events,
newest first. Unknown app → 404 listing the known keys. The token is never in a reply.

```
curl -s -H "Authorization: Bearer $CASA_RUNNER_TOKEN" 'https://home.devswartz.com/api/builds?app=casahub'
```

## Config keys

| Key | Where | Default |
|---|---|---|
| `CASA_BUILDS_TOKEN` / `_FILE` | `.env` or `secrets/builds-token` | unset → intake refuses (503) |
| `CASA_BUILDS_WEBHOOK_SECRET` / `_FILE` | `.env` or `secrets/builds-webhook-secret` | the shared secret |
| `CASA_GITHUB_DISPATCH_TOKEN` / `_FILE` | `.env` or `secrets/github-dispatch-token` | unset → button disabled |
| `CASA_BUILDS_PUSH_TO` | `.env` | `devon` |
| `builds.apps[]` `key, name, repo, workflow, nightly, expected_hours, asc_app_id, xcode_cloud_product` | `config/lab.yaml` | see `config/lab.example.yaml` |

`/opt/casa/secrets` is mounted read-only at `/secrets` in the container (docker-compose.yml).
The reviewer demo (fixture mode) has none of this: every route answers 404.
