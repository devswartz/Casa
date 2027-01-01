/**
 * Claude Code from the phone: casa's half.
 *
 * casa is the CONTROL PLANE. It owns the session index, the event log that
 * lets a phone replay a session after a reconnect, the fan-out to the phone,
 * and push. It holds NO Claude credential and never runs the SDK: each
 * machine's runner (`runner/` in this repo) does that under its own token,
 * which never leaves that machine, and dials OUT to casa over an
 * authenticated WebSocket.
 *
 *     phone ──cookie──▶ casa-api ◀──wss + runner secret── casa-runner (CT105)
 *                                ◀──wss + runner secret── casa-runner (work PC, later)
 *
 * Runners are configured in casa's box-only `.env`:
 *     CASA_CLAUDE_RUNNERS=ct105:personal:<sha256 of the secret>[,<id>:<account>:<sha256>]
 * casa keeps only the hash, so its config cannot impersonate a runner. A runner
 * that is unknown, or whose secret or account does not match, is refused and
 * the refusal is shown on the page and written to the audit log.
 *
 * A machine with tokens for SEVERAL accounts (every session is routed among
 * them by availability; runner/src/accounts.mjs) lists them joined by `+`:
 *     CASA_CLAUDE_RUNNERS=ct105:personal+work:<sha256>,workpc:work+personal:<sha256>
 * The ORDER MEANS NOTHING: there is no default account (Devon, 2026-12-04:
 * "No PC should have a default - accounts should be picked by
 * availability"). The single-account form is unchanged. The runner may only
 * name accounts from this set; a hello, usage frame or session for any other
 * account is refused.
 *
 * A sleeping machine can be woken from casa's Wake button (Wake-on-LAN). The
 * packet must come from the LAN: casa sends it itself (src/wol.ts, unverified
 * from Docker) AND asks an always-on runner on the LAN, then the next relay:
 *     CASA_CLAUDE_WAKE=homepc:08B4D2EC4F28:192.168.12.255:192.168.12.179:ct105+workpc
 * i.e. <runner>:<mac, 12 hex>:<broadcast>:<directed ip>:<relay runner>[+relay…],
 * comma separated. Bad entries are logged and ignored, never guessed at.
 *
 * Absent on the demo instance — no runners configured, and fixture mode
 * refuses on top — so the surface does not exist there at all.
 */
import Database from 'better-sqlite3';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { WebSocket as WS } from 'ws';
import type { Principal } from './auth.js';
import type { Push } from './push.js';
import { claudePushAllowed, type ClaudePushKind } from './claude-push-policy.js';
import { faultOf, faultPush, faultRefusal } from './claude-fault.js';
import type { Audit } from './audit.js';
import { signedPath } from './sign.js';
import { UsageService, UsageStore, type SessionMarks } from './usage.js';
import { Handoffs, type HandoffTimeouts } from './handoff.js';
import { agentJobsDone, deletedIds, migrateArchive, setArchived, treeOf, withHiddenProjects } from './claude-archive.js';
import { migrateRetention, purgeLine, purgedReplay, startEventPurge } from './claude-retention.js';
import { FILE_GONE, migrateFileRetention, startFilePurge } from './claude-file-retention.js';
import { migrateGroups, projectLeads, topLeadOf } from './claude-groups.js';
import { capacityForecast, HOLD_MS, PUSH_GAP_MS, RATE_MS, type Forecast } from './claude-forecast.js';
import { paceSummary } from './pace-summary.js';
import { measureAllowances, allowanceOverride, MEASURE_MS, type Allowances } from './allowance.js';
import { accountsView, routingOf, ACCOUNT_STALE_MS, type AccountView, type Routing } from './account-view.js';
import { needsView } from './claude-needs.js';
import { codeStatus, type BuildInfo, type RunnerCode } from './build-info.js';

// ------------------------------------------------------------ runner auth ---

/** `accounts`: every account this runner may run a session on, in any order (no default). */
export interface RunnerEntry { id: string; accounts: string[]; hash: string }

/** How often the weekly allowances are measured again: they move over days, and it reads two weeks of use. */
const ALLOWANCE_EVERY_MS = 3_600_000;
const ACCOUNT = /^[a-z0-9][a-z0-9-]{0,30}$/;

const RUNNER_ID = /^[a-z0-9][a-z0-9-]{0,40}$/;

export const secretHash = (s: string): string => createHash('sha256').update(s).digest('hex');

