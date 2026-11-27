# casa

The home app that replaces the Home Assistant companion app's *front end*,
without replacing Home Assistant.

- **Backend stays.** HA brokers ~20 integration families, the Alexa Lambda
  skill and four HomeKit bridges. Nothing here touches that.
- **CT117 `casa`** is the aggregation service: one login, one API, every
  upstream token server-side, per-user authorization enforced here because HA
  has no per-user entity ACL.
- **The web UI** is the app. It is served from this same origin, so the token
  never crosses one.
- **`ios/`** is a thin Swift shell that exists only for the things iOS
  withholds from a web app: a URL scheme, rich push, and later background
  location.

## Layout

| Path | What |
|---|---|
| `src/` | the aggregation service (Node 24 + Fastify + TypeScript) |
| `config/policy.yaml` | **the authorization model.** Deny by default |
| `config/users.yaml` | IdP subject → casa user + role |
| `web/` | the single-page app |
| `ios/` | the native shell + notification extension |
| `test/` | policy self-tests — these run inside `docker build` |
| `scripts/` | live verification and backups |
| `docs/` | the HA deep-link change, not yet applied |

## The rule that matters

`config/policy.yaml` is the only place authorization lives. A denied read is a
**404, never a 403** — a 403 confirms the thing exists. The HA WebSocket is
subscribed **once** and filtered per user inside this process; the raw stream is
never fanned out to browsers. The doors are confirmed in the UI every time but
need no second passkey (Devon, 2026-11-27); an alarm, if one is ever added,
and rack power still demand a fresh ceremony for every role.

Change the policy and the build will tell you if you broke it:

```bash
docker compose build api          # 11 policy self-tests run here
scripts/verify_full.sh            # 21 live checks against the running service
```

## Operating it

```bash
cd /opt/casa
docker compose up -d                  # api
docker compose --profile idp up -d    # + Pocket ID
docker compose logs -f api
```

Backups: `/usr/local/bin/casa_backup.sh` at 04:25 daily (audit log, restore-tested).
