# Notifications off Home Assistant: direct lane + maintenance layer

Status: **Phase 0 + Casa side of Phase 1 BUILT on a branch (§16), not deployed.** Designed 2026-12-04; the HA
changes in §10 belong to the HA manager, the code to the Casa manager.

Inputs: `/home/agent/ha-notification-inventory.md` (36 rows, A=6 B=10 C=20,
read-only audit 2026-12-04), `docs/ha-notify.md` + `src/ha-notify.ts` (the one
HA→Casa push route that exists), `src/push.ts`, `src/claude-push-policy.ts`,
`src/place-alerts.ts`, `src/ha-mqtt.ts`, the runner team model
(`runner/src/team.mjs`, `src/claude.ts`, `src/claude-routes.ts`).

## 0. What Devon asked for, in one screen

| Lane | What | Who decides | Reaches Devon |
|---|---|---|---|
| **A. Direct** | person at front/back door (Frigate), arrival "didn't unlock", garage/safety, arrival/departure | fixed rules in code | always, at once (Vida too where relevant) |
| **B. Maintenance** | **lock unavailable, lock failed to lock** (with a hard escalation deadline, §7.5), WAN drops, NoteApp health, Tuya, integration unavailable, device offline, backups, updates, battery, cron watchdogs, Proxmox post-boot, HA down | routine → agent | only if the agent (or a failed routine, or a watcher) says so |
| **C. Log only** | washer, TV-script failures, recoveries, success pings | nobody | never (visible in the log) |

Everything, in all three lanes, is written to one durable log **before** anything
else happens.

Decided by Devon (2026-12-04, via the Casa manager): **lock unavailable** and
**lock failed to lock** are MAINTENANCE items: the agent (or a routine) tries
reload-integration and an allow-listed lock retry, and escalates to a push only
if it cannot fix it. A lock case can **never** sit silently: a firm deadline
timer (§7.5) escalates it without any agent. The arrival **"didn't unlock"**
push stays DIRECT and urgent.

Decided (manager brief): **HYBRID triage.** Log first → known routine runs
without an agent → a *new kind* of problem wakes an agent within ~1 minute →
repeats group into one case (count + timeline, debounce, flap protection) → a
periodic sweep checks open cases, catches misses, proposes routines.

### Facts that shaped the design (checked 2026-12-04)

1. **The LAN path to Casa does not work.** From CT105:
   `curl -m4 http://192.168.12.151:3200/healthz` → timeout (`000`);
   `https://home.devswartz.com/healthz` → `200` (positive control, same tool).
   `docs/ha-notify.md` reports the same from the HA VM and the host. So today
   **every** HA→Casa call goes out through Cloudflare, i.e. **it fails during
   the very WAN drops that are the most common maintenance event** (≈11 drops
   in 7 days). HA's `rest_command` does not retry.
2. **Casa is already a client of HA's Mosquitto broker over the LAN**
   (`src/ha-mqtt.ts`, HA user `casa_mqtt`, enabled 2026-12-03). That is a LAN
   path that survives a WAN drop and that HA can write to natively
   (`mqtt.publish`). It is the ingest path for HA (§3.2).
3. **APNs needs the WAN too.** During a WAN outage *no* push can reach a phone
   by any route. The design therefore aims to *record* outage-time events with
   correct timestamps and deliver/collapse them when the WAN is back, not to
   pretend it can alert during the outage.
4. **Arrival/departure is already a Casa feature** (`src/place-alerts.ts`:
   per-viewer, per-person, per-place opt-in, debounced, bad-data-gated). HA has
   no arrival push today (inventory gap). Lane A arrival/departure = Casa place
   alerts; no HA involvement. (Open item: Devon still has to set his toggles.)
5. The iOS notification extension already attaches an image from the payload
   key `casa_image` (`ios/CasaNotifications/NotificationService.swift`), so a
   Frigate snapshot can ride a Casa push without app changes.
6. Casa already has the agent-job mechanism we need for wakes: a session
   started with `from:'agent', as:'<name>'` is kept out of Projects, never
   pushes, and is archived when done (`SessionRow.spawned_by`,
   `sweepAgentJobs`).
7. `config/critical.yaml` already lists the locks, garage, rack power and
   alarm. The maintenance executor reads its **forbidden** list from it (§6.4),
   so there is one source of truth for "never touch without Devon".

---

## 1. Architecture

```
 HA automations ──mqtt.publish──► casa/ingest/ha  ─┐   (LAN, survives WAN drop)
 CT105 cron, host script ──casa-event CLI──► POST /api/v1/events ─┤ (token per source; spool+retry)
 Casa itself (push failures, runner offline, place alerts…) ──ingest()──┤ (in-process)
 Legacy POST /api/v1/notify/ha ──shim──────────────────────────────────┘
                                   │
                                   ▼
                        ┌─────────────────────┐
                        │ 1 WRITE maint_events │  (sync, before anything else)
                        │ 2 classify kind→lane │  (src/maint-kinds.ts)
                        └───┬──────────┬───────┘
                 direct     │          │ maintenance / log
                            ▼          ▼
                 push now (APNs)   upsert case (fingerprint)
                 + delivery row        │
                 + retries             ├─ collateral of an active condition? → link, no wake
                                       ├─ routine matches? → run routine (executor) → success check
                                       ├─ new kind / severity≥error? → wake queue (after wake_after_s)
                                       └─ repeat → count++ only
                                       │
                       dispatcher tick (every 15 s): settle timers, wake queue,
                       heartbeats, routine checks, escalation caps
                                       │
                         wake ──► runner ct105, project "maintenance",
                                  profile "maint" (no Bash/Edit; maint tools only)
                                       │
                         agent: diag / act (allow-list) / resolve / snooze /
                                propose routine / escalate / request_fix
                                       │
                         escalation ──► Casa push (policy §7) + Maintenance page
```