/** `id:account[+account…]:sha256hex` entries, comma separated. Bad entries are reported, not guessed. */
export function parseRunners(spec: string): { entries: RunnerEntry[]; problems: string[] } {
  const entries: RunnerEntry[] = [];
  const problems: string[] = [];
  for (const raw of String(spec ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const [id, account, hash, ...rest] = raw.split(':');
    if (rest.length || !id || !account || !hash) { problems.push(`malformed runner entry (want id:account:sha256): ${raw.slice(0, 20)}…`); continue; }
    if (!RUNNER_ID.test(id)) { problems.push(`bad runner id ${id}`); continue; }
    if (!/^[0-9a-f]{64}$/.test(hash)) { problems.push(`runner ${id}: the third field must be the SHA-256 (64 hex) of its secret, never the secret`); continue; }
    if (entries.some((e) => e.id === id)) { problems.push(`duplicate runner id ${id}`); continue; }
    const accounts = account.split('+');
    if (accounts.length > 1 && accounts.some((a) => !ACCOUNT.test(a))) { problems.push(`runner ${id}: account names joined by + must be lowercase letters, digits and dashes`); continue; }
    if (new Set(accounts).size !== accounts.length) { problems.push(`runner ${id}: an account is listed twice`); continue; }
    entries.push({ id, accounts, hash });
  }
  return { entries, problems };
}

/**
 * A machine casa can wake, and the runners on its LAN that send the packet
 * for it, in the order they are tried (`waker` = the first, kept for callers
 * that name one).
 */
export interface WakeEntry { runner: string; mac: string; broadcast: string; ip: string; waker: string; relays: string[] }

const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

/** `runner:mac:broadcast:ip:relay[+relay…]` entries, comma separated. `known` (the configured runner ids) is checked when given. */
export function parseWake(spec: string, known?: string[]): { entries: WakeEntry[]; problems: string[] } {
  const entries: WakeEntry[] = [];
  const problems: string[] = [];
  for (const raw of String(spec ?? '').split(',').map((x) => x.trim()).filter(Boolean)) {
    const f = raw.split(':');
    if (f.length !== 5 || f.some((x) => !x)) { problems.push(`malformed wake entry (want runner:mac:broadcast:ip:relay[+relay…]): ${raw.slice(0, 40)}`); continue; }
    const [runner, mac, broadcast, ip, waker] = f as [string, string, string, string, string];
    if (!RUNNER_ID.test(runner)) { problems.push(`bad wake runner id ${runner}`); continue; }
    if (!/^[0-9a-fA-F]{12}$/.test(mac)) { problems.push(`wake ${runner}: the MAC must be 12 hex digits without separators`); continue; }
    if (!IPV4.test(broadcast) || !IPV4.test(ip)) { problems.push(`wake ${runner}: the broadcast and directed addresses must be IPv4`); continue; }
    const relays = waker.split('+');
    const badRelay = relays.find((x) => !RUNNER_ID.test(x));
    if (badRelay !== undefined) { problems.push(`wake ${runner}: bad waker runner id ${badRelay}`); continue; }
    if (new Set(relays).size !== relays.length) { problems.push(`wake ${runner}: a relay is listed twice`); continue; }
    if (known && !known.includes(runner)) { problems.push(`wake ${runner}: not a configured runner`); continue; }
    const unknownRelay = known ? relays.find((x) => !known.includes(x)) : undefined;
    if (unknownRelay) { problems.push(`wake ${runner}: waker ${unknownRelay} is not a configured runner`); continue; }
    if (relays.includes(runner)) { problems.push(`wake ${runner}: a machine cannot wake itself`); continue; }
    if (entries.some((e) => e.runner === runner)) { problems.push(`duplicate wake entry for ${runner}`); continue; }
    entries.push({ runner, mac: mac.toUpperCase(), broadcast, ip, waker: relays[0]!, relays });
  }
  return { entries, problems };
}

export type RunnerAuth = { ok: true; entry: RunnerEntry } | { ok: false; reason: string; claimed: string | null };

/** `Authorization: Bearer casarun1.<id>.<secret>` against the configured hashes. */
export function authenticateRunner(header: string | undefined, entries: RunnerEntry[]): RunnerAuth {
  const m = /^Bearer casarun1\.([a-z0-9][a-z0-9-]{0,40})\.(\S{32,})$/.exec(String(header ?? ''));
  if (!m) return { ok: false, reason: 'no runner credential', claimed: null };
  const [, id, secret] = m as unknown as [string, string, string];
  const entry = entries.find((e) => e.id === id);
  const given = Buffer.from(secretHash(secret), 'hex');
  // Compare against SOMETHING even for an unknown id, so timing does not
  // reveal which ids exist.
  const want = Buffer.from(entry?.hash ?? '0'.repeat(64), 'hex');
  const match = timingSafeEqual(given, want);
  if (!entry) return { ok: false, reason: 'unknown runner', claimed: id };
  if (!match) return { ok: false, reason: 'wrong secret', claimed: id };
  return { ok: true, entry };
}

/**
 * Whether the Claude surface may exist in this process at all. Fixture mode
 * (the App Store reviewer demo) never; otherwise only once a runner is
 * configured. The same belt-and-braces as Apps: absence of config, AND a
 * refusal in fixture mode in case config is ever added to `.env.demo`.
 */
export function claudeAvailableFor(lookup: (k: string) => string | undefined): boolean {
  if ((lookup('CASA_FIXTURE_FILE') ?? '') !== '') return false;
  return parseRunners(lookup('CASA_CLAUDE_RUNNERS') ?? '').entries.length > 0;
}

// -------------------------------------------------------------- the store ---

export type Status = 'starting' | 'running' | 'waiting' | 'idle' | 'done' | 'error' | 'fault' | 'lost';
export const MODES = ['default', 'acceptEdits', 'plan', 'bypassPermissions'] as const;
export type Mode = typeof MODES[number];

export interface SessionRow {
  id: string; runner: string; account: string; machine: string; project: string; cwd: string;
  title: string; status: Status; mode: Mode;
  /** The model it RUNS on: what was asked for until its `init`, then the resolved id Claude Code reports. For display only. */
  model: string | null; owner: string;
  created_at: number; last_activity: number; fault: string | null;
  tokens_in: number; tokens_out: number; origin: 'casa' | 'takeover';
  api_key_source: string | null; archived: number; pending: number; detail: string | null;
  /**
   * Room for the next phase, deliberately unused now: persistent NAMED agents
   * (kind 'agent', resumed each time, with a description other agents can
   * read) beside today's ad-hoc sessions. Nullable, so nothing breaks.
   */
  kind: 'session' | 'agent' | 'handoff_writer'; name: string | null; description: string | null;
  /** Set when the Hand off procedure moved this session on: it is read-only history from then on. */
  moved_to: string | null;
  /**
   * Manager/worker teams (runner feature `team1`). A top manager has role
   * 'manager' and no parent; a worker has a parent (its DIRECT manager) and a
   * root (the top manager). JSON columns are stored as text.
   */
  role: TeamRole | null; parent_id: string | null; root_id: string | null; depth: number;
  task: string | null; scope: string | null; branch: string | null; worktree: string | null;
  /**
   * The model that was CHOSEN: an alias ('opus'), an explicit id, or null for
   * the default. This, never `model`, is what a resume, a hand off or a
   * rotation asks for, so an alias keeps meaning the newest of its family.
   */
  model_choice: string | null;
  model_reason: string | null; budget: string | null; ask_deploy: number;
  /** Why the runner put this worker on its account (runner/src/accounts.mjs); null when there was no choice to make. */
  account_reason?: string | null;
  team_state: string | null; team_wait: number; report: string | null; rotated_to: string | null;
  /** 1 once Devon CHOSE this session's mode (picker, or a start that differs from the default). */
  mode_pinned?: number;
  title_custom?: number;
  /** When Devon last focused this session (casa's clock; claude-needs.ts); fault and team-finished cards are unseen until then. */
  seen_at?: number | null;
  /**
   * Top sessions only, casa's clock: when the session last did something that
   * needs Devon (a turn finished, a fault, an error, or its team just
   * finished). The fault and team cards compare THIS with seen_at, never
   * last_activity: an idle close, a reconcile, a resume's init/account/mode,
   * a usage reading or a queue note is activity, not news.
   */
  attention_at?: number | null;
  /** A top manager's latest notify_devon (runner team.mjs): a Needs-you card until Devon opens the chat (seen_at). */
  notify_text?: string | null; notify_at?: number | null; notify_urgent?: number;
  /**
   * The agent that started this session through the admin API (`from: 'agent',
   * as: '<name>'` on POST /sessions), or null for Devon's own. An agent's job
   * is not one of Devon's projects: it is left out of the Projects list, never
   * pushes, shows in Needs-you only when it really needs him (a pending ask or
   * notify_devon), and archives itself once finished (sweepAgentJobs).
   */
  spawned_by?: string | null;
  /**
   * Auto-resume after a usage limit (runner feature `resume1`, its
   * `autoresume` events): 'scheduled' (resumes at `resume_at`), 'unknown' (the
   * limit came with no reset time) or 'capped' (the per-day cap is used);
   * null when nothing is pending. `resume_note` is the runner's reason.
   */
  resume_state?: 'scheduled' | 'unknown' | 'capped' | null; resume_at?: number | null; resume_note?: string | null;
}

export type TeamRole = 'manager' | 'worker' | 'deploy';

/** A push body: one line, at most this long (APNs shows about two lines on a lock screen). */
/**
 * The overview as the phone's socket carries it: every field the list, the
 * side bar and the header draw, without each row's `task` and `report` text.
 * Those two were ~76% of a 1.5 MB frame (250 rows, 2026-12-03) that went out
 * uncompressed (Cloudflare does not compress WebSocket frames) on every usage
 * reading — 9-18 MB/min to an open Claude page. Only an open worker's head
 * shows them, and it reads the full row from GET /sessions/:id and from its
 * `session` frames. GET /api/v1/claude keeps the full rows (brotli'd by CF).
 */
export function phoneOverviewFrame(ov: { sessions: SessionRow[] } & Record<string, unknown>): string {
  const sessions = ov.sessions.map((row) => { const { task: _t, report: _r, ...rest } = row; return rest; });
  return JSON.stringify({ type: 'overview', ...ov, sessions });
}

export const PUSH_BODY_MAX = 180;
export function pushClip(v: unknown, n = PUSH_BODY_MAX): string {
  const t = String(v ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}
/** Worker states that are still running, and those that hold work for a merge. */
export const TEAM_ACTIVE = ['working', 'asking'] as const;
/** Team states that mean "not finished": a session that is lost/errored while in one becomes `lost`. */
export const TEAM_UNFINISHED: readonly string[] = ['working', 'asking', 'waiting'];
export const DEFAULT_MODELS = { light: 'haiku', standard: 'sonnet', heavy: 'opus' } as const;
/** A manager session's model when none was chosen (Devon, 2026-12-14); workers use the tiers above. Same constant in runner/src/team.mjs. */
export const DEFAULT_MANAGER_MODEL = process.env.CASA_MANAGER_MODEL || 'opus';
/** Fable is only ever Devon's fresh pick for a manager (Devon, 2026-12-30): no successor carries it over. Same functions in runner/src/team.mjs. */
export const isFable = (model: unknown): boolean => /fable/i.test(String(model ?? ''));
export const successorModel = (model: string | null): string | null => (isFable(model) ? DEFAULT_MANAGER_MODEL : model);
/** The alias of a resolved model id's family ("claude-opus-5-5[1m]" -> "opus[1m]"); anything else as it is. Same function in runner/src/team.mjs. */
export const familyAlias = (id: string): string => id.replace(/^claude-(opus|sonnet|haiku|fable)-\d[\w.-]*/, '$1');
export interface ProjectSettings {
  runner: string; project: string; manager_default: boolean; ask_deploy: boolean; models: { light: string; standard: string; heavy: string };
  updated_at: number | null; updated_by: string | null;
  /** The project's git remote and branch, as last measured on its machine (Hand off records it; "Move project" builds on it). */
  repo: { url: string; branch: string | null; seen_at: number | null } | null;
}

/** Columns added after the table first shipped: [name, SQL type + default]. */
const TEAM_COLUMNS: [string, string][] = [
  ['role', 'TEXT'], ['parent_id', 'TEXT'], ['root_id', 'TEXT'], ['depth', 'INTEGER NOT NULL DEFAULT 0'],
  ['task', 'TEXT'], ['scope', 'TEXT'], ['branch', 'TEXT'], ['worktree', 'TEXT'], ['model_reason', 'TEXT'],
  ['budget', 'TEXT'], ['ask_deploy', 'INTEGER NOT NULL DEFAULT 0'], ['team_state', 'TEXT'],
  ['team_wait', 'INTEGER NOT NULL DEFAULT 0'], ['report', 'TEXT'], ['rotated_to', 'TEXT'],
  // Hand off (src/handoff.ts): the session it moved to.
  ['moved_to', 'TEXT'],
  // 1 once Devon renamed a manager: until then a manager shows its PROJECT NAME, not its first prompt.
  ['title_custom', 'INTEGER NOT NULL DEFAULT 0'],
  // Why the runner put this worker on its account (runner/src/accounts.mjs).
  ['account_reason', 'TEXT'],
  ['model_choice', 'TEXT'],
];

export interface EventRow { seq: number; ts: number; e: Record<string, unknown> }
/** The most events one read of a session sends the page (ClaudeStore.page). */
export const EVENT_PAGE = 2000;

type TeamField = 'model_choice' | 'role' | 'parent_id' | 'root_id' | 'depth' | 'task' | 'scope' | 'branch' | 'worktree' | 'model_reason' | 'budget' | 'ask_deploy' | 'team_state' | 'team_wait' | 'report' | 'rotated_to' | 'moved_to' | 'account_reason';
const TEAM_BLANK: Omit<Pick<SessionRow, TeamField>, 'model_choice'> = {
  role: null, parent_id: null, root_id: null, depth: 0, task: null, scope: null, branch: null, worktree: null,
  model_reason: null, budget: null, ask_deploy: 0, team_state: null, team_wait: 0, report: null, rotated_to: null, moved_to: null,
  account_reason: null,
};

export class ClaudeStore {
  db: Database.Database;
  readonly filesDir: string;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.filesDir = join(dataDir, 'claude-files');
    mkdirSync(this.filesDir, { recursive: true });
    this.db = new Database(join(dataDir, 'casa.db'));
    this.db.pragma('journal_mode = WAL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS claude_sessions (
        id TEXT PRIMARY KEY, runner TEXT NOT NULL, account TEXT NOT NULL, machine TEXT NOT NULL,
        project TEXT NOT NULL, cwd TEXT NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'default', model TEXT, owner TEXT NOT NULL,
        created_at INTEGER NOT NULL, last_activity INTEGER NOT NULL, fault TEXT, detail TEXT,
        tokens_in INTEGER NOT NULL DEFAULT 0, tokens_out INTEGER NOT NULL DEFAULT 0,
        origin TEXT NOT NULL DEFAULT 'casa', api_key_source TEXT, archived INTEGER NOT NULL DEFAULT 0,
        kind TEXT NOT NULL DEFAULT 'session', name TEXT, description TEXT
      );
      CREATE INDEX IF NOT EXISTS claude_sessions_act ON claude_sessions (last_activity DESC);
      CREATE TABLE IF NOT EXISTS claude_events (
        session_id TEXT NOT NULL, seq INTEGER NOT NULL, eid TEXT, ts INTEGER NOT NULL,
        kind TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (session_id, seq)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS claude_events_eid ON claude_events (eid) WHERE eid IS NOT NULL;
      CREATE TABLE IF NOT EXISTS claude_pending (
        session_id TEXT NOT NULL, rid TEXT NOT NULL, body TEXT NOT NULL, ts INTEGER NOT NULL,
        PRIMARY KEY (session_id, rid)
      );
      -- Raw material for the usage-analytics view (a later task). One row per
      -- rate_limit_event and one per finished turn; nothing reads them yet.
      CREATE TABLE IF NOT EXISTS claude_ratelimits (
        id INTEGER PRIMARY KEY AUTOINCREMENT, runner TEXT NOT NULL, account TEXT NOT NULL, session_id TEXT,
        ts INTEGER NOT NULL, status TEXT, type TEXT, overage INTEGER NOT NULL DEFAULT 0,
        five_hour_util REAL, five_hour_resets INTEGER, five_hour_status TEXT,
        seven_day_util REAL, seven_day_resets INTEGER, seven_day_status TEXT
      );
      CREATE INDEX IF NOT EXISTS claude_ratelimits_ts ON claude_ratelimits (account, ts);
      -- relative_weight is the SDK's total_cost_usd. On a subscription it is a
      -- notional API price: usable to compare turns, never to be shown as money.
      CREATE TABLE IF NOT EXISTS claude_turns (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, runner TEXT NOT NULL, account TEXT NOT NULL,
        ts INTEGER NOT NULL, subtype TEXT, models TEXT NOT NULL DEFAULT '[]',
        input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_creation_tokens INTEGER,
        num_turns INTEGER, duration_ms INTEGER, duration_api_ms INTEGER, relative_weight REAL
      );
      CREATE INDEX IF NOT EXISTS claude_turns_ts ON claude_turns (account, ts);
      CREATE TABLE IF NOT EXISTS claude_files (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, name TEXT NOT NULL, mime TEXT NOT NULL,
        size INTEGER NOT NULL, created_at INTEGER NOT NULL
      );
      -- Runners casa asked to start a worker for a manager elsewhere (start_worker {machine}): their spawn may name it as parent.
      CREATE TABLE IF NOT EXISTS claude_remote_parents (manager TEXT NOT NULL, runner TEXT NOT NULL, PRIMARY KEY (manager, runner));
      -- Messages held while their runner was offline or updating (ClaudeHub.send):
      -- delivered in order at its next hello, or expired with a visible note.
      CREATE TABLE IF NOT EXISTS claude_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, runner TEXT NOT NULL, ts INTEGER NOT NULL,
        by TEXT NOT NULL, origin TEXT NOT NULL DEFAULT 'devon', blocks TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'queued', done_at INTEGER, detail TEXT
      );
      CREATE INDEX IF NOT EXISTS claude_queue_state ON claude_queue (state, runner, id);
      -- Per-project team defaults Devon edits on the page.
      -- Small facts casa must remember across restarts (the last forecast alert pushed, per runner).
      CREATE TABLE IF NOT EXISTS claude_notes (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS claude_projects (
        runner TEXT NOT NULL, project TEXT NOT NULL, manager_default INTEGER NOT NULL DEFAULT 0,
        ask_deploy INTEGER NOT NULL DEFAULT 0, models TEXT, updated_at INTEGER, updated_by TEXT,
        PRIMARY KEY (runner, project)
      );
    `);
    // Migration: the team columns, added in place to an existing table.
    const have = new Set((this.db.prepare('PRAGMA table_info(claude_sessions)').all() as { name: string }[]).map((c) => c.name));
    for (const [name, type] of [...TEAM_COLUMNS, ['mode_pinned', 'INTEGER NOT NULL DEFAULT 0'] as [string, string]]) if (!have.has(name)) this.db.exec(`ALTER TABLE claude_sessions ADD COLUMN ${name} ${type}`);
    // Rows from before model_choice only kept the id their alias resolved to at the time; the choice was the alias.
    if (!have.has('model_choice')) {
      const set = this.db.prepare('UPDATE claude_sessions SET model_choice = ? WHERE model = ?');
      for (const { model } of this.db.prepare('SELECT DISTINCT model FROM claude_sessions WHERE model IS NOT NULL').all() as { model: string }[]) set.run(familyAlias(model), model);
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS claude_sessions_root ON claude_sessions (root_id)');
    // Migration: the project's repository (every project is a GitHub repo; Devon, 2026-12-01).
    const pc = new Set((this.db.prepare('PRAGMA table_info(claude_projects)').all() as { name: string }[]).map((c) => c.name));
    for (const [n, t] of [['repo_url', 'TEXT'], ['repo_branch', 'TEXT'], ['repo_seen_at', 'INTEGER']]) if (!pc.has(n!)) this.db.exec(`ALTER TABLE claude_projects ADD COLUMN ${n} ${t}`);
    // Migration: hidden projects and deleted-session tombstones (src/claude-archive.ts).
    migrateArchive(this.db);
    // Migration: project leads and per-user view prefs (src/claude-groups.ts).
    migrateGroups(this.db);
    migrateRetention(this.db);
    migrateFileRetention(this.db);
    // Migration: when Devon last looked at a session (the Needs-you cards).
    if (!new Set((this.db.prepare('PRAGMA table_info(claude_sessions)').all() as { name: string }[]).map((c) => c.name)).has('seen_at')) this.db.exec('ALTER TABLE claude_sessions ADD COLUMN seen_at INTEGER');
    // Migration: a manager's notify_devon card (claude-needs.ts).
    const sc = new Set((this.db.prepare('PRAGMA table_info(claude_sessions)').all() as { name: string }[]).map((c) => c.name));
    for (const [n, t] of [['notify_text', 'TEXT'], ['notify_at', 'INTEGER'], ['notify_urgent', 'INTEGER NOT NULL DEFAULT 0']]) if (!sc.has(n!)) this.db.exec(`ALTER TABLE claude_sessions ADD COLUMN ${n} ${t}`);
    // Migration: a held message may be a new session's FIRST message (op 'start'), held for a sleeping machine.
    // Migration: sessions an agent started (SessionRow.spawned_by).
    if (!sc.has('spawned_by')) this.db.exec('ALTER TABLE claude_sessions ADD COLUMN spawned_by TEXT');
    // A project's manager is never an agent's job, whoever started it (start()): clear the mark on
    // managers an agent started before that rule, or the Projects list, Needs-you and pushes skip them.
    this.db.exec("UPDATE claude_sessions SET spawned_by = NULL WHERE spawned_by IS NOT NULL AND role = 'manager' AND parent_id IS NULL");
    // Migration: auto-resume after a usage limit (SessionRow.resume_state).
    for (const [n, t] of [['resume_state', 'TEXT'], ['resume_at', 'INTEGER'], ['resume_note', 'TEXT']]) if (!sc.has(n!)) this.db.exec(`ALTER TABLE claude_sessions ADD COLUMN ${n} ${t}`);
    // Migration: when a session last did something that needs Devon (claude-needs.ts), seeded from its
    // own history: the latest finished turn, fault or error. Housekeeping events never count.
    if (!sc.has('attention_at')) {
      this.db.exec('ALTER TABLE claude_sessions ADD COLUMN attention_at INTEGER');
      this.db.exec(`UPDATE claude_sessions SET attention_at = (SELECT MAX(e.ts) FROM claude_events e WHERE e.session_id = claude_sessions.id
        AND (e.kind IN ('turn', 'fault') OR (e.kind = 'status' AND json_extract(e.body, '$.status') = 'error'))) WHERE parent_id IS NULL`);
    }
    if (!new Set((this.db.prepare('PRAGMA table_info(claude_queue)').all() as { name: string }[]).map((c) => c.name)).has('op')) this.db.exec("ALTER TABLE claude_queue ADD COLUMN op TEXT NOT NULL DEFAULT 'send'");
  }

  /** Stamps a session (and, for a worker, its top manager) as seen; true when anything changed. */
  markSeen(id: string, now = Date.now()): boolean {
    const r = this.db.prepare('SELECT id, root_id FROM claude_sessions WHERE id = ?').get(id) as { id: string; root_id: string | null } | undefined;
    if (!r) return false;
    const ids = [r.id, ...(r.root_id && r.root_id !== r.id ? [r.root_id] : [])];
    let n = 0;
    for (const x of ids) n += this.db.prepare('UPDATE claude_sessions SET seen_at = ? WHERE id = ? AND (seen_at IS NULL OR seen_at < ?)').run(now, x, now).changes;
    return n > 0;
  }

  projectSettings(runner: string, project: string): ProjectSettings {
    const r = this.db.prepare('SELECT * FROM claude_projects WHERE runner = ? AND project = ?').get(runner, project) as any;
    let models: Record<string, unknown> = {};
    try { models = r?.models ? JSON.parse(r.models) : {}; } catch { /* defaults */ }
    const pick = (k: keyof typeof DEFAULT_MODELS) => (typeof models[k] === 'string' && models[k] ? String(models[k]) : DEFAULT_MODELS[k]);
    return {
      runner, project, manager_default: !!r?.manager_default, ask_deploy: !!r?.ask_deploy,
      models: { light: pick('light'), standard: pick('standard'), heavy: pick('heavy') },
      updated_at: r?.updated_at ?? null, updated_by: r?.updated_by ?? null,
      repo: r?.repo_url ? { url: String(r.repo_url), branch: r.repo_branch ?? null, seen_at: r.repo_seen_at ?? null } : null,
    };
  }

  note(k: string): string | null { return (this.db.prepare('SELECT v FROM claude_notes WHERE k = ?').get(k) as { v: string } | undefined)?.v ?? null; }
  setNote(k: string, v: string): void { this.db.prepare('INSERT INTO claude_notes (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, v); }

  /** Records where a project's code lives. Never touches its other settings. */
  setProjectRepo(runner: string, project: string, repo: { url: string; branch: string | null }): void {
    this.db.prepare(`INSERT INTO claude_projects (runner, project, repo_url, repo_branch, repo_seen_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (runner, project) DO UPDATE SET repo_url = excluded.repo_url, repo_branch = excluded.repo_branch, repo_seen_at = excluded.repo_seen_at`)
      .run(runner, project, repo.url, repo.branch, Date.now());
  }

  allProjectSettings(): ProjectSettings[] {
    return (this.db.prepare('SELECT runner, project FROM claude_projects').all() as { runner: string; project: string }[]).map((r) => this.projectSettings(r.runner, r.project));
  }

  setProjectSettings(runner: string, project: string, patch: Partial<Pick<ProjectSettings, 'manager_default' | 'ask_deploy' | 'models'>>, by: string): ProjectSettings {
    const cur = this.projectSettings(runner, project);
    const next = { ...cur, ...patch, models: { ...cur.models, ...(patch.models ?? {}) } };
    this.db.prepare(`INSERT INTO claude_projects (runner, project, manager_default, ask_deploy, models, updated_at, updated_by)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (runner, project) DO UPDATE SET manager_default = excluded.manager_default,
      ask_deploy = excluded.ask_deploy, models = excluded.models, updated_at = excluded.updated_at, updated_by = excluded.updated_by`)
      .run(runner, project, next.manager_default ? 1 : 0, next.ask_deploy ? 1 : 0, JSON.stringify(next.models), Date.now(), by);
    return this.projectSettings(runner, project);
  }

  /** Every project's live top manager (as activeManager), newest first. */
  managers(): SessionRow[] {
    const rows = this.db.prepare(`SELECT id FROM claude_sessions WHERE role = 'manager' AND parent_id IS NULL AND archived = 0
      AND status != 'fault' AND rotated_to IS NULL ORDER BY created_at DESC`).all() as { id: string }[];
    const seen = new Set<string>();
    const out: SessionRow[] = [];
    for (const { id } of rows) {
      const r = this.get(id);
      if (!r || seen.has(`${r.runner}\0${r.project}`)) continue;
      seen.add(`${r.runner}\0${r.project}`);
      out.push(r);
    }
    return out;
  }

  /** The project's one live manager (not archived, not faulted, not rotated away), if any. */
  activeManager(runner: string, project: string): SessionRow | null {
    const r = this.db.prepare(`SELECT id FROM claude_sessions WHERE runner = ? AND project = ? AND role = 'manager'
      AND parent_id IS NULL AND archived = 0 AND status != 'fault' AND rotated_to IS NULL ORDER BY created_at DESC LIMIT 1`).get(runner, project) as { id: string } | undefined;
    return r ? this.get(r.id) : null;
  }

  /** Every session in a team: the top manager's whole tree. */
  team(rootId: string): SessionRow[] {
    return this.db.prepare(`SELECT s.*, (SELECT COUNT(*) FROM claude_pending p WHERE p.session_id = s.id) AS pending
      FROM claude_sessions s WHERE s.root_id = ? AND s.parent_id IS NOT NULL ORDER BY s.created_at`).all(rootId) as SessionRow[];
  }

  /** `row.model` is what was asked for, so it is the choice too. */
  create(row: Omit<SessionRow, 'pending' | 'kind' | 'name' | 'description' | TeamField> & Partial<Pick<SessionRow, 'kind' | 'name' | 'description' | TeamField>>): void {
    this.db.prepare(`INSERT INTO claude_sessions (id, runner, account, machine, project, cwd, title, status, mode, model, owner,
      created_at, last_activity, fault, detail, tokens_in, tokens_out, origin, api_key_source, archived, kind, name, description,
      role, parent_id, root_id, depth, task, scope, branch, worktree, model_reason, budget, ask_deploy, team_state, team_wait, report, rotated_to, moved_to, account_reason, model_choice)
      VALUES (@id, @runner, @account, @machine, @project, @cwd, @title, @status, @mode, @model, @owner,
      @created_at, @last_activity, @fault, @detail, @tokens_in, @tokens_out, @origin, @api_key_source, @archived,
      @kind, @name, @description, @role, @parent_id, @root_id, @depth, @task, @scope, @branch, @worktree, @model_reason,
      @budget, @ask_deploy, @team_state, @team_wait, @report, @rotated_to, @moved_to, @account_reason, @model_choice)`).run({ ...TEAM_BLANK, kind: 'session', name: null, description: null, model_choice: row.model, ...row });
  }

  addRateLimit(r: { runner: string; account: string; session_id: string | null; ts: number; info: Record<string, any>; windows: Record<string, any> | null }): void {
    const w = r.windows ?? {};
    this.db.prepare(`INSERT INTO claude_ratelimits (runner, account, session_id, ts, status, type, overage,
      five_hour_util, five_hour_resets, five_hour_status, seven_day_util, seven_day_resets, seven_day_status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(r.runner, r.account, r.session_id, r.ts,
      r.info.status ?? null, r.info.type ?? null, r.info.overage ? 1 : 0,
      w.five_hour?.utilization ?? null, w.five_hour?.resetsAt ?? null, w.five_hour?.status ?? null,
      w.seven_day?.utilization ?? null, w.seven_day?.resetsAt ?? null, w.seven_day?.status ?? null);
  }

  /** Utilization snapshots for one account, oldest first (the burn rate's input). */
  rateLimitSnaps(account: string, since: number): { ts: number; runner: string | null; five_hour_util: number | null; five_hour_resets: number | null; seven_day_util: number | null; seven_day_resets: number | null }[] {
    return this.db.prepare(`SELECT ts, runner, five_hour_util, five_hour_resets, seven_day_util, seven_day_resets FROM claude_ratelimits
      WHERE account = ? AND ts >= ? ORDER BY ts`).all(account, since) as any[];
  }

  lastRateLimitTs(account: string): number {
    return (this.db.prepare('SELECT MAX(ts) AS t FROM claude_ratelimits WHERE account = ?').get(account) as { t: number | null }).t ?? 0;
  }

  addTurn(row: SessionRow, ts: number, e: Record<string, any>): void {
    const u = e.usage ?? {};
    this.db.prepare(`INSERT INTO claude_turns (session_id, runner, account, ts, subtype, models, input_tokens, output_tokens,
      cache_read_tokens, cache_creation_tokens, num_turns, duration_ms, duration_api_ms, relative_weight)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(row.id, row.runner, row.account, ts, e.subtype ?? null,
      JSON.stringify(Array.isArray(e.models) ? e.models : []), u.input ?? null, u.output ?? null, u.cache_read ?? null, u.cache_write ?? null,
      e.turns ?? null, e.ms ?? null, e.api_ms ?? null, typeof e.relative_weight === 'number' ? e.relative_weight : null);
  }

  get(id: string): SessionRow | null {
    return (this.db.prepare(`SELECT s.*, CASE WHEN s.role = 'manager' AND s.parent_id IS NULL AND s.title_custom = 0 THEN s.project ELSE s.title END AS title, (SELECT COUNT(*) FROM claude_pending p WHERE p.session_id = s.id) AS pending
      FROM claude_sessions s WHERE s.id = ?`).get(id) as SessionRow | undefined) ?? null;
  }

  /**
   * The overview's sessions. Every unarchived TOP-LEVEL row (managers and
   * standalone chats, parent_id IS NULL) is ALWAYS returned: the Projects view
   * is built from these, and a flat "newest 200" cut once dropped long-quiet
   * managers (and their teams) because busy workers filled the quota. Workers
   * are capped: the newest `perManager` of each parent, then at most `workerCap`
   * overall (newest first). `truncated` counts the unarchived rows left out.
   */
  list(perManager = 40, workerCap = 300): SessionRow[] { return this.listTrunc(perManager, workerCap).rows; }
  listTrunc(perManager = 40, workerCap = 300): { rows: SessionRow[]; truncated: number } {
    const cols = `s.*, CASE WHEN s.role = 'manager' AND s.parent_id IS NULL AND s.title_custom = 0 THEN s.project ELSE s.title END AS title, (SELECT COUNT(*) FROM claude_pending p WHERE p.session_id = s.id) AS pending`;
    const tops = this.db.prepare(`SELECT ${cols} FROM claude_sessions s WHERE archived = 0 AND parent_id IS NULL ORDER BY last_activity DESC`).all() as SessionRow[];
    const workers = this.db.prepare(`SELECT * FROM (SELECT ${cols}, ROW_NUMBER() OVER (PARTITION BY s.parent_id ORDER BY s.last_activity DESC) AS rn
      FROM claude_sessions s WHERE archived = 0 AND parent_id IS NOT NULL) WHERE rn <= ? ORDER BY last_activity DESC LIMIT ?`).all(perManager, workerCap) as (SessionRow & { rn?: number })[];
    for (const w of workers) delete w.rn;
    const total = (this.db.prepare('SELECT COUNT(*) AS n FROM claude_sessions WHERE archived = 0').get() as { n: number }).n;
    const rows = [...tops, ...workers].sort((x, y) => y.last_activity - x.last_activity);
    return { rows, truncated: total - rows.length };
  }

  /** Archived top-level sessions (the list's Archived filter), newest first. Only top-level rows are listed, so none is ever cut; writers are bookkeeping, not history. */
  archivedList(): SessionRow[] {
    return this.db.prepare(`SELECT s.*, CASE WHEN s.role = 'manager' AND s.parent_id IS NULL AND s.title_custom = 0 THEN s.project ELSE s.title END AS title, 0 AS pending FROM claude_sessions s WHERE archived = 1 AND kind != 'handoff_writer'
      AND parent_id IS NULL ORDER BY last_activity DESC`).all() as SessionRow[];
  }

  ids(): string[] { return (this.db.prepare('SELECT id FROM claude_sessions').all() as { id: string }[]).map((r) => r.id); }

  update(id: string, patch: Partial<SessionRow>): void {
    const keys = Object.keys(patch).filter((k) => k !== 'id' && k !== 'pending');
    if (!keys.length) return;
    this.db.prepare(`UPDATE claude_sessions SET ${keys.map((k) => `${k} = @${k}`).join(', ')} WHERE id = @id`).run({ ...patch, id });
  }

  addRemoteParent(manager: string, runner: string): void { this.db.prepare('INSERT OR IGNORE INTO claude_remote_parents (manager, runner) VALUES (?, ?)').run(manager, runner); }
  isRemoteParent(manager: string, runner: string): boolean { return !!this.db.prepare('SELECT 1 FROM claude_remote_parents WHERE manager = ? AND runner = ?').get(manager, runner); }

  hasEvent(eid: string): boolean { return !!this.db.prepare('SELECT 1 FROM claude_events WHERE eid = ?').get(eid); }

  append(sid: string, eid: string | null, ts: number, e: Record<string, unknown>): number {
    const tx = this.db.transaction(() => {
      const r = this.db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM claude_events WHERE session_id = ?').get(sid) as { n: number };
      this.db.prepare('INSERT INTO claude_events (session_id, seq, eid, ts, kind, body) VALUES (?, ?, ?, ?, ?, ?)')
        .run(sid, r.n, eid, ts, String(e.k ?? '?'), JSON.stringify(e));
      return r.n;
    });
    return tx();
  }

  /** Every event after `after`, oldest first. For the page, use page(): this is the whole history. */
  events(sid: string, after = 0): EventRow[] {
    return (this.db.prepare('SELECT seq, ts, body FROM claude_events WHERE session_id = ? AND seq > ? ORDER BY seq')
      .all(sid, after) as { seq: number; ts: number; body: string }[]).map((r) => ({ seq: r.seq, ts: r.ts, e: JSON.parse(r.body) }));
  }

  /**
   * What the chat page is sent: the NEWEST `limit` events after `after` (or,
   * with `before`, the newest `limit` before it), oldest first. `gap` says
   * events in that range were left out at its old end, so the reader holds a
   * hole: the page then replaces what it had instead of appending.
   *
   * WHY. This used to be `ORDER BY seq LIMIT 2000` from the old end, so a
   * session past 2000 events (a manager: 19309b3b had 2314 on 2026-12-02)
   * opened on its first 2000 and never showed the latest turns, until a new
   * event's seq jumped and the page re-read the next page (Devon: "shows very
   * old messages; sending a message makes it refresh").
   *
   * Where old messages were deleted (src/claude-retention.ts) a line says so,
   * at the first freed seq; it is made here, not stored.
   */
  page(sid: string, o: { after?: number; before?: number; limit?: number } = {}): { events: EventRow[]; gap: boolean; last: number } {
    const limit = Math.max(1, o.limit ?? EVENT_PAGE);
    const after = Math.max(0, o.after ?? 0);
    const before = o.before && o.before > 0 ? o.before : Number.MAX_SAFE_INTEGER;
    const rows = this.db.prepare('SELECT seq, ts, body FROM claude_events WHERE session_id = ? AND seq > ? AND seq < ? ORDER BY seq DESC LIMIT ?')
      .all(sid, after, before, limit + 1) as { seq: number; ts: number; body: string }[];
    const gap = rows.length > limit;
    if (gap) rows.pop();
    rows.reverse();
    const events: EventRow[] = rows.map((r) => ({ seq: r.seq, ts: r.ts, e: JSON.parse(r.body) }));
    const line = purgeLine(this.db, sid);
    if (line && line.seq > after && line.seq < before && (!gap || line.seq > events[0]!.seq)) {
      const at = events.findIndex((x) => x.seq > line.seq);
      events.splice(at < 0 ? events.length : at, 0, line);
    }
    return { events, gap, last: this.lastSeq(sid) };
  }

  /** The newest seq stored for a session; 0 when it has none. */
  lastSeq(sid: string): number {
    return (this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS n FROM claude_events WHERE session_id = ?').get(sid) as { n: number }).n;
  }

  /** The newest event of one kind (the slash-command list a page past `gap` would otherwise lose). */
  latestOf(sid: string, kind: string): EventRow | null {
    const r = this.db.prepare('SELECT seq, ts, body FROM claude_events WHERE session_id = ? AND kind = ? ORDER BY seq DESC LIMIT 1').get(sid, kind) as { seq: number; ts: number; body: string } | undefined;
    return r ? { seq: r.seq, ts: r.ts, e: JSON.parse(r.body) } : null;
  }

  /** For the usage meter (src/usage.ts contextNow): every compaction, and when the last message was sent. */
  usageMarks(sid: string): SessionMarks {
    const notes = this.db.prepare(`SELECT ts, body FROM claude_events WHERE session_id = ? AND kind = 'note' AND body LIKE '%"compact":{%' ORDER BY seq`).all(sid) as { ts: number; body: string }[];
    const compactions = notes.map((r) => ({ ts: r.ts, c: JSON.parse(r.body).compact })).filter((r) => r.c && typeof r.c === 'object')
      .map((r) => ({ ts: r.ts, post: Number.isFinite(r.c.post) ? r.c.post as number : null }));
    const sent = this.db.prepare(`SELECT ts FROM claude_events WHERE session_id = ? AND kind = 'user' AND body NOT LIKE '%"command":true%' ORDER BY seq DESC LIMIT 1`).get(sid) as { ts: number } | undefined;
    return { compactions, sent_ts: sent?.ts ?? null };
  }

  addPending(sid: string, rid: string, body: unknown, ts: number): void {
    this.db.prepare('INSERT OR REPLACE INTO claude_pending (session_id, rid, body, ts) VALUES (?, ?, ?, ?)').run(sid, rid, JSON.stringify(body), ts);
  }
  dropPending(sid: string, rid: string): void { this.db.prepare('DELETE FROM claude_pending WHERE session_id = ? AND rid = ?').run(sid, rid); }
  pending(sid: string): Record<string, unknown>[] {
    return (this.db.prepare('SELECT body FROM claude_pending WHERE session_id = ? ORDER BY ts').all(sid) as { body: string }[]).map((r) => JSON.parse(r.body));
  }
  pendingRids(sid: string): string[] {
    return (this.db.prepare('SELECT rid FROM claude_pending WHERE session_id = ?').all(sid) as { rid: string }[]).map((r) => r.rid);
  }

  // ------------------------------------------------- held messages ---
  enqueue(r: { session_id: string; runner: string; ts: number; by: string; origin: SendFrom; blocks: unknown[]; op?: QueueOp }): number {
    return Number(this.db.prepare('INSERT INTO claude_queue (session_id, runner, ts, by, origin, blocks, op) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(r.session_id, r.runner, r.ts, r.by, r.origin, JSON.stringify(r.blocks), r.op ?? 'send').lastInsertRowid);
  }
  /** A session whose start is still held (it does not exist on its runner yet). */
  heldStart(sid: string): boolean { return !!this.db.prepare("SELECT 1 FROM claude_queue WHERE session_id = ? AND op = 'start' AND state IN ('queued', 'sending')").get(sid); }
  /** Held messages still waiting, oldest first (all runners, or one). */
  queued(runner?: string): QueuedMessage[] {
    const rows = (runner
      ? this.db.prepare("SELECT * FROM claude_queue WHERE state = 'queued' AND runner = ? ORDER BY id").all(runner)
      : this.db.prepare("SELECT * FROM claude_queue WHERE state = 'queued' ORDER BY id").all()) as any[];
    return rows.map((r) => ({ ...r, blocks: JSON.parse(r.blocks) }));
  }
  hasQueued(sid: string): boolean { return !!this.db.prepare("SELECT 1 FROM claude_queue WHERE session_id = ? AND state IN ('queued', 'sending')").get(sid); }
  /** A guarded transition: false when another path already moved it (no double delivery). */
  queueState(id: number, from: string, to: string, detail: string | null = null): boolean {
    return this.db.prepare('UPDATE claude_queue SET state = ?, done_at = ?, detail = ? WHERE id = ? AND state = ?').run(to, Date.now(), detail, id, from).changes === 1;
  }

  addFile(id: string, sid: string, name: string, mime: string, data: Buffer): void {
    // A runner's replay must not bring back a file that was removed for its age.
    if (this.file(id)?.removed_at != null) return;
    writeFileSync(join(this.filesDir, id), data, { mode: 0o600 });
    this.db.prepare('INSERT OR IGNORE INTO claude_files (id, session_id, name, mime, size, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, sid, name, mime, data.length, Date.now());
  }
  /** `removed_at`: deleted for its age, only the row is left (src/claude-file-retention.ts). */
  file(id: string): { id: string; session_id: string; name: string; mime: string; size: number; removed_at: number | null; removed_days: number | null } | null {
    return (this.db.prepare('SELECT * FROM claude_files WHERE id = ?').get(id) as any) ?? null;
  }
}

// ---------------------------------------------------------------- the hub ---

/** Whose words a chat message is (the runner's `from`): only Devon's owe a reply. */
export type SendFrom = 'devon' | 'agent';

/** A message held for an offline or updating runner (claude_queue). */
export interface QueuedMessage { id: number; session_id: string; runner: string; ts: number; by: string; origin: SendFrom; blocks: unknown[]; state: string; op: QueueOp }
/** `start`: a new session's first message, held while its machine sleeps; `send`: a follow-up. */
export type QueueOp = 'send' | 'start';

/**
 * How long a held message waits for its runner. Past it the message is
 * EXPIRED, with an error note under it in the chat — never dropped silently.
 */
export const QUEUE_TTL_MS = 30 * 60_000;
/**
 * Project-to-project messages (a top manager's message_project) allowed
 * between one pair of projects, both directions together, per rolling
 * XP_PAIR_WINDOW_MS (also cleared when Devon writes to either manager). A
 * runaway guard only: a real ping-pong loop still hits it within minutes, but
 * normal coordination never waits on Devon. In memory, not a record (the audit
 * log is the record).
 */
export const XP_PAIR_MAX = 30;
export const XP_PAIR_WINDOW_MS = 15 * 60_000;
/** How often held messages are retried and expired (besides hello and the end of an update). */
export const QUEUE_TICK_MS = 30_000;

/**
 * A runner refusal that means "not now, nothing was done": it is updating
 * (runner_updating, or an older runner's "updating itself"). The message is
 * held, not lost. A plain "offline" before anything left casa is the same.
 */
export const retryableSend = (err: unknown): boolean => /^runner_updating:|updating itself|^runner \S+ is offline$/.test(String((err as Error)?.message ?? err));

/** A name an agent may send under (the message route's `as`). */
export const AGENT_NAME = /^[a-z0-9][a-z0-9-]{0,40}$/i;

/** How long the prompt cache stays warm, for the team panel's warm/cold. */
export const CACHE_WARM_MS = 60 * 60_000;

const parseJson = (s: string | null): any => { if (!s) return null; try { return JSON.parse(s); } catch { return null; } };

/**
 * The team around a session: its top manager, and every member with the
 * fields the panel draws (state, model and why, scope, branch, report) and a
 * meter digest from the usage scanner (context, weighted use, warm/cold).
 */
export function teamView(hub: Pick<ClaudeHub, 'store' | 'use'>, row: SessionRow, now = Date.now()) {
  const rootId = row.root_id ?? row.id;
  const root = hub.store.get(rootId);
  const members = hub.store.team(rootId);
  const ids = [rootId, ...members.map((m) => m.id)];
  const brief = hub.use.brief(ids);
  const member = (m: SessionRow) => {
    const b = brief[m.id] ?? null;
    return {
      id: m.id, parent: m.parent_id, depth: m.depth, role: m.role, title: m.title, status: m.status, state: m.team_state,
      waiting: m.team_wait, detail: m.detail ?? null, model: m.model, model_reason: m.model_reason, scope: parseJson(m.scope) ?? [], branch: m.branch,
      account: m.account, account_reason: m.account_reason ?? null,
      resume_state: m.resume_state ?? null, resume_at: m.resume_at ?? null,
      report: parseJson(m.report), budget: parseJson(m.budget), created_at: m.created_at, last_activity: m.last_activity,
      ctx: b?.ctx ?? null, weighted: b?.weighted ?? null, responses: b?.responses ?? 0,
      cache: b ? (now - b.last_ts < CACHE_WARM_MS ? 'warm' : 'cold') : null,
    };
  };
  const totals = { weighted: 0, members: members.length };
  for (const id of ids) totals.weighted += brief[id]?.weighted ?? 0;
  return {
    root: root ? { ...member(root), ask_deploy: !!root.ask_deploy, rotated_to: root.rotated_to } : null,
    members: members.map(member),
    summary: teamSummary(members),
    totals,
  };
}

/** "3 working · 1 waiting on manager · 2 done": counts the list card shows. */
export function teamSummary(members: (Pick<SessionRow, 'team_state' | 'team_wait'> & { status?: string })[]) {
  const c = { working: 0, waiting: 0, done: 0, stopped: 0, failed: 0, lost: 0 };
  for (const m of members) {
    // A reported "working" is not trusted over a session that has ended (lost/error/done): never counted as running.
    const dead = m.status === 'lost' || m.status === 'error' || m.status === 'done';
    if (dead && (m.team_state === 'working' || m.team_state === 'asking')) { c.lost += 1; continue; }
    const st = String(m.team_state ?? '');
    if (m.team_wait > 0 || st === 'asking') c.waiting += 1;
    else if (st === 'working') c.working += 1;
    else if (st === 'done' || st === 'merged') c.done += 1;
    else if (st === 'failed' || st === 'blocked') c.failed += 1;
    else if (st === 'lost') c.lost += 1;   // the runner lost it mid-task: needs resume, never "working"
    else if (st === 'stopped') c.stopped += 1;
  }
  return c;
}

/**
 * Worker use by model, for the Usage page's "workers by model" comparison:
 * how many, how much weighted use each took on average, how many finished
 * cleanly, and the reasons the managers gave for the choice.
 */
export function teamUsage(hub: Pick<ClaudeHub, 'store' | 'use'>, days: number, now = Date.now()) {
  const since = now - Math.min(90, Math.max(1, days)) * 86_400_000;
  const rows = hub.store.db.prepare(`SELECT * FROM claude_sessions WHERE parent_id IS NOT NULL AND created_at >= ?`).all(since) as SessionRow[];
  const brief = hub.use.brief(rows.map((r) => r.id));
  const by = new Map<string, { model: string; workers: number; weighted: number; done: number; failed: number; reasons: string[] }>();
  for (const r of rows) {
    const model = r.model ?? '(default)';
    const g = by.get(model) ?? { model, workers: 0, weighted: 0, done: 0, failed: 0, reasons: [] };
    g.workers += 1;
    g.weighted += brief[r.id]?.weighted ?? 0;
    if (r.team_state === 'done' || r.team_state === 'merged') g.done += 1;
    if (r.team_state === 'failed' || r.team_state === 'blocked') g.failed += 1;
    if (r.model_reason && g.reasons.length < 5 && !g.reasons.includes(r.model_reason)) g.reasons.push(r.model_reason);
    by.set(model, g);
  }
  return [...by.values()].map((g) => ({ ...g, avg_weighted: g.workers ? g.weighted / g.workers : 0 })).sort((a, b) => b.weighted - a.weighted);
}


export class WorkerReadOnlyError extends Error {
  constructor() { super('worker sessions are read-only here: they answer only to their manager'); }
}

export class ManagerExistsError extends Error {
  constructor(readonly existing: SessionRow) { super(`project ${existing.project} already has a manager: “${existing.title}”`); }
}

export class ReadOnlyError extends Error {}

export class OfflineError extends Error {
  constructor(readonly runner: string) { super(`runner ${runner} is offline — nothing was sent`); }
}

/** The subscription's usage windows as the runner last saw them. */
export interface Usage { windows: Record<string, { utilization: number; resetsAt: number | null; status: string | null }>; at: number }

/**
 * The runner<->casa protocol version. Frames are typed (`type`), and an
 * unknown type is ignored on both sides, so new kinds can be added without a
 * bump; a breaking change bumps this and casa refuses the old one by name.
 */
export const PROTOCOL = 1;
/** Frame kinds this casa accepts beyond v1's originals; sent in `welcome`. */
export const FEATURES = ['scan1', 'team1', 'handoff1', 'accounts1', 'update1', 'xproj1', 'projects1', 'browse1', 'resume1', 'mkdir1', 'drain1', 'limits1', 'pause1', 'disk1', 'rworker1'] as const;

/**
 * A runner's accounts (runner/src/accounts.mjs summary()): never a token.
 * No default: an older runner's `default` fields are ignored. `token_state`
 * 'missing' = no token on that PC (unavailable there, not a problem).
 */
export type TokenState = 'ok' | 'missing' | 'bad';
export interface AccountsSummary {
  mode: string;
  /** The router's view: where a new session would go, pace per account. Absent from an older runner. */
  routing?: Routing | null;
  accounts: { name: string; token: string; token_state: TokenState; usage: Usage | null; checked: boolean; fault: { code: string; detail: string; at: number } | null; limit?: { window: string; until: number } | null }[];
}

/** 'ok' / 'missing' / 'bad' from a runner's summary entry; an older runner sends only the words. */
export function tokenStateOf(x: { token?: unknown; token_state?: unknown } | null | undefined): TokenState | null {
  if (!x) return null;
  if (x.token_state === 'ok' || x.token_state === 'missing' || x.token_state === 'bad') return x.token_state;
  const t = String(x.token ?? '');
  if (!t) return null;
  if (t === 'ok') return 'ok';
  return /no token on this PC|no usable token \(ENOENT/.test(t) ? 'missing' : 'bad';
}

export interface RunnerHello {
  runner: string; account: string; machine: string; platform?: string; version?: string; sdk?: string | null;
  projects: { name: string; path: string }[];
  models?: { value: string; label: string; description?: string }[];
  commands?: { name: string; description: string; hint?: string }[];
  fault?: { code: string; detail: string } | null;
  usage?: Usage | null;
  v?: number;
  /** The runner's `git worktree add` time limit (ms). */
  worktree_add_ms?: number;
  /** Feature flags the runner speaks (`team1` = manager/worker teams). */
  features?: string[];
  live?: { sid: string; status: Status; mode?: string; model?: string | null; asks?: Record<string, unknown>[] }[];
  /** This machine's override of casa's default permission mode (runner config `defaultMode`). */
  defaultMode?: string | null;
  /** `accounts1`: every account on this machine and where new workers go. */
  accounts?: AccountsSummary | null;
  /** `update1`: the runner's own checkout (runner/src/update.mjs version()). */
  code?: RunnerCode | null;
  /** `update1`: the id of a self_update still in flight (a link drop is not a restart). */
  updating?: string | null;
  /** `drain1`: the runner's drain (op drain), or the last drain's refused update; null when none. */
  drain?: RunnerDrain | null;
  /** `pause1`: the runner's pause then update (op pause), or the last pause's refused update; null when none. */
  pause?: RunnerPause | null;
  /** `limits1`: every project's team limits (config, live, effective). */
  project_limits?: ProjectLimits[] | null;
  /** `disk1`: free space on the runner's worktree/data volumes (runner/src/hygiene.mjs DiskGuard). */
  disk?: RunnerDisk | null;
  /** `disk1`: bytes of worker worktrees per project, and the janitor's last run. */
  worktrees?: RunnerWorktrees | null;
  /** CPU load and heavy-run slots (runner/src/load.mjs, src/heavy.mjs); rides the hello and `disk` frames. */
  load?: RunnerLoad | null;
}

/**
 * A runner's machine load: CPU percent over its last 30 s sample, the
 * 1-minute load average (null on Windows), node processes, `hot` after 5 min
 * above 85%; the heavy-run slots (`heavy` null = no heavy guard) and the
 * priority its workers run at.
 */
export interface RunnerLoad {
  at: number | null; cpu: number | null; load1: number | null; cores: number | null; nodeProcs: number | null; hot: boolean; hotSince: number | null;
  noLoadAvg: boolean; errors: { cpu?: string; load1?: string; nodeProcs?: string };
  heavy: { slots: number; used: number; runs: { owner: string; what: string; kind: string | null; since: number | null; background: boolean }[] } | null;
  priority: string | null;
  /** Memory caps and pressure (runner/src/memcap.mjs); null from an older runner. */
  memory: RunnerMemory | null;
}

/**
 * A runner's memory caps (runner/src/memcap.mjs): `capped` false says why
 * (Windows, macOS, no systemd --user, turned off); caps in bytes; recent cap
 * kills; `pressure.state` 'pressure' = low MemAvailable or memory PSI, shown
 * as "degraded: memory pressure"; `alert` a cap kill casa pushes once per id.
 */
export interface RunnerMemory {
  capped: boolean; why: string | null;
  caps: { worker: MemCap; manager: MemCap; job: MemCap } | null;
  scopes: number; jobs: { owner: string; what: string; since: number | null }[];
  kills: { at: number | null; owner: string; text: string }[];
  learned: string[];
  pressure: { state: 'ok' | 'pressure' | 'unknown'; availPct: number | null; psiFull: number | null; since: number | null };
  alert: { id: string; level: 'warn'; at: number | null; text: string } | null;
}
export interface MemCap { max: number | null; high: number | null }

/** A runner's memory view, bounded and typed; null when it is not one. */
export function checkMemory(v: unknown): RunnerMemory | null {
  if (!v || typeof v !== 'object') return null;
  const m = v as Record<string, any>;
  const cap = (c: any): MemCap => ({ max: finite(c?.max), high: finite(c?.high) });
  const c = m.caps && typeof m.caps === 'object' ? m.caps : null;
  const p = m.pressure && typeof m.pressure === 'object' ? m.pressure : {};
  const a = m.alert && typeof m.alert === 'object' && typeof m.alert.id === 'string' && m.alert.id ? m.alert : null;
  return {
    capped: m.capped === true, why: str(m.why, 300),
    caps: c ? { worker: cap(c.worker), manager: cap(c.manager), job: cap(c.job) } : null,
    scopes: finite(m.scopes) ?? 0,
    jobs: (Array.isArray(m.jobs) ? m.jobs : []).slice(0, 6).map((j: any) => ({ owner: String(j?.owner ?? '').slice(0, 80), what: String(j?.what ?? '').slice(0, 80), since: finite(j?.since) })),
    kills: (Array.isArray(m.kills) ? m.kills : []).slice(-5).map((k: any) => ({ at: finite(k?.at), owner: String(k?.owner ?? '').slice(0, 80), text: String(k?.text ?? '').slice(0, 200) })),
    learned: (Array.isArray(m.learned) ? m.learned : []).slice(0, 12).map((x: unknown) => String(x).slice(0, 80)),
    pressure: { state: ['ok', 'pressure'].includes(p.state) ? p.state : 'unknown', availPct: finite(p.availPct), psiFull: finite(p.psiFull), since: finite(p.since) },
    alert: a ? { id: String(a.id).slice(0, 80), level: 'warn', at: finite(a.at), text: String(a.text ?? '').slice(0, 400) } : null,
  };
}

/** How long a runner's last "memory pressure" explains it going quiet (then it is just offline). */
export const DEGRADED_FOR_MS = 6 * 3600_000;

/**
 * 'memory pressure' when the runner's latest load (live, or its last before
 * it went quiet, within DEGRADED_FOR_MS) said so; else null.
 */
export function degradedOf(load: RunnerLoad | null | undefined, seen: number | null, now = Date.now()): string | null {
  if (load?.memory?.pressure?.state !== 'pressure') return null;
  const heard = Math.max(seen ?? 0, load.at ?? 0);
  if (heard && now - heard > DEGRADED_FOR_MS) return null;
  return 'memory pressure';
}

/**
 * A runner's disk guard (runner/src/hygiene.mjs): `state` ok | low (new
 * sessions and workers refused, `refusal` says why) | critical (below 5 GB)
 * | unknown (not measured: `warning`, nothing guards the disk).
 */
export interface RunnerDisk {
  at: number | null; state: 'ok' | 'low' | 'critical' | 'unknown'; warning: string | null; refusal: string | null;
  /** Below this free space even a cleanup worker is refused (bytes); null from an older runner. */
  cleanupFloor: number | null;
  /** The open disk alert (early warning or the gate); casa pushes Devon once per id (diskPush). */
  alert: { id: string; level: 'warn' | 'gate'; at: number | null; text: string } | null;
  volumes: { volume: string; free: number | null; total: number | null; need: number | null; soft: number | null; state: string; error: string | null }[];
}
/** Worker worktrees under a runner's worktree root, per project, and the janitor's last pass. */
export interface RunnerWorktrees {
  mode: 'off' | 'dry' | 'on'; running: boolean; at: number | null; bytes: number | null;
  projects: { project: string; worktrees: number; bytes: number }[];
  /** The biggest worker worktrees (state: the worker's, or orphan). */
  top: { dir: string; project: string; bytes: number; state: string }[];
  last: { at: number; reason: string; aggressive: boolean; dry: boolean; removed: number; cleaned: number; kept: number; skipped: number; freed: number; would: number; errors: string[]; orphans: { dir: string; why: string }[] } | null;
}

const finite = (x: unknown): number | null => (typeof x === 'number' && Number.isFinite(x) ? x : null);
const str = (x: unknown, n: number): string | null => (typeof x === 'string' ? x.slice(0, n) : null);

/** A runner's disk view, bounded and typed; null when it is not one. */
export function checkDisk(v: unknown): RunnerDisk | null {
  if (!v || typeof v !== 'object') return null;
  const d = v as Record<string, any>;
  const state = ['ok', 'low', 'critical', 'unknown'].includes(d.state) ? d.state : 'unknown';
  const a = d.alert && typeof d.alert === 'object' && typeof d.alert.id === 'string' && d.alert.id ? d.alert : null;
  return {
    at: finite(d.at), state, warning: str(d.warning, 600), refusal: str(d.refusal, 800), cleanupFloor: finite(d.cleanupFloor),
    alert: a ? { id: String(a.id).slice(0, 80), level: a.level === 'gate' ? 'gate' : 'warn', at: finite(a.at), text: String(a.text ?? '').slice(0, 400) } : null,
    volumes: (Array.isArray(d.volumes) ? d.volumes : []).slice(0, 8).map((x: any) => ({
      volume: String(x?.volume ?? '').slice(0, 200), free: finite(x?.free), total: finite(x?.total), need: finite(x?.need), soft: finite(x?.soft),
      state: ['ok', 'low', 'critical', 'unknown'].includes(x?.state) ? x.state : 'unknown', error: str(x?.error, 300),
    })),
  };
}

/** A runner's load view, bounded and typed; null when it is not one. */
export function checkLoad(v: unknown): RunnerLoad | null {
  if (!v || typeof v !== 'object') return null;
  const l = v as Record<string, any>;
  const h = l.heavy && typeof l.heavy === 'object' ? l.heavy : null;
  return {
    at: finite(l.at), cpu: finite(l.cpu), load1: finite(l.load1), cores: finite(l.cores), nodeProcs: finite(l.nodeProcs), hot: l.hot === true, hotSince: finite(l.hotSince),
    noLoadAvg: l.noLoadAvg === true,
    errors: Object.fromEntries((['cpu', 'load1', 'nodeProcs'] as const).filter((k) => typeof l.errors?.[k] === 'string').map((k) => [k, String(l.errors[k]).slice(0, 160)])),
    heavy: h ? {
      slots: finite(h.slots) ?? 0, used: finite(h.used) ?? 0,
      runs: (Array.isArray(h.runs) ? h.runs : []).slice(0, 12).map((r: any) => ({ owner: String(r?.owner ?? '').slice(0, 80), what: String(r?.what ?? '').slice(0, 80), kind: str(r?.kind, 20), since: finite(r?.since), background: r?.background === true })),
    } : null,
    priority: ['normal', 'belownormal', 'low'].includes(l.priority) ? l.priority : null,
    memory: checkMemory(l.memory),
  };
}

/** A runner's worktree size report, bounded and typed; null when it is not one. */
export function checkWorktrees(v: unknown): RunnerWorktrees | null {
  if (!v || typeof v !== 'object') return null;
  const w = v as Record<string, any>;
  const l = w.last && typeof w.last === 'object' ? w.last : null;
  const n = (x: unknown) => finite(x) ?? 0;
  return {
    mode: ['off', 'dry', 'on'].includes(w.mode) ? w.mode : 'on', running: w.running === true, at: finite(w.at), bytes: finite(w.bytes),
    projects: (Array.isArray(w.projects) ? w.projects : []).slice(0, 50).map((p: any) => ({ project: String(p?.project ?? '').slice(0, 120), worktrees: n(p?.worktrees), bytes: n(p?.bytes) })),
    top: (Array.isArray(w.top) ? w.top : []).slice(0, 5).map((t: any) => ({ dir: String(t?.dir ?? '').slice(0, 300), project: String(t?.project ?? '').slice(0, 120), bytes: n(t?.bytes), state: String(t?.state ?? '').slice(0, 20) })),
    last: l ? {
      at: n(l.at), reason: String(l.reason ?? '').slice(0, 120), aggressive: l.aggressive === true, dry: l.dry === true,
      removed: n(l.removed), cleaned: n(l.cleaned), kept: n(l.kept), skipped: n(l.skipped), freed: n(l.freed), would: n(l.would),
      errors: (Array.isArray(l.errors) ? l.errors : []).slice(0, 5).map((e: unknown) => String(e).slice(0, 300)),
      orphans: (Array.isArray(l.orphans) ? l.orphans : []).slice(0, 10).map((o: any) => ({ dir: String(o?.dir ?? '').slice(0, 300), why: String(o?.why ?? '').slice(0, 200) })),
    } : null,
  };
}

/**
 * A runner's drain (runner/src/runner.mjs setDrain): new sessions and
 * workers refused, sends into existing ones going on; with `update`, the
 * runner updates itself at the first moment no session is mid-turn.
 * `waiting`: sessions still mid-turn there. `{on: false, error}`: the last
 * drain ended because its update was refused.
 */
export interface RunnerDrain {
  on: boolean; update?: boolean; since?: number | null; by?: string | null; waiting?: number;
  sessions?: { sid: string; title: string | null; status: string; role: string }[];
  error?: string; at?: number | null;
}
/**
 * A runner's pause then update (runner/src/runner.mjs setPause): every
 * session mid-turn was told to reach a safe point and end its turn; nothing
 * is refused. The runner updates at the first moment nothing is mid-turn, or
 * at `deadline` (ms), stopping what still runs at a safe point and resuming
 * it after the restart. `{on: false, error}`: the last pause's update was refused.
 */
export interface RunnerPause {
  on: boolean; update?: boolean; since?: number | null; deadline?: number | null; minutes?: number | null; by?: string | null; waiting?: number; told?: number;
  sessions?: { sid: string; title: string | null; status: string; role: string }[];
  error?: string; at?: number | null;
}
/** Op pause's bounds in minutes (runner/src/runner.mjs PAUSE_DEFAULT_MIN / PAUSE_MAX_MIN). */
export const PAUSE_DEFAULT_MIN = 10;
export const PAUSE_MAX_MIN = 120;

/** A runner's pause view, bounded and typed; null when none. */
export function checkPause(v: unknown): RunnerPause | null {
  if (!v || typeof v !== 'object') return null;
  const d = v as Record<string, any>;
  if (d.on !== true) return typeof d.error === 'string' ? { on: false, error: d.error.slice(0, 500), at: Number.isFinite(d.at) ? Number(d.at) : null } : null;
  const num = (x: unknown) => (Number.isFinite(x) ? Number(x) : null);
  return {
    on: true, update: true, since: num(d.since), deadline: num(d.deadline), minutes: num(d.minutes), by: typeof d.by === 'string' ? d.by.slice(0, 60) : null,
    waiting: Number.isFinite(d.waiting) ? Math.max(0, Number(d.waiting)) : 0, told: Number.isFinite(d.told) ? Math.max(0, Number(d.told)) : 0,
    sessions: (Array.isArray(d.sessions) ? d.sessions : []).slice(0, 20).map((x: any) => ({ sid: String(x?.sid ?? ''), title: typeof x?.title === 'string' ? x.title : null, status: String(x?.status ?? ''), role: String(x?.role ?? 'session') })),
  };
}

/**
 * Devon's TEMPORARY approval for more workers in one project (the manager's
 * request_more_workers, answered on his phone): the cap is `ceiling` (15 or
 * 20) until `until` (ms, 24 h away at most), then it reverts by itself. The runner reports it
 * only while it holds.
 */
export interface WorkerApproval { ceiling: number; until: number; at: number | null }

/**
 * One project's team limits on a runner: from its config.jsonc, set live, and
 * what start_worker uses. Worker cap tiers (runner/src/projects.mjs
 * workerCaps): maxWorkers is the soft cap (normal team size), selfMax what
 * the manager may use unasked, `approved` Devon's temporary higher ceiling.
 */
export interface ProjectLimits { name: string; config: Record<string, number>; live: Record<string, number>; effective: Record<string, number>; approved?: WorkerApproval | null }

/** The ceilings an approval may hold (runner/src/projects.mjs STORED_CEILINGS): 15 and 20, and 10 and 12 from a runner older than 2026-12-22. */
export const APPROVAL_CEILINGS = [10, 12, 15, 20] as const;

/** The team limits a project may override, with the runner's own ranges (runner/src/projects.mjs LIMIT_RANGE). */
export const LIMIT_RANGE: Record<string, { min: number; max: number; int: boolean }> = {
  maxWorkers: { min: 1, max: 50, int: true },
  selfMax: { min: 1, max: 50, int: true },
  maxDepth: { min: 1, max: 6, int: true },
  budgetMinutes: { min: 1, max: 48 * 60, int: false },
  budgetUnits: { min: 10_000, max: 200_000_000, int: false },
};

/** A limits change (a number, or null to drop the live value) checked like the runner does; the reason, or null when fine. */
export function limitsProblem(b: Record<string, unknown>): string | null {
  const keys = Object.keys(b);
  if (!keys.length) return `no limit given (known: ${Object.keys(LIMIT_RANGE).join(', ')})`;
  for (const k of keys) {
    const r = LIMIT_RANGE[k];
    const v = b[k];
    // Devon's approval is set only by his answer to request_more_workers; a limits change may only drop it.
    if (k === 'approved') { if (v !== null) return 'approved is set only by Devon approving a manager\'s request_more_workers; a limits change may only drop it (null)'; continue; }
    if (!r) return `unknown limit ${k} (known: ${Object.keys(LIMIT_RANGE).join(', ')})`;
    if (v === null) continue;
    if (typeof v !== 'number' || !Number.isFinite(v)) return `${k} must be a number (or null to drop the live value)`;
    if (r.int && !Number.isInteger(v)) return `${k} must be a whole number`;
    if (v < r.min || v > r.max) return `${k} must be between ${r.min} and ${r.max}`;
  }
  return null;
}

/** What a manager may use without Devon (runner TEAM_DEFAULTS.selfMax): an agent may not set a cap above it. */
export const AGENT_CAP_MAX = 10;

/**
 * An AGENT's limits change (body from:"agent"): it may not raise maxWorkers
 * or selfMax above AGENT_CAP_MAX. Above that only Devon raises the cap: his
 * answer to request_more_workers, or his own change from the page. The
 * reason, or null when fine.
 */
export function agentLimitsProblem(b: Record<string, unknown>): string | null {
  for (const k of ['maxWorkers', 'selfMax']) {
    const v = b[k];
    if (typeof v === 'number' && v > AGENT_CAP_MAX) return `an agent may not set ${k} above ${AGENT_CAP_MAX}; for more workers the top manager calls request_more_workers, which asks Devon`;
  }
  return null;
}

const numMap = (v: unknown): Record<string, number> => {
  const out: Record<string, number> = {};
  if (v && typeof v === 'object') for (const [k, x] of Object.entries(v as Record<string, unknown>)) if (k in LIMIT_RANGE && typeof x === 'number' && Number.isFinite(x)) out[k] = x;
  return out;
};
/** A runner's project_limits list, bounded and typed; null when it is not one. */
export function checkLimitsList(v: unknown): ProjectLimits[] | null {
  if (!Array.isArray(v) || v.length > 200) return null;
  return v.filter((p: any) => p && typeof p.name === 'string').map((p: any) => ({ name: String(p.name).slice(0, 120), config: numMap(p.config), live: numMap(p.live), effective: numMap(p.effective), approved: checkApproval(p.approved) }));
}

/** A runner's reported approval, typed; null when none or not one (an unknown ceiling is not shown as approved). */
export function checkApproval(v: unknown): WorkerApproval | null {
  if (!v || typeof v !== 'object') return null;
  const a = v as Record<string, unknown>;
  if (!(APPROVAL_CEILINGS as readonly number[]).includes(a.ceiling as number) || typeof a.until !== 'number' || !Number.isFinite(a.until)) return null;
  return { ceiling: a.ceiling as number, until: a.until, at: typeof a.at === 'number' && Number.isFinite(a.at) ? a.at : null };
}

/** A runner's drain view, bounded and typed; null when none. */
export function checkDrain(v: unknown): RunnerDrain | null {
  if (!v || typeof v !== 'object') return null;
  const d = v as Record<string, any>;
  if (d.on !== true) return typeof d.error === 'string' ? { on: false, error: d.error.slice(0, 500), at: Number.isFinite(d.at) ? Number(d.at) : null } : null;
  return {
    on: true, update: d.update === true, since: Number.isFinite(d.since) ? Number(d.since) : null, by: typeof d.by === 'string' ? d.by.slice(0, 60) : null,
    waiting: Number.isFinite(d.waiting) ? Math.max(0, Number(d.waiting)) : 0,
    sessions: (Array.isArray(d.sessions) ? d.sessions : []).slice(0, 20).map((x: any) => ({ sid: String(x?.sid ?? ''), title: typeof x?.title === 'string' ? x.title : null, status: String(x?.status ?? ''), role: String(x?.role ?? 'session') })),
  };
}

/** A new session on a runner that is draining (op drain): refused, 409 runner_draining. Not held: a drain can outlast the queue's TTL. */
export class DrainingError extends Error {}

/**
 * A runner's self-update as casa saw it (Update on the Machines section).
 * running: the runner is working through its steps. restarting: it reported
 * success and is coming back on `to`. done / failed: the end, kept for the
 * page until the next update. The runner's own process holds the truth; this
 * is what its `update` frames and its next hello said.
 */
export interface RunnerUpdate {
  id: string | null; state: 'running' | 'restarting' | 'done' | 'failed';
  from: string | null; to: string | null; commits: number | null;
  steps: { at: number; step: string; text: string }[];
  error: string | null; rolled_back: boolean | null;
  by: string; force: boolean; started: number; ended: number | null;
  /**
   * Draining (runner selfUpdate with force while turns run): the sessions it
   * still waits for, titled from casa's rows, and whether the wait has passed
   * the runner's cap (it never interrupts a turn; it keeps waiting). null otherwise.
   */
  draining?: { sessions: { sid: string; title: string | null; status: string; role: string }[]; overdue: boolean; since: number | null } | null;
}

/** The update was refused because sessions are live on that runner: the page lists them and offers Update anyway. */
export class LiveSessionsError extends Error {
  constructor(readonly runner: string, readonly live: { sid: string; status: string; role: string; title: string | null; project: string | null }[]) {
    super(`${live.length} session${live.length === 1 ? ' is' : 's are'} live on ${runner}`);
  }
}
/** The runner cannot do it at all (too old, busy): a 409 with the reason. */
export class UpdateUnavailableError extends Error {}

/**
 * The runner refused because a session is mid-turn (runner/src/runner.mjs
 * selfUpdate): an update never interrupts a turn, even with Update anyway.
 */
export class RunnerBusyError extends Error {}

/** A project casa cannot add (runner too old, a duplicate name): a 409 with the reason. */
export class ProjectAddError extends Error {
  constructor(readonly code: 'runner_needs_update' | 'project_exists', message: string) { super(message); }
}

/** A runner's project list from a `projects` frame or an add_project reply: non-empty, each a name and a path (bounded); else null. */
export function checkProjectList(v: unknown): { name: string; path: string }[] | null {
  if (!Array.isArray(v) || !v.length || v.length > 200) return null;
  const out = v.map((p: any) => (p && typeof p.name === 'string' && typeof p.path === 'string' && p.name && p.path ? { name: p.name.slice(0, 120), path: p.path.slice(0, 1000) } : null));
  return out.every(Boolean) ? out as { name: string; path: string }[] : null;
}

/** A wake casa cannot even attempt (no entry, waker offline or too old): a 409 with the reason. */
export class WakeUnavailableError extends Error {}
/**
 * Why a wake failed, as plainly as casa knows. `host` is the LAN probe
 * (ClaudeHub.probeHost): up = the OS answers, so the PC is awake and only its
 * casa runner is missing; down = nothing answers (hibernating, shut down
 * or unpowered, unless WOL from those is set up: docs/ops/wake-homepc.md).
 */
export function wakeFailText(runnerId: string, mins: number, host: { up: boolean; open: number[]; refused: number[] } | { error: string } | null): string {
  const head = `${runnerId} did not come back within ${mins} min`;
  if (host && 'up' in host && host.up) {
    const ports = [...host.open, ...host.refused];
    return `${head}, but it IS awake: its OS answers on the LAN (TCP ${ports.join(', ')}). Its casa runner is not running (it starts at sign-in: a PC restarted for updates sits at the sign-in screen); waking cannot fix that, so sign in on it or start its runner`;
  }
  if (host && 'up' in host) return `${head} and nothing answers on the LAN: it is hibernating, shut down or without power (wake works from sleep; from hibernate or shutdown only once Wake-on-LAN is set up for them). Press its power button`;
  return `${head}. Wake works from sleep; from hibernate or shutdown only once Wake-on-LAN is set up for them${host && 'error' in host ? ` (could not check the LAN: ${host.error})` : ''}`;
}

/** wake_pc named a machine casa does not know: a 404 with the machines it can wake. */
export class UnknownMachineError extends Error {}

/** A wake as the page sees it. `waiting` until the machine's runner says hello. */
export interface RunnerWake {
  state: 'waiting' | 'done' | 'failed'; by: string; started: number; ended: number | null; error: string | null; sent: number;
  /** Who sent it ("casa", "ct105"); `tried`: one line per relay tried, sent or why not. */
  via?: string[]; tried?: string[];
  /** false when only casa itself sent it (from Docker: unverified, docs/ops/wake-homepc.md). */
  verified?: boolean;
}

/** The magic packet's fields: the MAC (12 hex), the subnet broadcast and the machine's own address. */
export type WakePacket = { mac: string; broadcast: string; ip: string };
/** What sendMagic did: who sent it, how many packets, one line per relay tried. */
export interface WakeSent { via: string[]; sent: number; tried: string[]; verified: boolean }
/** A cold boot (from hibernate or off, when WOL is set up for those) takes well over 90 s; a resume from sleep ~10-30 s. */
export const WAKE_TIMEOUT_MS = 5 * 60_000;
/** start_worker {machine}: how long casa waits for a woken machine's runner to connect before refusing. */
export const REMOTE_WAKE_WAIT_MS = 5 * 60_000;
/** `git worktree add` limit assumed for a runner whose hello does not say (runner/src/worktree.mjs default). */
const REMOTE_WORKTREE_ADD_MS = 30 * 60_000;
/** A remote start is waited for this much longer than the worktree add alone. */
const REMOTE_START_MARGIN_MS = 5 * 60_000;
/** After a wake that failed, a queued message does not wake the same machine again for this long (no wake loops). */
export const AUTO_WAKE_GAP_MS = 3 * 60_000;

/** An update with no word from the runner for this long is shown as failed. */
export const UPDATE_SILENT_MS = 20 * 60_000;

/** A runner connection heard from this recently is alive; a second one under its id is a duplicate. */
export const DUPLICATE_MS = 60_000;
/** How long the old connection gets to answer a ping before a newcomer replaces it. */
export const DUPLICATE_PROBE_MS = 3_000;

interface RunnerConn {
  entry: RunnerEntry; ws: WS; hello: RunnerHello | null; since: number; ip: string;
  /** Last time anything arrived on this socket (a frame, a ping or a pong): both sides ping every 25 s. */
  heard: number;
  calls: Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>;
}

interface Phone { ws: WS; principal: Principal; focus: string | null; visible: boolean }

export interface ImageIn { mime: string; data: string }
export interface FileIn { name: string; data: string }

const LIVE: Status[] = ['starting', 'running', 'waiting', 'idle'];
const IMAGE_MIME = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_FILE_BYTES = 25 * 1024 * 1024;

/** The first line of the first prompt, as the title. No model is asked. */
export function titleFrom(text: string): string {
  const line = String(text ?? '').split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? 'New session';
  return line.length > 60 ? `${line.slice(0, 57).trimEnd()}…` : line;
}

/**
 * A message needs SOMETHING: text, an image or a file. An attachment alone is a
 * whole message (content() then gives Claude a text block naming it). Both
 * routes that take a message ask this; it used to ignore files, so a CSV sent
 * on its own was refused as `empty_prompt`.
 */
export function emptyPrompt(b: { text?: unknown; images?: unknown[]; files?: unknown[] }): boolean {
  return !String(b.text ?? '').trim() && !(b.images ?? []).length && !(b.files ?? []).length;
}

export const b64len = (s: string): number => Math.floor((String(s).replace(/=+$/, '').length * 3) / 4);

export class ClaudeHub {
  readonly runners = new Map<string, RunnerConn>();
  readonly rejected: { at: number; claimed: string | null; reason: string; ip: string }[] = [];
  readonly phones = new Set<Phone>();
  readonly pushStats = { sent: 0, failed: 0, pruned: 0, last_error: null as string | null };
  /** Top managers Devon is owed a reply by (owedFrom); `armed` once the model can have read him. */
  private readonly owed = new Map<string, { at: number; armed: boolean }>();
  /** Project pairs ("runner/project|runner/project") -> send timestamps within the rolling XP_PAIR_WINDOW_MS (XP_PAIR_MAX). */
  private readonly xpPairs = new Map<string, number[]>();
  /** Recent project_msg frames by id (in flight or done), so a replayed frame is answered, not delivered twice. */
  private readonly xpDone = new Map<string, Promise<Record<string, unknown>>>();
  /** remote_worker / remote_worker_op frames by id (in flight or done): a replayed frame is answered, never run twice. */
  private readonly rwDone = new Map<string, Promise<{ ok: boolean; data?: unknown; error?: string }>>();
  /** remote_team items for a manager whose runner is offline, delivered at its next hello. */
  private readonly remoteTeamHeld = new Map<string, any[]>();
  /** Top managers whose latest input is another project's message: that turn's "finished" pushes nothing. */
  private readonly xpQuiet = new Set<string>();
  /** Top managers whose reply was pushed this turn: their "finished" push is not sent too. */
  private readonly replyPushed = new Set<string>();
  private lastHello = new Map<string, RunnerHello & { seen: number }>();
  /** Latest usage per ACCOUNT (a runner may have several). Survives the runner going offline. */
  readonly usage = new Map<string, Usage>();
  /** Each runner's latest self-update (in memory: a casa restart forgets a finished one). */
  readonly updates = new Map<string, RunnerUpdate>();
  /** Each wakeable machine's latest wake (in memory), and the timers that fail one that never comes back. */
  readonly wakes = new Map<string, RunnerWake>();
  private readonly wakeTimers = new Map<string, NodeJS.Timeout>();
  /** A wake whose packet request is still in flight: a second one joins it. */
  private readonly wakeSending = new Map<string, Promise<{ already_online: boolean; wake: RunnerWake | null }>>();
  /** Usage analytics over every transcript the runners scan (src/usage.ts). */
  readonly useStore: UsageStore;
  readonly use: UsageService;
  /** The Hand off procedure (src/handoff.ts). */
  readonly handoff: Handoffs;
  /**
   * Sessions whose runner named an account casa does not allow it: their
   * rate-limit readings and turns are NOT filed under any account until a
   * valid `account` event arrives (never act on bad data; the note says so).
   */
  private readonly accountUnknown = new Set<string>();

  /** capacity()'s last answer (kept a minute), and since when it has warned without a break. */
  private capacityAt: { at: number; f: Forecast } | null = null;
  private shortSince: number | null = null;
  /** allowances()'s last answer, and the accounts it was for. */
  private allowanceAt: { at: number; key: string; al: Allowances } | null = null;

  constructor(
    readonly store: ClaudeStore,
    readonly entries: RunnerEntry[],
    readonly deps: { push: Push | null; audit: Audit | null; log: (m: string) => void; signingSecret: string; urlTtlSec?: number; tz?: string; defaultMode?: string; handoff?: Partial<HandoffTimeouts>; build?: BuildInfo; duplicateProbeMs?: number; wake?: WakeEntry[]; wakeProblems?: string[]; wakeTimeoutMs?: number; autoWakeGapMs?: number;
      /** casa's own packet (src/wol.ts sendWakeDirect); absent or null = off (CASA_CLAUDE_WAKE_DIRECT=0, tests). */
      wakeDirect?: ((a: WakePacket) => Promise<{ sent: unknown[] }>) | null;
      /** casa's own TCP probe of a machine (src/wol.ts probeDirect), the fallback when no relay can probe. */
      probeDirect?: ((ip: string) => Promise<{ up: boolean; open: number[]; refused: number[] }>) | null; queueTtlMs?: number; queueTickMs?: number;
      /** start_worker {machine}: the wait for a woken runner (REMOTE_WAKE_WAIT_MS) and its poll. */
      remoteWaitMs?: number; remotePollMs?: number; remoteStartWaitMs?: number;
      /** Days a finished chat keeps its messages (src/claude-retention.ts); absent = no purge runs (tests), 0 = forever. */
      eventKeepDays?: number; logError?: (m: string) => void;
      /** Days a finished chat keeps its attached files (src/claude-file-retention.ts); absent = no clean-up runs (tests), 0 = forever. */
      fileKeepDays?: number },
  ) {
    this.useStore = new UsageStore(store.db);
    this.use = new UsageService(this.useStore, {
      tz: deps.tz ?? 'America/Chicago',
      casaIds: () => new Set([...store.ids(), ...deletedIds(store.db)]),
      runners: () => this.runnerList().map((r) => ({ id: r.id, accounts: r.accounts.map((a) => a.name), machine: r.machine, online: r.online })),
      snaps: (account, since) => store.rateLimitSnaps(account, since),
      marks: (sid) => store.usageMarks(sid),
    });
    this.handoff = new Handoffs(this, deps.handoff ?? {});
    this.queueTimer = setInterval(() => this.tickQueue(), deps.queueTickMs ?? QUEUE_TICK_MS);
    this.queueTimer.unref?.();
    this.backfillLostWorkers();
    if (deps.eventKeepDays != null) startEventPurge(store.db, deps.eventKeepDays, { info: deps.log, error: deps.logError ?? deps.log });
    if (deps.fileKeepDays != null) startFilePurge(store.db, store.filesDir, deps.fileKeepDays, { info: deps.log, error: deps.logError ?? deps.log });
  }

  /**
   * One-time repair, idempotent (runs at startup and on every runner hello):
   * a worker whose session is lost/errored/ended but whose team_state still
   * says it is working/asking/waiting becomes `lost`, so it neither blocks
   * "team finished" nor counts as live. Finished states are never touched.
   * `done` is included: a worker closed while its runner was away was filed
   * as done (reconcile, before the fix below), and sat under WORKING on the
   * phone as "Active 1 day 22 h ago" (Notivelo, Work PC, 2026-12-09). A
   * worker that really finishes says so in its team state (done/failed/...),
   * which this never touches; one whose "done" status lands a moment before
   * its team event is corrected by that event.
   */
  backfillLostWorkers(): number {
    const r = this.store.db.prepare(`UPDATE claude_sessions SET team_state = 'lost', team_wait = 0
      WHERE parent_id IS NOT NULL AND status IN ('lost', 'error', 'done') AND team_state IN (${TEAM_UNFINISHED.map(() => '?').join(', ')})`).run(...TEAM_UNFINISHED);
    if (r.changes) this.deps.log(`claude: ${r.changes} worker(s) on lost sessions marked team_state=lost`);
    return Number(r.changes);
  }

  private readonly queueTimer: NodeJS.Timeout;
  /** One delivery pass per runner at a time: two hellos never deliver a message twice. */
  private readonly flushing = new Map<string, Promise<void>>();

  /**
   * A usage snapshot that did not come with a session event (the runner's
   * `usage` frame, or its hello) is still a data point for the burn rate.
   * Stored unless a row for the account already landed within the minute —
   * the same rate_limit_event usually arrives both ways.
   */
  /**
   * The one account an OLDER runner means when it names none (a usage frame
   * or scan without `account`, or a runner that predates accounts1): the
   * account its hello named. Not a default: never used to choose an account.
   */
  legacyAccount(runnerId: string): string {
    const en = this.entries.find((e) => e.id === runnerId);
    const h = this.runners.get(runnerId)?.hello ?? this.lastHello.get(runnerId);
    return h && en?.accounts.includes(h.account) ? h.account : en?.accounts[0] ?? '';
  }

  /**
   * The account a NEW session's row starts with. With one account, that one;
   * with a runner that predates accounts1, the one it runs everything on;
   * otherwise '' until the runner's `account` event says which one it picked
   * (by availability), so the row never claims an account it did not use.
   */
  initialAccount(runnerId: string): string {
    const en = this.entries.find((e) => e.id === runnerId);
    if (!en) return '';
    if (en.accounts.length === 1) return en.accounts[0]!;
    const h = this.runners.get(runnerId)?.hello ?? this.lastHello.get(runnerId);
    // '' only when the runner both routes (accounts1) and reports the account it used (retire1's `account` event).
    const f = h?.features ?? [];
    return f.includes('accounts1') && f.includes('retire1') ? '' : this.legacyAccount(runnerId);
  }

  private persistWindows(conn: RunnerConn, u: Usage, account = this.legacyAccount(conn.entry.id)): void {
    if (!u?.windows || !Number.isFinite(u.at)) return;
    if (Math.abs(this.store.lastRateLimitTs(account) - u.at) < 60_000 || this.store.lastRateLimitTs(account) >= u.at) return;
    this.store.addRateLimit({ runner: conn.entry.id, account, session_id: null, ts: u.at, info: { status: 'snapshot' }, windows: u.windows });
  }

  /** Live meters to every phone looking at one of these sessions. */
  pushMeters(sids: Set<string>): void {
    for (const p of this.phones) {
      if (!p.focus || !sids.has(p.focus) || p.ws.readyState !== 1) continue;
      try { p.ws.send(JSON.stringify({ type: 'meter', sid: p.focus, meter: this.use.meter(p.focus) })); } catch { /* next frame */ }
    }
  }

  // ----------------------------------------------------------- runners ---
  private rejectAudited = new Map<string, number>();

  /**
   * A refused runner is SHOWN (the page lists the last few) and audited —
   * once per id/reason/address per ten minutes, so something hammering the
   * public endpoint cannot push real events out of the audit view.
   */
  noteRejected(claimed: string | null, reason: string, ip: string): void {
    this.rejected.unshift({ at: Date.now(), claimed, reason, ip });
    this.rejected.length = Math.min(this.rejected.length, 20);
    this.deps.log(`claude: REFUSED a runner (${claimed ?? 'no id'}): ${reason} from ${ip}`);
    const key = `${claimed}|${reason}|${ip}`;
    if (Date.now() - (this.rejectAudited.get(key) ?? 0) < 600_000) return;
    this.rejectAudited.set(key, Date.now());
    this.deps.audit?.log({ user: 'runner', role: 'none', source: 'system', method: 'WS /api/v1/claude/runner', target: claimed, decision: 'deny', reason });
  }

  attachRunner(ws: WS, entry: RunnerEntry, ip: string): void {
    const prev = this.runners.get(entry.id);
    // Two processes with one runner's secret (2026-12-01: an old launcher loop
    // on the Work PC kept a second runner alive after the switch to the
    // supervisor) used to replace each other every second, and every session
    // went "lost" in between. So before a newcomer replaces a connection that
    // was heard from recently, the old one is PINGED: a pong within
    // DUPLICATE_PROBE_MS means it is alive and the newcomer is the duplicate
    // (refused with 4009, visibly); silence means it is a dead socket and the
    // newcomer takes over as before. The newcomer's frames are held meanwhile.
    if (prev && Date.now() - prev.heard < DUPLICATE_MS && prev.ws.readyState === 1) {
      const held: unknown[] = [];
      const hold = (buf: unknown) => { held.push(buf); };
      ws.on('message', hold);
      const t0 = Date.now();
      try { prev.ws.ping(); } catch { /* closing */ }
      setTimeout(() => {
        ws.off('message', hold);
        if (ws.readyState !== 1) return;                       // the newcomer left meanwhile
        const alive = this.runners.get(entry.id) === prev && prev.heard >= t0 && prev.ws.readyState === 1;
        if (alive) {
          this.noteRejected(entry.id, `a second instance of runner ${entry.id} tried to connect while the first is alive (from ${ip}); something on that machine is starting two runners`, ip);
          try { ws.close(4009, 'another instance of this runner is connected'); } catch { /* gone */ }
          return;
        }
        this.acceptRunner(ws, entry, ip, held);
      }, this.deps.duplicateProbeMs ?? DUPLICATE_PROBE_MS).unref?.();
      return;
    }
    this.acceptRunner(ws, entry, ip, []);
  }

  private acceptRunner(ws: WS, entry: RunnerEntry, ip: string, held: unknown[]): void {
    const prev = this.runners.get(entry.id);
    if (prev) {
      try { prev.ws.close(4000, 'replaced by a newer connection'); } catch { /* gone */ }
      // Its replies can no longer be matched: fail them now, not at their time limit.
      for (const c of prev.calls.values()) { clearTimeout(c.timer); c.reject(new Error('runner disconnected')); }
      prev.calls.clear();
    }
    const conn: RunnerConn = { entry, ws, hello: null, since: Date.now(), ip, calls: new Map(), heard: Date.now() };
    this.runners.set(entry.id, conn);
    const heard = () => { conn.heard = Date.now(); };
    ws.on('ping', heard);
    ws.on('pong', heard);
    const onMessage = (buf: unknown) => {
      heard();
      let f: any;
      try { f = JSON.parse(String(buf)); } catch { return; }
      try { this.onRunnerFrame(conn, f); } catch (e) { this.deps.log(`claude: bad frame from ${entry.id}: ${(e as Error).message}`); }
    };
    ws.on('message', onMessage);
    for (const buf of held) onMessage(buf);
    const gone = () => {
      if (this.runners.get(entry.id) !== conn) return;
      this.runners.delete(entry.id);
      for (const c of conn.calls.values()) { clearTimeout(c.timer); c.reject(new Error('runner disconnected')); }
      this.broadcastOverview();
    };
    ws.on('close', gone);
    ws.on('error', gone);
  }

  onRunnerFrame(conn: RunnerConn, f: any): void {
    switch (f.type) {
      case 'hello': return this.onHello(conn, f as RunnerHello);
      case 'ev': {
        if (!conn.hello) return;
        if (typeof f.id === 'string' && this.store.hasEvent(f.id)) return this.ack(conn, f.id);
        const row = this.store.get(String(f.sid));
        if (!row || row.runner !== conn.entry.id) { this.deps.log(`claude: event for a session ${conn.entry.id} does not own`); return this.ack(conn, f.id); }
        if (typeof f.id === 'string' && purgedReplay(this.store.db, row.id, Number(f.ts))) { this.deps.log(`claude: ${conn.entry.id} replayed an event of ${row.id} that was deleted for its age; not stored again`); return this.ack(conn, f.id); }
        this.ingest(row, f.id ?? null, Number(f.ts) || Date.now(), f.e ?? {});
        return this.ack(conn, f.id);
      }
      case 'file': {
        if (!conn.hello) return;
        const row = this.store.get(String(f.sid));
        if (row && row.runner === conn.entry.id && /^[0-9a-f-]{36}$/.test(String(f.fid))) {
          const data = Buffer.from(String(f.data ?? ''), 'base64');
          if (data.length <= MAX_FILE_BYTES) this.store.addFile(f.fid, row.id, String(f.name ?? 'file').slice(0, 120), String(f.mime ?? 'application/octet-stream').slice(0, 100), data);
        }
        return this.ack(conn, f.id);
      }
      case 'spawn': {
        // A team session the runner started (a worker, or a manager's
        // rotation). Durable and idempotent: a replay finds the row and acks.
        if (!conn.hello) return;
        try { this.onSpawn(conn, f); } catch (e) { this.deps.log(`claude: spawn from ${conn.entry.id} refused: ${(e as Error).message}`); }
        return this.ack(conn, f.id);
      }
      case 'usage': {
        if (!conn.hello || !f.windows || typeof f.windows !== 'object') return;
        // Keyed by the ACCOUNT the frame names (an older runner names none:
        // its hello's account), and only one this runner is configured for.
        const account = typeof f.account === 'string' ? f.account : this.legacyAccount(conn.entry.id);
        if (!conn.entry.accounts.includes(account)) { this.deps.log(`claude: usage frame from ${conn.entry.id} for account ${account.slice(0, 40)}, which it is not configured for; ignored`); return; }
        const u = { windows: f.windows, at: Number(f.at) || Date.now() };
        this.usage.set(account, u);
        this.persistWindows(conn, u, account);
        return this.broadcastOverview();
      }
      case 'accounts': {
        // The runner's account summary changed (a reading, a fault, Devon's Auto/pin).
        if (!conn.hello) return;
        const a = this.checkAccounts(conn, f);
        if (!a.ok) { this.deps.log(`claude: accounts frame from ${conn.entry.id} refused: ${a.why}`); return; }
        conn.hello.accounts = a.summary;
        const last = this.lastHello.get(conn.entry.id);
        if (last) last.accounts = a.summary;
        return this.broadcastOverview();
      }
      case 'projects': {
        // projects1: the runner's list changed live (add_project).
        if (!conn.hello) return;
        const list = checkProjectList(f.projects);
        if (!list) { this.deps.log(`claude: projects frame from ${conn.entry.id} refused: not a project list`); return; }
        this.setProjects(conn.entry.id, list);
        return;
      }
      case 'scan': {
        // Usage rows from the runner's transcript scanner. Stored (idempotent
        // by message.id), acked so the runner commits its offsets, and any
        // phone watching a touched session gets a fresh meter.
        if (!conn.hello) return;
        let touched = new Set<string>();
        try { touched = this.useStore.ingestScan(conn.entry.id, this.legacyAccount(conn.entry.id), f, (sid) => this.store.get(sid)?.account ?? null); } catch (e) { this.deps.log(`claude: scan frame from ${conn.entry.id} not stored: ${(e as Error).message}`); return; }
        this.ack(conn, f.id);
        this.pushMeters(touched);
        return;
      }
      case 'handoff_req': {
        // A manager's rotate_self: run the Hand off procedure on it, within its project.
        if (!conn.hello) return;
        const row = this.store.get(String(f.sid ?? ''));
        if (row && row.runner === conn.entry.id && row.role === 'manager' && !row.parent_id) {
          if (!this.handoff.busy(row.id) && !row.moved_to) {
            this.handoff.begin({ kind: 'casa', id: row.id }, { runner: row.runner, project: row.project }, { by: row.owner, why: String(f.note ?? '') || 'rotate_self' })
              .catch((e) => this.ingest(this.store.get(row.id)!, null, Date.now(), { k: 'note', level: 'error', text: `Hand off not started: ${(e as Error).message}` }));
          }
        } else this.deps.log(`claude: handoff_req from ${conn.entry.id} for a session that is not its top manager`);
        return this.ack(conn, f.id);
      }
      case 'project_msg': {
        // A top manager's message_project: answered with project_msg_result, acked after.
        if (!conn.hello) return;
        void this.projectMessage(conn, f);
        return;
      }
      case 'remote_worker':
      case 'remote_worker_op': {
        // rworker1: a manager's start_worker {machine}, or message_worker / stop_worker on such a worker.
        if (!conn.hello) return;
        void this.remoteWorkerFrame(conn, f);
        return;
      }
      case 'remote_team': {
        // rworker1: news from workers here whose manager runs on another runner.
        if (!conn.hello) return;
        this.remoteTeam(conn, f);
        return this.ack(conn, f.id);
      }
      case 'update': {
        // Ephemeral progress of a self_update (runner/src/update.mjs).
        if (!conn.hello) return;
        return this.onUpdateFrame(conn.entry.id, f);
      }
      case 'drain': {
        // drain1: the runner's drain changed (on, a turn ended, cancelled, its update refused).
        if (!conn.hello) return;
        this.setDrainState(conn.entry.id, checkDrain(f.drain));
        return this.broadcastOverview();
      }
      case 'disk': {
        // disk1: the runner measured its disk (every few minutes) or its janitor ran.
        if (!conn.hello) return;
        conn.hello.disk = checkDisk(f.disk);
        void this.diskPush(conn.entry.id, conn.hello.disk);
        conn.hello.worktrees = checkWorktrees(f.worktrees);
        if (f.load !== undefined) { conn.hello.load = checkLoad(f.load); void this.memPush(conn.entry.id, conn.hello.load?.memory ?? null); }
        const last = this.lastHello.get(conn.entry.id);
        if (last) { last.disk = conn.hello.disk; last.worktrees = conn.hello.worktrees; last.load = conn.hello.load; }
        return this.broadcastOverview();
      }
      case 'pause': {
        // pause1: the runner's pause changed (on, a turn ended, cancelled, fired, its update refused).
        if (!conn.hello) return;
        this.setPauseState(conn.entry.id, checkPause(f.pause));
        return this.broadcastOverview();
      }
      case 'project_limits': {
        // limits1: a project's team limits were set live.
        if (!conn.hello) return;
        const list = checkLimitsList(f.project_limits);
        if (!list) return;
        this.setLimitsState(conn.entry.id, list);
        return this.broadcastOverview();
      }
      case 'delta': {
        const sid = String(f.sid);
        for (const p of this.phones) if (p.focus === sid && p.ws.readyState === 1) p.ws.send(JSON.stringify({ type: 'delta', sid, text: String(f.text ?? '') }));
        return;
      }
      case 'reply': {
        const c = conn.calls.get(String(f.rid));
        if (!c) return;
        conn.calls.delete(String(f.rid));
        clearTimeout(c.timer);
        if (f.ok) c.resolve(f.data); else c.reject(new Error(String(f.error ?? 'runner refused')));
        return;
      }
    }
  }

  /**
   * A row for a session the RUNNER started. The parent (and root) must be
   * sessions this same runner already owns, so a runner cannot graft rows onto
   * another machine's team, and a worker is owned by its parent's owner.
   */
  onSpawn(conn: RunnerConn, f: any): void {
    const sid = String(f.sid ?? '');
    if (!/^[0-9a-f-]{36}$/.test(sid)) throw new Error('bad sid');
    if (this.store.get(sid)) return;
    const now = Number(f.ts) || Date.now();
    const owned = (id: unknown) => {
      const r = typeof id === 'string' ? this.store.get(id) : null;
      if (!r || r.runner !== conn.entry.id) throw new Error(`session ${String(id).slice(0, 8)} is not one of ${conn.entry.id}'s`);
      return r;
    };
    if (f.rotate_of) {
      const old = owned(f.rotate_of);
      if (old.role !== 'manager' || old.parent_id) throw new Error('only a top manager rotates');
      this.store.create({
        id: sid, runner: old.runner, account: old.account, machine: old.machine, project: old.project, cwd: old.cwd,
        title: old.title, status: 'starting', mode: old.mode, model: successorModel((typeof f.model === 'string' && f.model.slice(0, 80)) || old.model_choice) || DEFAULT_MANAGER_MODEL, owner: old.owner, created_at: now, last_activity: now,
        fault: null, detail: null, tokens_in: 0, tokens_out: 0, origin: 'casa', api_key_source: null, archived: 0,
        role: 'manager', root_id: sid, ask_deploy: old.ask_deploy, team_state: 'working', title_custom: old.title_custom ?? 0,
      });
      this.store.db.prepare('UPDATE claude_sessions SET parent_id = ? WHERE parent_id = ?').run(sid, old.id);
      this.store.db.prepare('UPDATE claude_sessions SET root_id = ? WHERE root_id = ? AND id != ?').run(sid, old.id, old.id);
      this.store.update(old.id, { rotated_to: sid });
      // Recorded and linked exactly as a Fresh start is (one helper, one
      // handoffs table), so the coming Hand off procedure replaces both at once.
      this.linkHandoff(old, this.store.get(sid)!, this.useStore.addHandoff(old.id, 0, old.owner), 'Rotated: the team continues in a fresh manager session');
      return;
    }
    // start_worker {machine}: casa asked this runner to start a worker for a manager on another runner.
    const remote = typeof f.parent === 'string' && this.store.isRemoteParent(f.parent, conn.entry.id);
    const foreign = (id: unknown) => {
      const r = typeof id === 'string' ? this.store.get(id) : null;
      if (!r) throw new Error(`session ${String(id).slice(0, 8)} is unknown`);
      return r;
    };
    const parent = remote ? foreign(f.parent) : owned(f.parent);
    const root = remote ? foreign(f.root) : owned(f.root);
    if (parent.role !== 'manager') throw new Error('the parent is not a manager');
    if (root.id !== (parent.root_id ?? parent.id)) throw new Error('root does not match the parent\'s team');
    const role: TeamRole = f.role === 'manager' || f.role === 'deploy' ? f.role : 'worker';
    const j = (v: unknown, n: number) => (v == null ? null : JSON.stringify(v).slice(0, n));
    // A worker may run on another of this runner's accounts (runner/src/accounts.mjs).
    // A worker's account as its runner chose it; '' until its `account` event when it names none.
    const account = typeof f.account === 'string' && f.account ? f.account : this.initialAccount(conn.entry.id);
    if (account && !conn.entry.accounts.includes(account)) throw new Error(`account ${account.slice(0, 40)} is not one ${conn.entry.id} is configured for`);
    this.store.create({
      id: sid, runner: conn.entry.id, account, machine: remote ? (conn.hello?.machine ?? conn.entry.id) : parent.machine, project: parent.project,
      cwd: String(f.cwd ?? parent.cwd).slice(0, 1000), title: String(f.title ?? 'Worker').slice(0, 120), status: 'starting',
      mode: 'bypassPermissions', model: f.model ? String(f.model).slice(0, 80) : null, owner: parent.owner,
      created_at: now, last_activity: now, fault: null, detail: null, tokens_in: 0, tokens_out: 0, origin: 'casa', api_key_source: null, archived: 0,
      role, parent_id: parent.id, root_id: root.id, depth: Math.max(1, Math.min(9, Number(f.depth) || parent.depth + 1)),
      task: f.task ? String(f.task).slice(0, 8000) : null, scope: j(f.scope, 4000), branch: f.branch ? String(f.branch).slice(0, 200) : null,
      worktree: f.worktree ? String(f.worktree).slice(0, 1000) : null, model_reason: f.model_reason ? String(f.model_reason).slice(0, 300) : null,
      budget: j(f.budget, 500), team_state: 'working',
      account_reason: f.account_reason ? String(f.account_reason).slice(0, 300) : null,
    });
    this.broadcastOverview();
  }

  /** A runner's account summary, checked against what casa allows it. Never trusts a name it was not configured with. */
  checkAccounts(conn: RunnerConn, a: any): { ok: true; summary: AccountsSummary } | { ok: false; why: string } {
    if (!a || !Array.isArray(a.accounts)) return { ok: false, why: 'no account list' };
    const names = a.accounts.map((x: any) => String(x?.name ?? ''));
    const stray = names.filter((n: string) => !conn.entry.accounts.includes(n));
    if (stray.length) return { ok: false, why: `it has accounts casa does not allow for ${conn.entry.id}: ${stray.join(', ').slice(0, 80)} (add them to CASA_CLAUDE_RUNNERS as ${conn.entry.id}:${[...conn.entry.accounts, ...stray].join('+')}:<sha256>)` };
    // An older runner's `default` (top level or per account) is ignored: there is no default.
    const u = (x: any): Usage | null => (x && typeof x.windows === 'object' && Number.isFinite(x.at) ? { windows: x.windows, at: x.at } : null);
    return {
      ok: true,
      summary: {
        mode: a.mode === 'auto' || names.includes(a.mode) ? String(a.mode) : 'auto',
        routing: routingOf(a.routing, names),
        accounts: a.accounts.map((x: any) => ({
          name: String(x.name), token: String(x.token ?? '').slice(0, 200), token_state: tokenStateOf(x) ?? 'bad', usage: u(x.usage), checked: !!x.checked,
          fault: x.fault ? { code: String(x.fault.code).slice(0, 40), detail: String(x.fault.detail).slice(0, 300), at: Number(x.fault.at) || 0 } : null,
          // A window that refused a turn there, until its reset (ms); absent from an older runner.
          limit: x.limit && Number.isFinite(x.limit.until) ? { window: String(x.limit.window).slice(0, 20), until: Number(x.limit.until) } : null,
        })),
      },
    };
  }

  /** Devon's Auto / <account> for NEW workers on one runner. */
  async setWorkerAccount(runnerId: string, mode: string): Promise<AccountsSummary> {
    const en = this.entries.find((e) => e.id === runnerId);
    if (!en) throw new Error('unknown runner');
    if (mode !== 'auto' && !en.accounts.includes(mode)) throw new Error(`unknown account ${mode.slice(0, 40)}`);
    const conn = this.runners.get(runnerId);
    if (!conn?.hello) throw new Error(`${runnerId} is offline`);
    if (!(conn.hello.features ?? []).includes('accounts1')) throw new Error(`${runnerId}'s runner predates several accounts; update it first`);
    const res = await this.request(runnerId, 'worker_account', { mode });
    const a = this.checkAccounts(conn, res);
    if (!a.ok) throw new Error(a.why);
    conn.hello.accounts = a.summary;
    const last = this.lastHello.get(runnerId);
    if (last) last.accounts = a.summary;
    this.broadcastOverview();
    return a.summary;
  }

  /**
   * "New project": the runner checks the folder, writes its config file and
   * goes live with no restart (runner/src/projects.mjs, op add_project).
   */
  async addProject(runnerId: string, name: string, path: string): Promise<{ runner: string; project: { name: string; path: string }; projects: { name: string; path: string }[] }> {
    if (!this.entries.some((e) => e.id === runnerId)) throw new Error('unknown runner');
    const conn = this.runners.get(runnerId);
    if (!conn?.hello || conn.ws.readyState !== 1) throw new OfflineError(runnerId);
    if (!(conn.hello.features ?? []).includes('projects1')) throw new ProjectAddError('runner_needs_update', `${runnerId}'s runner predates adding projects live; update it first`);
    const dup = conn.hello.projects.find((p) => p.name.trim().toLowerCase() === name.trim().toLowerCase());
    if (dup) throw new ProjectAddError('project_exists', `${runnerId} already has a project named ${dup.name}`);
    const res = await this.request<any>(runnerId, 'add_project', { name, path });
    const list = checkProjectList(res?.projects);
    if (!list || typeof res?.project?.name !== 'string') throw new Error(`${runnerId} answered add_project with no project list`);
    this.setProjects(runnerId, list);
    return { runner: runnerId, project: { name: String(res.project.name), path: String(res.project.path) }, projects: list };
  }

  /**
   * "New project" folder picker: the sub-folders of `path` (empty = the
   * runner user's home) on a machine, listed by its runner (op list_dirs,
   * runner/src/browse.mjs), which only looks under the user's home or a
   * configured project root.
   */
  async listDirs(runnerId: string, path: string): Promise<{ runner: string; path: string; parent: string | null; roots: string[]; dirs: string[]; truncated: boolean }> {
    if (!this.entries.some((e) => e.id === runnerId)) throw new Error('unknown runner');
    const conn = this.runners.get(runnerId);
    if (!conn?.hello || conn.ws.readyState !== 1) throw new OfflineError(runnerId);
    if (!(conn.hello.features ?? []).includes('browse1')) throw new ProjectAddError('runner_needs_update', `${runnerId}'s runner predates browsing folders; update it first`);
    const res = await this.request<any>(runnerId, 'list_dirs', path ? { path } : {}, 15_000);
    if (typeof res?.path !== 'string') throw new Error(`${runnerId} answered list_dirs with no folder`);
    return this.dirsOf(runnerId, res);
  }

  /**
   * "New folder" in the folder picker: one empty folder `name` inside
   * `parent` on a machine (op make_dir, feature mkdir1). The runner applies
   * the browsing rule to `parent`, checks the name, refuses anything that
   * exists and answers with the new folder's listing, returned as listDirs's.
   */
  async makeDir(runnerId: string, parent: string, name: string): Promise<{ runner: string; path: string; parent: string | null; roots: string[]; dirs: string[]; truncated: boolean; created: string }> {
    if (!this.entries.some((e) => e.id === runnerId)) throw new Error('unknown runner');
    const conn = this.runners.get(runnerId);
    if (!conn?.hello || conn.ws.readyState !== 1) throw new OfflineError(runnerId);
    if (!(conn.hello.features ?? []).includes('mkdir1')) throw new ProjectAddError('runner_needs_update', `${runnerId}'s runner predates creating folders; update it first`);
    const res = await this.request<any>(runnerId, 'make_dir', { parent, name }, 15_000);
    if (typeof res?.path !== 'string') throw new Error(`${runnerId} answered make_dir with no folder`);
    return { ...this.dirsOf(runnerId, res), created: typeof res.created === 'string' ? res.created.slice(0, 200) : name };
  }

  /** A list_dirs / make_dir answer, only the known fields, bounded. */
  private dirsOf(runnerId: string, res: any): { runner: string; path: string; parent: string | null; roots: string[]; dirs: string[]; truncated: boolean } {
    const strs = (v: unknown, max: number) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, max).map((x) => x.slice(0, 1000)) : []);
    return { runner: runnerId, path: String(res.path).slice(0, 1000), parent: typeof res.parent === 'string' ? res.parent.slice(0, 1000) : null, roots: strs(res.roots, 20), dirs: strs(res.dirs, 500), truncated: res.truncated === true };
  }

  private setProjects(runnerId: string, list: { name: string; path: string }[]): void {
    const conn = this.runners.get(runnerId);
    if (conn?.hello) conn.hello.projects = list;
    const last = this.lastHello.get(runnerId);
    if (last) last.projects = list;
    this.broadcastOverview();
  }

  /** What a top manager's runner must be told at every start and resume. */
  teamArg(row: SessionRow): { role: 'manager'; ask_deploy: boolean; models: ProjectSettings['models'] } | undefined {
    if (row.role !== 'manager' || row.parent_id) return undefined;
    return { role: 'manager', ask_deploy: !!row.ask_deploy, models: this.store.projectSettings(row.runner, row.project).models };
  }

  private ack(conn: RunnerConn, id: unknown): void {
    if (typeof id === 'string' && conn.ws.readyState === 1) conn.ws.send(JSON.stringify({ type: 'ack', ids: [id] }));
  }

  private onHello(conn: RunnerConn, h: RunnerHello): void {
    if (h.v !== PROTOCOL) {
      const why = `runner speaks protocol v${h.v ?? '?'}, casa speaks v${PROTOCOL}`;
      this.noteRejected(conn.entry.id, why, conn.ip);
      conn.ws.send(JSON.stringify({ type: 'reject', reason: why }));
      conn.ws.close(4003, 'rejected');
      return;
    }
    // The runner proves WHO it is with its secret; it does not get to say
    // which accounts it speaks for. Those are in casa's config, in any order:
    // `account` (legacy; a runner before 2026-12-04 called it its default)
    // need only be one of them.
    const acc = h.accounts ? this.checkAccounts(conn, h.accounts) : null;
    const claimed = typeof h.account === 'string' ? h.account : '';
    if (h.runner !== conn.entry.id || !conn.entry.accounts.includes(claimed) || (acc && !acc.ok)) {
      const why = h.runner !== conn.entry.id ? `hello names runner ${h.runner}` : !conn.entry.accounts.includes(claimed) ? `hello claims account ${claimed.slice(0, 40)}, configured ${conn.entry.accounts.join('+')}` : `hello refused: ${(acc as { why: string }).why}`;
      this.noteRejected(conn.entry.id, why, conn.ip);
      conn.ws.send(JSON.stringify({ type: 'reject', reason: why }));
      conn.ws.close(4003, 'rejected');
      return;
    }
    if (acc?.ok) h.accounts = acc.summary;
    conn.hello = h;
    void this.diskPush(conn.entry.id, checkDisk(h.disk));
    void this.memPush(conn.entry.id, checkLoad(h.load)?.memory ?? null);
    this.lastHello.set(conn.entry.id, { ...h, seen: Date.now() });
    // `usage` (legacy) is the hello account's reading; every account's rides the summary: a casa restart shows them at once.
    if (h.usage?.windows && (this.usage.get(claimed)?.at ?? 0) < h.usage.at) { this.usage.set(claimed, h.usage); this.persistWindows(conn, h.usage, claimed); }
    for (const a of acc?.ok ? acc.summary.accounts : []) {
      if (!a.usage) continue;
      if ((this.usage.get(a.name)?.at ?? 0) < a.usage.at) { this.usage.set(a.name, a.usage); this.persistWindows(conn, a.usage, a.name); }
    }
    this.reconcile(conn.entry.id, h.live ?? []);
    // An archive made while it was away: its pending auto-resumes are turned off now.
    void this.cancelArchivedResumes(conn.entry.id);
    this.updateOnHello(conn.entry.id, h.code ?? null, typeof h.updating === 'string' ? h.updating : null);
    this.wakeOnHello(conn.entry.id);
    // `features` lets a runner tell what this casa can store, so a newer
    // runner never sends a kind an older casa would silently drop.
    conn.ws.send(JSON.stringify({ type: 'welcome', features: FEATURES }));
    // Messages held while it was away, in order, through the same path as a live send.
    this.kickQueue(conn.entry.id);
    this.flushRemoteTeam(conn.entry.id);
    this.adoptDefaultMode(conn.entry.id, h.live ?? []).catch((e) => this.deps.log(`claude: default mode not applied on ${conn.entry.id}: ${(e as Error).message}`));
    this.deps.log(`claude: runner ${h.runner} (${h.account} on ${h.machine}) connected${h.fault ? ` WITH A PREFLIGHT FAULT ${h.fault.code}` : ''}`);
    this.broadcastOverview();
  }

  // ----------------------------------------------------------- update ---
  get build(): BuildInfo { return this.deps.build ?? { commit: null, history: [] }; }

  /**
   * Devon's Update button: ask the runner to move its checkout to origin/main.
   * The runner answers at once (refused, or started) and streams the rest;
   * casa never waits minutes inside one HTTP request (Cloudflare cuts at 100 s).
   */
  async updateRunner(runnerId: string, o: { force: boolean; by: string }): Promise<RunnerUpdate> {
    if (!this.entries.some((e) => e.id === runnerId)) throw new Error('unknown runner');
    const conn = this.runners.get(runnerId);
    if (!conn?.hello || conn.ws.readyState !== 1) throw new OfflineError(runnerId);
    if (!(conn.hello.features ?? []).includes('update1')) throw new UpdateUnavailableError(`${runnerId}'s runner predates remote update; update it once by hand (runner/windows/BOOTSTRAP.md on Windows)`);
    const cur = this.updates.get(runnerId);
    if (cur && (cur.state === 'running' || cur.state === 'restarting') && Date.now() - this.lastUpdateWord(cur) < UPDATE_SILENT_MS) throw new UpdateUnavailableError(`an update is already ${cur.state} on ${runnerId}`);
    let res: any;
    try {
      res = await this.request<any>(runnerId, 'self_update', o.force ? { force: true } : {}, 60_000);
    } catch (err) {
      // "busy: N sessions mid-turn on <machine>, try again shortly"
      if (/^busy: /.test((err as Error).message)) throw new RunnerBusyError((err as Error).message);
      throw err;
    }
    if (res?.started === false && res?.refused === 'live') {
      const live = (Array.isArray(res.live) ? res.live : []).slice(0, 50).map((l: any) => {
        const row = this.store.get(String(l?.sid ?? ''));
        return { sid: String(l?.sid ?? ''), status: String(l?.status ?? ''), role: String(l?.role ?? 'session'), title: row?.title ?? null, project: row?.project ?? null };
      });
      throw new LiveSessionsError(runnerId, live);
    }
    if (res?.started !== true) throw new Error(`${runnerId} did not start the update`);
    const now = Date.now();
    const u: RunnerUpdate = {
      id: typeof res.id === 'string' ? res.id : null, state: 'running', from: typeof res.from === 'string' ? res.from : conn.hello.code?.commit ?? null, to: null, commits: null,
      steps: [{ at: now, step: 'start', text: `Update started by ${o.by}${o.force ? `, ending ${Number(res.ended) || 0} idle session${Number(res.ended) === 1 ? '' : 's'}` : ''}${Array.isArray(res.draining) && res.draining.length ? `; waiting for ${res.draining.length} turn${res.draining.length === 1 ? '' : 's'} to end` : ''}` }],
      error: null, rolled_back: null, by: o.by, force: o.force, started: now, ended: null,
      draining: Array.isArray(res.draining) && res.draining.length ? { sessions: this.drainList(res.draining), overdue: false, since: now } : null,
    };
    this.updates.set(runnerId, u);
    this.broadcastOverview();
    return u;
  }

  // ------------------------------------------------------------ drain ---
  private setDrainState(runnerId: string, d: RunnerDrain | null): void {
    const c = this.runners.get(runnerId);
    if (c?.hello) c.hello.drain = d;
    const last = this.lastHello.get(runnerId);
    if (last) last.drain = d;
  }

  /**
   * Devon's "Update when idle" (and its Cancel): op drain on the runner
   * (runner/src/runner.mjs setDrain). On: the runner refuses new sessions and
   * workers, lets messages into existing ones through, and with `update`
   * updates itself (force) at the first moment nothing is mid-turn. Already
   * idle: the update starts at once and its record is returned like
   * updateRunner's. Off: cancelled. The state rides the overview
   * (`runners[].drain`). 409 runner_offline / update_unavailable.
   */
  async drainRunner(runnerId: string, o: { on: boolean; update: boolean; by: string }): Promise<{ runner: string; drain: RunnerDrain | null; update: RunnerUpdate | null }> {
    if (!this.entries.some((e) => e.id === runnerId)) throw new Error('unknown runner');
    const conn = this.runners.get(runnerId);
    if (!conn?.hello || conn.ws.readyState !== 1) throw new OfflineError(runnerId);
    if (!(conn.hello.features ?? []).includes('drain1')) throw new UpdateUnavailableError(`${runnerId}'s runner predates "update when idle"; update it once with Update first`);
    if (o.on && o.update && !(conn.hello.features ?? []).includes('update1')) throw new UpdateUnavailableError(`${runnerId}'s runner cannot update itself`);
    const res = await this.request<any>(runnerId, 'drain', o.on ? { on: true, update: o.update, by: o.by } : { on: false }, 60_000);
    let update: RunnerUpdate | null = null;
    if (res?.update?.started === true) {
      // Nothing was mid-turn: the runner went straight into the update.
      const now = Date.now();
      const id = typeof res.update.id === 'string' ? res.update.id : null;
      const seen = this.updates.get(runnerId);
      // Its first frames can arrive before this reply: keep their steps, name who asked.
      if (seen && id && seen.id === id) { seen.by = o.by; seen.force = true; update = seen; } else update = {
        id, state: 'running', from: typeof res.update.from === 'string' ? res.update.from : conn.hello.code?.commit ?? null, to: null, commits: null,
        steps: [{ at: now, step: 'start', text: `Update started by ${o.by} (nothing was mid-turn), ending ${Number(res.update.ended) || 0} idle session${Number(res.update.ended) === 1 ? '' : 's'}` }],
        error: null, rolled_back: null, by: o.by, force: true, started: now, ended: null, draining: null,
      };
      this.updates.set(runnerId, update);
    }
    const drain = checkDrain(res?.drain);
    this.setDrainState(runnerId, drain);
    this.deps.audit?.log({ user: o.by, role: 'admin', source: 'system', method: 'claude.runner_drain', target: runnerId, params: { on: o.on, update: o.update }, decision: 'allow', reason: update ? 'idle: update started at once' : drain?.on ? `waiting for ${drain.waiting ?? 0} mid-turn` : 'off' });
    this.broadcastOverview();
    return { runner: runnerId, drain, update };
  }

  // ------------------------------------------------------------ pause ---
  private setPauseState(runnerId: string, d: RunnerPause | null): void {
    const c = this.runners.get(runnerId);
    if (c?.hello) c.hello.pause = d;
    const last = this.lastHello.get(runnerId);
    if (last) last.pause = d;
  }

  /**
   * Devon's "Update when idle" (and its Cancel), the gentle way: op pause on
   * the runner (runner/src/runner.mjs setPause). Every session mid-turn is
   * told to reach a safe point and end its turn; nothing is refused; the
   * runner updates at the first moment nothing is mid-turn, or after
   * `minutes` at the latest (what still runs then is stopped at a safe point
   * and resumed after the restart). A runner without pause1 gets the drain
   * instead (`fallback: 'drain'`). 409 runner_offline / update_unavailable.
   */
  async pauseRunner(runnerId: string, o: { on: boolean; minutes: number; by: string }): Promise<{ runner: string; pause: RunnerPause | null; drain?: RunnerDrain | null; update: RunnerUpdate | null; fallback?: 'drain' }> {
    if (!this.entries.some((e) => e.id === runnerId)) throw new Error('unknown runner');
    const conn = this.runners.get(runnerId);
    if (!conn?.hello || conn.ws.readyState !== 1) throw new OfflineError(runnerId);
    const feats = conn.hello.features ?? [];
    if (!feats.includes('pause1')) {
      // An older runner: the strict drain is what it has.
      const d = await this.drainRunner(runnerId, { on: o.on, update: o.on, by: o.by });
      return { runner: runnerId, pause: null, drain: d.drain, update: d.update, fallback: 'drain' };
    }
    if (o.on && !feats.includes('update1')) throw new UpdateUnavailableError(`${runnerId}'s runner cannot update itself`);
    const res = await this.request<any>(runnerId, 'pause', o.on ? { on: true, update: true, minutes: o.minutes, by: o.by } : { on: false }, 60_000);
    let update: RunnerUpdate | null = null;
    if (res?.update?.started === true) {
      // Nothing was mid-turn: the runner went straight into the update.
      const now = Date.now();
      const id = typeof res.update.id === 'string' ? res.update.id : null;
      const seen = this.updates.get(runnerId);
      if (seen && id && seen.id === id) { seen.by = o.by; seen.force = true; update = seen; } else update = {
        id, state: 'running', from: typeof res.update.from === 'string' ? res.update.from : conn.hello.code?.commit ?? null, to: null, commits: null,
        steps: [{ at: now, step: 'start', text: `Update started by ${o.by} (nothing was mid-turn), ending ${Number(res.update.ended) || 0} idle session${Number(res.update.ended) === 1 ? '' : 's'}` }],
        error: null, rolled_back: null, by: o.by, force: true, started: now, ended: null, draining: null,
      };
      this.updates.set(runnerId, update);
    }
    const pause = checkPause(res?.pause);
    this.setPauseState(runnerId, pause);
    this.deps.audit?.log({ user: o.by, role: 'admin', source: 'system', method: 'claude.runner_pause', target: runnerId, params: { on: o.on, minutes: o.minutes }, decision: 'allow', reason: update ? 'idle: update started at once' : pause?.on ? `${pause.waiting ?? 0} mid-turn; update by ${new Date(pause.deadline ?? Date.now()).toISOString()} at the latest` : 'off' });
    this.broadcastOverview();
    return { runner: runnerId, pause, update };
  }

  // ------------------------------------------------------- team limits ---
  private setLimitsState(runnerId: string, list: ProjectLimits[]): void {
    const c = this.runners.get(runnerId);
    if (c?.hello) c.hello.project_limits = list;
    const last = this.lastHello.get(runnerId);
    if (last) last.project_limits = list;
  }

  /**
   * A project's team limits, set live (runner op project_limits, feature
   * limits1): written by the runner to its own live-limits file (never
   * config.jsonc), applied at its next start_worker, kept across restarts.
   * `limits`: each key a number, or null to drop the live value.
   */
  async setProjectLimits(runnerId: string, project: string, limits: Record<string, number | null>): Promise<{ runner: string; project: string; limits: ProjectLimits | null; project_limits: ProjectLimits[] }> {
    if (!this.entries.some((e) => e.id === runnerId)) throw new Error('unknown runner');
    const conn = this.runners.get(runnerId);
    if (!conn?.hello || conn.ws.readyState !== 1) throw new OfflineError(runnerId);
    if (!(conn.hello.features ?? []).includes('limits1')) throw new ProjectAddError('runner_needs_update', `${runnerId}'s runner predates live team limits; update it first`);
    const res = await this.request<any>(runnerId, 'project_limits', { name: project, limits });
    const list = checkLimitsList(res?.project_limits);
    if (!list) throw new Error(`${runnerId} answered project_limits with no limits list`);
    this.setLimitsState(runnerId, list);
    this.broadcastOverview();
    const name = typeof res?.project === 'string' ? res.project : project;
    return { runner: runnerId, project: name, limits: list.find((x) => x.name === name) ?? null, project_limits: list };
  }

  // ------------------------------------------------------------- wake ---
  /**
   * THE one way casa sends a magic packet (the Wake button, wake_pc, a queued
   * message's auto-wake, generate_image / comfy_run / harness `wake: true`,
   * the TV box): casa itself first (src/wol.ts; from its Docker bridge only
   * the unicast to `ip` can leave, so it is never taken as proof), then each
   * relay runner on the LAN in order until one confirms. Throws a
   * WakeUnavailableError naming every relay and why it failed when nothing
   * was sent at all.
   */
  async sendMagic(a: WakePacket, relays: string[]): Promise<WakeSent> {
    const tried: string[] = [];
    const via: string[] = [];
    let sent = 0;
    if (this.deps.wakeDirect) {
      try {
        const r = await this.deps.wakeDirect(a);
        const n = Array.isArray(r?.sent) ? r.sent.length : 0;
        if (n) { via.push('casa'); sent += n; tried.push(`casa itself: sent ${n} packet(s), unverified (from casa's Docker network only the one to ${a.ip} can reach the LAN)`); }
        else tried.push('casa itself: sent nothing');
      } catch (e) { tried.push(`casa itself: ${String((e as Error).message).slice(0, 160)}`); }
    } else tried.push('casa itself: off (CASA_CLAUDE_WAKE_DIRECT=0)');
    let verified = false;
    for (const id of relays) {
      const r = this.runners.get(id);
      if (!r?.hello || r.ws.readyState !== 1) { tried.push(`${id}: ${this.offlineWords(id).replace(/^is /, '')}`); continue; }
      if (!(r.hello.features ?? []).includes('wake1')) { tried.push(`${id}: its runner predates wake; update it first`); continue; }
      try {
        const res = await this.request<any>(id, 'wake', { mac: a.mac, broadcast: a.broadcast, ip: a.ip }, 20_000);
        const n = Array.isArray(res?.sent) ? res.sent.length : 0;
        if (!n) { tried.push(`${id}: reported no packet sent`); continue; }
        via.push(id); sent += n; verified = true;
        tried.push(`${id}: sent ${n} packet(s) on the LAN`);
        break;
      } catch (e) { tried.push(`${id}: ${String((e as Error).message).slice(0, 160)}`); }
    }
    if (!sent) throw new WakeUnavailableError(`nothing was sent; tried ${tried.join('; ')}${relays.length ? '' : '; no relay runner is set (CASA_CLAUDE_WAKE)'}`);
    return { via, sent, tried, verified };
  }

  /** Could a wake be attempted at all right now: casa itself, or a relay connected with wake1. */
  private wakePathReady(w: WakeEntry): boolean {
    if (this.deps.wakeDirect) return true;
    return w.relays.some((id) => { const r = this.runners.get(id); return !!r?.hello && r.ws.readyState === 1 && (r.hello.features ?? []).includes('wake1'); });
  }

  /**
   * A magic packet for something that is not a runner (the TV box,
   * src/tv-control.ts), through sendMagic. `waker` '' = the relays of the
   * first CASA_CLAUDE_WAKE entry. Rejects with the plain reason when it cannot.
   */
  async sendWakePacket(a: WakePacket, waker = ''): Promise<{ by: string; sent: number }> {
    const relays = waker ? [waker] : ((this.deps.wake ?? [])[0]?.relays ?? []);
    if (!relays.length && !this.deps.wakeDirect) throw new WakeUnavailableError('no runner on the LAN is set to send them (tv.box_waker, or a CASA_CLAUDE_WAKE entry)');
    const r = await this.sendMagic(a, relays);
    return { by: r.via.join('+'), sent: r.sent };
  }

  wakeEntry(runnerId: string): WakeEntry | null { return (this.deps.wake ?? []).find((w) => w.runner === runnerId) ?? null; }

  /**
   * Devon's Wake button: ask the machine's waker runner (one on the LAN) to
   * send the magic packet, then track whether the machine's own runner comes
   * online. Wake works only from sleep, so "did not come back" says so.
   */
  wakeRunner(runnerId: string, by: string): Promise<{ already_online: boolean; wake: RunnerWake | null }> {
    const cur = this.wakeSending.get(runnerId);
    if (cur) return cur;
    const p = this.wakeSend(runnerId, by).finally(() => this.wakeSending.delete(runnerId));
    this.wakeSending.set(runnerId, p);
    return p;
  }

  private async wakeSend(runnerId: string, by: string): Promise<{ already_online: boolean; wake: RunnerWake | null }> {
    if (!this.entries.some((e) => e.id === runnerId)) throw new Error('unknown runner');
    const w = this.wakeEntry(runnerId);
    if (!w) throw new WakeUnavailableError(`${runnerId} has no wake entry; add it to CASA_CLAUDE_WAKE`);
    if (this.online(runnerId)) return { already_online: true, wake: null };
    const cur = this.wakes.get(runnerId);
    // A second tap right after the first is the same wake, not another packet.
    if (cur?.state === 'waiting' && Date.now() - cur.started < 10_000) return { already_online: false, wake: cur };
    let r: WakeSent;
    try { r = await this.sendMagic(w, w.relays); } catch (e) {
      this.deps.log(`claude: wake of ${runnerId} could not be sent: ${(e as Error).message}`);
      if (e instanceof WakeUnavailableError) throw new WakeUnavailableError(`could not wake ${runnerId}: ${e.message}`);
      throw e;
    }
    if (!r.verified) this.deps.log(`claude: wake of ${runnerId}: only casa itself sent it (${r.tried.join('; ')})`);
    const wake: RunnerWake = { state: 'waiting', by, started: Date.now(), ended: null, error: null, sent: r.sent, via: r.via, tried: r.tried, verified: r.verified };
    this.wakes.set(runnerId, wake);
    clearTimeout(this.wakeTimers.get(runnerId));
    const t = setTimeout(() => this.wakeFinish(runnerId, wake, 'failed'), this.deps.wakeTimeoutMs ?? WAKE_TIMEOUT_MS);
    t.unref?.();
    this.wakeTimers.set(runnerId, t);
    this.broadcastOverview();
    return { already_online: false, wake };
  }

  /**
   * A message (or a new chat) was queued for a machine that is offline: when
   * it can be woken, wake it too, through the same path as the button (and
   * its de-dupe). True when a wake is underway, so the chat can say so; an
   * attempt that fails says why under the message.
   */
  private autoWake(row: SessionRow, by: string): { waking: boolean; why?: string } {
    const w = this.wakeEntry(row.runner);
    if (!w || this.online(row.runner)) return { waking: false };
    const cur = this.wakes.get(row.runner);
    if (cur?.state === 'waiting' || this.wakeSending.has(row.runner)) return { waking: true };
    if (!this.wakePathReady(w)) return { waking: false, why: `it cannot be woken now: ${w.relays.join(', ') || 'its relay'} offline and casa's own packet is off` };
    // No wake loops: a machine that just failed to wake is not woken again by every message (Wake by hand still can).
    const gap = this.deps.autoWakeGapMs ?? AUTO_WAKE_GAP_MS;
    if (cur?.state === 'failed' && cur.ended && Date.now() - cur.ended < gap) {
      const t = new Date(cur.ended + gap).toISOString().slice(11, 16);
      return { waking: false, why: `it did not wake ${Math.max(1, Math.round((Date.now() - cur.ended) / 60_000))} min ago, so it is not woken again until ${t} UTC (Wake on Machines tries now)` };
    }
    const who = `${by} (auto)`;
    this.deps.audit?.log({ user: who, role: 'admin', source: 'system', method: 'claude.runner_wake', target: row.runner, params: { auto: true, session: row.id }, decision: 'allow', reason: 'a message was queued for it while it was offline' });
    this.wakeRunner(row.runner, who).catch((e) => {
      const machine = this.machineOf(row);
      this.deps.log(`claude: auto wake of ${row.runner} FAILED: ${(e as Error).message}`);
      const r = this.store.get(row.id);
      if (r) this.ingest(r, null, Date.now(), { k: 'note', level: 'error', text: `Could not wake ${machine}: ${(e as Error).message}. The message stays queued until it reconnects.` });
    });
    return { waking: true };
  }

  private machineOf(row: SessionRow): string {
    return this.runners.get(row.runner)?.hello?.machine ?? this.lastHello.get(row.runner)?.machine ?? row.machine ?? row.runner;
  }

  private wakeOnHello(runnerId: string): void {
    const wake = this.wakes.get(runnerId);
    if (wake?.state === 'waiting') this.wakeFinish(runnerId, wake, 'done');
  }

  private wakeFinish(runnerId: string, wake: RunnerWake, state: 'done' | 'failed'): void {
    if (this.wakes.get(runnerId) !== wake || wake.state !== 'waiting') return;
    clearTimeout(this.wakeTimers.get(runnerId));
    this.wakeTimers.delete(runnerId);
    wake.state = state;
    wake.ended = Date.now();
    if (state === 'failed') {
      const mins = Math.round((this.deps.wakeTimeoutMs ?? WAKE_TIMEOUT_MS) / 60_000);
      // Only casa itself sent it: say so, it may never have reached the LAN (docs/ops/wake-homepc.md).
      const unverified = wake.verified === false ? `. Only casa itself sent the packet, which may not reach the LAN from its Docker network (${(wake.tried ?? []).filter((t) => !t.startsWith('casa')).join('; ') || 'no relay runner set'})` : '';
      wake.error = wakeFailText(runnerId, mins, null) + unverified;
      // Say which failure it was: the OS answering on the LAN means it IS awake and only its runner is missing.
      void this.probeHost(runnerId).then((h) => {
        if (!h || this.wakes.get(runnerId) !== wake || wake.state !== 'failed') return;
        wake.error = wakeFailText(runnerId, mins, h) + unverified;
        this.broadcastOverview();
      });
    }
    const secs = Math.round((wake.ended - wake.started) / 1000);
    this.deps.log(`claude: wake of ${runnerId} ${state === 'done' ? `done, online after ${secs} s` : 'FAILED: it did not come back'}`);
    this.deps.audit?.log({ user: wake.by, role: 'admin', source: 'system', method: 'claude.runner_wake', target: runnerId, params: { sent: wake.sent, seconds: secs }, decision: state === 'done' ? 'allow' : 'deny', reason: state === 'done' ? `online after ${secs} s` : wake.error!.slice(0, 300) });
    // Whatever is waiting on it is told plainly, once per chat.
    if (state === 'failed') {
      for (const sid of new Set(this.store.queued(runnerId).map((q) => q.session_id))) {
        const row = this.store.get(sid);
        if (row) this.ingest(row, null, Date.now(), { k: 'note', level: 'error', text: `${this.machineOf(row)} didn't wake: ${wake.error}. The message stays queued and delivers if it comes back.` });
      }
    }
    this.broadcastOverview();
  }

  /** What the page needs about waking this runner; null when it has no wake entry. */
  private wakeView(runnerId: string) {
    const w = this.wakeEntry(runnerId);
    if (!w) return null;
    const relays = w.relays.map((id) => { const r = this.runners.get(id); return { id, online: !!r?.hello && r.ws.readyState === 1, wake1: !!(r?.hello?.features ?? []).includes('wake1') }; });
    return { waker: [...(this.deps.wakeDirect ? ['casa'] : []), ...w.relays].join(' / '), relays, direct: !!this.deps.wakeDirect, ready: this.wakePathReady(w), ...(this.wakes.get(runnerId) ?? { state: null, by: null, started: null, ended: null, error: null, sent: 0 }) };
  }

  /**
   * The runner a manager means by `name` (wake_pc): its runner id ("homepc")
   * or its machine name in any case and spacing ("Home PC"). Only machines
   * with a wake entry; anything else is a WakeUnavailableError naming them.
   */
  wakeTarget(name: string): string {
    const norm = (v: string | null | undefined) => String(v ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const want = norm(name);
    const known = this.entries.map((e) => e.id);
    const hit = known.find((id) => norm(id) === want || (want && norm(this.machineName(id)) === want));
    const wakeable = (this.deps.wake ?? []).map((w) => `${w.runner}${this.machineName(w.runner) ? ` (${this.machineName(w.runner)})` : ''}`);
    const list = wakeable.length ? `machines casa can wake: ${wakeable.join(', ')}` : 'casa has no machine it can wake (CASA_CLAUDE_WAKE is empty)';
    if (!hit) throw new UnknownMachineError(`casa knows no machine "${name}"; ${list}`);
    if (!this.wakeEntry(hit)) {
      if (this.online(hit)) return hit; // up already: nothing to wake, and that is a fine answer
      throw new WakeUnavailableError(`${hit} has no wake entry (it is not woken over the LAN); ${list}`);
    }
    return hit;
  }

  /**
   * Is the machine's OS up on the LAN? A relay runner (op probe,
   * runner/src/wake.mjs), else casa itself (src/wol.ts probeDirect), tries a
   * TCP handshake: asleep/off answers nothing, awake answers even with its
   * casa runner dead. null when nobody can ask (no entry, no relay with
   * probe1 and casa's own probe off); `error` when asking failed.
   */
  async probeHost(runnerId: string): Promise<{ up: boolean; open: number[]; refused: number[]; at: number; by?: string } | { error: string } | null> {
    const w = this.wakeEntry(runnerId);
    if (!w || !w.ip) return null;
    const errors: string[] = [];
    // A relay on the LAN first, then casa itself (TCP passes casa's Docker NAT fine).
    for (const id of w.relays) {
      const r = this.runners.get(id);
      if (!r?.hello || r.ws.readyState !== 1 || !(r.hello.features ?? []).includes('probe1')) continue;
      try {
        const res = await this.request<any>(id, 'probe', { ip: w.ip }, 15_000);
        if (typeof res?.up !== 'boolean') { errors.push(`${id} answered probe with no result`); continue; }
        return { up: res.up, open: Array.isArray(res.open) ? res.open : [], refused: Array.isArray(res.refused) ? res.refused : [], at: Date.now(), by: id };
      } catch (e) { errors.push(`${id} could not probe ${w.ip}: ${String((e as Error).message).slice(0, 200)}`); }
    }
    if (this.deps.probeDirect) {
      try { return { ...(await this.deps.probeDirect(w.ip)), at: Date.now(), by: 'casa' }; } catch (e) { errors.push(`casa could not probe ${w.ip}: ${String((e as Error).message).slice(0, 200)}`); }
    }
    return errors.length ? { error: errors.join('; ') } : null;
  }

  /** wake_pc's view of one machine: its runner connected?, the wake underway, and whether its OS answers on the LAN. */
  async wakeStatus(runnerId: string) {
    const online = this.online(runnerId);
    return {
      runner: runnerId, machine: this.machineName(runnerId) ?? runnerId, online,
      last_seen: this.lastHello.get(runnerId)?.seen ?? null,
      wake: this.wakeView(runnerId),
      host: online ? null : await this.probeHost(runnerId),
    };
  }

  private lastUpdateWord(u: RunnerUpdate): number { return u.steps.at(-1)?.at ?? u.started; }

  onUpdateFrame(runnerId: string, f: any): void {
    const u = this.updates.get(runnerId);
    // An update a drain started (op drain, update): it is the drain's, which is over now.
    const drain = this.runners.get(runnerId)?.hello?.drain;
    const pausing = this.runners.get(runnerId)?.hello?.pause;
    // An update a pause started is the pause's too, which is over now.
    const byDrain = drain?.on ? drain : pausing?.on ? pausing : null;
    if (drain?.on) this.setDrainState(runnerId, null);
    if (pausing?.on) this.setPauseState(runnerId, null);
    // A frame for an update casa did not start (or forgot in a restart) is still shown.
    const live = u && (u.state === 'running' || u.state === 'restarting');
    const cur: RunnerUpdate = u && (!f.id || !u.id || u.id === f.id) && (live || !byDrain) ? u : {
      id: typeof f.id === 'string' ? f.id : null, state: 'running', from: typeof f.from === 'string' ? f.from : null, to: null, commits: null,
      steps: [], error: null, rolled_back: null, by: byDrain?.by ?? 'unknown', force: !!byDrain, started: Date.now(), ended: null,
    };
    const sha = (x: unknown) => (typeof x === 'string' && /^[0-9a-f]{7,40}$/.test(x) ? x : null);
    const step = { at: Date.now(), step: String(f.step ?? '').slice(0, 20), text: String(f.text ?? '').slice(0, 500) };
    // A drain can last hours with a heartbeat every few minutes: one line, kept current, not forty.
    if (step.step === 'drain' && cur.steps.at(-1)?.step === 'drain') cur.steps[cur.steps.length - 1] = step;
    else cur.steps.push(step);
    cur.draining = step.step === 'drain' && Array.isArray(f.waiting)
      ? { sessions: this.drainList(f.waiting), overdue: f.overdue === true, since: Number.isFinite(f.since) ? Number(f.since) : cur.draining?.since ?? null }
      : null;
    if (cur.steps.length > 40) cur.steps.splice(1, cur.steps.length - 40);
    if (f.state === 'done') {
      cur.to = sha(f.to) ?? cur.from;
      cur.commits = Number.isFinite(f.commits) ? Number(f.commits) : null;
      cur.state = cur.to && cur.from && cur.to !== cur.from ? 'restarting' : 'done';
      if (cur.state === 'done') { cur.ended = Date.now(); this.auditUpdate(runnerId, cur); }
    } else if (f.state === 'failed') {
      cur.state = 'failed';
      cur.error = String(f.error ?? f.text ?? 'failed').slice(0, 1500);
      cur.rolled_back = typeof f.rolled_back === 'boolean' ? f.rolled_back : null;
      cur.to = sha(f.to) ?? cur.from;
      cur.ended = Date.now();
      this.auditUpdate(runnerId, cur);
    }
    this.updates.set(runnerId, cur);
    this.broadcastOverview();
    // Up to date or failed: the same process carries on and stops refusing sends.
    if (cur.state === 'done' || cur.state === 'failed') this.kickQueue(runnerId);
  }

  /** The runner's waiting list, titled from casa's own rows (the runner knows few titles). */
  private drainList(list: any[]): { sid: string; title: string | null; status: string; role: string }[] {
    return list.slice(0, 50).map((l: any) => {
      const sid = String(l?.sid ?? '');
      const row = this.store.get(sid);
      return { sid, title: row?.title ?? (typeof l?.title === 'string' ? l.title : null), status: String(l?.status ?? ''), role: String(l?.role ?? 'session') };
    });
  }

  /** A runner coming back after "restarting" proves (or disproves) the update by the commit its hello names. */
  private updateOnHello(runnerId: string, code: RunnerCode | null, updating: string | null): void {
    const u = this.updates.get(runnerId);
    if (!u || (u.state !== 'restarting' && u.state !== 'running')) return;
    // Only the link dropped (Cloudflare cuts idle ones): the same process, still at it.
    if (updating && (updating === u.id || !u.id)) return;
    const now = code?.commit ?? null;
    if (u.state === 'restarting' && now && u.to && now === u.to) {
      u.state = 'done';
      u.steps.push({ at: Date.now(), step: 'back', text: `Back online on ${now.slice(0, 7)}` });
    } else {
      // Restarted mid-update, or came back on something other than what it reported.
      const at = now ? now.slice(0, 7) : 'an unknown commit';
      u.error = u.state === 'restarting' && u.to ? `the runner came back on ${at}, not ${u.to.slice(0, 7)}` : `the runner restarted during the update; it is on ${at}`;
      u.state = 'failed';
      u.steps.push({ at: Date.now(), step: 'failed', text: u.error });
    }
    u.ended = Date.now();
    this.auditUpdate(runnerId, u);
  }

  private auditUpdate(runnerId: string, u: RunnerUpdate): void {
    const ok = u.state === 'done';
    const what = ok ? `${u.from?.slice(0, 7) ?? '?'} -> ${u.to?.slice(0, 7) ?? '?'}` : `still on ${u.from?.slice(0, 7) ?? '?'}: ${u.error ?? 'failed'}`;
    this.deps.log(`claude: runner ${runnerId} update ${ok ? 'done' : 'FAILED'}: ${what}`);
    this.deps.audit?.log({ user: u.by, role: 'admin', source: 'system', method: 'claude.runner_update', target: runnerId, params: { from: u.from, to: u.to, force: u.force }, decision: ok ? 'allow' : 'deny', reason: what.slice(0, 300) });
  }

  /** The update as the page sees it: an update with no word for UPDATE_SILENT_MS reads as failed. */
  private updateView(runnerId: string): RunnerUpdate | null {
    const u = this.updates.get(runnerId);
    if (!u) return null;
    if ((u.state === 'running' || u.state === 'restarting') && Date.now() - this.lastUpdateWord(u) > UPDATE_SILENT_MS) {
      return { ...u, state: 'failed', error: `no word from the runner for ${Math.round(UPDATE_SILENT_MS / 60_000)} minutes` };
    }
    return u;
  }

  /** The permission mode a new session on this runner gets unless Devon picks another. */
  defaultModeFor(runnerId: string): Mode {
    const ok = (m: unknown): m is Mode => typeof m === 'string' && (MODES as readonly string[]).includes(m);
    const h = this.runners.get(runnerId)?.hello ?? this.lastHello.get(runnerId);
    return ok(h?.defaultMode) ? h!.defaultMode as Mode : ok(this.deps.defaultMode) ? this.deps.defaultMode : 'bypassPermissions';
  }

  /**
   * Sessions still on Ask only because Ask WAS the default move to today's
   * default: in casa's index (it applies at their next resume) and, if the
   * runner has the process, live. One Devon pinned is left alone, and so is
   * every team member below the top (workers have their own fixed modes).
   * Runs at each hello, so a changed default reaches every runner it covers.
   */
  async adoptDefaultMode(runnerId: string, live: NonNullable<RunnerHello['live']>): Promise<void> {
    const to = this.defaultModeFor(runnerId);
    if (to === 'default') return;
    const liveIds = new Set(live.map((l) => l.sid));
    const rows = this.store.db.prepare(`SELECT id FROM claude_sessions WHERE runner = ? AND mode = 'default'
      AND (mode_pinned = 0 OR role = 'manager') AND parent_id IS NULL AND status != 'fault'`).all(runnerId) as { id: string }[];
    for (const { id } of rows) {
      if (liveIds.has(id)) {
        try { await this.request(runnerId, 'mode', { sid: id, mode: to }); } catch (e) {
          this.ingest(this.store.get(id)!, null, Date.now(), { k: 'note', level: 'error', text: `Could not switch to the new default permission mode: ${(e as Error).message}` });
          continue;
        }
      } else this.ingest(this.store.get(id)!, null, Date.now(), { k: 'mode', mode: to });
      this.ingest(this.store.get(id)!, null, Date.now(), { k: 'note', text: `Permissions: ${to === 'bypassPermissions' ? 'Bypass' : to}, the new default. Pick Ask in the header to be asked again.` });
    }
    if (rows.length) this.broadcastOverview();
  }

  /**
   * After a runner (re)connects: anything casa believed was live that the
   * runner no longer has is marked, never silently kept. A session that was
   * mid-turn or waiting on Devon when the runner went away is `lost` — the
   * badge says so — and its pending approvals are closed out as expired.
   */
  reconcile(runnerId: string, live: NonNullable<RunnerHello['live']>): void {
    this.backfillLostWorkers();
    const liveIds = new Map(live.map((l) => [l.sid, l]));
    for (const row of this.store.list(1000).filter((r) => r.runner === runnerId && LIVE.includes(r.status))) {
      const l = liveIds.get(row.id);
      const now = Date.now();
      // Its first message is still held: it has not started there yet.
      if (!l && this.store.heldStart(row.id)) continue;
      if (!l) {
        // An idle WORKER mid-task (paused, waiting on its jobs) did not finish: it is lost too.
        const st: Status = row.status === 'idle' && !(row.parent_id && TEAM_UNFINISHED.includes(String(row.team_state))) ? 'done' : 'lost';
        for (const rid of this.store.pendingRids(row.id)) this.ingest(row, null, now, { k: 'answered', rid, behavior: 'deny', by: 'lost' });
        this.ingest(this.store.get(row.id)!, null, now, { k: 'status', status: st, detail: st === 'lost' ? 'the runner restarted while this was running' : null });
        continue;
      }
      const stillAsked = new Set((l.asks ?? []).map((a) => String(a.rid)));
      for (const rid of this.store.pendingRids(row.id)) {
        if (!stillAsked.has(rid)) this.ingest(row, null, now, { k: 'answered', rid, behavior: 'deny', by: 'lost' });
      }
    }
  }

  request<T = any>(runnerId: string, op: string, args: Record<string, unknown>, timeoutMs = 30_000): Promise<T> {
    const conn = this.runners.get(runnerId);
    if (!conn?.hello || conn.ws.readyState !== 1) return Promise.reject(new Error(`runner ${runnerId} is offline`));
    const rid = randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { conn.calls.delete(rid); reject(new Error(`runner ${runnerId} did not answer ${op}`)); }, timeoutMs);
      conn.calls.set(rid, { resolve: resolve as (v: unknown) => void, reject, timer });
      conn.ws.send(JSON.stringify({ type: 'req', rid, op, args }));
    });
  }

  // ------------------------------------------------------------ events ---
  /** Store an event, update the index from it, fan it out, push if it matters. */
  ingest(row: SessionRow, eid: string | null, ts: number, e: Record<string, unknown>): number {
    const seq = this.store.append(row.id, eid, ts, e);
    const patch: Partial<SessionRow> = { last_activity: ts };
    // seen_at and attention_at are casa's clock, never the runner's `ts`: a
    // runner whose clock runs ahead would otherwise leave "seen" behind it.
    const now = Date.now();
    // Devon is looking at this session: what it does now is already seen.
    if (this.watching(row.id)) patch.seen_at = now;
    // Something that needs Devon (the Needs-you fault and team cards): set below.
    let attention = false;
    const k = e.k;
    let notify: 'waiting' | 'done' | 'error' | 'fault' | null = null;
    let accountNote: Record<string, unknown> | null = null;
    let phone: { title: string; body: string; kind: ClaudePushKind } | null = null;
    const topManager = row.role === 'manager' && !row.parent_id;
    if (k === 'status') {
      patch.status = String(e.status) as Status;
      patch.detail = (e.detail as string) ?? null;
      if ((e.status === 'error' && !row.resume_state) || e.status === 'lost') notify = 'error';   // a pending resume: `autoresume` spoke
      if (e.status === 'error' && row.status !== 'error') attention = true;
      // A worker whose session is gone is not "working": its team state follows (finished states are left alone).
      if (row.parent_id) {
        if ((e.status === 'error' || e.status === 'lost') && TEAM_UNFINISHED.includes(String(row.team_state))) { patch.team_state = 'lost'; patch.team_wait = 0; }
        // It came back (resumed): working again until its own team report says otherwise.
        else if (row.team_state === 'lost' && ['starting', 'running', 'waiting'].includes(String(e.status))) patch.team_state = 'working';
      }
    } else if (k === 'fault') {
      patch.status = 'fault';
      patch.fault = `${e.code}: ${e.detail}`;
      notify = 'fault';
      attention = true;
      this.deps.audit?.log({ user: row.owner, role: 'admin', source: 'system', method: 'claude.fault', target: row.id, decision: 'deny', reason: String(patch.fault).slice(0, 300) });
    } else if (k === 'init') {
      patch.model = (e.model as string) ?? row.model;
      patch.mode = (e.mode as Mode) ?? row.mode;
      patch.api_key_source = (e.apiKeySource as string) ?? null;
    } else if (k === 'account') {
      patch.api_key_source = (e.apiKeySource as string) ?? null;
      // The account the session ACTUALLY runs on, stated by the runner at
      // every launch and resume (feature retire1; older runners omit it),
      // with `reason` when it picked among several by availability. A new
      // session's row has no account until now (initialAccount); a session
      // moved off an account at its limit lands on another. Its readings
      // and turns follow the row, so the row follows the runner.
      if (typeof e.name === 'string' && e.name) {
        const name = e.name.slice(0, 40);
        const allowed = this.entries.find((x) => x.id === row.runner)?.accounts ?? [];
        if (!allowed.includes(name)) {
          this.accountUnknown.add(row.id);
          accountNote = { k: 'note', level: 'error', text: `The runner says this session runs on account ${name}, which casa does not allow for ${row.runner}. Its usage is not being recorded under any account.` };
        } else {
          this.accountUnknown.delete(row.id);
          if (name !== row.account) {
            patch.account = name;
            if (row.account) accountNote = { k: 'note', level: 'warn', text: `Now running on ${name} (this session was on ${row.account}); its usage is counted under ${name} from here on.` };
          }
          if (typeof e.reason === 'string' && e.reason) patch.account_reason = e.reason.slice(0, 300);
        }
      }
    } else if (k === 'mode') {
      patch.mode = e.mode as Mode;
    } else if (k === 'model') {
      patch.model = patch.model_choice = (e.model as string) ?? null;
    } else if (k === 'limit') {
      // Filed under the account the session runs on NOW (the row follows the runner's `account` event).
      if (!this.accountUnknown.has(row.id) && row.account) {
        this.store.addRateLimit({ runner: row.runner, account: row.account, session_id: row.id, ts, info: (e.info ?? {}) as Record<string, any>, windows: (e.windows ?? null) as Record<string, any> | null });
        if (e.windows) this.usage.set(row.account, { windows: e.windows as Usage['windows'], at: ts });
      }
    } else if (k === 'autoresume') {
      // The runner's auto-resume state for this session (runner/src/autoresume.mjs).
      const st = String(e.state ?? '');
      const pending = st === 'scheduled' || st === 'unknown' || st === 'capped';
      patch.resume_state = pending ? st as SessionRow['resume_state'] : null;
      patch.resume_at = st === 'scheduled' && Number.isFinite(e.due) ? Number(e.due) : null;
      if (st === 'unknown' || st === 'capped') notify = 'error';
      patch.resume_note = pending && typeof e.why === 'string' ? e.why.slice(0, 300) : null;
    } else if (k === 'turn') {
      const u = (e.usage ?? {}) as Record<string, number>;
      if (!this.accountUnknown.has(row.id) && row.account) this.store.addTurn(row, ts, e as Record<string, any>);
      patch.tokens_in = row.tokens_in + (u.input ?? 0) + (u.cache_read ?? 0) + (u.cache_write ?? 0);
      patch.tokens_out = row.tokens_out + (u.output ?? 0);
      if (!this.store.pendingRids(row.id).length) notify = e.subtype === 'success' ? 'done' : 'error';
      // Ended on a usage limit: it carries on by itself (another account, or the reset); `autoresume` says when it will not.
      if (e.limited) notify = null;
      const o = this.owed.get(row.id);
      if (o) o.armed = true; // a turn ended: whatever comes next was written after reading him
      // The Hand off procedure's own turns, and the writer's, are not "Claude finished".
      if (row.kind === 'handoff_writer' || this.handoff.busy(row.id)) notify = null;
      // A turn finished: news, unless it was the Hand off's own or answered another manager (xpQuiet).
      else if (!(topManager && this.xpQuiet.has(row.id))) attention = true;
    } else if (k === 'ask') {
      if (row.parent_id) {
        // A worker never has a phone approval: its questions go to its manager
        // (the runner routes them). If one arrives anyway it is NOT made
        // answerable here and pushes nothing; the log line makes it visible.
        this.deps.log(`claude: ignored a phone approval from worker session ${row.id}`);
      } else {
        this.store.addPending(row.id, String(e.rid), e, ts);
        notify = 'waiting';
      }
    } else if (k === 'team') {
      patch.team_state = String(e.state ?? '').slice(0, 20) || null;
      // Why it is lost (and whether it was resumed): the "Lost: needs resume" group shows it.
      if (e.state === 'lost' && typeof e.detail === 'string') patch.detail = e.detail.slice(0, 500);
      if (e.report) patch.report = JSON.stringify(e.report).slice(0, 20_000);
      if (!(TEAM_ACTIVE as readonly string[]).includes(String(e.state))) patch.team_wait = 0;
      if (typeof e.next === 'string') patch.rotated_to = e.next;
    } else if (k === 'wask') {
      patch.team_wait = row.team_wait + 1;
    } else if (k === 'wanswer') {
      patch.team_wait = Math.max(0, row.team_wait - 1);
    } else if (k === 'answered') {
      this.store.dropPending(row.id, String(e.rid));
    } else if (k === 'user' && topManager) {
      // A new message: the next reply may push again.
      this.replyPushed.delete(row.id);
      if (e.xp) this.xpQuiet.add(row.id); else this.xpQuiet.delete(row.id);
    }
    // An agent's job working again (a follow-up, or a worker's report waking
    // its manager) comes back out of the Archive until sweepAgentJobs files it again.
    if (k === 'user' && row.spawned_by && row.archived && !row.parent_id) patch.archived = 0; else if (k === 'result' && !e.parent) {
      // The model has read Devon's message by now (it is attached at a tool
      // result, or it starts the next turn): text from here on answers him.
      const o = this.owed.get(row.id);
      if (o) o.armed = true;
    } else if (k === 'text' && topManager && !e.parent && String(e.text ?? '').trim()) {
      // The manager's FIRST words after Devon wrote: on his phone, unless he
      // is looking at this chat. One reply, one push (the rest of the turn,
      // and its "finished" push, stay quiet).
      const o = this.owed.get(row.id);
      if (o?.armed) {
        this.owed.delete(row.id);
        if (!this.watching(row.id)) {
          phone = { title: row.title, body: pushClip(e.text, PUSH_BODY_MAX), kind: 'reply' };
          this.replyPushed.add(row.id);
        }
      }
    } else if (k === 'notify' && topManager) {
      // notify_devon: a push, and a Needs-you card until he opens this chat.
      patch.notify_text = String(e.text ?? '').slice(0, 1000);
      patch.notify_at = ts;
      patch.notify_urgent = e.urgent === true ? 1 : 0;
      if (!this.watching(row.id)) phone = { title: e.urgent === true ? `Urgent: ${row.title}` : `${row.title} needs you`, body: pushClip(e.text, PUSH_BODY_MAX), kind: 'notify' };
    }
    if (notify === 'done' && topManager && this.replyPushed.has(row.id)) { notify = null; this.replyPushed.delete(row.id); }
    if (notify === 'done' && topManager && this.xpQuiet.has(row.id)) notify = null; // another manager's question, not Devon's
    if (attention && !row.parent_id) patch.attention_at = now;
    this.store.update(row.id, patch);
    // A worker's change that finishes its whole team is news on the top manager (its team card).
    if (row.parent_id && row.root_id && patch.team_state !== undefined) this.teamFinishedNews(row, patch.team_state, now);
    const fresh = this.store.get(row.id)!;
    this.handoff?.onEvent(fresh, e);
    this.fanOut(fresh, seq, ts, e);
    if (notify) void this.notify(fresh, notify, e);
    if (phone) void this.pushAll(fresh, phone.title, phone.body, phone.kind);
    if ((k === 'notify' && topManager) || k === 'autoresume') this.broadcastOverview(); // the Needs-you card; "Resumes at" on the rows
    if (accountNote) { this.ingest(fresh, null, ts, accountNote); this.broadcastOverview(); }
    return seq;
  }

  /**
   * Worker `w` just moved from `w.team_state` to `next`. When that takes it
   * out of the active states and leaves nobody in the team active, the team
   * has newly finished: the top manager's attention_at moves (and its
   * seen_at with it if Devon is looking at that manager). A worker that was
   * already finished, re-marked, or relabelled by backfillLostWorkers is not news.
   */
  private teamFinishedNews(w: SessionRow, next: string | null | undefined, now: number): void {
    const active = (st: unknown) => (TEAM_ACTIVE as readonly string[]).includes(String(st));
    if (!active(w.team_state) || active(next)) return;
    const root = w.root_id!;
    if (this.store.team(root).some((m) => active(m.team_state))) return;
    this.store.update(root, { attention_at: now, ...(this.watching(root) ? { seen_at: now } : {}) });
  }

  /** File ids in an event, as signed same-origin URLs the page can use in <img>/<iframe>. */
  decorate(e: Record<string, unknown>): Record<string, unknown> {
    const url = (fid: unknown) => {
      if (typeof fid !== 'string' || !this.deps.signingSecret) return null;
      const f = this.store.file(fid);
      if (!f) return null;
      if (f.removed_at != null) return { fid, name: f.name, mime: f.mime, size: f.size, removed: FILE_GONE(f.removed_days) };
      return { fid, name: f.name, mime: f.mime, size: f.size, url: signedPath(this.deps.signingSecret, `/api/v1/s/cfile/${fid}`, this.deps.urlTtlSec ?? 1800) };
    };
    if (e.k === 'show') return { ...e, file: url(e.fid) };
    if ((e.k === 'result' || e.k === 'user') && Array.isArray(e.files ?? e.images)) {
      const key = e.k === 'user' ? 'images' : 'files';
      return { ...e, [`${key}_meta`]: (e[key] as unknown[] ?? []).map(url) };
    }
    return e;
  }

  // ------------------------------------------------------------ phones ---
  attachPhone(ws: WS, principal: Principal): void {
    const p: Phone = { ws, principal, focus: null, visible: true };
    this.phones.add(p);
    ws.on('message', (buf) => {
      try {
        const f = JSON.parse(String(buf));
        // The page's own liveness probe (claude-live.js): a browser cannot see
        // protocol pings, so a socket left half-open by a sleeping phone or a
        // network switch looks open to it until it asks and hears nothing.
        if (f.type === 'ping') { if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'pong', id: f.id ?? null, ts: Date.now() })); return; }
        if (f.type === 'focus') {
          p.focus = typeof f.sid === 'string' ? f.sid : null; p.visible = f.visible !== false;
          if (p.focus && p.visible && this.store.markSeen(p.focus)) this.broadcastOverview();
        }
      } catch { /* ignore */ }
    });
    const gone = () => this.phones.delete(p);
    ws.on('close', gone);
    ws.on('error', gone);
    ws.send(phoneOverviewFrame(this.overview()));
  }

  private fanOut(row: SessionRow, seq: number, ts: number, e: Record<string, unknown>): void {
    const ev = JSON.stringify({ type: 'ev', sid: row.id, seq, ts, e: this.decorate(e) });
    const rowFrame = JSON.stringify({ type: 'session', session: row });
    for (const p of this.phones) {
      if (p.ws.readyState !== 1) continue;
      p.ws.send(rowFrame);
      if (p.focus === row.id) p.ws.send(ev);
    }
  }

  broadcastOverview(): void {
    if (!this.phones.size) return;
    const f = phoneOverviewFrame(this.overview());
    for (const p of this.phones) if (p.ws.readyState === 1) p.ws.send(f);
  }

  /** Machine locks for the overview (src/machine-lock.ts, set by server.ts). */
  locksView: (() => unknown) | null = null;

  runnerList() {
    return this.entries.map((en) => {
      const c = this.runners.get(en.id);
      const h = c?.hello ?? this.lastHello.get(en.id) ?? null;
      return {
        id: en.id, online: !!c?.hello,
        machine: h?.machine ?? null, platform: h?.platform ?? null, version: h?.version ?? null, sdk: h?.sdk ?? null,
        since: c?.since ?? null, last_seen: (this.lastHello.get(en.id)?.seen) ?? null,
        projects: h?.projects ?? [], models: h?.models ?? [], commands: h?.commands ?? [],
        fault: h?.fault ?? null, features: h?.features ?? [], default_mode: this.defaultModeFor(en.id),
        // The runner's checkout against casa's build (src/build-info.ts), and its latest self-update.
        code: h?.code ?? null, code_status: codeStatus(h?.code ?? null, this.build), update: this.updateView(en.id), wake: this.wakeView(en.id),
        // drain1: only while online (an offline runner's drain ended with its process). limits1: each project's team limits.
        drain: c?.hello ? checkDrain(h?.drain) : null, pause: c?.hello ? checkPause(h?.pause) : null, project_limits: checkLimitsList(h?.project_limits) ?? null,
        // disk1: free space (only while online: an offline runner's would be stale) and worktree sizes (last known).
        disk: c?.hello ? checkDisk(h?.disk) : null, worktrees: checkWorktrees(h?.worktrees),
        // CPU and heavy slots: only while online (an offline runner's would be stale).
        load: c?.hello ? checkLoad(h?.load) : null,
        // 'memory pressure' (runner/src/memcap.mjs): live, or the last word of a runner gone quiet under it.
        degraded: degradedOf(checkLoad(h?.load), c?.hello ? Date.now() : (this.lastHello.get(en.id)?.seen ?? null)),
        // Every account sessions may use here (no default; picked by
        // availability), and Devon's Auto / <account> pin. A runner that
        // predates accounts1 shows its configured accounts with what casa
        // itself knows. `token_state` 'missing' = no token on this PC.
        worker_account: h?.accounts?.mode ?? 'auto',
        // The router's demand level and pace words, only while it is online (an offline runner's would be stale).
        routing: c?.hello ? (h?.accounts?.routing ?? null) : null,
        accounts: en.accounts.map((name) => {
          const s = h?.accounts?.accounts.find((x) => x.name === name);
          return { name, token: s?.token ?? null, token_state: tokenStateOf(s), checked: s?.checked ?? null, fault: s?.fault ?? null, limit: s?.limit ?? null, usage: this.usage.get(name) ?? s?.usage ?? null };
        }),
      };
    });
  }

  overview() {
    // Each account's 5-hour and 7-day windows, the same arithmetic the Usage
    // view uses, so the list header refreshes them with everything else.
    const now = Date.now();
    const settings = this.useStore.settings();
    const runners = this.runnerList();
    // One entry per SUBSCRIPTION: the freshest reading across every runner
    // that uses it (src/account-view.ts). The header's chips are these.
    const accounts = accountsView(runners, (name) => this.store.rateLimitSnaps(name, now - 8 * 86_400_000), now, settings);
    const limitsOf = (name: string) => accounts.find((a) => a.name === name)?.limits ?? null;
    return withHiddenProjects(this.store.db, {
      runners: runners.map((r) => ({
        ...r,
        accounts: r.accounts.map((a) => ({ ...a, limits: limitsOf(a.name) })),
      })),
      accounts,
      pace: paceSummary(accounts, this.capacity(now), now, this.allowances(accounts, now), runners.map((r) => r.routing).find((x) => x?.next) ?? null),
      needs: needsView(this.store.db, now),
      account_stale_ms: ACCOUNT_STALE_MS,
      ...(() => { const l = this.store.listTrunc(); return { sessions: l.rows, sessions_truncated: l.truncated }; })(),
      projects: this.store.allProjectSettings(),
      // "Suite Files" -> "Suite": a project's lead (src/claude-groups.ts); its manager folds into the lead's row.
      project_leads: projectLeads(this.store.db),
      rejected: this.rejected.slice(0, 5),
      wake_problems: this.deps.wakeProblems ?? [],
      machine_locks: this.locksView?.() ?? null,
      push: { configured: this.deps.push?.configured() ?? false, ...this.pushStats },
      files: this.deps.signingSecret !== '',
      // origin/main's head as of casa's own deploy (src/build-info.ts).
      head: this.build.commit ? { commit: this.build.commit, short: this.build.commit.slice(0, 7), date: this.build.history[0]?.t || null } : null,
      generated: Date.now(),
    });
  }

  /** Is this top manager's project folded under a live lead project (stored or name-prefix lead)? */
  private foldedUnderLead(row: SessionRow): boolean {
    const live = new Set((this.store.db.prepare("SELECT DISTINCT project FROM claude_sessions WHERE runner = ? AND role = 'manager' AND parent_id IS NULL AND archived = 0 AND moved_to IS NULL").all(row.runner) as { project: string }[]).map((r) => r.project));
    return topLeadOf(this.store.db, row.runner, row.project, live) !== null;
  }

  // -------------------------------------------------------------- push ---
  async notify(row: SessionRow, why: 'waiting' | 'done' | 'error' | 'fault', e: Record<string, unknown>): Promise<void> {
    const push = this.deps.push;
    if (!push?.configured()) return;
    // Workers never reach Devon: no pushes, whatever happens to them.
    if (row.parent_id) return;
    // A handoff writer is bookkeeping: its card shows everything, except a billing fault.
    if (row.kind === 'handoff_writer' && why !== 'fault') return;
    // A manager's turn often ends while its workers still run: that is not
    // "finished". It pushes when it needs Devon, or when the batch is done.
    let batch = false;
    if (row.role === 'manager' && why === 'done') {
      if (this.store.team(row.id).some((w) => (TEAM_ACTIVE as readonly string[]).includes(String(w.team_state)))) return;
      batch = this.store.team(row.id).length > 0;
      // A sub-manager's finished team is part of its lead's card, not a push of its own.
      if (batch && this.foldedUnderLead(row)) return;
    }
    // Devon is looking at this session right now: the page already shows it.
    if (this.watching(row.id)) return;
    const title = why === 'waiting' ? 'Claude is waiting for you' : why === 'done' ? (batch ? 'Your team finished' : 'Claude finished')
      : 'Claude session stopped';
    let body = row.title;
    if (why === 'waiting') {
      const input = (e.input ?? {}) as Record<string, unknown>;
      const what = e.tool === 'AskUserQuestion' ? 'has a question'
        : e.tool === 'ExitPlanMode' ? 'has a plan for you'
        : `wants to use ${e.tool}${typeof input.command === 'string' ? `: ${String(input.command).slice(0, 80)}` : typeof input.file_path === 'string' ? ` on ${String(input.file_path).split(/[\\/]/).pop()}` : ''}`;
      body = `${row.title} — ${what}`;
    } else if (why === 'fault') {
      const p = faultPush(row.title, row.fault);
      await this.pushAll(row, p.title, p.body, why);
      return;
    } else if (why === 'error') {
      body = `${row.title} — ${String(row.fault ?? (e.k === 'autoresume' ? e.why : null) ?? row.detail ?? 'see the session').slice(0, 120)}`;
    }
    await this.pushAll(row, title, body, why === 'waiting' ? 'ask' : why === 'done' ? 'done' : why);
  }

  /**
   * Devon wrote to top manager `sid`: its first text after he could have read
   * it is pushed to his phone (ingest). A second message while the first is
   * unanswered keeps the older debt.
   */
  owedFrom(sid: string, busy: boolean): void {
    const had = this.owed.get(sid);
    this.owed.set(sid, { at: had?.at ?? Date.now(), armed: had ? had.armed && !busy : !busy });
    this.replyPushed.delete(sid);
  }

  /** Devon has this session open on a visible page right now. */
  watching(sid: string): boolean {
    for (const p of this.phones) if (p.focus === sid && p.visible && p.ws.readyState === 1) return true;
    return false;
  }

  /** Every account's weekly allowance (src/allowance.ts), measured from the database every ALLOWANCE_EVERY_MS. */
  allowances(accounts: AccountView[], now = Date.now()): Allowances {
    const list = accounts.map((a) => ({ name: a.name, windowless: a.limits.five_hour.absent === true }));
    const key = JSON.stringify(list);
    const had = this.allowanceAt;
    if (had && had.key === key && now >= had.at && now - had.at < ALLOWANCE_EVERY_MS) return had.al;
    const since = now - MEASURE_MS;
    const al = measureAllowances(list, (n) => this.store.rateLimitSnaps(n, since), (n) => this.useStore.spentByMinute(n, since),
      this.useStore.weights(), allowanceOverride(process.env.CASA_CLAUDE_ALLOWANCE, this.deps.log));
    this.allowanceAt = { at: now, key, al };
    return al;
  }

  /** All accounts' room together (src/claude-forecast.ts): the pace card's warning and the one usage push. */
  capacity(now = Date.now()): Forecast {
    if (this.capacityAt && now - this.capacityAt.at < 60_000 && now >= this.capacityAt.at) return this.capacityAt.f;
    const runners = this.runnerList();
    const accounts = accountsView(runners, (name) => this.store.rateLimitSnaps(name, now - 8 * 86_400_000), now, this.useStore.settings());
    const f = capacityForecast(accounts, (name) => this.store.rateLimitSnaps(name, now - RATE_MS), this.allowances(accounts, now).weights, now);
    this.capacityAt = { at: now, f };
    return f;
  }

  /**
   * The one usage push, on the queue tick: only while `capacity()` has warned for HOLD_MS without a break
   * (a runner restarting is not a shortage), at most one per PUSH_GAP_MS over ALL runners. The time is
   * remembered (claude_notes) before sending, so a restart never re-fires; a failed send stays visible in
   * the log and `pushStats`.
   */
  async capacityPush(now = Date.now()): Promise<void> {
    const f = this.capacity(now);
    if (!f.warn) { this.shortSince = null; return; }
    this.shortSince ??= now;
    if (now - this.shortSince < HOLD_MS || now - Number(this.store.note('forecast_alert') ?? 0) < PUSH_GAP_MS) return;
    this.store.setNote('forecast_alert', String(now));
    const push = this.deps.push;
    if (!push?.configured()) { this.deps.log('claude: usage warning not pushed: APNs is not configured'); return; }
    const to = process.env.CASA_CLAUDE_FORECAST_PUSH_TO?.trim() || 'devon';
    try {
      const r = await push.sendToUser(to, { aps: { alert: { title: 'Claude usage: all accounts', body: f.text! }, sound: 'default', 'thread-id': 'claude-forecast' }, casa_url: 'casa://claude' });
      this.pushStats.sent += r.sent; this.pushStats.failed += r.failed; this.pushStats.pruned += r.pruned;
      if (r.failed) { this.pushStats.last_error = r.errors[0] ?? 'usage push failed'; this.deps.log(`claude: usage push failed: ${this.pushStats.last_error}`); }
    } catch (err) {
      this.pushStats.failed += 1; this.pushStats.last_error = (err as Error).message.slice(0, 160);
      this.deps.log(`claude: usage push failed: ${this.pushStats.last_error}`);
    }
  }

  /**
   * A NEW disk alert id from a runner (runner/src/hygiene.mjs DiskGuard: once
   * per trip, re-armed when space recovers) is one push to Devon's phone,
   * remembered in claude_notes before sending (a restart or repeated frame
   * never re-fires). Early warning and the gate are separate trips.
   */
  async diskPush(runner: string, d: RunnerDisk | null | undefined): Promise<void> {
    const a = d?.alert;
    if (!a?.id) return;
    const key = `disk_alert:${runner}`;
    if (this.store.note(key) === a.id) return;
    this.store.setNote(key, a.id);
    const push = this.deps.push;
    if (!push?.configured()) { this.deps.log(`claude: disk alert ${a.id} from ${runner} not pushed: APNs is not configured`); return; }
    const to = process.env.CASA_CLAUDE_FORECAST_PUSH_TO?.trim() || 'devon';
    const title = a.level === 'gate' ? `${runner}: disk low, new workers paused` : `${runner}: disk filling up`;
    try {
      const r = await push.sendToUser(to, { aps: { alert: { title, body: a.text.slice(0, 300) }, sound: 'default', 'thread-id': 'claude-disk' }, casa_url: 'casa://claude' });
      this.pushStats.sent += r.sent; this.pushStats.failed += r.failed; this.pushStats.pruned += r.pruned;
      if (r.failed) { this.pushStats.last_error = r.errors[0] ?? 'disk push failed'; this.deps.log(`claude: disk push for ${runner} failed: ${this.pushStats.last_error}`); }
    } catch (err) {
      this.pushStats.failed += 1; this.pushStats.last_error = (err as Error).message.slice(0, 160);
      this.deps.log(`claude: disk push for ${runner} failed: ${this.pushStats.last_error}`);
    }
  }

  /** "is offline", or "is degraded: memory pressure (not answering)" when its last load said so. */
  offlineWords(runnerId: string): string {
    const last = this.lastHello.get(runnerId);
    return degradedOf(checkLoad(last?.load), last?.seen ?? null) ? 'is degraded: memory pressure (not answering)' : 'is offline';
  }

  /**
   * A NEW memory-cap kill alert id from a runner (runner/src/memcap.mjs: one
   * per session and command) is one push to Devon's phone, remembered in
   * claude_notes before sending (a restart or a repeated frame never re-fires).
   */
  async memPush(runner: string, m: RunnerMemory | null | undefined): Promise<void> {
    const a = m?.alert;
    if (!a?.id) return;
    const key = `mem_alert:${runner}`;
    if (this.store.note(key) === a.id) return;
    this.store.setNote(key, a.id);
    const push = this.deps.push;
    if (!push?.configured()) { this.deps.log(`claude: memory alert ${a.id} from ${runner} not pushed: APNs is not configured`); return; }
    const to = process.env.CASA_CLAUDE_FORECAST_PUSH_TO?.trim() || 'devon';
    try {
      const r = await push.sendToUser(to, { aps: { alert: { title: `${runner}: a job hit its memory cap`, body: a.text.slice(0, 300) }, sound: 'default', 'thread-id': 'claude-memory' }, casa_url: 'casa://claude' });
      this.pushStats.sent += r.sent; this.pushStats.failed += r.failed; this.pushStats.pruned += r.pruned;
      if (r.failed) { this.pushStats.last_error = r.errors[0] ?? 'memory push failed'; this.deps.log(`claude: memory push for ${runner} failed: ${this.pushStats.last_error}`); }
    } catch (err) {
      this.pushStats.failed += 1; this.pushStats.last_error = (err as Error).message.slice(0, 160);
      this.deps.log(`claude: memory push for ${runner} failed: ${this.pushStats.last_error}`);
    }
  }

  /** One push to each of the owner's devices; a dead token is pruned, any other failure stays visible. */
  async pushAll(row: SessionRow, title: string, body: string, kind: ClaudePushKind): Promise<void> {
    const push = this.deps.push;
    if (!push?.configured()) return;
    // The one policy (claude-push-policy.ts): only what needs Devon, unless he opted in.
    if (!claudePushAllowed(kind, push.chatDonePref?.(row.owner) ?? false)) return;
    // An agent's job never reaches Devon's phone; what needs him is a Needs-you card.
    if (row.spawned_by) return;
    if (row.parent_id) return; // workers never reach Devon
    const payload = { aps: { alert: { title, body }, sound: 'default', 'thread-id': `claude-${row.id}` }, casa_url: `casa://claude/${row.id}` };
    for (const token of push.devicesFor(row.owner)) {
      try {
        const r = await push.send(token, payload);
        if (r.status < 400) { this.pushStats.sent += 1; this.pushStats.last_error = null; continue; }
        let reason = '';
        try { reason = String((JSON.parse(r.body) as { reason?: unknown }).reason ?? ''); } catch { /* not JSON */ }
        // Only a token APNs calls dead is pruned; auth/topic/other errors stay visible.
        if ((r.status === 400 && reason === 'BadDeviceToken') || r.status === 410) {
          push.forget(token);
          this.pushStats.pruned += 1;
          this.deps.log(`push: pruned dead device token ${token.slice(0, 8)}… (APNs ${r.status} ${reason || 'Unregistered'})`);
        } else {
          this.pushStats.failed += 1;
          this.pushStats.last_error = `APNs ${r.status} for token ${token.slice(0, 8)}… at ${new Date().toISOString()}: ${r.body.slice(0, 120)}`;
        }
      } catch (err) {
        this.pushStats.failed += 1;
        this.pushStats.last_error = (err as Error).message.slice(0, 160);
      }
    }
  }

  // --------------------------------------------------------- operations ---
  /** Phone images become stored files (for replay) AND image blocks (for Claude). */
  private content(sid: string, text: string, images: ImageIn[], filePaths: string[]): { blocks: unknown[]; fids: string[] } {
    const blocks: unknown[] = [];
    const fids: string[] = [];
    for (const im of images) {
      const fid = randomUUID();
      this.store.addFile(fid, sid, `photo.${im.mime.split('/')[1]}`, im.mime, Buffer.from(im.data, 'base64'));
      fids.push(fid);
      blocks.push({ type: 'image', source: { type: 'base64', media_type: im.mime, data: im.data } });
    }
    const note = filePaths.length ? `\n\n[Devon attached ${filePaths.length === 1 ? 'a file' : 'files'}: ${filePaths.join(', ')}]` : '';
    blocks.push({ type: 'text', text: `${text}${note}`.trim() || '(see attached)' });
    return { blocks, fids };
  }

  validateAttachments(images: ImageIn[] = [], files: FileIn[] = []): string | null {
    if (images.length > 6) return 'at most 6 images';
    for (const im of images) {
      if (!IMAGE_MIME.has(im?.mime)) return `unsupported image type ${String(im?.mime).slice(0, 30)}`;
      if (typeof im.data !== 'string' || b64len(im.data) > MAX_IMAGE_BYTES) return 'an image is over 5 MB';
    }
    if (files.length > 5) return 'at most 5 files';
    for (const f of files) {
      if (typeof f?.name !== 'string' || typeof f.data !== 'string') return 'malformed file';
      if (b64len(f.data) > MAX_FILE_BYTES) return `${f.name.slice(0, 40)} is over 25 MB`;
    }
    return null;
  }

  private async uploadFiles(runner: string, cwd: string, files: FileIn[]): Promise<string[]> {
    const out: string[] = [];
    for (const f of files) {
      const r = await this.request<{ path: string }>(runner, 'upload', { cwd, name: f.name, data: f.data }, 120_000);
      out.push(r.path);
    }
    return out;
  }

  /**
   * `id`, `title`, `kind`, `archived`, `bare` and `firstEvent` are the Hand off
   * procedure's: a pre-allocated id (the old session is archived as "moved to"
   * it before it starts), the old title, and the tool-less writer session.
   */
  async start(o: {
    runner: string; project: string; text: string; images?: ImageIn[]; files?: FileIn[]; model?: string | null; mode?: Mode; owner: string; manager?: boolean;
    id?: string; title?: string; kind?: SessionRow['kind']; archived?: boolean; bare?: boolean; firstEvent?: Record<string, unknown>;
    /** Whose words `text` is: Devon's (the default), or the Hand off procedure's. Only Devon is owed a reply. */
    from?: 'devon' | 'handoff' | 'casa';
    /** The agent starting it (route: `from: 'agent', as`): an agent's job, see SessionRow.spawned_by. */
    spawnedBy?: string;
  }): Promise<SessionRow> {
    // A socket that is closing but not yet 'close'd still has its hello: offline, as for send().
    const conn = this.online(o.runner) ? this.runners.get(o.runner) : undefined;
    // A sleeping machine that can be woken: Devon's new chat is created now,
    // its first message HELD (claude_queue op 'start'), and the machine woken;
    // it starts at the runner's hello like any held message. Checked against
    // its last hello. Files, Hand off and casa's own starts still need it online.
    const held = !conn?.hello && !!this.wakeEntry(o.runner) && !(o.files ?? []).length && !o.bare && !o.id && (o.from ?? 'devon') === 'devon' && !o.spawnedBy;
    const hello = conn?.hello ?? (held ? this.lastHello.get(o.runner) : undefined);
    if (!hello) throw new OfflineError(o.runner);
    if (hello.fault) throw new Error(`runner ${o.runner} has a preflight fault: ${hello.fault.code}`);
    const project = hello.projects.find((p) => p.name === o.project);
    if (!project) throw new Error(`runner ${o.runner} has no project ${o.project}`);
    const settings = this.store.projectSettings(o.runner, project.name);
    if (o.manager) {
      if (!(hello.features ?? []).includes('team1')) throw new Error(`runner ${o.runner} is too old for manager mode; update it first`);
      const existing = this.store.activeManager(o.runner, project.name);
      if (existing) throw new ManagerExistsError(existing);
    }
    if (o.bare && !(hello.features ?? []).includes('handoff1')) throw new Error(`runner ${o.runner} is too old for Hand off; update it first`);
    // Draining for an update: no new sessions there until it has restarted (the runner would refuse too).
    if (conn?.hello && hello.drain?.on) throw new DrainingError(`${hello.machine} is draining for an update: no new sessions until it has restarted${hello.drain.update ? ' (it updates as soon as no turn is running)' : ''}; messages to existing sessions still go through`);
    const def = this.defaultModeFor(o.runner);
    const mode: Mode = o.mode && (MODES as readonly string[]).includes(o.mode) ? o.mode : def;
    const id = o.id ?? randomUUID();
    if (this.store.get(id)) throw new Error('session id already in use');
    const model = o.model || (o.manager ? DEFAULT_MANAGER_MODEL : null);
    const now = Date.now();
    // Otherwise the first line; an attachment-only first message is named after its first file.
    // A manager is its project, so it takes the project's name.
    const title = o.title ? String(o.title).slice(0, 120) : o.manager ? project.name : titleFrom(o.text || o.files?.[0]?.name || '');
    this.store.create({
      id, runner: o.runner, account: this.initialAccount(o.runner), machine: hello.machine, project: project.name, cwd: project.path,
      title, status: 'starting', mode, model: model, owner: o.owner, created_at: now, last_activity: now,
      fault: null, detail: null, tokens_in: 0, tokens_out: 0, origin: 'casa', api_key_source: null, archived: o.archived ? 1 : 0,
      kind: o.kind ?? 'session',
      ...(o.manager ? { role: 'manager' as const, root_id: id, ask_deploy: settings.ask_deploy ? 1 : 0, team_state: 'working' } : {}),
    });
    if (mode !== def) this.store.update(id, { mode_pinned: 1 });
    // A manager is a standing project (Devon's Projects list, Needs-you, pushes), even one an agent
    // started for him; only a plain session an agent starts is that agent's job. The first message
    // still records the agent (by/agent) and goes as from: 'agent'.
    if (o.spawnedBy && !o.manager) this.store.update(id, { spawned_by: o.spawnedBy });
    if (o.firstEvent) this.ingest(this.store.get(id)!, null, now, o.firstEvent);
    if (!conn?.hello) {
      const { blocks, fids } = this.content(id, o.text, o.images ?? [], []);
      this.ingest(this.store.get(id)!, null, now, { k: 'user', text: o.text, images: fids, files: [], by: o.owner });
      this.hold(this.store.get(id)!, { session_id: id, runner: o.runner, ts: now, by: o.owner, origin: 'devon', blocks }, 'start');
      return this.store.get(id)!;
    }
    try {
      const paths = await this.uploadFiles(o.runner, project.path, o.files ?? []);
      const { blocks, fids } = this.content(id, o.text, o.images ?? [], paths);
      this.ingest(this.store.get(id)!, null, now, { k: 'user', text: o.text, images: fids, files: paths, by: o.spawnedBy ?? o.owner, ...(o.spawnedBy ? { agent: o.spawnedBy } : {}) });
      const from = o.spawnedBy ? 'agent' : o.from ?? 'devon';
      if (o.manager && from === 'devon') { this.owedFrom(id, false); this.devonWrote(this.store.get(id)!); }
      const team = this.teamArg(this.store.get(id)!);
      await this.request(o.runner, 'start', { sid: id, project: project.name, content: blocks, model, mode, title, from, ...(team ? { team } : {}), ...(o.bare ? { bare: true } : {}) });
    } catch (err) {
      this.ingest(this.store.get(id)!, null, Date.now(), { k: 'status', status: 'error', detail: (err as Error).message });
      throw err;
    }
    return this.store.get(id)!;
  }

  online(runnerId: string): boolean {
    const c = this.runners.get(runnerId);
    return !!c?.hello && c.ws.readyState === 1;
  }

  /** The machine name a runner last said hello with ("Home PC"), or null if it never has. */
  machineName(runnerId: string): string | null {
    return this.runners.get(runnerId)?.hello?.machine ?? this.lastHello.get(runnerId)?.machine ?? null;
  }

  /** The feature flags the runner's hello advertised ([] while it is offline). */
  features(runnerId: string): string[] {
    return this.online(runnerId) ? [...(this.runners.get(runnerId)!.hello!.features ?? [])] : [];
  }

  /** Devon wrote to a manager: its project's message history (XP_PAIR_MAX) is cleared. */
  private devonWrote(row: SessionRow): void {
    const me = `${row.runner}/${row.project}`;
    for (const k of this.xpPairs.keys()) if (k.split('|').includes(me)) this.xpPairs.delete(k);
  }


  // ------------------------------------------------- workers elsewhere ---
  /**
   * start_worker {machine} (runner team.mjs "workers elsewhere"): a manager
   * on one runner starts a worker on another (heavy jobs on the Home PC).
   * The machine is woken through the same wakeRunner as the Wake button
   * (sendMagic: casa itself, then each relay) and waited for; the start is
   * refused, with the reason, when it cannot wake, its runner is too old,
   * the project is not registered there (the exact add-project call is
   * given) or it has no account token. Answered with remote_worker_result,
   * acked after; a replayed frame gets the same answer.
   */
  async remoteWorkerFrame(conn: RunnerConn, f: any): Promise<void> {
    const id = String(f.id ?? '');
    let r = this.rwDone.get(id);
    if (!r) {
      const run = f.type === 'remote_worker' ? this.remoteWorkerStart(conn, f) : this.remoteWorkerOp(conn, f);
      r = run.then((data) => ({ ok: true, data }), (e: Error) => ({ ok: false, error: e.message }));
      this.rwDone.set(id, r);
      if (this.rwDone.size > 200) this.rwDone.delete(this.rwDone.keys().next().value!);
    }
    const res = await r;
    const now = this.runners.get(conn.entry.id);
    // Acked only once the answer is on its way: otherwise the runner sends the frame again and gets it then.
    if (now?.ws.readyState !== 1) return;
    now.ws.send(JSON.stringify({ type: 'remote_worker_result', id, ...res }));
    this.ack(now, id);
  }

  /** A runner id or machine name ("homepc", "Home PC") -> the configured runner id. */
  private runnerByName(name: string): string | null {
    const want = name.trim().toLowerCase();
    if (!want) return null;
    const byId = this.entries.find((e) => e.id.toLowerCase() === want);
    if (byId) return byId.id;
    const byMachine = this.entries.find((e) => (this.machineName(e.id) ?? '').toLowerCase() === want);
    return byMachine?.id ?? null;
  }

  /**
   * The runner is connected, woken if it was not (the Wake button's path)
   * and waited for. Throws the reason it is not: no wake entry, the wake
   * could not be sent (each relay's reason), or it did not come up in time.
   */
  async ensureRunnerUp(runnerId: string, by: string): Promise<{ woke: boolean; ms: number }> {
    const t0 = Date.now();
    if (this.online(runnerId)) return { woke: false, ms: 0 };
    if (!this.wakeEntry(runnerId)) throw new Error(`${runnerId} is offline and casa cannot wake it (no wake entry in CASA_CLAUDE_WAKE): start it by hand, or leave machine out`);
    const w = await this.wakeRunner(runnerId, by);
    if (w.already_online) return { woke: false, ms: 0 };
    const limit = this.deps.remoteWaitMs ?? REMOTE_WAKE_WAIT_MS;
    const poll = this.deps.remotePollMs ?? 2000;
    while (!this.online(runnerId)) {
      const st = this.wakes.get(runnerId);
      if (st?.state === 'failed') throw new Error(`${runnerId} did not wake: ${st.error ?? 'no runner connected'}`);
      if (Date.now() - t0 > limit) throw new Error(`${runnerId} did not come up within ${Math.round(limit / 1000)} s of the wake (sent by ${(w.wake?.via ?? []).join(' + ') || 'its relays'}${w.wake?.verified === false ? ', unverified' : ''})`);
      await new Promise((res) => setTimeout(res, poll));
    }
    return { woke: true, ms: Date.now() - t0 };
  }

  private async remoteWorkerStart(conn: RunnerConn, f: any): Promise<Record<string, unknown>> {
    const from = this.store.get(String(f.sid ?? ''));
    if (!from || from.runner !== conn.entry.id || from.role !== 'manager') throw new Error('only a manager can start workers');
    const want = String(f.machine ?? '').trim();
    const target = this.runnerByName(want);
    if (!target) throw new Error(`no machine "${want}": casa's runners are ${this.entries.map((e) => e.id).join(', ')}`);
    if (target === conn.entry.id) throw new Error(`${target} is this manager's own machine: leave machine out`);
    const args = f.args && typeof f.args === 'object' ? f.args : {};
    if (!String(args.task ?? '').trim()) throw new Error('task is required');
    const audit = (decision: 'allow' | 'deny', reason: string) => this.deps.audit?.log({ user: `${from.project} manager`, role: 'admin', source: 'system', method: 'claude.remote_worker', target, params: { from: from.id, runner: from.runner }, decision, reason: reason.slice(0, 300) });
    try {
      const up = await this.ensureRunnerUp(target, `${from.project} manager (start_worker)`);
      if (up.woke) this.ingest(from, null, Date.now(), { k: 'note', text: `Woke ${this.machineName(target) ?? target} for a worker (${Math.round(up.ms / 1000)} s)` });
      const tc = this.runners.get(target)!;
      const h = tc.hello!;
      if (!(h.features ?? []).includes('rworker1')) throw new Error(`${target}'s runner predates workers for other machines (feature rworker1): update it first (POST /api/v1/claude/runners/${target}/update)`);
      const proj = (h.projects ?? []).find((p) => p.name.trim().toLowerCase() === from.project.trim().toLowerCase());
      if (!proj) throw new Error(`the project "${from.project}" is not registered on ${target}: add it with POST /api/v1/claude/runners/${target}/projects ${JSON.stringify({ name: from.project, path: `<the ${from.project} checkout on ${this.machineName(target) ?? target}>` })} (or the Claude page's Projects -> New project), then start_worker {"again":true}`);
      const accts = h.accounts?.accounts ?? null;
      if (accts && !accts.some((a) => tokenStateOf(a) === 'ok')) {
        throw new Error(`${target} has no usable Claude token (${accts.map((a) => `${a.name}: ${tokenStateOf(a) ?? 'unknown'}`).join(', ') || 'no accounts'}): a login there is Devon's step`);
      }
      // Kept in the database: the worker's spawn may reach a casa restarted while its worktree was still being made.
      this.store.addRemoteParent(from.id, target);
      const res = await this.startOnRunner(target, h, {
        project: proj.name,
        manager: { runner: from.runner, machine: this.machineOf(from), sid: from.id, root: from.root_id ?? from.id, depth: from.depth ?? 0, branch: this.lastBranch(from), scope: from.scope ? JSON.parse(from.scope) : null },
        args,
        request: String(f.id ?? ''),
      });
      audit('allow', `started ${String(res?.sid ?? '').slice(0, 8)}`);
      return { ...res, machine: target };
    } catch (e) {
      audit('deny', (e as Error).message);
      throw e;
    }
  }

  /**
   * start_remote_worker, waited for longer than the runner's own `git worktree
   * add` limit (its hello says it). A runner with rwonce1 never starts the
   * same worker twice, so a link that drops meanwhile is waited out and asked
   * again. The runner's own refusal is passed on as it is.
   */
  private async startOnRunner(target: string, hello: RunnerHello, args: Record<string, unknown>): Promise<any> {
    const add = Number(hello.worktree_add_ms);
    const limit = this.deps.remoteStartWaitMs ?? (Number.isFinite(add) && add > 0 ? add : REMOTE_WORKTREE_ADD_MS) + REMOTE_START_MARGIN_MS;
    const deadline = Date.now() + Math.min(limit, 2_147_000_000);
    const once = (hello.features ?? []).includes('rwonce1');
    const unknown = (why: string) => new Error(`${why}, so casa does not know whether the worker started on ${target} (it may still be starting). ` +
      (once ? 'start_worker with the same task again returns that worker while it is active, never a second one' : `check ${target} before starting it again: its runner could start a second one`));
    for (;;) {
      try {
        return await this.request<any>(target, 'start_remote_worker', args, Math.max(1, deadline - Date.now()));
      } catch (e) {
        const why = (e as Error).message;
        if (why === `runner ${target} did not answer start_remote_worker`) throw unknown(why);
        if (why !== 'runner disconnected' && why !== `runner ${target} is offline`) throw e;
        if (once) while (!this.online(target) && Date.now() < deadline) await new Promise((res) => setTimeout(res, this.deps.remotePollMs ?? 2000));
        if (!once || Date.now() >= deadline) throw unknown(`the link to ${target} dropped`);
      }
    }
  }

  /** The branch a manager's workers merge into, when casa knows it (its row's branch); else the runner's own. */
  private lastBranch(row: SessionRow): string | null {
    return row.branch ?? null;
  }

  private async remoteWorkerOp(conn: RunnerConn, f: any): Promise<unknown> {
    const mgr = this.store.get(String(f.sid ?? ''));
    if (!mgr || mgr.runner !== conn.entry.id || mgr.role !== 'manager') throw new Error('only its manager can do that');
    const w = this.store.get(String(f.worker ?? ''));
    if (!w || w.parent_id !== mgr.id) throw new Error('not a worker of this manager');
    const op = String(f.op ?? '');
    if (op !== 'message' && op !== 'stop') throw new Error(`unknown op ${op}`);
    // A message to a worker on a machine that went to sleep wakes it (the worker resumes there); a stop does not.
    if (op === 'message') await this.ensureRunnerUp(w.runner, `${mgr.project} manager (message_worker)`);
    else if (!this.online(w.runner)) throw new Error(`${w.runner} is offline: the worker is not running there now; stop it when it is back (or it stays stopped by the sleep)`);
    const args = f.args && typeof f.args === 'object' ? f.args : {};
    // The worker's runner knows it by the manager that STARTED it. After a hand off that is an
    // earlier session of this manager, so its refusal (made before it does anything) is asked again as that one.
    const seen = new Set<string>();
    for (let as = mgr.id; ;) {
      seen.add(as);
      try {
        return await this.request(w.runner, 'remote_worker_op', { manager: as, worker: w.id, op, args }, 60_000);
      } catch (e) {
        const before = this.store.db.prepare('SELECT id FROM claude_sessions WHERE rotated_to = ?').get(as) as { id: string } | undefined;
        if (!/^no such worker of that manager/.test((e as Error).message) || !before || seen.has(before.id)) throw e;
        as = before.id;
      }
    }
  }

  /**
   * remote_team from a worker's runner: to the manager's runner now, or at its
   * next hello. It goes to the worker's manager NOW (casa's row), not to the
   * frame's to_sid: that is the manager that started the worker, which may
   * have handed off since (2026-12-29: 05dfba30's report was dropped so).
   */
  private remoteTeam(conn: RunnerConn, f: any): void {
    const byManager = new Map<string, any[]>();
    for (const i of Array.isArray(f.items) ? f.items : []) {
      const w = this.store.get(String(i?.sid ?? ''));
      const to = w && w.runner === conn.entry.id && w.parent_id ? this.store.get(w.parent_id) : undefined;
      if (!to || to.role !== 'manager') { this.deps.log(`claude: remote_team item from ${conn.entry.id} for ${String(i?.sid ?? '').slice(0, 8)} dropped: not a worker there with a manager`); continue; }
      byManager.set(to.id, [...(byManager.get(to.id) ?? []), i]);
    }
    for (const [id, items] of byManager) {
      const runner = this.store.get(id)!.runner;
      const frame = { type: 'remote_team', to_sid: id, items };
      const c = this.runners.get(runner);
      if (c?.hello && c.ws.readyState === 1) { c.ws.send(JSON.stringify(frame)); continue; }
      this.remoteTeamHeld.set(runner, [...(this.remoteTeamHeld.get(runner) ?? []), frame].slice(-200));
    }
  }

  private flushRemoteTeam(runnerId: string): void {
    const held = this.remoteTeamHeld.get(runnerId);
    if (!held?.length) return;
    this.remoteTeamHeld.delete(runnerId);
    const c = this.runners.get(runnerId);
    for (const fr of held) c?.ws.send(JSON.stringify(fr));
  }

  /**
   * A top manager's message_project (runner team.mjs): delivered into the
   * named project's manager chat exactly as an agent's send (labelled "From
   * <project> manager", no reply owed, no push), queued and the machine woken
   * when it is offline. Names match case-insensitively across every runner;
   * "name@machine" picks one when a name is on several machines. A project
   * without a live manager is an error listing those that have one: managers
   * are never created here. Answered with `project_msg_result`, then acked.
   */
  async projectMessage(conn: RunnerConn, f: any): Promise<void> {
    const id = String(f.id ?? '');
    const answer = (r: Record<string, unknown>) => {
      if (conn.ws.readyState === 1) conn.ws.send(JSON.stringify({ type: 'project_msg_result', id, ...r }));
      this.ack(conn, id);
    };
    let r = this.xpDone.get(id);
    if (!r) {
      r = this.xpDeliver(conn, f).then((data) => ({ ok: true, data }), (e: Error) => ({ ok: false, error: e.message }));
      this.xpDone.set(id, r);
      if (this.xpDone.size > 200) this.xpDone.delete(this.xpDone.keys().next().value!);
    }
    answer(await r);
  }

  private async xpDeliver(conn: RunnerConn, f: any): Promise<Record<string, unknown>> {
    const from = this.store.get(String(f.sid ?? ''));
    if (!from || from.runner !== conn.entry.id || from.role !== 'manager' || from.parent_id) throw new Error('only a top manager can message another project');
    const text = String(f.text ?? '').trim();
    if (!text) throw new Error('text is required');
    const all = this.store.managers();
    const label = (r: SessionRow) => `${r.project}@${this.machineOf(r)}`;
    const nameOf = (r: SessionRow) => (all.filter((m) => m.project.toLowerCase() === r.project.toLowerCase()).length > 1 ? label(r) : r.project);
    const others = all.filter((m) => m.id !== from.id);
    const listed = others.length ? `Projects with a manager: ${others.map(nameOf).sort().join(', ')}.` : 'No other project has a manager.';
    const want = String(f.project ?? '').trim().toLowerCase();
    const at = want.lastIndexOf('@');
    const [name, where] = at > 0 ? [want.slice(0, at).trim(), want.slice(at + 1).trim()] : [want, ''];
    const hits = others.filter((m) => m.project.toLowerCase() === name && (!where || m.runner.toLowerCase() === where || this.machineOf(m).toLowerCase() === where));
    const audit = (decision: 'allow' | 'deny', reason: string, to?: SessionRow) => this.deps.audit?.log({ user: `${from.project} manager`, role: 'admin', source: 'system', method: 'claude.project_message', target: to?.id ?? String(f.project ?? '').slice(0, 120), params: { from: from.id, runner: from.runner, chars: text.length }, decision, reason: reason.slice(0, 300) });
    if (hits.length !== 1) {
      const why = hits.length ? `"${f.project}" is on several machines; name one: ${hits.map(label).sort().join(', ')}.` : `No project "${f.project}" with a manager. ${listed}`;
      audit('deny', why);
      throw new Error(why);
    }
    const to = hits[0]!;
    const pair = [`${from.runner}/${from.project}`, `${to.runner}/${to.project}`].sort().join('|');
    const now = Date.now();
    const recent = (this.xpPairs.get(pair) ?? []).filter((t) => now - t < XP_PAIR_WINDOW_MS);
    this.xpPairs.set(pair, recent);
    if (recent.length >= XP_PAIR_MAX) {
      const mins = Math.max(1, Math.ceil((recent[0]! + XP_PAIR_WINDOW_MS - now) / 60_000));
      const why = `Refused: ${recent.length} messages between ${from.project} and ${to.project} in the last ${XP_PAIR_WINDOW_MS / 60_000} minutes (runaway guard); try again in ~${mins} min; or tell Devon what you need. It also clears when Devon writes to either manager.`;
      audit('deny', why, to);
      throw new Error(why);
    }
    const me = nameOf(from);
    const body = `[From the ${from.project} manager (${this.machineOf(from)}); answer with message_project({project: ${JSON.stringify(me)}}) if it needs one.]\n\n${text.slice(0, 20_000)}`;
    let res: { queued: boolean };
    try { res = await this.send(to, { text: body, by: `${from.project} manager`, from: 'agent', xp: true }); } catch (e) { audit('deny', (e as Error).message, to); throw e; }
    (this.xpPairs.get(pair) ?? recent).push(Date.now());
    audit('allow', res.queued ? 'queued' : 'delivered', to);
    const where_ = `${to.project} (${this.machineOf(to)})`;
    return res.queued
      ? { queued: true, to: where_, note: `${this.machineOf(to)} is offline: the message is queued and delivers when it is back (it is woken if it can be).` }
      : { delivered: true, to: where_ };
  }

  /**
   * A follow-up. While the session's runner is offline, reconnecting, or
   * updating itself, the message is HELD (claude_queue), shown in the chat as
   * "Queued: delivers when <machine> reconnects", and delivered in order at
   * the runner's next hello through the same `send` request as a live one.
   * One still held after QUEUE_TTL_MS expires with an error note under it.
   * (2026-12-02 03:05:39: a one-second gap between a 1006 drop and the
   * reconnect refused Devon's message, which he never saw arrive.) Files
   * cannot be held — they are uploaded to the runner first — so a message
   * with files is still refused while offline, visibly. An offline machine
   * with a wake entry is also woken (autoWake, 2026-12-02: Home PC slept
   * mid-chat and the message waited until Wake was pressed by hand).
   *
   * `from: 'agent'` (with the agent's name as `by`): a nudge from an agent
   * through the admin API. It is labelled as that agent in the chat and does
   * not make the manager owe a reply; the default is Devon's.
   */
  async send(row: SessionRow, o: { text: string; images?: ImageIn[]; files?: FileIn[]; by: string; from?: SendFrom; xp?: boolean }): Promise<{ queued: boolean }> {
    if (row.parent_id) throw new WorkerReadOnlyError();
    // A chat that could not start is retried by Devon's next message (claude-fault.ts); an agent's nudge is not.
    if (row.status === 'fault' && !(o.from !== 'agent' && faultOf(row.fault).retry)) throw new Error(faultRefusal(row.fault));
    const ro = this.readOnly(row);
    if (ro) throw new ReadOnlyError(ro);
    const from: SendFrom = o.from === 'agent' ? 'agent' : 'devon';
    const online = this.online(row.runner);
    if (!online && (o.files ?? []).length) throw new OfflineError(row.runner);
    // The runner's upload makes folders as it goes: into a missing one it would
    // recreate it empty, and the retry would then start the chat there.
    const missing = row.status === 'fault' ? faultOf(row.fault) : null;
    if (missing?.kind === 'folder' && (o.files ?? []).length) throw new Error(`${missing.dir} was not found: reconnect it, send a message without attachments first, then attach the files`);
    const paths = online ? await this.uploadFiles(row.runner, row.cwd, o.files ?? []) : [];
    const { blocks, fids } = this.content(row.id, o.text, o.images ?? [], paths);
    const now = Date.now();
    this.ingest(row, null, now, { k: 'user', text: o.text, images: fids, files: paths, by: o.by, ...(from === 'agent' ? { agent: o.by } : {}), ...(o.xp ? { xp: true } : {}) });
    if (from === 'devon') this.devonWrote(row);
    const msg = { session_id: row.id, runner: row.runner, ts: now, by: o.by, origin: from, blocks };
    // Behind anything already held for this session: order is kept.
    if (!online || this.store.hasQueued(row.id)) {
      this.hold(row, msg);
      if (online) this.kickQueue(row.runner);
      return { queued: true };
    }
    try {
      await this.deliver(this.store.get(row.id)!, msg);
      return { queued: false };
    } catch (err) {
      if (retryableSend(err)) { this.hold(this.store.get(row.id)!, msg); return { queued: true }; }
      this.ingest(this.store.get(row.id)!, null, Date.now(), { k: 'note', level: 'error', text: `Not delivered: ${(err as Error).message}` });
      throw err;
    }
  }

  /** The one way a chat message reaches a runner, live or held. */
  private async deliver(row: SessionRow, m: { blocks: unknown[]; origin: SendFrom; op?: QueueOp }): Promise<void> {
    if (m.op === 'start') {
      // A new chat held while its machine slept: started now, as start() would have.
      if (m.origin === 'devon' && row.role === 'manager' && !row.parent_id) this.owedFrom(row.id, false);
      const team = this.teamArg(row);
      await this.request(row.runner, 'start', { sid: row.id, project: row.project, content: m.blocks, model: row.model_choice, mode: row.mode, title: row.title, from: m.origin, ...(team ? { team } : {}) });
      return;
    }
    // Never into a billing fault, not even a message held from before it.
    const retry = row.status === 'fault';
    if (retry && !faultOf(row.fault).retry) throw new Error(faultRefusal(row.fault));
    // A turn already running only reads him at its next tool result: text
    // before that was not written to him (armed on the next result/turn).
    const busy = ['running', 'starting', 'waiting'].includes(row.status);
    if (m.origin === 'devon' && row.role === 'manager' && !row.parent_id) this.owedFrom(row.id, busy);
    const takeover = row.origin === 'takeover' && !this.store.latestOf(row.id, 'init');
    const team = this.teamArg(row);
    const content = { content: m.blocks, from: m.origin, ...(team ? { team } : {}) };
    const send = () => this.request(row.runner, 'send', { sid: row.id, project: row.project, cwd: row.cwd, mode: row.mode, model: row.model_choice, takeover, ...content });
    if (!retry) { await send(); return; }
    // The retry. The fault is cleared BEFORE the request, so that a new one the
    // runner reports is not overwritten by the reply. A chat that never got as
    // far as `init` has no transcript to resume: the same id is started.
    const neverRan = row.origin !== 'takeover' && !this.store.latestOf(row.id, 'init');
    this.store.update(row.id, { status: 'starting', fault: null, detail: null });
    this.broadcastOverview();
    try {
      if (neverRan) await this.request(row.runner, 'start', { sid: row.id, project: row.project, model: row.model_choice, mode: row.mode, title: row.title, ...content });
      else await send();
    } catch (err) {
      if (this.store.get(row.id)?.status === 'starting') { this.store.update(row.id, { status: 'fault', fault: row.fault, detail: row.detail }); this.broadcastOverview(); }
      throw err;
    }
  }

  private hold(row: SessionRow, m: { session_id: string; runner: string; ts: number; by: string; origin: SendFrom; blocks: unknown[] }, op: QueueOp = 'send'): void {
    const qid = this.store.enqueue({ ...m, op });
    const machine = this.machineOf(row);
    const why = this.online(row.runner) ? `${machine} is updating its runner` : `${machine} ${this.offlineWords(row.runner)}`;
    // Offline and wakeable: woken now, so the message does not wait for Devon to notice.
    const aw = this.online(row.runner) ? { waking: false } as { waking: boolean; why?: string } : this.autoWake(row, m.by);
    const waking = aw.waking;
    const text = waking ? `Queued: waking ${machine}… ${op === 'start' ? 'The chat starts' : 'It delivers'} when ${machine} is back.` : `Queued: delivers when ${machine} reconnects (${why}${aw.why ? `; ${aw.why}` : ''})`;
    this.ingest(this.store.get(row.id)!, null, Date.now(), { k: 'note', level: 'warn', text, queued: qid });
    this.deps.log(`claude: held ${op === 'start' ? 'start' : 'message'} ${qid} for ${row.id.slice(0, 8)} on ${row.runner} (${why}${waking ? '; waking it' : ''})`);
  }

  /** Start a delivery pass for `runnerId` unless one is running. */
  kickQueue(runnerId: string): Promise<void> {
    const cur = this.flushing.get(runnerId);
    if (cur) return cur;
    const p = this.flushQueue(runnerId).catch((e) => this.deps.log(`claude: held messages for ${runnerId}: ${(e as Error).message}`)).finally(() => this.flushing.delete(runnerId));
    this.flushing.set(runnerId, p);
    return p;
  }

  /**
   * Held messages to a runner that is back, oldest first, one at a time. A
   * retryable refusal (still updating, gone again) stops the pass with the
   * rest still held, so nothing overtakes. Each state change is guarded
   * (queued -> sending -> delivered), so no message is delivered twice.
   */
  private async flushQueue(runnerId: string): Promise<void> {
    this.expireQueue();
    for (const q of this.store.queued(runnerId)) {
      if (!this.online(runnerId)) return;
      const row = this.store.get(q.session_id);
      if (!row) { this.store.queueState(q.id, 'queued', 'failed', 'session deleted'); continue; }
      if (!this.store.queueState(q.id, 'queued', 'sending')) continue;
      try {
        await this.deliver(row, q);
        this.store.queueState(q.id, 'sending', 'delivered');
        this.ingest(this.store.get(row.id)!, null, Date.now(), { k: 'note', text: `Delivered the message queued at ${new Date(q.ts).toISOString().slice(11, 16)} UTC`, delivered: q.id });
      } catch (err) {
        if (retryableSend(err)) { this.store.queueState(q.id, 'sending', 'queued'); return; }
        this.store.queueState(q.id, 'sending', 'failed', (err as Error).message.slice(0, 500));
        this.ingest(this.store.get(row.id)!, null, Date.now(), { k: 'note', level: 'error', text: `Not delivered (queued message): ${(err as Error).message}` });
        if (q.op === 'start') this.ingest(this.store.get(row.id)!, null, Date.now(), { k: 'status', status: 'error', detail: (err as Error).message });
      }
    }
  }

  /** Held past QUEUE_TTL_MS: expired, with an error note in the chat. Never silent. */
  expireQueue(now = Date.now()): number {
    const ttl = this.deps.queueTtlMs ?? QUEUE_TTL_MS;
    let n = 0;
    for (const q of this.store.queued()) {
      if (now - q.ts < ttl) continue;
      if (!this.store.queueState(q.id, 'queued', 'expired')) continue;
      n += 1;
      const row = this.store.get(q.session_id);
      const machine = this.lastHello.get(q.runner)?.machine ?? row?.machine ?? q.runner;
      if (row) this.ingest(row, null, now, { k: 'note', level: 'error', text: `Not delivered: ${machine} was not back within ${Math.round(ttl / 60_000)} min, so the message queued at ${new Date(q.ts).toISOString().slice(11, 16)} UTC expired. Send it again if it still matters.`, expired: q.id });
      if (row && q.op === 'start') this.ingest(this.store.get(row.id)!, null, now, { k: 'status', status: 'error', detail: `${machine} was not back, so this chat never started` });
      this.deps.log(`claude: held message ${q.id} for ${q.session_id.slice(0, 8)} EXPIRED (${q.runner} offline)`);
    }
    return n;
  }

  private tickQueue(): void {
    try {
      this.expireQueue();
      for (const r of new Set(this.store.queued().map((q) => q.runner))) if (this.online(r)) this.kickQueue(r);
    } catch (e) { this.deps.log(`claude: queue tick: ${(e as Error).message}`); }
    this.capacityPush().catch((e) => this.deps.log(`claude: usage check: ${(e as Error).message}`));
    try { this.sweepAgentJobs(); } catch (e) { this.deps.log(`claude: agent-job sweep: ${(e as Error).message}`); }
  }

  /**
   * Files finished agent jobs in the Archive (agentJobsDone): no timers per
   * session, just this pass on the queue tick. Not closed: the process stays
   * as any idle chat's does, so a follow-up resumes it (and un-archives it, ingest).
   */
  sweepAgentJobs(now = Date.now()): string[] {
    const ids = agentJobsDone(this.store.db, now);
    if (!ids.length) return ids;
    for (const id of ids) setArchived(this.store.db, treeOf(this.store.db, this.store.get(id)!).map((s) => s.id), true);
    this.deps.log(`claude: archived ${ids.length} finished agent job${ids.length === 1 ? '' : 's'} (${ids.map((i) => i.slice(0, 8)).join(', ')})`);
    this.broadcastOverview();
    return ids;
  }

  /**
   * Why Devon cannot type into a session that is otherwise fine: it was
   * handed off (history now), it is a handoff writer, or a hand off is running
   * on it (the procedure's own turns are the only input until it ends).
   */
  readOnly(row: SessionRow): string | null {
    if (row.moved_to) return 'this session was handed off and is read-only; continue in the new one';
    if (row.kind === 'handoff_writer') return 'a handoff writer is read-only';
    if (this.handoff.busy(row.id)) return 'a hand off is running on this session; wait for it to finish';
    return null;
  }

  /** casa-started (or taken-over) sessions are the only ones casa may type into. */
  controllable(row: SessionRow): string | null {
    if (row.parent_id) return 'worker sessions answer only to their manager';
    const ro = this.readOnly(row);
    if (ro) return ro;
    if (row.status === 'fault') return faultRefusal(row.fault);
    if (!this.online(row.runner)) return `runner ${row.runner} is offline — nothing was sent`;
    return null;
  }

  /**
   * One-tap Compact: Claude Code's own `/compact`, sent as a plain-string
   * prompt through the session's streaming input. Verified 2026-12-01 (with
   * the local-only `/context`, zero tokens) that streaming input parses a
   * slash command in a string AND in a text block; a string is what the SDK
   * documents. The compaction runs inside Devon's own session, on his
   * subscription, because he tapped it — the only model call this feature
   * makes, besides Fresh start.
   *
   * Single-flight: the runner sends nothing while one is queued or running,
   * or when nothing was said since the last one, and says so (`skipped`).
   * Returns that reason, or null when it was sent; only then is it in the log.
   */
  async compact(row: SessionRow, by: string): Promise<string | null> {
    const why = this.controllable(row);
    if (why) throw row.status === 'fault' || row.parent_id ? new Error(why) : this.readOnly(row) ? new ReadOnlyError(why) : new OfflineError(row.runner);
    const logged = () => this.ingest(this.store.get(row.id)!, null, Date.now(), { k: 'user', text: '/compact', by, command: true });
    let r: { skipped?: string } | null;
    try {
      const team = this.teamArg(row);
      r = await this.request(row.runner, 'send', { sid: row.id, project: row.project, cwd: row.cwd, mode: row.mode, model: row.model_choice, content: '/compact', takeover: false, from: 'casa', ...(team ? { team } : {}) });
    } catch (err) {
      logged();
      this.ingest(this.store.get(row.id)!, null, Date.now(), { k: 'note', level: 'error', text: `Compact not delivered: ${(err as Error).message}` });
      throw err;
    }
    if (r?.skipped) return String(r.skipped);
    logged();
    return null;
  }

  /**
   * Fresh start, as the usage phase named it: now the Hand off procedure to
   * the same project with a fresh context (src/handoff.ts). A manager's team
   * carries over to the new manager.
   */
  async fresh(row: SessionRow, by: string): Promise<{ handoff: number; card: string | null; new_id: string }> {
    if (row.parent_id) throw new WorkerReadOnlyError();
    const r = await this.handoff.begin({ kind: 'casa', id: row.id }, { runner: row.runner, project: row.project }, { by });
    return { handoff: r.hid, card: r.card, new_id: r.new_id };
  }

  /**
   * A session continued in another: the handoff row is marked started and
   * both logs link to each other. Only the LEGACY rotation uses it now (a
   * runner without `handoff1` rotating on its own); the Hand off procedure
   * links its own sessions (src/handoff.ts).
   */
  linkHandoff(old: SessionRow, fresh: SessionRow, handoffId: number, note: string): void {
    this.useStore.setHandoff(handoffId, { state: 'started', new_id: fresh.id });
    this.ingest(this.store.get(old.id)!, null, Date.now(), { k: 'note', text: note, link: fresh.id });
    this.ingest(this.store.get(fresh.id)!, null, Date.now(), { k: 'note', text: `Continued from “${old.title}”`, link: old.id });
    this.broadcastOverview();
  }

  async answer(row: SessionRow, rid: string, a: Record<string, unknown>): Promise<void> {
    if (row.parent_id) throw new WorkerReadOnlyError();
    if (!this.store.pendingRids(row.id).includes(rid)) throw new Error('that request is no longer waiting');
    await this.request(row.runner, 'answer', { sid: row.id, rid, answer: a });
  }

  // -------------------------------------------------------- auto-resume ---
  /**
   * Devon's "Don't resume": the runner turns the session's auto-resume off
   * and says so on its stream (an `autoresume` event clears the row). If the
   * runner has nothing pending (already resumed, or a runner restart lost
   * it), the row's stale state is cleared here, with a note.
   */
  async cancelResume(row: SessionRow): Promise<{ cancelled: boolean }> {
    if (!row.resume_state) return { cancelled: false };
    if (!this.online(row.runner)) throw new OfflineError(row.runner);
    const r = await this.request<{ cancelled?: boolean }>(row.runner, 'autoresume_cancel', { sid: row.id });
    if (!r?.cancelled) this.ingest(this.store.get(row.id) ?? row, null, Date.now(), { k: 'autoresume', state: 'off', why: 'nothing was pending on the runner', by: 'casa' });
    return { cancelled: !!r?.cancelled };
  }

  /**
   * Archived sessions must never wake up by themselves: every archived row
   * that still shows a pending auto-resume is cancelled on its runner. Run
   * after an archive and at each runner hello (an archive made while it was
   * offline). A failure is a visible note, retried at the next hello.
   */
  async cancelArchivedResumes(runnerId?: string): Promise<number> {
    const rows = this.store.db.prepare(`SELECT id FROM claude_sessions WHERE archived = 1 AND resume_state IS NOT NULL${runnerId ? ' AND runner = ?' : ''}`)
      .all(...(runnerId ? [runnerId] : [])) as { id: string }[];
    let n = 0;
    for (const { id } of rows) {
      const row = this.store.get(id);
      if (!row || !this.online(row.runner)) continue;
      try { await this.cancelResume(row); n += 1; } catch (e) {
        this.ingest(this.store.get(id) ?? row, null, Date.now(), { k: 'note', level: 'warn', text: `Archived, but the runner did not turn off this session's auto-resume yet (${(e as Error).message}); casa retries when the runner reconnects.` });
      }
    }
    return n;
  }

  // -------------------------------------------------------------- teams ---
  /** Devon's Stop button on a worker: the runner stops it (and its sub-workers) and tells its manager. */
  async stopWorker(row: SessionRow): Promise<unknown> {
    if (!row.parent_id) throw new Error('not a worker session');
    if (!this.online(row.runner)) throw new OfflineError(row.runner);
    return this.request(row.runner, 'stop_worker', { sid: row.id });
  }

  /**
   * Every worker lost on a runner (op lost_workers, feature lost1), with age,
   * reason and whether it may be auto-resumed. `sweep`: the runner first runs
   * its start-up sweep for workers nobody was told about (each manager hears
   * once in one [team] message; over 24 h = needs its decision).
   */
  async lostWorkers(runnerId: string, o: { project?: string | null; sweep?: boolean } = {}): Promise<{ runner: string; swept: unknown[]; lost: unknown[] }> {
    if (!this.entries.some((e) => e.id === runnerId)) throw new Error('unknown runner');
    const conn = this.runners.get(runnerId);
    if (!conn?.hello || conn.ws.readyState !== 1) throw new OfflineError(runnerId);
    if (!(conn.hello.features ?? []).includes('lost1')) throw new ProjectAddError('runner_needs_update', `${runnerId}'s runner predates the lost-worker list; update it first`);
    const res = await this.request<any>(runnerId, 'lost_workers', { project: o.project ?? null, sweep: o.sweep === true });
    return { runner: runnerId, swept: Array.isArray(res?.swept) ? res.swept : [], lost: Array.isArray(res?.lost) ? res.lost : [] };
  }

  /** Devon's Resume on a lost worker: its own session resumes (a fresh one if that cannot open); its manager is told. */
  async resumeLost(row: SessionRow): Promise<unknown> {
    if (!row.parent_id) throw new Error('not a worker session');
    if (!this.online(row.runner)) throw new OfflineError(row.runner);
    const conn = this.runners.get(row.runner);
    if (!(conn?.hello?.features ?? []).includes('lost1')) throw new ProjectAddError('runner_needs_update', `${row.runner}'s runner cannot resume lost workers yet; update it first`);
    return this.request(row.runner, 'resume_lost', { sid: row.id });
  }

  /** The manager's "ask before deploy" toggle: stored, and told to the live runner. */
  async setTeam(row: SessionRow, o: { ask_deploy: boolean }): Promise<{ ask_deploy: boolean; live: boolean }> {
    if (row.role !== 'manager' || row.parent_id) throw new Error('not a top manager');
    this.store.update(row.id, { ask_deploy: o.ask_deploy ? 1 : 0 });
    this.ingest(this.store.get(row.id)!, null, Date.now(), { k: 'note', text: o.ask_deploy ? 'Ask before deploy: on' : 'Ask before deploy: off' });
    let live = false;
    if (this.online(row.runner)) {
      try { await this.request(row.runner, 'team_settings', { sid: row.id, ask_deploy: o.ask_deploy }); live = true; } catch { /* applied at its next resume */ }
    }
    this.broadcastOverview();
    return { ask_deploy: o.ask_deploy, live };
  }
}
