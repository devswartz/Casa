/*
 * data/maint.db — the maintenance layer's own SQLite file
 * (docs/maintenance-layer.md §3). Separate from casa.db so a bug here cannot
 * damage it and retention is independent. WAL, synchronous=FULL: an event is
 * on disk before anything acts on it.
 *
 * The DDL is the doc's, whole, including the tables Phase 0/1 does not write
 * yet (routines, wakes, actions, runbooks): later phases add behaviour, not
 * migrations.
 */
import Database from 'better-sqlite3';
import { join } from 'node:path';

export const DDL = `
CREATE TABLE IF NOT EXISTS maint_cases (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  fingerprint    TEXT NOT NULL,
  kind           TEXT NOT NULL,
  dedupe_key     TEXT,
  title          TEXT NOT NULL,
  state          TEXT NOT NULL CHECK (state IN
                  ('open','settling','routine','agent','waiting_devon','resolved','muted')),
  severity       TEXT NOT NULL,
  opened_at      INTEGER NOT NULL,
  last_event_at  INTEGER NOT NULL,
  resolved_at    INTEGER,
  settle_until   INTEGER,
  wake_at        INTEGER,
  deadline_at    INTEGER,
  deadline_fired_at INTEGER,
  deadline_set_at INTEGER,      -- when the current deadline was set (open/reopen); lets it move only earlier (§7.5)
  event_count    INTEGER NOT NULL DEFAULT 1,
  fire_count     INTEGER NOT NULL DEFAULT 1,
  parent_case_id INTEGER REFERENCES maint_cases(id),
  resolution     TEXT,
  root_cause     TEXT,
  muted_until    INTEGER,
  notes          TEXT
);
CREATE INDEX IF NOT EXISTS maint_cases_live ON maint_cases (state) WHERE state NOT IN ('resolved');
CREATE INDEX IF NOT EXISTS maint_cases_fp   ON maint_cases (fingerprint, opened_at);
CREATE INDEX IF NOT EXISTS maint_cases_deadline ON maint_cases (deadline_at) WHERE deadline_at IS NOT NULL AND deadline_fired_at IS NULL;

CREATE TABLE IF NOT EXISTS maint_events (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id      TEXT,
  received_at   INTEGER NOT NULL,
  occurred_at   INTEGER NOT NULL,
  clock_suspect INTEGER NOT NULL DEFAULT 0,
  source        TEXT NOT NULL,
  via           TEXT NOT NULL,
  kind          TEXT NOT NULL,
  state         TEXT NOT NULL CHECK (state IN ('firing','resolved','info')),
  severity      TEXT NOT NULL CHECK (severity IN ('debug','info','warn','error','critical')),
  lane          TEXT NOT NULL CHECK (lane IN ('direct','maintenance','log')),
  fingerprint   TEXT NOT NULL,
  dedupe_key    TEXT,
  entity        TEXT,
  title         TEXT NOT NULL,
  body          TEXT,
  payload       TEXT,
  case_id       INTEGER REFERENCES maint_cases(id),
  outcome       TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS maint_events_eid ON maint_events (source, event_id) WHERE event_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS maint_events_ts   ON maint_events (received_at);
CREATE INDEX IF NOT EXISTS maint_events_fp   ON maint_events (fingerprint, received_at);
CREATE INDEX IF NOT EXISTS maint_events_case ON maint_events (case_id);

CREATE TABLE IF NOT EXISTS maint_routines (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  name            TEXT NOT NULL UNIQUE,
  spec            TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('proposed','shadow','active','disabled','retired')),
  created_by      TEXT NOT NULL,
  created_at      INTEGER NOT NULL,
  approved_by     TEXT,
  review_at       INTEGER NOT NULL,
  runs_total      INTEGER NOT NULL DEFAULT 0,
  runs_ok         INTEGER NOT NULL DEFAULT 0,
  consecutive_fail INTEGER NOT NULL DEFAULT 0,
  last_run_at     INTEGER,
  disabled_reason TEXT
);

CREATE TABLE IF NOT EXISTS maint_wakes (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  ts          INTEGER NOT NULL,
  reason      TEXT NOT NULL,
  case_ids    TEXT NOT NULL,
  runner      TEXT NOT NULL,
  session_id  TEXT,
  model       TEXT NOT NULL,
  state       TEXT NOT NULL CHECK (state IN ('starting','running','done','no_outcome','failed','budget')),
  ended_at    INTEGER,
  units       INTEGER,
  detail      TEXT
);

CREATE TABLE IF NOT EXISTS maint_actions (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  ts           INTEGER NOT NULL,
  case_id      INTEGER REFERENCES maint_cases(id),
  routine_id   INTEGER REFERENCES maint_routines(id),
  wake_id      INTEGER REFERENCES maint_wakes(id),
  actor        TEXT NOT NULL,
  action       TEXT NOT NULL,
  params       TEXT NOT NULL,
  risk         TEXT NOT NULL CHECK (risk IN ('read','safe','disruptive')),
  dry_run      INTEGER NOT NULL DEFAULT 0,
  outcome      TEXT NOT NULL,
  detail       TEXT,
  check_status TEXT
);
CREATE INDEX IF NOT EXISTS maint_actions_ts ON maint_actions (ts);
CREATE INDEX IF NOT EXISTS maint_actions_action ON maint_actions (action, ts);

CREATE TABLE IF NOT EXISTS maint_escalations (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  ts         INTEGER NOT NULL,
  case_id    INTEGER REFERENCES maint_cases(id),
  by         TEXT NOT NULL,
  level      TEXT NOT NULL CHECK (level IN ('urgent','normal','digest')),
  to_user    TEXT NOT NULL,
  title      TEXT NOT NULL,
  body       TEXT NOT NULL,
  ask        TEXT,
  proposed_action TEXT,
  outcome    TEXT NOT NULL,
  push_detail TEXT,
  answered_at INTEGER,
  answer     TEXT
);

CREATE TABLE IF NOT EXISTS maint_deliveries (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  ts        INTEGER NOT NULL,
  event_id  INTEGER REFERENCES maint_events(id),
  escalation_id INTEGER REFERENCES maint_escalations(id),
  person    TEXT NOT NULL,
  attempt   INTEGER NOT NULL DEFAULT 1,
  outcome   TEXT NOT NULL,
  sent      INTEGER NOT NULL DEFAULT 0,
  detail    TEXT,
  next_retry_at INTEGER
);
CREATE INDEX IF NOT EXISTS maint_deliveries_retry ON maint_deliveries (next_retry_at) WHERE next_retry_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS maint_sources (
  source        TEXT PRIMARY KEY,
  expect_every_s INTEGER,
  last_seen     INTEGER,
  last_detail   TEXT,
  alarm_case_id INTEGER REFERENCES maint_cases(id)
);

CREATE TABLE IF NOT EXISTS maint_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS maint_runbooks (
  kind       TEXT PRIMARY KEY,
  text       TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL
);
`;

export function openMaintDb(dataDir: string): Database.Database {
  const db = new Database(join(dataDir, 'maint.db'));
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = FULL');
  db.exec(DDL);
  return db;
}