New Casa files (Casa manager's workers): `src/maint-store.ts` (schema),
`src/maint-kinds.ts` (kind registry), `src/maint-ingest.ts` (HTTP + MQTT +
in-process), `src/maint-cases.ts` (grouping/state machine), `src/maint-dispatch.ts`
(tick, wakes, heartbeats), `src/maint-actions.ts` (executor + allow-list),
`src/maint-routines.ts`, `src/maint-routes.ts` (UI + agent API),
`src/maint-escalate.ts`. Runner: a `maint` session profile (§6.3).
Scripts: `scripts/casa-event` (CLI with spool), `scripts/casa-watch.sh`
(external watcher, §8).

Storage: **`data/maint.db`**, a separate SQLite file (WAL,
`synchronous=FULL` for `maint_events`), so a bug here cannot damage `casa.db`
and retention is independent. **`casa_backup.sh` must add it** (one line).

---

## 2. Event contract

### 2.1 Event object (same JSON on every path)

```jsonc
{
  "v": 1,
  "event_id": "01JE…",            // optional idempotency id (HA: {{ context.id }}); dup ⇒ 200 {duplicate:true}
  "source": "ha",                  // ha | ct105-cron | pve-host | casa | <registered source>
  "kind": "net.wan.down",          // dotted, from the kind registry (§2.3); unknown kinds accepted
  "state": "firing",               // firing | resolved | info   (info = one-shot, no open/close)
  "severity": "warn",              // debug | info | warn | error | critical
  "dedupe_key": "wan",             // optional; grouping key inside the kind (entity id, host, job…)
  "entity": "binary_sensor.1_1_1_1", // optional
  "title": "Internet down",        // ≤ 80
  "body": "1.1.1.1 unreachable for 2 min", // ≤ 480
  "occurred_at": "2026-12-04T10:00:12Z",   // source clock; Casa also stores received_at
  "to": ["devon"],                 // direct lane only; default from kind registry
  "url": "casa://lab/maintenance", // optional, same rule as ha-notify urlAllowed()
  "image": { "frigate_review": "1733306400.12-abc" },  // direct lane; Casa resolves to a signed casa_image
  "payload": { }                   // free JSON ≤ 4 KB, stored verbatim, shown to the agent trimmed
}
```

Rules:
- Body ≤ 8 KB total. Strings longer than their limit are **rejected (400)**, not
  truncated, as in `ha-notify.ts`.
- `lane` is **not** a caller field. The kind registry decides. A caller can
  neither downgrade a safety kind nor promote a noise kind into a push.
- `severity` from the caller is advisory; the registry may set a floor
  (e.g. `ha.down` is always `critical`).
- `occurred_at` more than 24 h old or 5 min in the future ⇒ stored with
  `clock_suspect=1`; such events never push (bad data) but are logged and
  counted.
- `kind: "heartbeat"` is special: updates `maint_sources.last_seen` only, never
  a row in `maint_events` (it would be 300 rows/day of noise).

### 2.2 HTTP: `POST /api/v1/events`

```
POST /api/v1/events
Authorization: Bearer <per-source token>
Content-Type: application/json
body: one event object, or {"events":[…≤50]}
```

| Response | When |
|---|---|
| `200 {results:[{event_id, id, lane, case_id?, outcome}]}` | stored. `outcome` ∈ `pushed`, `push_failed`, `push_deferred`, `grouped`, `new_case`, `routine_started`, `wake_queued`, `collateral`, `logged`, `duplicate` |
| `400 {error:"invalid", reason}` | schema |
| `401` | bad/missing token |
| `403 {error:"source_mismatch"}` | body `source` ≠ the token's source |
| `413` | > 8 KB |
| `503 {error:"disabled", reason}` | `CASA_MAINT=off` **and** the event is not direct-lane (direct lane is never disabled by the maintenance kill switch) |

A direct-lane event returns **after** the push attempt, so the caller sees
`pushed` or `push_failed` with the reason (fail visibly). A `push_failed` is
still `200` because the event was stored and Casa owns the retry (§7.4); the
body says so.

Tokens: `CASA_EVENT_TOKENS` in `/opt/casa/.env`, `source=sha256hex,source=sha256hex`
(only hashes on the box; each source holds its own plaintext token in a 0600
file). Same compare as `ha-notify.ts` (`timingSafeEqual` on digests); auth
skip in `server.ts` preHandler by exact method+path, like `NOTIFY_PATH`.
Rate limit per source: 120 events/min (a runaway script gets 429 and a
maintenance case `ingest.flood` is opened **once**).

### 2.3 MQTT (HA only): topic `casa/ingest/ha`

- HA publishes the same JSON, QoS 1, **not retained**, to `casa/ingest/ha`.
- Casa subscribes with its existing `casa_mqtt` session (clean session false,
  so QoS-1 messages published while Casa restarts are delivered on reconnect).
- `source` is forced to `ha` regardless of body.
- Casa answers nothing on MQTT. HA learns about failures from the heartbeat
  check (§8) and the Maintenance page, not from a reply.
- Trust model (no hardening, per Devon's posture): any client with broker
  credentials (HA, Frigate, casa_mqtt) could publish here. Worst case: a fake
  event. Noted, not mitigated. If Devon ever wants it, a Mosquitto ACL
  restricting `casa/ingest/#` writes to HA's user is a one-line add-on config.

### 2.4 Legacy shim

`POST /api/v1/notify/ha` keeps working unchanged (HA rows 4, 5 use it). It is
re-implemented as: build an event `{source:'ha', kind:'legacy.ha_notify',
dedupe_key:key, title, body, …}`, run it through ingest with lane forced
**direct**, and answer in the old response shape. It is removed only after
row 4 moves to `script.casa_event` (Phase 2) and row 5 to the maintenance lane (Phase 3) and the log shows 14 days with no
call.

### 2.5 Kind registry (`src/maint-kinds.ts`, code, reviewed)

```ts
interface KindSpec {
  lane: 'direct' | 'maintenance' | 'log';
  safety?: boolean;          // forced direct; never muted, never quiet-houred, exempt from caps
  alsoCase?: boolean;        // direct AND open a maintenance case
  deadline?: 'lock';         // maintenance: hard escalation deadline enforced by the tick, no agent needed (§7.5)
  severityFloor?: Severity;
  to?: string[];             // direct default recipients
  urgent?: boolean;          // APNs interruption-level time-sensitive
  cooldownS?: number;        // direct dedupe per (fingerprint, person); default 600
  wakeAfterS?: number;       // maintenance: wait this long for self-heal before waking; default 60
  settleS?: number;          // resolved must hold this long to close; default 300
  reopenS?: number;          // a re-fire within this after close reopens the case; default 1800
  collateralOf?: string[];   // condition kinds that explain this one (e.g. ['net.wan.down'])
  condition?: boolean;       // this kind is a house-wide condition others can be collateral of
  holdDuring?: string[];     // direct only: hold the push while one of these conditions is active
  expectEveryS?: number;     // for heartbeat sources (§8)
}
```

Initial registry (prefix match, longest wins):

| kind | lane | notes |
|---|---|---|
| `door.person` | direct | `to:['devon','vida']`, cooldown 180 s per camera, image from Frigate |
| `lock.unlock_failed` | direct, safety | urgent |
| `lock.unavailable` | maintenance, `deadline:'lock'`, severityFloor error | collateralOf WAN does **not** cancel the deadline; routine `smartthings-reload`; never mutable |
| `lock.lock_failed` (covers jammed, error, still unlocked N s after a lock command) | maintenance, `deadline:'lock'`, severityFloor error | new (inventory gap); routine `lock-retry`; never mutable |
| `garage.*` | direct, safety | `garage.opened_auto`, `garage.left_open` |
| `safety.*` | direct, safety | smoke/CO/leak if sensors ever exist; urgent |
| `presence.*` | direct | reserved; arrival/departure stays in place-alerts.ts |
| `net.wan.down` | maintenance, condition | wakeAfter 600 (modem routine first) |
| `svc.noteapp.health` | maintenance | collateralOf wan |
| `integration.unavailable`, `device.offline` | maintenance | collateralOf wan, `ha.down` |
| `tuya.watchdog` | maintenance | collateralOf wan |
| `device.failed_command` | maintenance | fireplace etc. |
| `security.ha_login_failed` | maintenance | |
| `ha.repair`, `ha.reauth`, `ha.discovery` | maintenance | |
| `backup.stale`, `backup.failed` | maintenance | |
| `update.available` | log | digest-only line in the Maintenance page |
| `update.failed` | maintenance | |
| `battery.low` | maintenance | wakeAfter 3600 (batch) |
| `cron.*` (vpn, claude_update) | maintenance | |
| `claude.login.expiring` | maintenance, severityFloor warn | escalation floor: ≤3 days ⇒ must escalate (§7.2) |
| `host.boot` | maintenance | `state:info`; problems>0 ⇒ severity error |
| `ha.down`, `ha.heartbeat_missing` | maintenance, condition, severityFloor critical | escalates by rule (§8) |
| `casa.*` | maintenance | Casa's own faults (push failure, runner offline, place-alert errors) |
| `appliance.*`, `ui.*`, `media.*` | log | washer, TV scripts, downloads |
| `media.share_rejected` | direct | to the sharer only, not urgent (§9 rows 12–13) |
| *unknown kind* | maintenance | always wakes the agent on first sight |

---

## 3. Schema (`data/maint.db`)

```sql
PRAGMA journal_mode = WAL;

-- Every event, every lane. Written before anything else happens.
CREATE TABLE maint_events (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id      TEXT,                       -- caller idempotency id
  received_at   INTEGER NOT NULL,           -- ms, Casa clock
  occurred_at   INTEGER NOT NULL,           -- ms, source clock (= received_at if absent)
  clock_suspect INTEGER NOT NULL DEFAULT 0,
  source        TEXT NOT NULL,
  via           TEXT NOT NULL,              -- http | mqtt | internal | legacy
  kind          TEXT NOT NULL,
  state         TEXT NOT NULL CHECK (state IN ('firing','resolved','info')),
  severity      TEXT NOT NULL CHECK (severity IN ('debug','info','warn','error','critical')),
  lane          TEXT NOT NULL CHECK (lane IN ('direct','maintenance','log')),
  fingerprint   TEXT NOT NULL,
  dedupe_key    TEXT,
  entity        TEXT,
  title         TEXT NOT NULL,
  body          TEXT,
  payload       TEXT,                       -- JSON ≤ 4 KB
  case_id       INTEGER REFERENCES maint_cases(id),
  outcome       TEXT NOT NULL               -- see §2.2
);
CREATE UNIQUE INDEX maint_events_eid ON maint_events (source, event_id) WHERE event_id IS NOT NULL;
CREATE INDEX maint_events_ts   ON maint_events (received_at);
CREATE INDEX maint_events_fp   ON maint_events (fingerprint, received_at);
CREATE INDEX maint_events_case ON maint_events (case_id);

-- One case per incident (fingerprint), maintenance lane + alsoCase kinds.
CREATE TABLE maint_cases (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  fingerprint    TEXT NOT NULL,
  kind           TEXT NOT NULL,
  dedupe_key     TEXT,
  title          TEXT NOT NULL,             -- from the first event; agent may retitle
  state          TEXT NOT NULL CHECK (state IN
                  ('open','settling','routine','agent','waiting_devon','resolved','muted')),
  severity       TEXT NOT NULL,             -- max seen
  opened_at      INTEGER NOT NULL,
  last_event_at  INTEGER NOT NULL,
  resolved_at    INTEGER,
  settle_until   INTEGER,                   -- state=settling: close if no re-fire by then
  wake_at        INTEGER,                   -- dispatcher: wake the agent at this time if still unresolved
  deadline_at    INTEGER,                   -- lock cases: escalate by rule at this time if not SETTLING/RESOLVED (§7.5)
  deadline_fired_at INTEGER,                -- set once when the deadline escalation was raised
  event_count    INTEGER NOT NULL DEFAULT 1,
  fire_count     INTEGER NOT NULL DEFAULT 1, -- firing transitions (flaps)
  parent_case_id INTEGER REFERENCES maint_cases(id), -- collateral of a condition case
  resolution     TEXT,                      -- self_healed | routine | agent | devon | collateral | expired
  root_cause     TEXT,                      -- agent's one line
  muted_until    INTEGER,
  notes          TEXT                       -- JSON array [{ts, by, text}]
);
CREATE INDEX maint_cases_live ON maint_cases (state) WHERE state NOT IN ('resolved');
CREATE INDEX maint_cases_fp   ON maint_cases (fingerprint, opened_at);
CREATE INDEX maint_cases_deadline ON maint_cases (deadline_at) WHERE deadline_at IS NOT NULL AND deadline_fired_at IS NULL;

-- Every action taken: by a routine, an agent, or Devon (approve button). Also diag reads.
CREATE TABLE maint_actions (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  ts           INTEGER NOT NULL,
  case_id      INTEGER REFERENCES maint_cases(id),
  routine_id   INTEGER REFERENCES maint_routines(id),
  wake_id      INTEGER REFERENCES maint_wakes(id),
  actor        TEXT NOT NULL,               -- routine:<id> | agent:<session> | devon
  action       TEXT NOT NULL,               -- allow-list id, e.g. ha.switch_cycle
  params       TEXT NOT NULL,               -- JSON
  risk         TEXT NOT NULL CHECK (risk IN ('read','safe','disruptive')),
  dry_run      INTEGER NOT NULL DEFAULT 0,  -- shadow mode
  outcome      TEXT NOT NULL,               -- ok | failed | refused | rate_limited | timeout
  detail       TEXT,
  check_status TEXT                         -- pending | passed | failed | n/a (routine success check)
);
CREATE INDEX maint_actions_ts ON maint_actions (ts);
CREATE INDEX maint_actions_action ON maint_actions (action, ts);

CREATE TABLE maint_routines (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  name            TEXT NOT NULL UNIQUE,
  spec            TEXT NOT NULL,            -- JSON, §5.1
  status          TEXT NOT NULL CHECK (status IN
                   ('proposed','shadow','active','disabled','retired')),
  created_by      TEXT NOT NULL,            -- agent:<session> | devon | seed
  created_at      INTEGER NOT NULL,
  approved_by     TEXT,                     -- devon when a disruptive step needed approval
  review_at       INTEGER NOT NULL,         -- next review (sweep), default +30 d
  runs_total      INTEGER NOT NULL DEFAULT 0,
  runs_ok         INTEGER NOT NULL DEFAULT 0,
  consecutive_fail INTEGER NOT NULL DEFAULT 0,
  last_run_at     INTEGER,
  disabled_reason TEXT
);

-- Agent sessions started by the dispatcher.
CREATE TABLE maint_wakes (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  ts          INTEGER NOT NULL,
  reason      TEXT NOT NULL,                -- new_kind | severity | routine_failed | sweep | devon
  case_ids    TEXT NOT NULL,                -- JSON array (a wake may batch ≤3 cases)
  runner      TEXT NOT NULL,
  session_id  TEXT,                         -- claude session id, null if start failed
  model       TEXT NOT NULL,
  state       TEXT NOT NULL CHECK (state IN ('starting','running','done','no_outcome','failed','budget')),
  ended_at    INTEGER,
  units       INTEGER,                      -- usage units (runner unitsOf)
  detail      TEXT
);

CREATE TABLE maint_escalations (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  ts         INTEGER NOT NULL,
  case_id    INTEGER REFERENCES maint_cases(id),
  by         TEXT NOT NULL,                 -- agent:<sid> | rule:<name> | watcher
  level      TEXT NOT NULL CHECK (level IN ('urgent','normal','digest')),
  to_user    TEXT NOT NULL,
  title      TEXT NOT NULL,
  body       TEXT NOT NULL,
  ask        TEXT,                          -- what Devon must do, one line
  proposed_action TEXT,                     -- JSON {action, params}: one-tap Approve in the UI
  outcome    TEXT NOT NULL,                 -- sent | deferred_quiet | capped | failed | answered
  push_detail TEXT,
  answered_at INTEGER,
  answer     TEXT                           -- approved | dismissed | muted:<until>
);

-- Every direct-lane delivery attempt (replaces ha_notify_log for new paths).
CREATE TABLE maint_deliveries (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  ts        INTEGER NOT NULL,
  event_id  INTEGER REFERENCES maint_events(id),
  escalation_id INTEGER REFERENCES maint_escalations(id),
  person    TEXT NOT NULL,
  attempt   INTEGER NOT NULL DEFAULT 1,
  outcome   TEXT NOT NULL,                  -- sent | deduped | held | failed | no_devices | fallback_sent
  sent      INTEGER NOT NULL DEFAULT 0,
  detail    TEXT,
  next_retry_at INTEGER
);
CREATE INDEX maint_deliveries_retry ON maint_deliveries (next_retry_at) WHERE next_retry_at IS NOT NULL;

-- Who is expected to talk to us, and when we last heard (heartbeats, §8).
CREATE TABLE maint_sources (
  source        TEXT PRIMARY KEY,           -- ha | ha-ws | ha-mqtt | ct105-cron:vpnwatch | casa-watch | runner:ct105 …
  expect_every_s INTEGER,                   -- null = no expectation (e.g. pve-host boot)
  last_seen     INTEGER,
  last_detail   TEXT,
  alarm_case_id INTEGER REFERENCES maint_cases(id)
);

-- Kill switch and knobs (UI-editable; env CASA_MAINT is the hard override).
CREATE TABLE maint_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
-- keys: agent (on|shadow|off), routines (on|shadow|off), quiet_start '22:00', quiet_end '07:30',
--       wake_max_hour 6, wake_max_day 24, escalate_normal_max_day 3

-- Per-kind runbook text the agent gets inline and Devon can read/edit in the UI.
CREATE TABLE maint_runbooks (
  kind       TEXT PRIMARY KEY,
  text       TEXT NOT NULL,                 -- ≤ 2 KB, enforced
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL
);
```

Retention: `maint_events` 180 days (≈ a few MB at current volume),
`maint_deliveries` 90 days, everything else kept. Heartbeats are not events.

---

## 4. Fingerprints, grouping and the case state machine

### 4.1 Fingerprint

```
fingerprint = kind_family(kind) + '|' + norm(dedupe_key ?? entity ?? '')
kind_family('net.wan.down') = 'net.wan'          // strip the last segment if it is a state word
                                                 // (down|up|failed|recovered|unavailable|available|still_down)
norm(s) = lowercase, trim, collapse whitespace
```

Source is deliberately **not** in the fingerprint: a WAN drop reported by HA's
`binary_sensor.1_1_1_1` and by `vpnwatch.py` is the same incident if both use
`dedupe_key:"wan"`. Sources that cannot agree on a key fall back to entity.

### 4.2 Case state machine

```
                  firing (no live case, none closed < reopenS)
                          │
                          ▼
   ┌──────────────► OPEN ──────── collateral of active condition ──► OPEN(parent=…) ─┐
   │                 │  │                                                            │
   │ re-fire         │  └─ routine matches ──► ROUTINE ── check passed ──► SETTLING   │
   │ (fire_count++)  │                           │ check failed / exhausted          │
   │                 │                           ▼                                   │
   │                 │ wake_at reached,     (routine.on_failure) ──► AGENT or WAITING_DEVON
   │                 │ still unresolved          │                                   │
   │                 └────────────────────► AGENT ── agent resolves ──► SETTLING     │
   │                                         │  └─ agent escalates ──► WAITING_DEVON │
   │                                         └─ snooze(until) ──► OPEN(wake_at=until)│
   │                                                                                 │
   │        resolved event / agent resolve / routine check passed                    │
   │                          ▼                                                      │
   └──── re-fire ─────── SETTLING ── settle_until passes, no re-fire ──► RESOLVED ◄──┘
                                                                     (parent resolved and
                                                                      child resolved within grace)
   RESOLVED ── re-fire within reopenS ──► OPEN (same case, fire_count++, "reopened")
   any state ── Devon/agent mute(until) ──► MUTED ── until passes ──► previous state
   WAITING_DEVON ── Devon approves action / resolves / dismisses ──► SETTLING / RESOLVED
```

Rules:
- **Deadline (lock cases).** Independent of every state above: if
  `deadline_at` passes while the case is not `SETTLING`/`RESOLVED`, the tick
  raises the rule escalation of §7.5 and sets `deadline_fired_at`. The case
  keeps its state (routine/agent work continues). Muting, snoozing,
  collateral linking and the kill switch cannot clear or move it.
- **One live case per fingerprint.** Repeats while live only bump
  `event_count`/`last_event_at`/`severity` (max). A firing after `resolved`
  within `settleS` returns it to its previous active state and bumps
  `fire_count` (flap). This is what turns "one WAN outage" into one case,
  not 5 pushes.
- **Flap guard.** `fire_count ≥ 4` within 1 h ⇒ `wake_at` is not pushed earlier
  by further fires, and the case is tagged `flapping` for the agent; it does
  **not** create new wakes per flap.
- **Collateral.** When an event's kind has `collateralOf: ['net.wan.down']` and
  a `net.wan.down` case is live (or resolved < 10 min ago), the new case gets
  `parent_case_id` and **no `wake_at`**. When the parent resolves, each child
  that resolves within `grace = 10 min` closes with `resolution='collateral'`.
  A child still firing 10 min after the parent resolved gets `wake_at = now`
  (it was not just collateral). Inventory evidence: NoteApp health, lock
  unavailable, Tuya and Roborock all fire during WAN drops. **Exception:**
  lock cases are linked to the WAN parent (no separate agent wake) but keep
  their deadline (§7.5).
- **Self-heal window.** New case: `wake_at = opened_at + wakeAfterS` (default
  60 s; WAN 600 s so the modem routine and natural ~4-min recovery get first
  go). If it reaches `SETTLING` before `wake_at`, no agent is woken
  (`resolution='self_healed'`).
- **When an agent wakes** (dispatcher, at `wake_at`, case still not settling/resolved):
  1. the fingerprint has **no** resolved case in the last 30 days (new kind of
     problem), or
  2. severity ≥ `error`, or
  3. a routine for it failed (`on_failure: wake_agent`), or
  4. the case has been open > 6 h (sweep catches it, §6.6).
  A known fingerprint with severity ≤ warn, no routine, and a recent
  agent-resolved history is **not** woken again per occurrence: it is counted
  and waits for the sweep, which is exactly where "called in regularly on the
  same issue" turns into a routine proposal.

---

## 5. Routines

### 5.1 Spec

```jsonc
{
  "name": "wan-modem-cycle",
  "match": {
    "kind": "net.wan.down",               // exact or prefix "integration.unavailable"
    "dedupe_key": "wan",                  // optional glob
    "min_open_s": 120,                    // only after the case has been open this long
    "state": "firing"
  },
  "steps": [
    { "action": "ha.switch_cycle", "params": { "entity": "switch.modem_plug", "off_s": 15 } }
  ],
  "success_check": {                      // evaluated by the dispatcher, not the agent
    "type": "case_resolved",              // case_resolved | ha_state | http_ok
    "within_s": 600
    // ha_state: {"entity":"binary_sensor.1_1_1_1","state":"on","within_s":600}
  },
  "cooldown_s": 1800,                     // min time between runs of this routine
  "max_per_day": 4,
  "max_attempts_per_case": 2,             // second run only after the first check failed
  "on_failure": "escalate_devon",         // escalate_devon | wake_agent
  "auto_disable_after": 3,                // consecutive failed checks ⇒ status=disabled + escalate
  "notes": "WAN drops ~11/week; recovery ~4 min after a cycle (inventory row 7)."
}
```

### 5.2 Lifecycle

```
proposed ──(Devon approves, or all steps risk=safe)──► shadow ──(N=3 matching cases logged
   │                                                           OR Devon "activate now")──► active
   └─ Devon rejects ──► retired                         active ── auto_disable_after hit ──► disabled
                                                        active ── Devon/agent disables ──► disabled
                                                        disabled ── Devon/agent re-enables ──► shadow
                                                        any ── review finds no matches in 60 d ──► retired
```

- **Who may create.** The agent (`routine_propose`), Devon (UI), and the seed
  list (Phase 3). An agent-proposed routine whose steps are all `safe`
  actions goes straight to `shadow` with no approval; any `disruptive` step
  needs Devon's one tap (`proposed` until then). `forbidden` actions cannot
  be in a routine at all (the validator rejects the spec).
- **Shadow** = matched and logged as `dry_run=1` with "would have run X";
  the case still follows the normal path (agent may be woken). It exists to
  prove the *match* is right before the routine acts. After 3 shadow matches
  without a mismatch flag from the agent, it promotes itself to `active` and
  says so in the Maintenance page. (Devon may skip shadow with one tap.)
- **Running.** On match: check `cooldown_s`, `max_per_day`,
  `max_attempts_per_case`, the per-action rate limits (§6.4) and the kill
  switch. Any limit hit ⇒ no run, action row `rate_limited`, and the case
  follows `on_failure` (a routine that cannot run is a failed routine, not
  a silent skip). Case → `ROUTINE`.
- **Success check** is evaluated by the dispatcher tick; pass ⇒ case
  `SETTLING`, `consecutive_fail=0`; fail ⇒ `consecutive_fail++`, and either a
  second attempt (if allowed) or `on_failure`. **The agent is pinged only when
  the routine fails** — the requirement.
- **Auto-disable.** `consecutive_fail ≥ auto_disable_after` ⇒ `disabled`,
  `disabled_reason`, and a `normal` escalation to Devon ("routine X stopped
  working; disabled after 3 failures; cases go to the agent again").
- **Review.** `review_at` defaults to +30 days. The daily sweep lists routines
  past review with their stats; the agent keeps (review_at += 30 d), edits
  (new version → shadow), or retires them. A routine that has not matched in
  60 days is retired automatically.

### 5.3 Seed routines (Phase 3, status `shadow`)

| name | match | steps | check | on_failure |
|---|---|---|---|---|
| `wan-modem-cycle` | `net.wan.down`, open ≥ 120 s | `ha.switch_cycle` modem plug 15 s | case resolved within **600 s** (HA's 3-min check always reported "still down"; real recovery ~4 min) | escalate_devon after 2 attempts |
| `tuya-reload` | `tuya.watchdog` / back-door gangs unavailable ≥ 10 min, no WAN condition | `ha.reload_config_entry` (Tuya) | all 3 gangs available within 120 s | escalate_devon (re-auth is Devon's step) |
| `smartthings-reload` | `lock.unavailable` (HA already waited 5 min), no live WAN condition | `ha.reload_config_entry` (SmartThings) | lock available within 120 s | wake_agent (the deadline escalates regardless) |
| `lock-retry` | `lock.lock_failed` | if the lock is `unavailable`: `ha.reload_config_entry` (SmartThings) + wait 60 s; then `lock.retry_lock` | lock `locked` within 30 s | second attempt after 2 min, then wake_agent (the deadline escalates regardless) |

`smartthings-reload` and `lock-retry` are seeded **`active`**, not shadow
(Devon decided these fixes; the deadline bounds the risk). `lock-retry` is
the **only** routine that may contain `lock.retry_lock`; the routine
validator rejects it in any other spec, including agent-proposed ones.

These replace logic currently inside HA automations (rows 7, 10) — see §10.3 for
whether the actuation stays in HA during migration.

---

## 6. The maintenance agent

### 6.1 Where it runs

- Runner **ct105**, a dedicated project **`maintenance`**, path
  `/home/agent/maintenance` (plain folder, git-tracked for its `CLAUDE.md`
  only). Added live with
  `POST /api/v1/claude/runners/ct105/projects {"name":"maintenance","path":"/home/agent/maintenance"}`.
- **Not a manager team.** A wake is one plain session, started by Casa
  in-process as an agent job: `hub.start({runner:'ct105', project:'maintenance',
  text:<prompt>, model, owner:'devon', spawnedBy:'maintenance', profile:'maint'})`.
  `spawnedBy` gives the existing behaviour for free: out of the Projects list,
  no pushes, a Needs-you card only via escalation, archived when done.
- One wake at a time (queue). Cases whose `wake_at` falls within 60 s of each
  other are **batched** into one wake (≤ 3 cases).
- Fresh session per wake (no resume): context stays small and one case cannot
  poison the next. Continuity lives in the DB (case notes, runbooks, history),
  which the tools return.

### 6.2 What it gets (the prompt, ~1.5–3 K tokens)

```
[maintenance] Wake #412 · reason new_kind · 2026-12-04 10:03 CET
You are the house maintenance agent. Fix what you can with the maint tools,
then end with exactly one of: case_resolve, case_snooze, escalate.
Devon is told ONLY via escalate, and only when he must act or should know.
Never retry an action that failed twice; never act on stale data.

CASE 87 net.wan.down "Internet down"  severity warn  state agent  flapping:no
opened 10:00:12 · 3 events · fire_count 1 · children: 4 collateral (noteapp ×2, lock ×2)
timeline:
  10:00:12 ha firing  1.1.1.1 unreachable 2 min
  10:02:12 casa routine wan-modem-cycle → ha.switch_cycle ok
  10:12:12 casa check failed: case not resolved within 600 s
history (30 d, this fingerprint): 11 cases; 9 self-healed ≤6 min, 2 routine; last 2026-12-03 21:40
routines: wan-modem-cycle active, 14 runs / 12 ok, consecutive_fail 1
runbook net.wan: <≤2 KB text from maint_runbooks>
actions you may use here: diag.ha_state, diag.ping, diag.prom, ha.switch_cycle(switch.modem_plug) …
```

`CLAUDE.md` in `/home/agent/maintenance` (≤ 1 K tokens): the role, the
forbidden list, "fail visibly", "Devon's posture: not acting is fine", and
that permanent fixes to code/config go to the owning manager via
`request_fix`, never by hand.

### 6.3 Tools and permissions (the `maint` profile)

Runner change (Casa manager's worker, `runner/`): a session **profile**
`maint` that sets `tools` to **Read, Grep, Glob** (scoped to the project
folder) plus the MCP server `maint`, i.e. **no Bash, no Edit/Write, no
WebFetch, no Agent**. This is a hard limit enforced the same way managers'
read-only built-ins are today, not a prompt request. The guard hook and
billing gates still apply. Mode `default` is irrelevant (no tool needs
approval). Budget per wake: **10 minutes, 150 K usage units**, using the
worker budget mechanism; over budget ⇒ stopped, wake `budget`.

MCP tools (each is a thin call over the runner's existing WS link to Casa
`/api/v1/maint/agent/*`, identified by the session id; Casa checks the
session is a live maint wake and the case ids belong to it):

| tool | does | limits |
|---|---|---|
| `case_get(case_id)` | case, timeline (≤ 30 newest events), children, actions | |
| `case_history(kind?, fingerprint?, days≤90)` | compact table of past cases | ≤ 50 rows |
| `diag(name, params)` | named **read-only** diagnostics (below) | 30 per wake |
| `act(action, params, reason)` | run one allow-listed action (§6.4) | per-action limits |
| `case_note(case_id, text)` | append a note (≤ 500 chars) | |
| `case_resolve(case_id, root_cause, fix: 'none'|'action'|'routine'|'request_fix')` | → SETTLING | terminal |
| `case_snooze(case_id, until≤24h, reason)` | wake again at `until` | terminal, max 2 per case |
| `case_mute(kind|fingerprint, until≤14d, reason)` | stop waking for noise; visible in UI | not for safety kinds |
| `routine_propose(spec, why)` | validate + create (§5.2) | ≤ 2 per wake |
| `routine_set(routine_id, status)` | disable / re-enable / retire | cannot activate a disruptive routine |
| `runbook_update(kind, text)` | replace the runbook (≤ 2 KB) | diff shown in UI |
| `escalate(case_id, level, title, body, ask, proposed_action?)` | §7 | terminal; caps apply |
| `request_fix(project, text)` | `message_project` to the owning manager (HA manager for HA config, Casa manager for casa) for a permanent fix | ≤ 1 per case per day |

`diag` names (all read-only, all executed by Casa with its own credentials):
`ha_state(entity)`, `ha_history(entity, hours≤24)`, `ha_system_log(filter)`
(websocket `system_log/list`, **not** `/api/error_log`, which 404s here),
`ha_config_entries(domain)`, `ping(host)` (LAN allow-list of the guest map),
`http_get(name)` (named URLs: casa health, NoteApp health, Jellyfin, Frigate
stats), `prom(name)` (named PromQL from `lab.ts`'s table — no free PromQL),
`pve_status()` (Proxmox API, read-only token), `runner_status()`.

### 6.4 Action allow-list (`src/maint-actions.ts`)

Every action is code, with fixed parameters validated against an entity
allow-list. Nothing takes a free-form command, service name or URL.

| action | risk | params | per-action limit |
|---|---|---|---|
| `lock.retry_lock` | safe (special) | `entity` ∈ locks in `config/critical.yaml`; **calls `lock.lock` only — there is no unlock** | 2 per case, 6/day per lock, 2 min between attempts; refused if the lock was commanded `unlocked` (by anyone: app, keypad, arrival automation) after the failed lock event, or within 10 min after an arrival unlock; refused on a stale state (> 2 min old) |
| `ha.reload_config_entry` | safe | `domain` ∈ {tuya, smartthings, roborock, tractive, kasa, tapo, alexa_media, frigate, speedtestdotnet, …} | 6/h, 20/day per domain |
| `ha.switch_cycle` | safe | `entity` ∈ {`switch.modem_plug`} (named list), `off_s` 5–60 | 4/day, cooldown 30 min |
| `ha.button_press` | safe | named buttons (e.g. NoteApp re-check) | 10/day |
| `ha.update_entity` | safe | any sensor/binary_sensor | 60/h |
| `ha.backup_create` | safe | — | 2/day |
| `noteapp.restart` | disruptive | `env` ∈ {staging} safe / {production} disruptive | 3/day |
| `pve.restart_guest` | disruptive | `vmid` ∈ {102,103,108,109,110,111,112,113,114,115,116} | 2/day/guest |
| `docker.restart` | disruptive | named containers on named guests | 3/day |
| `casa.runner_update` | safe | runner name (the gentle drain) | 2/day |

**Forbidden (not implemented at all, so no prompt, approval or bug can call
them):** anything on `config/critical.yaml` entities (locks, garage cover,
alarm, rack power) — the executor loads that file and refuses any action whose
target is on it even if a later edit adds it to an allow-list. The **single,
hard-coded exception** is `lock.retry_lock` (lock only, never unlock, never
garage/alarm/power), callable from the `lock-retry` routine and from the
agent's `act()` on a `lock.lock_failed` case, sharing one set of caps.
Everything else on those entities (unlock, open, power) stays forbidden; restarting or
stopping **CT105, VM101, CT117 or the Proxmox host**; `claude-agent.service`;
`mount`; anything credential-shaped (logins, OAuth, API keys, HA re-auth);
writing HA config; deleting data. Doors/locks/garage/power are Devon's,
through the normal Casa UI.

**Disruptive actions** run only when (a) a routine approved by Devon calls
them, or (b) Devon taps **Approve** on an escalation that carries a
`proposed_action`. The agent's `act()` on a disruptive action returns
`refused: needs Devon` and suggests `escalate(…, proposed_action)`.

### 6.5 Rate limits and kill switch

- Wakes: ≤ 6/hour, ≤ 24/day globally; ≤ 3/day per case. Over the cap, the
  case stays queued; if it is severity ≥ error and has waited 30 min, a
  `normal` escalation says "maintenance agent rate-limited; case N waiting".
- Kill switch, two layers:
  - env `CASA_MAINT=live|shadow|off` (hard; restart to change).
  - UI settings `agent` / `routines` = `on|shadow|off`.
  - `shadow`: routines and the agent run with every `act` as `dry_run`
    (the agent sees "dry run: would have …"). Used in Phase 3.
  - `off`: **fallback passthrough, never silence.** Events are still logged
    and cases still grouped; the first firing of each case with severity ≥
    error sends one `normal` push (deduped per case), as HA does today but
    without the 5-pushes-per-outage. The Maintenance page shows a red
    "maintenance agent off" bar. Direct lane is unaffected by any switch.

### 6.6 The sweep

- **Deterministic tick (Casa, every 15 s):** settle timers, `wake_at`,
  routine success checks, delivery retries, heartbeat expectations (§8),
  escalation deferrals, retention. No agent.
- **Agent sweep, once a day at 07:00** (before the morning escalation
  window), and **only if there is material**: open cases > 6 h; fingerprints
  with ≥ 3 cases in 14 days and no routine; routines past `review_at` or
  with a failure; wakes that ended `no_outcome`/`failed`/`budget`; muted
  kinds expiring. Its prompt is a compact table (one line per item, ≤ 40
  lines). Its job: close stale cases, propose routines for recurring ones,
  review routines, update runbooks, and decide whether anything goes into a
  `normal` escalation. Empty material ⇒ no session, logged as "sweep: nothing
  to do".

### 6.7 Wake outcomes

| how the session ended | wake state | case |
|---|---|---|
| called a terminal tool | `done` | as the tool said |
| ended its turn without one | `no_outcome` | back to OPEN, `wake_at = now + 30 min`; second `no_outcome` on the same case ⇒ `normal` escalation "agent could not settle case N" |
| runner offline / start refused | `failed` | retried every minute for 30 min, then `normal` escalation (severity ≥ error) or left for the sweep |
| budget hit | `budget` | as `no_outcome` |

---

## 7. Escalation to Devon (and Vida)

### 7.1 Levels

| level | how | quiet hours | caps |
|---|---|---|---|
| **direct** (lane A events) | APNs alert; `urgent` kinds time-sensitive | ignored | per-fingerprint cooldown only; safety kinds exempt from every cap |
| **urgent** (maintenance) | APNs time-sensitive, `casa://lab/maintenance/case/<id>` | ignored | 1 per case per 6 h |
| **normal** | APNs alert | deferred to `quiet_end` (default 22:00–07:30) | 1 per case until its state changes; ≤ 3/day total, the 4th onward folds into the next morning summary |
| **digest** | no push; shown in the Maintenance page | — | — |

Morning summary: at `quiet_end`, if anything was deferred or capped, **one**
push "Maintenance: 2 things need you" (never sent when empty).

### 7.2 Who may escalate what

- The **agent**, via `escalate`, must fill `ask` (what Devon has to do, or
  "FYI: …"). `urgent` from the agent is allowed only for: a safety-adjacent
  fault it cannot fix (e.g. both locks unreachable after reload), HA down,
  Casa push path broken.
- **Rules** escalate without an agent, because these must not depend on the
  thing that might be broken: the **lock deadline** (§7.5), watcher alarms (§8), routine auto-disabled,
  `claude.login.expiring` ≤ 3 days (normal) / ≤ 1 day (urgent),
  `backup.stale` > 3 days (normal), `kill switch off` for > 24 h (normal,
  once).
- **Vida** gets direct-lane events her kind lists (`door.person`, locks,
  garage, safety) and `media.share_rejected` for her own shares. She never
  gets maintenance escalations.

### 7.3 Direct lane delivery

1. Resolve recipients (kind default ∩ household users with a device).
2. Dedupe per `(fingerprint, person)` within `cooldownS` (as `ha-notify.ts`).
3. `holdDuring`: if a listed condition case is live, the push is **held**
   (delivery row `held`), not dropped. When the condition resolves, held
   pushes whose own case is still firing after 5 min are sent with "(during
   an internet outage at HH:MM)"; ones that cleared are logged as `collapsed`.
   No kind uses this at first (lock unavailable moved to maintenance, §7.5);
   kept for future direct kinds that are known WAN collateral.
4. Frigate image: `image.frigate_review` → Casa fetches the snapshot through
   its Frigate upstream and sends `casa_image` as a signed short-lived URL
   (`src/sign.ts`), `mutable-content: 1`; `casa_url` opens the clip in
   Footage.
5. Payload: `aps.alert {title, body}`, `thread-id: <kind family>`,
   `interruption-level: time-sensitive` if urgent.

### 7.4 Push failure is itself an event

- APNs failure (`sendToUser` → `sent:0`): retry at +30 s, +2 min, +10 min
  (`maint_deliveries.next_retry_at`). Still failing ⇒ in-process event
  `casa.push.failed` (maintenance) **and**, for safety kinds, the
  **break-glass channel**: HA companion app via
  `POST http://<HA>/api/services/notify/mobile_app_devons_iphone`
  ("Casa could not deliver: <title>"). Outcome `fallback_sent`.
- `no_devices` for a person ⇒ `casa.push.no_devices` case, escalation to
  Devon (on the break-glass channel if Devon himself has no device).

### 7.5 Lock deadline (no agent needed)

Applies to `lock.unavailable` and `lock.lock_failed`. Set when the case opens
(or reopens), from the event's `occurred_at`:

| Situation at open | deadline | why |
|---|---|---|
| **house empty** (no household person `home` in Casa's place resolver; a paused/stale/unknown person counts as *not* home, so unknown ⇒ shorter) | **5 min** | nobody can check the door |
| **night** 22:00–07:00 local | **5 min** | the 8 pm / night lock is the one that matters |
| otherwise (someone home, daytime) | **15 min** | time for reload + 2 retries + one agent wake |

For `lock.unavailable` the clock starts at HA's event, which HA only sends
after 5 min unavailable, so the worst case from "lock dropped" to Devon's
phone is 10 min (empty/night) or 20 min (otherwise). If the situation changes
while the case is open (house becomes empty, night starts), the deadline is
recomputed and only ever moves **earlier**.

At the deadline, if the case is not `SETTLING`/`RESOLVED`, the **tick** (not
the agent) sends a rule escalation, level **urgent**, to Devon:
"Back door lock: failed to lock at 20:00, still unlocked (retry ×2 failed,
SmartThings reloaded)" — body built from the case's action rows, link to the
case. It is sent:
- whatever the agent's state (asleep, rate-limited, runner offline, mid-wake,
  `agent=off`, `CASA_MAINT=shadow|off`): the deadline runs in Casa's tick and
  needs only the push path;
- ignoring quiet hours and the daily cap; once per case (a reopened case gets
  a new deadline);
- re-checked just before sending: if the case reached `SETTLING`/`RESOLVED` in
  the meantime, it is not sent (logged `superseded`). During a WAN outage APNs
  is unreachable, so the escalation waits in `maint_deliveries` retries and
  this recheck stops a stale "lock offline" arriving after the lock is back;
- through the break-glass channel (§7.4) if APNs fails after its retries.

If the agent fixes it after the deadline push, a short follow-up push "Back
door lock is locked now" is sent (the only resolution push in the design,
because Devon was told there was a problem).

Who else: Vida does not get lock maintenance escalations (Open question 1).

---

## 8. Who watches the watcher

Three independent loops, each alarming through a different channel from the
one it watches.

| Watched | Watcher | Signal | Missing for | Alarm via |
|---|---|---|---|---|
| HA automations → Casa path | Casa tick | `heartbeat` event from HA automation every 5 min over **MQTT `casa/ingest/ha`** (the exact path real events use) | 15 min | case `ha.heartbeat_missing` (critical) ⇒ rule escalation **urgent**: "HA hasn't checked in since HH:MM — door/person alerts may be silent" |
| HA core | Casa | HA websocket connected (Casa already subscribes) + MQTT `homeassistant/status` | 5 min | case `ha.down` (condition); collapses ws/mqtt/heartbeat into one case |
| Cron sources | Casa tick | `heartbeat` per run (`ct105-cron:vpnwatch` 5 min, `…:login` 1 d, `…:update` 1 d) | 3× expected | maintenance case `cron.<name>.silent` (normal) |
| Maintenance agent | Casa tick | wake outcomes, runner online | §6.7 | normal escalation |
| **Casa itself** | `casa-watch.sh` on **CT105** cron every 2 min | `GET /api/v1/health` (LAN once fixed, public otherwise): `maint.tick_age_s < 60`, `maint.db_ok`, `push.configured` | 2 consecutive failures (≈ 4 min); 10 min for a WAN-only failure where public URL fails but LAN works | **break-glass**: HA companion app notify, once per incident + "Casa is back" |
| Casa (second, independent) | HA | MQTT LWT `casa/status = offline` (already published by `ha-mqtt.ts`) | 10 min | HA automation → `notify.mobile_app_devons_iphone` (the one HA push that stays) |
| `casa-watch.sh` | Casa tick | the watcher POSTs `heartbeat` `source:casa-watch` | 10 min | maintenance case `cron.casa_watch.silent` (normal) |
| WAN itself | n/a | nothing can push during a WAN outage | — | recorded with timestamps; collapsed on recovery |

Consequences:
- The HA companion app and `notify.mobile_app_devons_iphone` are **kept
  installed and working forever as the break-glass channel** — used only for
  "Casa is down/can't deliver". Removing it would leave nobody able to say
  Casa is dead. (Open question 5.)
- `/api/v1/health` gains `maint: {mode, tick_age_s, events_24h, open_cases,
  waiting_devon, wakes_24h, last_wake, sources:[{source, last_seen, late}],
  deliveries_failed_24h, db_ok}`. Never secrets.

### 8.1 Prerequisite: the LAN path

The design works on the public URL for scripts (they spool and retry), but
the watcher and scripts should prefer the LAN. **P0 task for the Casa
manager:** find why `192.168.12.151:3200` times out from CT105/VM101/host
(docker publishes `3200:8080` and CT117 listens). Until fixed, `casa-event`
tries LAN (2 s timeout) then public.

---

## 9. Migration per inventory row

Lane: **A** direct, **B** maintenance, **C** log/drop. Phase numbers from §10.

| # | Row | Today | Target | Phase | Change |
|---|---|---|---|---|---|
| 1 | Frigate person front door | HA companion | A `door.person` dedupe `front_door`, image, Devon+Vida | 2 | HA automation keeps its face/gemma gate and cooldown; replaces `notify.mobile_app_*` with `script.casa_event` (`image.frigate_review`). Dual-send 3 days, then companion step removed |
| 2 | Frigate person back door | HA companion | A `door.person` dedupe `back_door` | 2 | same as 1 |
| 3 | Garage open on arrival (disabled) | HA companion | A `garage.opened_auto`, safety | 2 | swap notify step for `script.casa_event` so it is right if ever re-enabled; stays disabled |
| 4 | Arrival unlock failed | Casa (legacy route) | A `lock.unlock_failed`, safety, urgent | 2 | `rest_command.casa_notify` → `script.casa_event`; legacy shim covers it until then |
| 5 | Lock unavailable 5 min | Casa (legacy route, urgent) | **B** `lock.unavailable`, deadline §7.5, routine `smartthings-reload` | 3 | stays on the legacy urgent push until the deadline timer is live and tested (Phase 3); then HA's automation emits `script.casa_event` firing/resolved instead |
| 6 | Washer finished | companion + Alexa | C `appliance.washer.done` (log); **Alexa announcement kept** | 4 | remove the phone notify step; add `script.casa_event` (log) |
| 7 | Modem auto-restart (3 pushes) | companion | B `net.wan.down` condition; routine `wan-modem-cycle` | 3 | HA keeps sensing; emits `net.wan.down` firing/resolved and (until Phase 5) keeps the power-cycle with its outcome as `net.wan.modem_cycled` info; all 3 pushes removed |
| 8 | NoteApp health alert | companion | B `svc.noteapp.health` dedupe prod/staging, collateralOf WAN | 3 | firing event instead of push |
| 9 | NoteApp recovered | companion | resolved event of row 8 (C as a push) | 3 | same automation emits `state: resolved`; push removed |
| 10 | Tuya watchdog | companion + persistent_notification | B `tuya.watchdog`; routine `tuya-reload` | 3 | HA emits firing/resolved + reload outcome; push removed; "still offline" → escalation (re-auth is Devon's) |
| 11 | YouTube download finished/failed | companion (Devon or Vida) | done: C `media.youtube.done` (log); failed: B `media.youtube.failed` | 4 | push removed. Note: the only Vida notification today; she loses "Added to Jellyfin" (Open question 1 covers Vida) |
| 12 | YouTube webhook bad link (Devon) | companion | A `media.share_rejected` to Devon, not urgent | 4 | it is feedback to a person who just acted; dropping it would make a failed share silent. Kept as a direct push via Casa |
| 13 | YouTube webhook bad link (Vida) | companion | A `media.share_rejected` to Vida | 4 | same |
| 14 | Fireplace failed to turn on | companion | B `device.failed_command` dedupe fireplace | 4 | push → event |
| 15–24 | TV/TV-box/YouTube scripts' persistent_notification | HA bell | C `ui.script_failed` dedupe script id (log) | 4 | optional: add `script.casa_event` beside the bell; bell stays (it is UI feedback in HA). Grouped cases visible if one script fails constantly |
| 25 | HA login attempt failed | HA bell | B `security.ha_login_failed`, dedupe source IP | 5 | Casa-side: poll `persistent_notification` via websocket for `http-login`, parse IP. Runbook: known LAN IPs (TV box .112) ⇒ resolve; unknown ⇒ escalate |
| 26 | Discovery / re-auth / repairs | HA bell | B `ha.reauth`, `ha.repair`, `ha.discovery` | 5 | Casa-side websocket: `repairs/list_issues` + config-entry state `setup_error`/`reauth` |
| 27 | Claude login expiry (cron 09:17) | HA REST notify | B `claude.login.expiring`, rule escalation ≤3 d / ≤1 d | 1 | `casa-event` beside the HA call (dual), then HA call removed (Phase 6) |
| 28 | Claude update watch | HA REST notify | B `cron.claude_update` | 1 | same |
| 29 | VPN watchdog */5 | HA REST notify | B `cron.vpn`; heartbeat every run | 1 | same |
| 30 | Proxmox post-boot health | HA REST notify | B `host.boot` (problems>0 ⇒ error) | 1 | `casa-event` with spool; Casa may be booting too: spool retries 30 min, then HA notify (break-glass) |
| 31 | `rest_command.casa_notify` plumbing | — | replaced by `script.casa_event` (MQTT) | 2→6 | kept until 14 days unused, then removed with the legacy route |
| 32 | Alexa announce (washer) | Echo | unchanged (not a phone push) | — | none |
| 33 | Unused blueprints | — | C | — | none (HA manager may delete) |
| 34 | Frigate native notifications | none | — | — | none |
| 35 | Node-RED / Alarmo / HA Cloud etc. | absent | — | — | none |
| 36 | Casa own pushes, *arr, mailrelay | Casa / none | Casa's own faults become `casa.*` events | 5 | Casa emits `casa.push.failed`, `casa.runner.offline`, `casa.place_alerts.error` in-process |

**Gaps from the inventory, new sources (Phase 5):**

| Gap | Kind | Source |
|---|---|---|
| Arrival/departure push | place alerts (already Casa) | Devon sets toggles; nothing to build |
| Lock failed to lock / jammed / errored | `lock.lock_failed` (**B**, deadline §7.5, routine `lock-retry`) | HA: `lock_doors_at_8_pm`, `lock_doors_when_house_empty` and any `lock.lock` (via one shared `script.casa_lock` wrapper) emit it when the action errors, the lock goes `jammed`, or it is not `locked` **45 s** after the command (SmartThings Z-Wave locks report in ~5–20 s); also emitted when `lock.lock` silently skipped an `unavailable` target. Phase 3, with row 5 |
| Garage left open | `garage.left_open` (A, safety) | HA: cover open ≥ 15 min and nobody home, or open at 22:00 |
| Backup stale | `backup.stale` (B) | Casa-side check of `sensor.backup_last_successful_automatic_backup` > 26 h |
| HA / PVE updates | `update.available` (log), `update.failed` (B) | Casa-side: `update.*` entities |
| Battery low | `battery.low` (B, batched) | HA generic automation over `device_class: battery` < 20 % |
| Integration unavailable / device offline | `integration.unavailable`, `device.offline` (B) | one HA automation over a **watch list** (`group.casa_watched`) unavailable ≥ 10 min; collateralOf WAN |
| DAS drive health | `device.health` (B, error) | `binary_sensor.das_*_health_problem` |
| Roborock water shortage | `device.needs_attention` (B) | HA state trigger |
| HA down | `ha.down` (B, critical) | §8 |
| Smoke/CO/leak | `safety.*` (A) | **sensor gap**, nothing to wire; reserved kinds |

---

## 10. Phases, HA contract, scripts

Safest first: every phase is additive or dual-send before anything is removed.

| Phase | What | Risk | Exit criterion |
|---|---|---|---|
| **0** | Casa: schema, ingest (HTTP+MQTT+internal), kind registry, cases, dispatcher tick, Maintenance page (read-only), health block. `CASA_MAINT=shadow`, agent off. LAN P0 investigated | none (nothing sends) | tests green; positive-control event visible in UI |
| **1** | Cron scripts (rows 27–30) **dual-send** via `casa-event`; HA heartbeat automation; `casa-watch.sh` on CT105; HA "Casa offline" automation | none (HA pushes unchanged) | 7 days: every cron heartbeat present, no ingest error |
| **2** | Direct lane: rows 1–4 to `script.casa_event`; Frigate dual-send 3 days; legacy shim live | low (dual) | Devon confirms Casa pushes with snapshot arrived for both doors; companion steps removed |
| **3** | Maintenance lane for rows 5, 7–10, 14 and lock-failed (HA emits events, its pushes removed; `script.casa_lock` wrapper); lock deadline timer live and tested **before** row 5 leaves the legacy urgent push; `smartthings-reload` + `lock-retry` `active`, other seed routines `shadow`; settings `routines=on` (so the two lock routines act; the others are individually `shadow`), `agent=shadow` (dry run) | medium: Devon stops getting WAN/NoteApp pushes | 7 days: each WAN drop = 1 case; agent shadow decisions reviewed by the Casa manager; then agent `on`, routines promote |
| **4** | Class C rows 6, 9, 11–13, 15–24 | low | push count from HA companion = 0 except break-glass |
| **5** | Gaps (§9) and Casa-side sources (rows 25, 26, 36) | low | each new kind has a positive-control event |
| **6** | Remove HA REST notify from cron scripts; remove `rest_command.casa_notify` + legacy route after 14 days unused | low | HA logbook: no `notify.mobile_app_*` call except "Casa offline" |

In Phase 3 the modem power-cycle **stays in HA** (it works without the WAN,
Casa→HA→plug does too over LAN but adds a hop that has never run in anger).
HA's automation just reports. After 2 weeks of clean case data, Phase 5 may
move the actuation to the Casa routine (`wan-modem-cycle` from shadow to
active) and HA's automation loses its action step — a separate, explicit HA
manager change.

### 10.1 The exact HA contract (for the HA manager)

`scripts.yaml` — the only thing automations call:

```yaml
casa_event:
  alias: Casa event
  mode: parallel
  max: 50
  fields:
    kind:        { required: true,  example: "net.wan.down" }
    state:       { required: false, example: "firing" }      # firing|resolved|info
    severity:    { required: false, example: "warn" }
    dedupe_key:  { required: false }
    entity:      { required: false }
    title:       { required: true }
    body:        { required: false }
    to:          { required: false, example: ["devon","vida"] }
    image:       { required: false }                          # {"frigate_review": "<id>"}
    payload:     { required: false }
  sequence:
    - action: mqtt.publish
      data:
        topic: casa/ingest/ha
        qos: 1
        retain: false
        payload: >-
          {{ {"v": 1, "event_id": context.id, "source": "ha",
              "kind": kind, "state": state | default("firing"),
              "severity": severity | default("warn"),
              "dedupe_key": dedupe_key | default(none), "entity": entity | default(none),
              "title": title, "body": body | default(""),
              "occurred_at": now().isoformat(),
              "to": to | default(none), "image": image | default(none),
              "payload": payload | default({})} | tojson }}
```

Heartbeat automation:

```yaml
- alias: Casa heartbeat
  id: casa_heartbeat
  triggers: [{ trigger: time_pattern, minutes: "/5" }]
  actions:
    - action: script.casa_event
      data: { kind: heartbeat, state: info, severity: debug, title: heartbeat }
```

Firing/resolved pattern (row 8 as the example; every B row follows it):

```yaml
- alias: NoteApp health → Casa
  id: noteapp_health_casa
  mode: queued
  triggers:
    - trigger: state
      entity_id: [binary_sensor.noteapp_production_health, binary_sensor.noteapp_staging_health]
      to: ["off", "unavailable"]
      for: "00:03:00"
      id: firing
    - trigger: state
      entity_id: [binary_sensor.noteapp_production_health, binary_sensor.noteapp_staging_health]
      to: "on"
      id: resolved
  actions:
    - action: script.casa_event
      data:
        kind: svc.noteapp.health
        state: "{{ trigger.id }}"
        severity: warn
        dedupe_key: "{{ trigger.entity_id }}"
        entity: "{{ trigger.entity_id }}"
        title: "{{ trigger.to_state.name }} {{ 'down' if trigger.id == 'firing' else 'up' }}"
        body: "state {{ trigger.to_state.state }} since {{ trigger.to_state.last_changed.astimezone().strftime('%H:%M') }}"
```

Direct lane (row 1): replace the notify step only, keep the gate:

```yaml
    - action: script.casa_event
      data:
        kind: door.person
        dedupe_key: front_door
        title: "Person at Front Door"
        body: "{{ who }} detected"
        image: { frigate_review: "{{ trigger.payload_json.after.id }}" }
        payload: { camera: front_door, sub_label: "{{ who }}" }
```

Lock wrapper (rows 5 and the lock gap; every automation that locks calls this
instead of `lock.lock`):

```yaml
casa_lock:
  alias: Lock and report failure to Casa
  mode: parallel
  fields:
    entity: { required: true }
    why:    { required: true, example: "lock_doors_at_8_pm" }
  sequence:
    - if: "{{ states(entity) in ['unavailable','unknown'] }}"
      then:
        - action: script.casa_event
          data: { kind: lock.lock_failed, state: firing, severity: error, dedupe_key: "{{ entity }}",
                  entity: "{{ entity }}", title: "{{ state_attr(entity,'friendly_name') }} failed to lock",
                  body: "{{ why }}: lock is {{ states(entity) }}", payload: { why: "{{ why }}" } }
        - stop: unavailable
    - action: lock.lock
      target: { entity_id: "{{ entity }}" }
      continue_on_error: true
    - wait_template: "{{ is_state(entity, 'locked') or is_state(entity, 'jammed') }}"
      timeout: "00:00:45"
    - if: "{{ not is_state(entity, 'locked') }}"
      then:
        - action: script.casa_event
          data: { kind: lock.lock_failed, state: firing, severity: error, dedupe_key: "{{ entity }}",
                  entity: "{{ entity }}", title: "{{ state_attr(entity,'friendly_name') }} failed to lock",
                  body: "{{ why }}: lock is {{ states(entity) }} 45 s after the command", payload: { why: "{{ why }}" } }
```

Plus one automation emitting `lock.lock_failed` `state: resolved` when a lock
becomes `locked`, and `lock.unavailable` firing (`for: 5 min`) / resolved.
Casa's `lock.retry_lock` calls `lock.lock` directly through HA's API (it is
the retry; it must not re-enter the wrapper).

Casa offline (the HA push that stays):

```yaml
- alias: Casa offline → companion (break-glass)
  id: casa_offline_breakglass
  triggers:
    - trigger: mqtt
      topic: casa/status
      payload: "offline"
  actions:
    - wait_for_trigger:
        - trigger: mqtt
          topic: casa/status
          payload: "online"
      timeout: "00:10:00"
      continue_on_timeout: true
    - condition: template
      value_template: "{{ not wait.trigger }}"
    - action: notify.mobile_app_devons_iphone
      data: { title: "Casa is down", message: "Casa has been offline for 10 min; home alerts are not being delivered." }
```

HA side rules: one `script.casa_event` per automation action; never put a
`notify.mobile_app_*` call anywhere else; config changes go through the HA
manager's normal process (skill `ha-config`), and the repo mirror is updated.

### 10.2 External scripts: `casa-event` CLI

`scripts/casa-event` (POSIX sh + curl + jq, no Node), installed to
`/usr/local/bin/casa-event` on CT105 and the Proxmox host.

```
casa-event --source ct105-cron:vpnwatch --kind cron.vpn --state firing \
           --severity warn --dedupe vpn --title "VPN still degraded" --body "…" [--payload-json '{…}']
casa-event --source ct105-cron:vpnwatch --heartbeat
```

- Token: `/etc/casa-event/<source>.token` (0600), one per source.
- URL: `CASA_EVENT_URLS="http://192.168.12.151:3200 https://home.devswartz.com"`,
  tried in order (2 s / 10 s timeouts).
- On failure: write the JSON to `/var/spool/casa-event/<ts>-<rand>.json`; every
  invocation first flushes the spool (oldest first, `event_id` makes it
  idempotent). A spooled event older than 30 min ⇒ break-glass: one HA notify
  ("Casa unreachable from <host>; N events spooled"), at most once per hour.
- Exit code 0 only on a 200; non-zero otherwise (scripts already log).
- Python scripts (`check_claude_login.py`, `check_claude_update.py`,
  `vpnwatch.py`) call it via `subprocess.run([...], timeout=30)`. Each gets a
  `NOTIFY_VIA=ha|casa|both` setting: Phase 1 `both`, Phase 6 `casa`.
- `post-boot-health.sh`: same, with `--retry-for 1800` (Casa may still be
  starting after a host boot).

---

## 11. Maintenance page (visible but quiet)

- Lives under **Lab → Maintenance** (`casa://lab/maintenance`). New policy
  surface `maintenance`, **admin only** (Devon). No nav badge, no home tile;
  the only entry points are Lab and escalation pushes. When something is
  `waiting_devon`, Lab's tab shows a small dot — nothing else.
- Tabs:
  1. **Needs you** — escalations unanswered: title, ask, case link, buttons
     **Approve** (runs `proposed_action` through the executor as `actor:devon`),
     **Resolve**, **Mute 1 d / 7 d**, **Dismiss**.
  2. **Cases** — open first, then resolved (filter by kind/lane/days): state
     chip, count, fire_count, opened/last, resolution, root cause; detail
     view = timeline of events + actions + agent notes + wake transcripts
     (link to the archived Claude session).
  3. **Routines** — status, match summary, runs ok/total, last run, review
     date; toggle, edit (→ shadow), approve proposed, retire.
  4. **Log** — every event, all lanes, searchable; direct-lane rows show the
     delivery outcome per person.
  5. **Health** — sources and last seen, watcher state, wakes today and units
     used, kill switches, runbooks (view/edit).
- API (session auth, admin): `GET /api/v1/maint/overview`,
  `GET /api/v1/maint/cases?state=&kind=&days=`, `GET /api/v1/maint/cases/:id`,
  `POST /api/v1/maint/cases/:id/{resolve,mute,note}`,
  `GET|POST /api/v1/maint/routines`, `PUT /api/v1/maint/routines/:id`,
  `POST /api/v1/maint/escalations/:id/{approve,dismiss}`,
  `GET /api/v1/maint/events?…`, `GET|PUT /api/v1/maint/settings`,
  `GET|PUT /api/v1/maint/runbooks/:kind`. Every write is audited.

---

## 12. Rollback

| Phase | Rollback | Time |
|---|---|---|
| 0 | `CASA_MAINT=off`; nothing else depends on it | minutes |
| 1 | scripts `NOTIFY_VIA=ha`; disable heartbeat automation | minutes |
| 2 | HA manager reverts automations 1–4 from the repo mirror (companion steps back); the legacy route never went away | ≤ 15 min |
| 3 | revert rows 5, 7–10/14 and the lock wrapper (row 5 back on the legacy urgent push) (their pushes come back); or keep them and set `CASA_MAINT=off` (passthrough §6.5 gives one push per case) | ≤ 15 min |
| 4–5 | revert individual automations; Casa-side sources have per-source enable flags | minutes |
| 6 | only after 14 days clean; reverting = re-add HA REST in scripts (`NOTIFY_VIA=both`) | minutes |

Data: `maint.db` is separate; dropping the feature = stop using it, no
migration of `casa.db`. A failed deploy is a normal Casa revert + deploy.

---

## 13. Test plan

Unit (in `npm test`, the count must grow by the number added):
- ingest: schema limits (400s), token↔source mismatch 403, idempotent
  `event_id`, clock_suspect, heartbeat not stored, 8 KB limit, flood → one case.
- registry: a safety kind cannot be downgraded by severity/caller; unknown
  kind → maintenance + wake.
- grouping: 5 fires of one fingerprint = 1 case, `event_count 5`; flap
  (fire/resolve ×4 within 1 h) = 1 case, `fire_count 4`, no extra wakes;
  reopen within `reopenS`; settle timer closes; WAN collateral: NoteApp/lock
  children get parent, close as collateral, a child still firing 10 min after
  parent resolves gets a wake.
- routines: cooldown, max/day, max attempts, success check pass/fail,
  on_failure paths, auto-disable at 3, shadow logs dry runs and promotes after
  3, a spec with a forbidden action is rejected, a disruptive step needs approval.
- executor: every action validates params against its allow-list; a target
  on `critical.yaml` is refused even if listed; rate limits; `dry_run` in shadow.
- lock deadline: empty/night 5 min, otherwise 15 min, moves only earlier;
  fires with agent off, runner offline, `CASA_MAINT=off`, case muted/snoozed/
  collateral; not sent when the case settled first (`superseded`); once per
  case; follow-up "locked now" push; break-glass on APNs failure.
- `lock.retry_lock`: lock only (no unlock path exists — assert), caps 2/case
  6/day, refused after any unlock command or within 10 min of an arrival
  unlock, refused on stale state, rejected in any routine other than `lock-retry`.
- escalation: quiet-hour deferral + morning summary, daily cap, safety bypass,
  per-case once, Vida never gets maintenance.
- direct delivery: dedupe, `holdDuring` WAN hold then send-or-collapse, APNs
  failure retries then `casa.push.failed` and break-glass for safety kinds,
  `no_devices`.
- dispatcher: wake batching ≤ 3, rate caps, runner offline retry then
  escalation, `no_outcome` handling, sweep skipped when no material.
- watchers: missing HA heartbeat at 15 min → urgent; ws+mqtt+heartbeat down
  together → one `ha.down` case.
- runner: `maint` profile exposes exactly Read/Grep/Glob + `mcp__casa__maint_*`
  (a test asserting Bash/Edit/Write are absent), budget stop.

Live (positive controls, each through the identical path):
- `casa-event --heartbeat` from CT105 → `maint_sources.last_seen` moves.
- HA Developer tools → `script.casa_event` with `kind: test.ping` → event in Log
  within 2 s; the same while Casa restarts → delivered on reconnect (QoS 1).
- Lock (Phase 3, Devon present, daytime): `script.casa_event` with
  `kind: lock.lock_failed, dedupe_key: lock.test_fake` (a fake entity, so the
  retry is refused as not-a-critical-lock) → case opens, deadline 15 min,
  urgent push at the deadline with the agent set `off`. The real retry path is
  first exercised by a real failure; the routine's caps make that safe.
- Direct: `kind: door.person, dedupe_key: test` with a real Frigate review id
  → push with snapshot on Devon's phone (Devon confirms once).
- WAN drill (only if Devon wants it; otherwise wait for a real drop, ≈ daily):
  one case, collateral children, modem routine logged, zero pushes if healed.
- Watcher: stop the dispatcher via a test flag on a staging run → `casa-watch.sh`
  break-glass fires once; restore → "Casa is back".
- Kill switch: `off` → passthrough single push per error case.

---

## 14. Agent cost estimate

Units as Casa's usage page counts them (`unitsOf`: input + 1.25·cache_write +
0.1·cache_read + 5·output).

Per triage wake (Sonnet, `maint` profile, ~6 tool calls):
- cached prefix (Claude Code system prompt with only 3 built-ins + ~13 maint
  tools, CLAUDE.md ≤ 1 K): ≈ 12 K tokens → first call writes it: ≈ 15 K units
- prompt (case + history + runbook): 2–3 K input ≈ 3 K units
- 6 follow-up calls reading the growing cache (~15–20 K): ≈ 11 K units
- new input per step (tool results, capped by tool limits) ≈ 6 K
- output ≈ 1.5 K tokens ≈ 7.5 K units
- **≈ 40 K units per wake (range 30–70 K)**; hard cap 150 K.

Daily sweep (when it has material): ≈ 60–120 K units.

Volume (from the inventory's 10-day window): ~8 WAN drops, ~20 NoteApp,
1 Tuya, 1 login warning, 1 post-boot ≈ 3 maintenance incidents/day, of which
most are WAN + collateral. With grouping, self-heal windows and the modem
routine:

| | wakes/day | units/day | units/month |
|---|---|---|---|
| first 2 weeks (new kinds, routines in shadow) | 3–5 | 150–300 K + sweep 100 K | ≈ 6–10 M |
| steady state (routines active) | 0.3–1 | 15–40 K + sweep ~50 K (often skipped) | ≈ 1.5–3 M |

For scale: one worker task like this one is budgeted 4 M units. The whole
layer in steady state costs less than one worker task a month. Model choice:
Sonnet for triage (a wrong fix is expensive); Haiku is not recommended for
wakes that can act; the sweep uses Sonnet too. Both via the project's model
setting, so Devon can change them in the Claude page.

Cheapness levers already in the design: self-heal windows (most WAN drops
never wake anyone), collateral linking, no per-repeat wakes, fresh small
sessions, no Bash (no long command output), capped tool results, a sweep
that does not start when there is nothing to do.

---

## 15. Devon's decisions (DECIDED 2026-12-04, via the Casa manager)

These were open questions with defaults; Devon has answered all five. They
supersede any default text elsewhere in this doc (§0 "Vida too", §7.2 "Vida
gets direct-lane events").

1. **Vida — DECIDED: map alerts only.** Vida gets ONLY the map/place alerts
   she turns on herself (existing `src/place-alerts.ts`, per-viewer opt-in).
   **No** direct-lane HA alerts (person at door, arrival didn't-unlock,
   garage, safety) and **no** maintenance escalations go to her for now.
   Built as: every direct kind in the registry defaults to `to: ['devon']`;
   recipients are configurable per kind with `CASA_MAINT_RECIPIENTS`
   (`door.person=devon,vida;garage=devon`), so including Vida is an explicit
   config act; a caller's `to: ["vida"]` is dropped (and the drop is reported
   in the response) unless the config lists her. Maintenance escalations go
   to `CASA_MAINT_ADMIN` (default `devon`) only, regardless of config.
2. **Night — DECIDED: push person-at-door at any hour.** Direct lane has no
   quiet hours (as built). Not time-sensitive, so iOS Focus can still
   silence it; locks/garage/safety are time-sensitive.
3. **Maintenance quiet hours — DECIDED: the default.** Normal escalations
   wait for one 07:30 morning summary (22:00–07:30); only urgent ones wake
   him: lock deadline, HA down / heartbeat missing, Casa can't deliver,
   login expiry within a day. Lock deadlines 5 min house-empty/night,
   15 min otherwise.
4. **Agent autonomy — DECIDED: the default.** The agent may enable routines
   made only of safe allow-listed actions after a 3-case shadow run;
   anything restarting a guest, a container or NoteApp production needs
   Devon's one tap; the only lock action is re-locking a lock that failed to
   lock (capped, never unlock); doors, garage, rack power, CT105, VM101,
   CT117 and the Proxmox host are never touchable. (Applies from Phase 3; no
   agent or routine runs in Phase 0/1.)
5. **Break-glass — DECIDED: keep the HA companion app** permitted, used only
   for "Casa is down / can't deliver". Built as `CASA_BREAKGLASS_SERVICE`
   (default `notify.mobile_app_devons_iphone`), called by Casa after a
   safety/urgent push fails all retries or a person has no device.

---

## 16. What is built (Phase 0 + the Casa side of Phase 1), 2026-12-04

Branch `casa/e822e5bb-build-maintenance-layer`. Nothing deployed.

| Piece | Where |
|---|---|
| Kind registry, fingerprint, per-kind recipients | `src/maint-kinds.ts` |
| `data/maint.db`, the §3 DDL (all tables) + `deadline_set_at` on cases | `src/maint-store.ts` |
| Ingest (validation, idempotency, clock_suspect, heartbeat, rate limit + one `ingest.flood` case), cases (grouping, flap guard, reopen, settle, WAN collateral + 10 min grace), direct-lane delivery through `push.ts` with retries +30 s/+2 min/+10 min then `casa.push.failed` + break-glass, escalations (urgent/normal caps, quiet hours, 07:30 summary, admin only), the 15 s tick, lock deadline (§7.5, incl. only-earlier, superseded, follow-up), heartbeat watch (§8, alarms only after a source's first heartbeat), retention, health block | `src/maint.ts` |
| `POST /api/v1/events` (per-source tokens, `CASA_EVENT_TOKENS`; a `ct105-cron` token may also speak as `ct105-cron:<job>`), `GET /api/v1/maint/overview`, `GET /api/v1/maint/cases/:id` | `src/maint-routes.ts` |
| MQTT `casa/ingest/ha` on the existing `casa_mqtt` session (QoS 1) | `HaMqttPublisher.addIngest` in `src/ha-mqtt.ts` |
| Legacy shim | `src/ha-notify.ts` `onRecord` → `Maint.recordLegacy` |
| `/api/v1/health` → `maint: {…}` | `src/server.ts` |
| Read-only Lab → Maintenance page (cases, log, routines, sources), quiet text link under Lab, deep link `#lab/maintenance/case/<id>` | `web/assets/maint-view.js`, `app.js`, `lab-view.js`, `styles.css` |
| `casa-event` CLI with spool + retry | `scripts/casa-event` |
| `maint.db` backup | `scripts/casa_backup.sh` |

Env (all optional; `/opt/casa/.env`): `CASA_MAINT=live|shadow|off`
(default `shadow`), `CASA_EVENT_TOKENS`, `CASA_MAINT_RECIPIENTS`,
`CASA_MAINT_ADMIN`, `CASA_BREAKGLASS_SERVICE`. MQTT ingest needs
`CASA_HA_MQTT=on` (already on in production).

Deliberate deviations, for review:
- **Legacy shim mirrors, it does not re-route.** `/api/v1/notify/ha` keeps its
  own proven delivery and response codes; every outcome it records is
  mirrored into `maint_events` (via `legacy`, lane direct) and a failed push
  opens a `casa.push.failed` case. Re-routing it through the direct lane
  (with Casa-owned retries) is a Phase 2 change once direct delivery has been
  seen working live.
- **`CASA_MAINT=off` follows §6.5** (log, group, one normal push per error
  case) rather than §2.2's 503 for non-direct events; the two sections
  contradicted each other and §6.5 is the "never silence" rule.
- **`info` events** open/join a case only at severity ≥ error; below that they
  are logged (and counted on a live case).
- **Normal escalation cap** is 1 per case per 24 h (not "until its state
  changes").
- **Maintenance surface**: the page and API use a `maintenance` policy
  surface if `config/policy.yaml` defines one, else `audit` (admin-only).

Deferred (later phases per §10, or not asked for here): the agent wake and
runner `maint` profile (`wake_at` is recorded; nothing is woken), routines and
the action executor (`maint_routines`/`maint_actions` exist, empty), the
`ha.down` collapse of ws + MQTT + heartbeat (only the heartbeat watch is
built), `holdDuring`, Frigate `image.frigate_review` → signed `casa_image`
(Phase 2), approve/resolve/mute writes on the page, `casa-watch.sh`, and the
HA-side automations (HA manager).

### 16.1 The LAN path (§8.1) — root cause found, NOT a Casa config issue

`192.168.12.151:3200` times out from CT105 because of **CT117's host
firewall**, not Docker or Casa: `/etc/iptables/rules.v4` (restored by
`netfilter-persistent`, written 2026-11-25) puts three rules in Docker's
`DOCKER-USER` chain for the container port: allow `192.168.12.150`
(cloudflared on CT102), allow `172.16.0.0/12` (docker bridge), **drop
everything else to tcp/8080** (`casa: default deny`; same pattern for the idp
on 1411). Docker publishes `0.0.0.0:3200->8080` correctly and nothing in the
compose file needs to change. Counters at the time: 39 packets dropped.
Checked read-only; nothing was changed. The fix, if Devon wants the LAN path,
is one `RETURN` rule per LAN client (e.g. `-s 192.168.12.191` CT105,
`.180` HA, `.50` host) before the drop, saved to `rules.v4`. That is a
firewall decision for Devon/the manager. Until then `casa-event` falls back
to the public URL, and HA does not need it at all: HA ingests over MQTT.
