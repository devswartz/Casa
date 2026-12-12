# Home Assistant → phone push (`POST /api/v1/notify/ha`)

HA alerts (a lock gone `unavailable`, a lock that would not unlock on arrival)
reach the phone through casa's APNs push, not the HA app. Code: `src/ha-notify.ts`.

## Base URL HA must use

**`https://home.devswartz.com`.** Checked from the HA VM (101): it gets `200`
from `https://home.devswartz.com/healthz`. `http://192.168.12.151:3200` (the
docker mapping `3200:8080`, see `docker-compose.yml`) **times out** from the HA
VM, the Proxmox host and CT105 even though CT117 listens on it, so the LAN
address is not usable as things stand. Use the public URL.

## Where the token lives

- Casa side: `CASA_HA_NOTIFY_TOKEN` in `/opt/casa/.env` on CT117 (then
  `docker compose up -d api` / the deploy script's restart so it is read).
- HA side: `casa_notify_token_header` in HA's `secrets.yaml`, holding the whole
  `Bearer <token>` header value (see below), built from the **same** token.
- Generate with e.g. `openssl rand -hex 32`. Never commit it. Under 24
  characters or unset ⇒ the endpoint is disabled and answers `503` with the reason.
- The token is valid for this one route only (exact `POST /api/v1/notify/ha`);
  on any other URL it is just an invalid bearer (`401`). Rotate by changing both
  places.

## Contract

`POST /api/v1/notify/ha`, `Authorization: Bearer <token>`, JSON body ≤ 4 KB:

| field | | |
|---|---|---|
| `title` | required, ≤ 80 | |
| `body` | ≤ 240 | |
| `urgent` | bool, default false | true ⇒ APNs `interruption-level: time-sensitive` |
| `key` | ≤ 120 | dedupe/collapse id, also the notification thread (`ha-<key>`) |
| `cooldown_s` | int 0–86400, default 600 | dedupe window for this key |
| `to` | casa user, default `devon` (`CASA_HA_NOTIFY_TO`) | must be a household user; needs a registered push device |
| `url` | `casa://…` or a relative path starting with one `/` | default `casa://alerts`; anything else ⇒ 400 |
| `source` | ≤ 40 | label for the audit record |

Responses: `200 {sent, deduped, failed}` (`deduped:true` ⇒ `sent:0`, an identical
`key`+person was delivered within `cooldown_s`) · `400 {error:"invalid",reason}` ·
`401` bad/missing token · `409 no_devices` · `413` body too large · `429
rate_limited` (30 attempts/hour overall) · `502 push_failed` (APNs rejected
every device) · `503 disabled` / `push_unconfigured`. Never a 200 with nothing sent
except `deduped`.

Policy: not subject to `claude-push-policy.ts` (Claude-only) and **not** subject to
place-alert quiet hours: these are home-safety alerts and are always delivered;
`urgent` only raises the iOS interruption level. A failed send does not start a
cooldown, so a retry goes through. Every call is audited (`user: home-assistant`,
never the token). `/api/v1/health` has `ha_notify`: `enabled`, `sent_24h`,
`deduped_24h`, `failed_24h`, `last_sent_ms`, `last_sent_key`, `last_failure`.

## HA config

`configuration.yaml`:

```yaml
rest_command:
  casa_notify:
    url: "https://home.devswartz.com/api/v1/notify/ha"
    method: POST
    headers:
      Authorization: !secret casa_notify_token_header
    content_type: "application/json"
    timeout: 15
    payload: >-
      {{ {"title": title, "body": body | default(""), "key": key | default(""),
          "urgent": urgent | default(false), "source": "home-assistant"} | tojson }}
```

`secrets.yaml`. The secret is named `casa_notify_token_header` and holds the
**whole** `Authorization` header value, `Bearer <token>`, not the bare token:
HA cannot template a `!secret` into a string, so the `Bearer ` prefix has to be
inside the secret itself. `<token>` is the same value as `CASA_HA_NOTIFY_TOKEN`.

```yaml
casa_notify_token_header: "Bearer <token>"
```

Check a call from HA's Developer tools → Actions: `rest_command.casa_notify` with
`title: test`, `key: test.ping`. A non-2xx makes the action fail visibly in HA.

### Automation: lock unavailable for 5 minutes

```yaml
- alias: Casa push - lock unavailable
  triggers:
    - trigger: state
      entity_id: lock.front_door   # add each lock, or use a trigger per lock
      to: unavailable
      for: "00:05:00"
  actions:
    - action: rest_command.casa_notify
      data:
        title: "{{ trigger.to_state.name }} unavailable"
        body: "Unavailable for 5 minutes since {{ trigger.to_state.last_changed.astimezone().strftime('%H:%M') }}."
        key: "{{ trigger.entity_id }}.unavailable"
        urgent: true
```

### Automation: lock failed to unlock on arrival

Adapt the trigger to the existing arrival automation; the point is to call the
service when its unlock did not take effect:

```yaml
- alias: Casa push - arrival unlock failed
  triggers:
    - trigger: state
      entity_id: person.devon
      to: home
  actions:
    - action: lock.unlock
      target: { entity_id: lock.front_door }
      continue_on_error: true
    - delay: "00:00:20"
    - condition: not
      conditions:
        - condition: state
          entity_id: lock.front_door
          state: unlocked
    - action: rest_command.casa_notify
      data:
        title: "Front door did not unlock"
        body: "You arrived home but the lock is {{ states('lock.front_door') }}."
        key: "lock.front_door.arrival_unlock_failed"
        urgent: true
```

`rest_command` calls are not retried by HA; casa's dedupe makes it safe to call
twice for the same event.

### Camera alerts (Frigate person at front/back door)

Live since 2026-12-11. The `Frigate: person at Front Door` / `Back Door`
automations (ids `frigate_person_front_door`, `frigate_person_back_door`) keep
the HA Companion `notify.mobile_app_devons_iphone` action and add a second,
`continue_on_error` action right after it, so a Casa failure never blocks the
Companion push. It calls a second rest_command, `casa_notify_camera`, which uses
the same URL and the same `casa_notify_token_header` secret as `casa_notify`, but
also sends `url` (default `/cameras`) and `cooldown_s` (default 180):

```yaml
rest_command:
  casa_notify_camera:
    url: "https://home.devswartz.com/api/v1/notify/ha"
    method: POST
    headers:
      Authorization: !secret casa_notify_token_header
    content_type: "application/json"
    timeout: 15
    payload: >-
      {{ {"title": title, "body": body | default(""), "key": key,
          "url": url | default("/cameras"), "cooldown_s": cooldown_s | default(180),
          "urgent": false, "source": "home-assistant-camera"} | tojson }}
```

```yaml
    - action: rest_command.casa_notify_camera
      continue_on_error: true
      data:
        title: "Person at Front Door"
        body: "{{ who }} detected"
        key: "frigate-front_door"     # frigate-back_door for the back door
        url: "/cameras"
        cooldown_s: 180
```

The automation's own 3-minute `delay` plus Casa's 180 s per-key dedupe means one
push per camera per 3 minutes. A tap opens the Cameras page.
