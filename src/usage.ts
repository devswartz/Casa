/**
 * Claude usage analytics: casa's half of the usage scanner.
 *
 * Each runner scans EVERY Claude Code transcript on its machine (runner/src/
 * scanner.mjs) and sends one row per model response — deduped by message.id —
 * in `scan` frames. casa stores them here, tags each session's source, and
 * computes everything the Usage view and the per-session meters show.
 *
 * NOTHING HERE IS MONEY. The relative weights below are API list prices used
 * only as RATIOS between token types and models (how the subscription limit
 * weights them is not published). "Weighted use" is shown as a share or in
 * "wu" (weighted units: tokens × weight / 1e6) and never with a currency.
 *
 * NOTHING HERE CALLS A MODEL. It is arithmetic over rows casa already holds.
 *
 * The efficiency score (spec: memory project_casa_usage_phase.md):
 *   score = ideal weighted use / actual, input and output held FIXED,
 *   replaying each context stream (a session's main thread, or one subagent)
 *   in order:
 *     ctx_t        = input + cache_read + cache_write
 *     ideal_write  = min(cache_write, max(0, ctx_t - ctx_{t-1}))     (growth only)
 *     ideal_read   = max(0, min(cache_read, min(ctx_t, CAP) - ideal_write - input))
 *   waste = rereads  (cache_read - ideal_read)   — long context, fixed by Compact / Fresh start
 *         + re-stores (cache_write - ideal_write) — cache expired or missed, fixed by
 *                                                   "compact first" on resume-after-idle
 * The clamp of ideal_read to the actual cache_read is agent-74's prototype's
 * (eff_score.py), kept so its baselines reproduce and the waste split never
 * goes negative. It makes a re-store's waste its full write weight rather than
 * write minus read, i.e. slightly generous to the ideal. 100% is unreachable
 * (no compaction cost, no rework), so the TREND with CAP held fixed is the
 * point.
 */
import type Database from 'better-sqlite3';

// ------------------------------------------------------------- weights ---

/** Relative weights per model, $/Mtok list prices used ONLY as ratios. */
export interface Weight {
  model: string;      // a model id prefix; the longest matching prefix wins
  input: number; output: number; cache_read: number;
  write_5m: number;   // cache-write multiplier of input, 5-minute TTL
  write_1h: number;   // cache-write multiplier of input, 1-hour TTL (also when not broken down)
}

export const DEFAULT_WEIGHTS: readonly Weight[] = Object.freeze([
  // 5.6 prices checked 2026-12-21 against Claude Code 2.1.354's own cost figures (list basis): same as 5.5.
  { model: 'claude-opus-5-6', input: 4, output: 20, cache_read: 0.2, write_5m: 1.25, write_1h: 2 },
  { model: 'claude-opus-5-5', input: 4, output: 20, cache_read: 0.2, write_5m: 1.25, write_1h: 2 },
  { model: 'claude-opus-5', input: 5, output: 25, cache_read: 0.5, write_5m: 1.25, write_1h: 2 },
  { model: 'claude-fable-5-2', input: 8, output: 40, cache_read: 0.2, write_5m: 1.25, write_1h: 2 },
  { model: 'claude-fable-5-1', input: 10, output: 50, cache_read: 1.0, write_5m: 1.25, write_1h: 2 },
  { model: 'claude-sonnet-5-6', input: 2, output: 10, cache_read: 0.1, write_5m: 1.25, write_1h: 2 },
  { model: 'claude-sonnet-5-5', input: 2, output: 10, cache_read: 0.1, write_5m: 1.25, write_1h: 2 },
  { model: 'claude-sonnet-5', input: 2, output: 10, cache_read: 0.2, write_5m: 1.25, write_1h: 2 },
  { model: 'claude-haiku-5-5', input: 0.1, output: 0.5, cache_read: 0.01, write_5m: 1.25, write_1h: 2 },
  { model: 'claude-haiku-4-5', input: 1, output: 5, cache_read: 0.1, write_5m: 1.25, write_1h: 2 },
]);

export function weightFor<W extends { model: string }>(model: string, table: readonly W[]): W | null {
  let best: W | null = null;
  for (const w of table) if (model.startsWith(w.model) && (!best || w.model.length > best.model.length)) best = w;
  return best;
}

// ---------------------------------------------------------------- rows ---

export interface Resp {
  msg_id: string; runner: string; account: string; session_id: string;
  agent_id: string | null; sidechain: number; agent_type: string | null;
  ts: number; model: string;
  input: number; output: number; cache_read: number; cache_write: number;
  cw_1h: number | null; cw_5m: number | null;
  tools: string[]; cwd: string | null; entrypoint: string | null;
}

export interface Parts { input: number; output: number; cache_read: number; cache_write: number; total: number }

/** Weighted use of one response, by token type, in wu (tokens × weight / 1e6). */
export function weighted(r: Pick<Resp, 'input' | 'output' | 'cache_read' | 'cache_write' | 'cw_1h' | 'cw_5m'>, w: Weight): Parts {
  let write: number;
  if (r.cw_1h == null && r.cw_5m == null) write = r.cache_write * w.input * w.write_1h;
  else {
    const h = r.cw_1h ?? 0;
    const m = r.cw_5m ?? 0;
    // Anything the breakdown does not account for is counted at the 1h rate.
    const rest = Math.max(0, r.cache_write - h - m);
    write = (h + rest) * w.input * w.write_1h + m * w.input * w.write_5m;
  }
  const p = { input: r.input * w.input / 1e6, output: r.output * w.output / 1e6, cache_read: r.cache_read * w.cache_read / 1e6, cache_write: write / 1e6, total: 0 };
  p.total = p.input + p.output + p.cache_read + p.cache_write;
  return p;
}

export const ctxOf = (r: Pick<Resp, 'input' | 'cache_read' | 'cache_write'>): number => r.input + r.cache_read + r.cache_write;

export interface Scored { r: Resp; parts: Parts; ctx: number; actual: number; ideal: number; rereads: number; restores: number }

/** The stream a response belongs to: a session's main thread, or one subagent. */
export const streamKey = (r: Pick<Resp, 'session_id' | 'agent_id'>): string => `${r.session_id}|${r.agent_id ?? 'main'}`;

/**
 * Replay responses (any order, any mix of streams) and score each. Responses
 * whose model has no weight are returned in `unknown`, never silently zero.
 */
export function replay(rows: Resp[], cap: number, table: readonly Weight[]): { scored: Scored[]; unknown: Map<string, number> } {
  const streams = new Map<string, Resp[]>();
  for (const r of rows) {
    const k = streamKey(r);
    if (!streams.has(k)) streams.set(k, []);
    streams.get(k)!.push(r);
  }
  const scored: Scored[] = [];
  const unknown = new Map<string, number>();
  for (const list of streams.values()) {
    list.sort((a, b) => a.ts - b.ts || (a.msg_id < b.msg_id ? -1 : 1));
    let prev = 0;
    for (const r of list) {
      const ctx = ctxOf(r);
      const w = weightFor(r.model, table);
      if (!w) { unknown.set(r.model || '(none)', (unknown.get(r.model || '(none)') ?? 0) + 1); prev = ctx; continue; }
      const parts = weighted(r, w);
      const writeRate = r.cache_write > 0 ? parts.cache_write / r.cache_write : w.input * w.write_1h / 1e6;
      const readRate = w.cache_read / 1e6;
      const idealW = Math.min(r.cache_write, Math.max(0, ctx - prev));
      const idealR = Math.max(0, Math.min(r.cache_read, Math.min(ctx, cap) - idealW - r.input));
      const fixed = parts.input + parts.output;
      const ideal = fixed + idealR * readRate + idealW * writeRate;
      scored.push({
        r, parts, ctx, actual: parts.total, ideal,
        rereads: (r.cache_read - idealR) * readRate,
        restores: (r.cache_write - idealW) * writeRate,
      });
      prev = ctx;
    }
  }
  return { scored, unknown };
}

export interface Eff { actual: number; ideal: number; rereads: number; restores: number; score: number | null }
export function sumEff(list: Iterable<Scored>): Eff {
  const e = { actual: 0, ideal: 0, rereads: 0, restores: 0, score: null as number | null };
  for (const s of list) { e.actual += s.actual; e.ideal += s.ideal; e.rereads += s.rereads; e.restores += s.restores; }
  e.score = e.actual > 0 ? e.ideal / e.actual : null;
  return e;
}

// ------------------------------------------------------------ settings ---

export interface UsageSettings {
  cap: number;                // the efficiency score's context cap
  nudge_ctx: number;          // nudge when a session's context is above this…
  nudge_active_min: number;   // …and it was active within this many minutes
  resume_idle_min: number;    // resume-after-idle: idle longer than this (cache TTL is 1h)…
  resume_ctx: number;         // …with a context above this
  pace_floor_pct: number;     // plan-window forecast: no colour below this utilization (%)…
  pace_red_pct: number;       // …red when the projected run-out is this share of the window early (%)
}

export const DEFAULT_SETTINGS: Readonly<UsageSettings> = Object.freeze({
  cap: 150_000, nudge_ctx: 200_000, nudge_active_min: 15, resume_idle_min: 60, resume_ctx: 100_000,
  pace_floor_pct: 25, pace_red_pct: 25,
});

const LIMITS: Record<keyof UsageSettings, [number, number]> = {
  cap: [10_000, 2_000_000], nudge_ctx: [10_000, 2_000_000], nudge_active_min: [1, 24 * 60],
  resume_idle_min: [5, 7 * 24 * 60], resume_ctx: [0, 2_000_000],
  pace_floor_pct: [0, 100], pace_red_pct: [1, 100],
};

/** Only known keys, only finite numbers inside sane bounds. Returns problems, not guesses. */
export function validateSettings(patch: Record<string, unknown>): { ok: Partial<UsageSettings>; problems: string[] } {
  const ok: Partial<UsageSettings> = {};
  const problems: string[] = [];
  for (const [k, v] of Object.entries(patch ?? {})) {
    if (!(k in LIMITS)) { problems.push(`unknown setting ${k}`); continue; }
    const n = Number(v);
    const [lo, hi] = LIMITS[k as keyof UsageSettings];
    if (!Number.isFinite(n) || n < lo || n > hi) { problems.push(`${k} must be between ${lo} and ${hi}`); continue; }
    ok[k as keyof UsageSettings] = Math.round(n);
  }
  return { ok, problems };
}

// -------------------------------------------------------------- nudges ---

export interface Meter {
  ctx: number | null; ctx_at: number | null; last_ts: number | null;
  /** The part of ctx a compaction can shrink (contextNow). Absent: all of ctx. */
  conversation?: number | null;
  /** When the last message was sent into the session, answered yet or not. */
  sent_ts?: number | null;
}

/** What casa's own event log knows of a session's compactions and messages. */
export interface SessionMarks {
  compactions: { ts: number; post: number | null }[];
  sent_ts: number | null;
}

/**
 * A session's context NOW. The last response's prompt size alone is wrong
 * twice: it is from before a compaction that nothing followed yet, and it
 * includes the fixed base of every request (system prompt, tools, CLAUDE.md:
 * ~110K for a manager), which no compaction removes. The base is learned from
 * the first response, and again from the first one after each compaction
 * (its prompt minus the compacted conversation). Mirrors runner/src/context.mjs.
 */
export function contextNow(main: { ts: number; ctx: number }[], compactions: SessionMarks['compactions']): { ctx: number | null; conversation: number | null } {
  let base = 0;
  let post: number | null = 0;       // the conversation when last known exactly, until the next response
  let ctx: number | null = null;
  let c = 0;
  const upTo = (ts: number) => { while (c < compactions.length && compactions[c]!.ts <= ts) post = compactions[c++]!.post ?? 0; };
  for (const r of main) {
    if (!(r.ctx > 0)) continue;       // a synthetic message carries no usage
    upTo(r.ts);
    if (post != null) { base = Math.max(0, r.ctx - post); post = null; }
    ctx = r.ctx;
  }
  upTo(Infinity);
  if (ctx == null) return { ctx: null, conversation: null };
  return post != null ? { ctx: base + post, conversation: post } : { ctx, conversation: Math.max(0, ctx - base) };
}

/** "Your context is big and you are still working": context > threshold AND active recently. */
export function nudgeFor(m: Meter, s: UsageSettings, now = Date.now()): { on: boolean; why: string | null } {
  if (m.ctx == null || m.last_ts == null) return { on: false, why: null };
  const active = now - m.last_ts <= s.nudge_active_min * 60_000;
  if (m.ctx > s.nudge_ctx && active) {
    return { on: true, why: `context ${Math.round(m.ctx / 1000)}K is over ${Math.round(s.nudge_ctx / 1000)}K and the session was active ${Math.max(0, Math.round((now - m.last_ts) / 60_000))} min ago` };
  }
  return { on: false, why: null };
}

/**
 * Resuming after the cache expired: the whole context is re-stored on the next
 * message. Only when compacting first would help: the CONVERSATION is over the
 * threshold, and nothing was sent since the idle spell (which already pays).
 */
export function resumeWarnFor(m: Meter, s: UsageSettings, now = Date.now()): { on: boolean; idle_min: number | null; why: string | null } {
  if (m.ctx == null || m.last_ts == null) return { on: false, idle_min: null, why: null };
  const idle = Math.floor((now - Math.max(m.last_ts, m.sent_ts ?? 0)) / 60_000);
  if (idle > s.resume_idle_min && (m.conversation ?? m.ctx) > s.resume_ctx) {
    return { on: true, idle_min: idle, why: `idle ${idle} min (the prompt cache lasts at most 60) with ${Math.round(m.ctx / 1000)}K of context: the next message re-stores all of it` };
  }
  return { on: false, idle_min: idle, why: null };
}

// ---------------------------------------------------------- burn rate ---

export interface Snap { ts: number; util: number; resets: number | null }

/**
 * Burn rate from the subscription's own utilization snapshots, within the
 * CURRENT window (same resetsAt). Two or more snapshots at least 10 minutes
 * apart, or it says why not. `util` is 0..1.
 */
export function burnRate(snaps: Snap[], now = Date.now()): {
  util: number | null; as_of: number | null; resets: number | null; per_hour: number | null; eta: number | null;
  limited_by: 'limit' | 'reset' | null; error: string | null;
} {
  const none = { util: null, as_of: null, resets: null, per_hour: null, eta: null, limited_by: null };
  if (!snaps.length) return { ...none, error: 'no utilization snapshot yet (they arrive only while a casa session runs)' };
  const s = [...snaps].sort((a, b) => a.ts - b.ts);
  const last = s.at(-1)!;
  const base = { util: last.util, as_of: last.ts, resets: last.resets };
  if (last.resets != null && last.resets * 1000 < now) return { ...base, per_hour: null, eta: null, limited_by: null, error: 'the window has reset since the last snapshot; current use is unknown' };
  const win = s.filter((x) => x.resets === last.resets);
  const first = win[0]!;
  const dt = last.ts - first.ts;
  if (win.length < 2 || dt < 10 * 60_000) return { ...base, per_hour: null, eta: null, limited_by: null, error: 'one snapshot in this window so far; a burn rate needs two, 10+ min apart' };
  const perHour = (last.util - first.util) / (dt / 3_600_000);
  if (perHour <= 0) return { ...base, per_hour: Math.max(0, perHour), eta: null, limited_by: 'reset', error: null };
  const etaLimit = last.ts + ((1 - last.util) / perHour) * 3_600_000;
  const reset = last.resets != null ? last.resets * 1000 : Infinity;
  return etaLimit < reset
    ? { ...base, per_hour: perHour, eta: etaLimit, limited_by: 'limit', error: null }
    : { ...base, per_hour: perHour, eta: null, limited_by: 'reset', error: null };
}

// ------------------------------------------------------------- projects ---

/**
 * The project a working directory belongs to, as a short name. Workers run in
 * worktrees, so the raw cwd names the worker, not the project:
 *   <...>/casa-runner/worktrees/<project>/<id>   (runner-owned; `.casa-runner` on
 *                                                 a home-dir layout; either separator)
 *   <repo>/.claude/worktrees/<name>              (Claude Code's own; the repo's name)
 * Anything else is the folder's own name. Case-folded so Windows paths merge.
 */
export function projectOf(cwd: string | null | undefined): string {
  if (!cwd) return '(unknown)';
  const runner = /[\\/]\.?casa-runner[\\/]worktrees[\\/]([^\\/]+)/i.exec(cwd);
  if (runner) return runner[1]!.toLowerCase();
  const inRepo = /^(.*?)[\\/]\.claude[\\/]worktrees(?:[\\/]|$)/i.exec(cwd);
  const root = (inRepo ? inRepo[1]! : cwd).replace(/[\\/]+$/, '');
  const name = root.split(/[\\/]/).pop() ?? '';
  return (name && !/^[a-z]:$/i.test(name) ? name : root || cwd).toLowerCase();
}

/** The first `n` groups, then one "Other (k projects)" row for the rest, so the shares add up to the whole. */
export function withRemainder(groups: any[], n: number, share: (x: number) => number | null): any[] {
  if (groups.length <= n + 1) return groups;
  const rest = groups.slice(n);
  const o = { key: `Other (${rest.length} projects)`, weighted: 0, actual: 0, ideal: 0, rereads: 0, restores: 0, responses: 0, sessions: 0, other: rest.length };
  for (const g of rest) {
    o.weighted += g.weighted; o.actual += g.actual; o.ideal += g.ideal; o.rereads += g.rereads; o.restores += g.restores;
    o.responses += g.responses; o.sessions += g.sessions ?? 0;
  }
  return [...groups.slice(0, n), { ...o, share: share(o.weighted), score: o.actual > 0 ? o.ideal / o.actual : null }];
}

// ------------------------------------------------------- pace forecast ---

/** Each plan window's length. */
export const WINDOW_MS = { five_hour: 5 * 3_600_000, seven_day: 7 * 86_400_000 } as const;
/** Before this share of the window has passed, the average pace is noise: never coloured. */
export const PACE_MIN_ELAPSED = 0.05;

export interface Forecast {
  tone: 'neutral' | 'amber' | 'red';
  /** false = too little use, or too early in the window, to say anything; `why` says which. */
  judged: boolean;
  why: string | null;
  /** When the window's average pace so far would hit 100% (ms), and how far before the reset (share of the window, and ms). */
  runout: number | null; early: number | null; early_ms: number | null;
}

/**
 * The pace forecast for one window: the average burn since the window opened
 * (util / elapsed), projected forward. Amber when that pace runs out before
 * the reset, red when it runs out `red` (share of the window) or more early;
 * neutral below `floor` utilization, before PACE_MIN_ELAPSED of the window, or
 * on pace to last. `at` is when `util` was measured, so pace and elapsed come
 * from the same instant. util is 0..1 (or 0..100), resets in epoch seconds.
 * The Usage view and the Claude list header both colour from this.
 */
export function paceForecast(util: number, resetsSec: number, windowMs: number, at: number,
  cfg: { floor: number; red: number } = { floor: DEFAULT_SETTINGS.pace_floor_pct / 100, red: DEFAULT_SETTINGS.pace_red_pct / 100 }): Forecast {
  const u = util <= 1 ? util : util / 100;
  const reset = resetsSec * 1000;
  const elapsed = Math.min(1, Math.max(0, (at - (reset - windowMs)) / windowMs));
  const quiet = (why: string): Forecast => ({ tone: 'neutral', judged: false, why, runout: null, early: null, early_ms: null });
  if (elapsed < PACE_MIN_ELAPSED) return quiet('too early in the window to forecast');
  if (u < cfg.floor) return quiet(`under ${Math.round(cfg.floor * 100)}% used, too little to forecast`);
  const runout = u >= 1 ? at : at + ((1 - u) * elapsed / u) * windowMs;
  const early = (reset - runout) / windowMs;
  const tone = early >= cfg.red ? 'red' : early > 0 ? 'amber' : 'neutral';
  return { tone, judged: true, why: null, runout, early, early_ms: early * windowMs };
}

export interface SnapRow { ts: number; five_hour_util: number | null; five_hour_resets: number | null; seven_day_util: number | null; seven_day_resets: number | null }

/**
 * Both windows of one account from its raw claude_ratelimits rows: what the
 * Usage view's account card and the Claude list header's machine chips show.
 */
type Win = ReturnType<typeof burnRate> & { forecast: Forecast | null; absent?: true };
export function windowsOf(rows: SnapRow[], now = Date.now(), s: Pick<UsageSettings, 'pace_floor_pct' | 'pace_red_pct'> = DEFAULT_SETTINGS): { five_hour: Win; seven_day: Win } {
  // A plan without a window (personal on Ultra since 2026-12-07: weekly only, no 5-hour window): readings
  // of the other window keep arriving, but none of this one since its last window reset (or ever). Then it
  // is `absent`: no numbers, no forecast, no error, because the window does not exist, which is not "no
  // data". A row carrying only one window is normal, so one such row alone never hides a live window.
  const one = (k: 'five_hour' | 'seven_day'): Win => {
    const o = k === 'five_hour' ? 'seven_day' : 'five_hour';
    const last = rows.reduce<SnapRow | null>((m, x) => (x[`${k}_util`] != null && (!m || x.ts >= m.ts) ? x : m), null);
    const gone = !last ? -Infinity : last[`${k}_resets`] != null ? last[`${k}_resets`]! * 1000 : Infinity;
    // Also absent when its last reading is long superseded by weekly-only readings even though that reading's
    // own window has not reset yet (the Ultra switch happens mid-window: the stale 5h 0% would show for up to 5 h).
    const after = last ? rows.filter((x) => x[`${k}_util`] == null && x[`${o}_util`] != null && x.ts > last.ts) : [];
    const superseded = after.length >= 2 && Math.max(...after.map((x) => x.ts)) - last!.ts >= 30 * 60_000;
    if (superseded || rows.some((x) => x[`${k}_util`] == null && x[`${o}_util`] != null && x.ts > gone)) {
      return { util: null, as_of: null, resets: null, per_hour: null, eta: null, limited_by: null, error: null, forecast: null, absent: true };
    }
    const w = burnRate(rows.filter((x) => x[`${k}_util`] != null).map((x) => ({ ts: x.ts, util: x[`${k}_util`]!, resets: x[`${k}_resets`] })), now);
    // A snapshot from before the reset says nothing about the window now: no forecast, no colour.
    const live = w.util != null && w.as_of != null && w.resets != null && w.resets * 1000 > now;
    return { ...w, forecast: live ? paceForecast(w.util!, w.resets!, WINDOW_MS[k], w.as_of!, { floor: s.pace_floor_pct / 100, red: s.pace_red_pct / 100 }) : null };
  };
  return { five_hour: one('five_hour'), seven_day: one('seven_day') };
}

// ------------------------------------------------------------- store ---

export type Source = 'casa' | 'cron' | 'interactive';

export class UsageStore {
  /** Bumped on every write; the aggregate cache keys on it. */
  version = 0;

  constructor(readonly db: Database.Database) {
    // Idempotent, like the rest of casa.db: CREATE … IF NOT EXISTS only.
    db.exec(`
      CREATE TABLE IF NOT EXISTS claude_usage (
        msg_id TEXT PRIMARY KEY, runner TEXT NOT NULL, account TEXT NOT NULL, session_id TEXT NOT NULL,
        agent_id TEXT, sidechain INTEGER NOT NULL DEFAULT 0, agent_type TEXT, ts INTEGER NOT NULL, model TEXT NOT NULL,
        input INTEGER NOT NULL, output INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL,
        cw_1h INTEGER, cw_5m INTEGER, tools TEXT NOT NULL DEFAULT '[]', cwd TEXT, entrypoint TEXT
      );
      CREATE INDEX IF NOT EXISTS claude_usage_ts ON claude_usage (ts);
      CREATE INDEX IF NOT EXISTS claude_usage_sess ON claude_usage (session_id, ts);
      CREATE TABLE IF NOT EXISTS claude_usage_sessions (
        runner TEXT NOT NULL, session_id TEXT NOT NULL, entrypoint TEXT, source TEXT, cwd TEXT,
        first_ts INTEGER, last_ts INTEGER, custom_title TEXT, agent_name TEXT, ai_title TEXT,
        PRIMARY KEY (runner, session_id)
      );
      CREATE TABLE IF NOT EXISTS claude_usage_scans (
        runner TEXT PRIMARY KEY, account TEXT NOT NULL, last_at INTEGER NOT NULL, files INTEGER, frames INTEGER NOT NULL DEFAULT 0,
        rows INTEGER NOT NULL DEFAULT 0, errors TEXT, pending_bytes INTEGER, more INTEGER NOT NULL DEFAULT 0
      );
      -- The relative weights, tunable without a deploy. Never money.
      CREATE TABLE IF NOT EXISTS claude_usage_weights (
        model TEXT PRIMARY KEY, input REAL NOT NULL, output REAL NOT NULL, cache_read REAL NOT NULL,
        write_5m REAL NOT NULL, write_1h REAL NOT NULL
      );
      CREATE TABLE IF NOT EXISTS claude_usage_settings (
        key TEXT PRIMARY KEY, value REAL NOT NULL, updated_at INTEGER NOT NULL, updated_by TEXT
      );
      -- Fresh start: the old session writes a handoff, a new one starts from it.
      CREATE TABLE IF NOT EXISTS claude_handoffs (
        id INTEGER PRIMARY KEY AUTOINCREMENT, old_id TEXT NOT NULL, new_id TEXT, state TEXT NOT NULL,
        requested_at INTEGER NOT NULL, after_seq INTEGER NOT NULL, by TEXT, detail TEXT
      );
      CREATE INDEX IF NOT EXISTS claude_handoffs_old ON claude_handoffs (old_id);
      CREATE INDEX IF NOT EXISTS claude_handoffs_new ON claude_handoffs (new_id);
    `);
    const seed = db.prepare('INSERT OR IGNORE INTO claude_usage_weights (model, input, output, cache_read, write_5m, write_1h) VALUES (?, ?, ?, ?, ?, ?)');
    for (const w of DEFAULT_WEIGHTS) seed.run(w.model, w.input, w.output, w.cache_read, w.write_5m, w.write_1h);
  }

  weights(): Weight[] { return this.db.prepare('SELECT * FROM claude_usage_weights ORDER BY model').all() as Weight[]; }

  setWeight(w: Weight): void {
    this.db.prepare(`INSERT INTO claude_usage_weights (model, input, output, cache_read, write_5m, write_1h) VALUES (@model, @input, @output, @cache_read, @write_5m, @write_1h)
      ON CONFLICT(model) DO UPDATE SET input = excluded.input, output = excluded.output, cache_read = excluded.cache_read, write_5m = excluded.write_5m, write_1h = excluded.write_1h`).run(w);
    this.version += 1;
  }

  settings(): UsageSettings {
    const s: UsageSettings = { ...DEFAULT_SETTINGS };
    for (const r of this.db.prepare('SELECT key, value FROM claude_usage_settings').all() as { key: string; value: number }[]) {
      if (r.key in s) (s as unknown as Record<string, number>)[r.key] = r.value;
    }
    return s;
  }

  setSettings(patch: Partial<UsageSettings>, by: string): void {
    const st = this.db.prepare(`INSERT INTO claude_usage_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by`);
    const now = Date.now();
    this.db.transaction(() => { for (const [k, v] of Object.entries(patch)) st.run(k, v, now, by); })();
    this.version += 1;
  }

  /**
   * Store one scan frame from a runner. Rows merge by message.id with the
   * runner's rule (per-field max, tools union), so a re-sent batch, a re-read
   * file or the same response split across two batches all land once.
   * Returns the session ids touched.
   */
  /**
   * `account` is the runner's default; `accountOf(sid)` names the account a
   * casa session actually ran on (a worker may be on another one,
   * runner/src/accounts.mjs), so its rows are counted against THAT account.
   */
  ingestScan(runner: string, account: string, f: { rows?: unknown[]; sessions?: unknown[]; stats?: Record<string, any> }, accountOf: (sid: string) => string | null = () => null): Set<string> {
    const touched = new Set<string>();
    const get = this.db.prepare('SELECT * FROM claude_usage WHERE msg_id = ?');
    const ins = this.db.prepare(`INSERT INTO claude_usage (msg_id, runner, account, session_id, agent_id, sidechain, agent_type, ts, model,
      input, output, cache_read, cache_write, cw_1h, cw_5m, tools, cwd, entrypoint)
      VALUES (@msg_id, @runner, @account, @session_id, @agent_id, @sidechain, @agent_type, @ts, @model,
      @input, @output, @cache_read, @cache_write, @cw_1h, @cw_5m, @tools, @cwd, @entrypoint)`);
    const upd = this.db.prepare(`UPDATE claude_usage SET input = @input, output = @output, cache_read = @cache_read, cache_write = @cache_write,
      cw_1h = @cw_1h, cw_5m = @cw_5m, tools = @tools, ts = @ts WHERE msg_id = @msg_id`);
    const sess = this.db.prepare(`INSERT INTO claude_usage_sessions (runner, session_id, entrypoint, source, cwd, first_ts, last_ts, custom_title, agent_name, ai_title)
      VALUES (@runner, @sid, @ent, @source, @cwd, @first, @last, @custom, @agent, @ai)
      ON CONFLICT(runner, session_id) DO UPDATE SET
        entrypoint = COALESCE(claude_usage_sessions.entrypoint, excluded.entrypoint),
        source = CASE WHEN claude_usage_sessions.source = 'casa' OR excluded.source = 'casa' THEN 'casa'
                      WHEN claude_usage_sessions.entrypoint IS NULL THEN excluded.source
                      ELSE claude_usage_sessions.source END,
        cwd = COALESCE(claude_usage_sessions.cwd, excluded.cwd),
        first_ts = MIN(COALESCE(claude_usage_sessions.first_ts, excluded.first_ts), COALESCE(excluded.first_ts, claude_usage_sessions.first_ts)),
        last_ts = MAX(COALESCE(claude_usage_sessions.last_ts, 0), COALESCE(excluded.last_ts, 0)),
        custom_title = COALESCE(excluded.custom_title, claude_usage_sessions.custom_title),
        agent_name = COALESCE(excluded.agent_name, claude_usage_sessions.agent_name),
        ai_title = COALESCE(excluded.ai_title, claude_usage_sessions.ai_title)`);
    const num = (x: unknown) => (Number.isFinite(Number(x)) && Number(x) > 0 ? Math.round(Number(x)) : 0);
    const numOrNull = (x: unknown) => (x == null || !Number.isFinite(Number(x)) ? null : Math.max(0, Math.round(Number(x))));
    const str = (x: unknown, n = 300) => (x == null ? null : String(x).slice(0, n));
    const mx = (a: number | null, b: number | null) => (a == null ? b : b == null ? a : Math.max(a, b));
    let rows = 0;
    this.db.transaction(() => {
      for (const raw of Array.isArray(f.rows) ? f.rows : []) {
        const x = raw as Record<string, any>;
        if (!x || typeof x.id !== 'string' || typeof x.sid !== 'string' || !x.sid) continue;
        const r = {
          msg_id: x.id.slice(0, 120), runner, account: accountOf(x.sid.slice(0, 80)) ?? account, session_id: x.sid.slice(0, 80),
          agent_id: str(x.agent, 80), sidechain: x.side ? 1 : 0, agent_type: str(x.atype, 80),
          ts: num(x.ts), model: String(x.model ?? '').slice(0, 80),
          input: num(x.in), output: num(x.out), cache_read: num(x.cr), cache_write: num(x.cw),
          cw_1h: numOrNull(x.w1h), cw_5m: numOrNull(x.w5m),
          tools: JSON.stringify(Array.isArray(x.tools) ? x.tools.map((t: unknown) => String(t).slice(0, 100)).slice(0, 50) : []),
          cwd: str(x.cwd, 500), entrypoint: str(x.ent, 40),
        };
        const old = get.get(r.msg_id) as (Omit<Resp, 'tools'> & { tools: string }) | undefined;
        if (!old) ins.run(r);
        else {
          upd.run({
            msg_id: r.msg_id,
            input: Math.max(old.input, r.input), output: Math.max(old.output, r.output),
            cache_read: Math.max(old.cache_read, r.cache_read), cache_write: Math.max(old.cache_write, r.cache_write),
            cw_1h: mx(old.cw_1h, r.cw_1h), cw_5m: mx(old.cw_5m, r.cw_5m),
            tools: JSON.stringify([...new Set([...JSON.parse(old.tools || '[]'), ...JSON.parse(r.tools)])]),
            ts: old.ts && r.ts ? Math.min(old.ts, r.ts) : old.ts || r.ts,
          });
        }
        touched.add(r.session_id);
        rows += 1;
      }
      for (const raw of Array.isArray(f.sessions) ? f.sessions : []) {
        const s = raw as Record<string, any>;
        if (!s || typeof s.sid !== 'string' || !s.sid) continue;
        const source: Source = s.source === 'casa' || s.source === 'cron' ? s.source : 'interactive';
        sess.run({
          runner, sid: s.sid.slice(0, 80), ent: str(s.ent, 40), source, cwd: str(s.cwd, 500),
          first: s.first ? num(s.first) : null, last: s.last ? num(s.last) : null,
          custom: str(s.custom, 200), agent: str(s.agent, 200), ai: str(s.ai, 200),
        });
        touched.add(s.sid);
      }
      const st = f.stats ?? {};
      this.db.prepare(`INSERT INTO claude_usage_scans (runner, account, last_at, files, frames, rows, errors, pending_bytes, more)
        VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)
        ON CONFLICT(runner) DO UPDATE SET account = excluded.account, last_at = excluded.last_at, files = excluded.files,
          frames = claude_usage_scans.frames + 1, rows = claude_usage_scans.rows + excluded.rows, errors = excluded.errors,
          pending_bytes = excluded.pending_bytes, more = excluded.more`)
        .run(runner, account, Date.now(), num(st.files), rows, JSON.stringify(Array.isArray(st.errors) ? st.errors.slice(0, 20).map((e: unknown) => String(e).slice(0, 200)) : []),
          num(st.pending_bytes), st.more ? 1 : 0);
    })();
    this.version += 1;
    return touched;
  }

  scans(): { runner: string; account: string; last_at: number; files: number; frames: number; rows: number; errors: string[]; pending_bytes: number; more: number }[] {
    return (this.db.prepare('SELECT * FROM claude_usage_scans').all() as any[]).map((r) => ({ ...r, errors: JSON.parse(r.errors || '[]') }));
  }

  /** One account's tokens by minute and model, from every machine, oldest first (src/allowance.ts). */
  spentByMinute(account: string, since: number): { ts: number; model: string; input: number; output: number; cache_read: number; cache_write: number; cw_1h: number; cw_5m: number }[] {
    // As weighted() counts one response: no breakdown at all is written at the 1-hour rate.
    return this.db.prepare(`SELECT ts / 60000 * 60000 AS ts, model, SUM(input) AS input, SUM(output) AS output, SUM(cache_read) AS cache_read,
        SUM(cache_write) AS cache_write, SUM(COALESCE(cw_1h, 0)) AS cw_1h, SUM(COALESCE(cw_5m, 0)) AS cw_5m
      FROM claude_usage WHERE account = ? AND ts >= ? GROUP BY ts / 60000, model ORDER BY 1`).all(account, since) as any[];
  }

  rowsSince(since: number, sessionId?: string): Resp[] {
    const q = sessionId
      ? this.db.prepare('SELECT * FROM claude_usage WHERE session_id = ? ORDER BY ts').all(sessionId)
      : this.db.prepare('SELECT * FROM claude_usage WHERE ts >= ? ORDER BY ts').all(since);
    return (q as any[]).map((r) => ({ ...r, tools: JSON.parse(r.tools || '[]') }));
  }

  sessionsMeta(): Map<string, { runner: string; entrypoint: string | null; source: Source; cwd: string | null; title: string | null; first_ts: number | null }> {
    const out = new Map();
    for (const r of this.db.prepare('SELECT * FROM claude_usage_sessions').all() as any[]) {
      out.set(r.session_id, { runner: r.runner, entrypoint: r.entrypoint, source: r.source, cwd: r.cwd, title: r.custom_title ?? r.agent_name ?? r.ai_title ?? null, first_ts: r.first_ts ?? null });
    }
    return out;
  }

  // ---------------------------------------------------------- handoffs ---
  addHandoff(oldId: string, afterSeq: number, by: string): number {
    return Number(this.db.prepare("INSERT INTO claude_handoffs (old_id, state, requested_at, after_seq, by) VALUES (?, 'writing', ?, ?, ?)")
      .run(oldId, Date.now(), afterSeq, by).lastInsertRowid);
  }
  pendingHandoff(oldId: string): { id: number; old_id: string; after_seq: number; by: string } | null {
    return (this.db.prepare("SELECT * FROM claude_handoffs WHERE old_id = ? AND state IN ('writing', 'running') ORDER BY id DESC LIMIT 1").get(oldId) as any) ?? null;
  }
  setHandoff(id: number, patch: { state: string; new_id?: string | null; detail?: string | null }): void {
    this.db.prepare('UPDATE claude_handoffs SET state = ?, new_id = COALESCE(?, new_id), detail = ? WHERE id = ?').run(patch.state, patch.new_id ?? null, patch.detail ?? null, id);
  }
  handoffsOf(id: string): { from: string | null; to: string[]; writing: boolean } {
    const from = this.db.prepare("SELECT old_id FROM claude_handoffs WHERE new_id = ? LIMIT 1").get(id) as { old_id: string } | undefined;
    const to = (this.db.prepare("SELECT new_id FROM claude_handoffs WHERE old_id = ? AND new_id IS NOT NULL ORDER BY id").all(id) as { new_id: string }[]).map((r) => r.new_id);
    const writing = !!this.pendingHandoff(id);
    return { from: from?.old_id ?? null, to, writing };
  }
}

// ---------------------------------------------------------- aggregates ---

const median = (xs: number[]): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

/** At most `n` points, keeping each bucket's peak, so a spike is never averaged away. */
export function downsample(points: [number, number][], n = 48): [number, number][] {
  if (points.length <= n) return points;
  const out: [number, number][] = [];
  const size = points.length / n;
  for (let i = 0; i < n; i++) {
    const slice = points.slice(Math.floor(i * size), Math.floor((i + 1) * size));
    if (!slice.length) continue;
    out.push(slice.reduce((a, b) => (b[1] > a[1] ? b : a)));
  }
  return out;
}

export interface AccountInfo { account: string; runner: string; machine: string | null; online: boolean; snaps5: Snap[]; snaps7: Snap[] }

export class UsageService {
  private cache: { key: string; value: unknown } | null = null;

  constructor(readonly store: UsageStore, readonly deps: {
    tz: string;
    /** casa's own session index: id -> true for sessions casa started or took over. */
    casaIds: () => Set<string>;
    /** `accounts`: every account the runner may use, in any order (no default). */
    runners: () => { id: string; accounts: string[]; machine: string | null; online: boolean }[];
    snaps: (account: string, since: number) => SnapRow[];
    /** casa's event log of a session (compactions, last message). Absent: none known. */
    marks?: (sid: string) => SessionMarks;
  }) {}

  private marksOf(sid: string): SessionMarks { return this.deps.marks?.(sid) ?? { compactions: [], sent_ts: null }; }

  private parts(ts: number): { day: string; dow: number; hour: number } {
    const f = new Intl.DateTimeFormat('en-CA', { timeZone: this.deps.tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23', weekday: 'short' });
    const p = Object.fromEntries(f.formatToParts(new Date(ts)).map((x) => [x.type, x.value]));
    return { day: `${p.year}-${p.month}-${p.day}`, dow: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(String(p.weekday)), hour: Number(p.hour) % 24 };
  }

  private bucketCache = new Map<number, { day: string; dow: number; hour: number }>();
  bucket(ts: number) {
    const h = Math.floor(ts / 3_600_000);
    let b = this.bucketCache.get(h);
    if (!b) { b = this.parts(h * 3_600_000); this.bucketCache.set(h, b); if (this.bucketCache.size > 20_000) this.bucketCache.clear(); }
    return b;
  }

  sourceOf(sid: string, meta: Map<string, { source: Source }>, casa: Set<string>): Source {
    if (casa.has(sid)) return 'casa';
    return meta.get(sid)?.source ?? 'interactive';
  }

  /** Everything the Usage view shows. */
  overview(o: { days?: number; now?: number } = {}) {
    const now = o.now ?? Date.now();
    const days = Math.min(90, Math.max(1, Math.round(o.days ?? 7)));
    const key = `${this.store.version}|${days}|${Math.floor(now / 60_000)}`;
    if (!o.now && this.cache?.key === key) return this.cache.value as ReturnType<UsageService['compute']>;
    const v = this.compute(days, now);
    if (!o.now) this.cache = { key, value: v };
    return v;
  }

  private compute(days: number, now: number) {
    const settings = this.store.settings();
    const weights = this.store.weights();
    const since = now - days * 86_400_000;
    const weekSince = now - 7 * 86_400_000;
    const rows = this.store.rowsSince(Math.min(since, weekSince));
    const meta = this.store.sessionsMeta();
    const casa = this.deps.casaIds();
    const { scored: all, unknown } = replay(rows, settings.cap, weights);
    const scored = all.filter((s) => s.r.ts >= since);
    const today = this.bucket(now).day;

    const problems: { level: 'error' | 'warn'; text: string }[] = [];
    const scans = this.store.scans();
    const runners = this.deps.runners();
    for (const r of runners) {
      const s = scans.find((x) => x.runner === r.id);
      if (!s) problems.push({ level: 'error', text: `${r.machine ?? r.id} (${r.accounts.join(', ')}) has never sent usage: its runner predates the scanner, or the scanner is off. Its use is missing from every number below.` });
      else {
        const age = now - s.last_at;
        if (age > 20 * 60_000) problems.push({ level: 'error', text: `${r.machine ?? r.id}'s scanner last reported ${Math.round(age / 60_000)} min ago${r.online ? '' : ' (runner offline)'}: anything since is missing.` });
        if (s.more) problems.push({ level: 'warn', text: `${r.machine ?? r.id} is still backfilling: ${(s.pending_bytes / 1e6).toFixed(0)} MB of transcripts not read yet.` });
        for (const e of s.errors) problems.push({ level: 'warn', text: `${r.machine ?? r.id} could not read ${e}` });
      }
    }
    for (const [m, n] of unknown) problems.push({ level: 'warn', text: `${n} response${n === 1 ? '' : 's'} on model ${m} have no relative weight and are left out of weighted use and the score (add one in settings).` });

    // --------------------------------------------------- totals & groups
    const add = (map: Map<string, any>, k: string, s: Scored, extra?: (g: any) => void) => {
      let g = map.get(k);
      if (!g) { g = { key: k, weighted: 0, actual: 0, ideal: 0, rereads: 0, restores: 0, responses: 0 }; map.set(k, g); }
      g.weighted += s.actual; g.actual += s.actual; g.ideal += s.ideal; g.rereads += s.rereads; g.restores += s.restores; g.responses += 1;
      extra?.(g);
      return g;
    };
    const total = { input: 0, output: 0, cache_read: 0, cache_write: 0, total: 0 };
    const tokens = { input: 0, output: 0, cache_read: 0, cache_write: 0 };
    const bySession = new Map<string, any>();
    const byProject = new Map<string, any>();
    const bySource = new Map<string, any>();
    const byModel = new Map<string, any>();
    const byTool = new Map<string, any>();
    const byDay = new Map<string, any>();
    const byAccount = new Map<string, any>();
    const byAgentType = new Map<string, any>();
    const byAgentModel = new Map<string, any>();
    const heat = Array.from({ length: 7 }, () => Array(24).fill(0) as number[]);
    let sideW = 0;
    for (const s of scored) {
      const r = s.r;
      for (const k of ['input', 'output', 'cache_read', 'cache_write', 'total'] as const) total[k] += s.parts[k];
      tokens.input += r.input; tokens.output += r.output; tokens.cache_read += r.cache_read; tokens.cache_write += r.cache_write;
      const m = meta.get(r.session_id);
      const project = m?.cwd ?? r.cwd ?? '(unknown)';
      const src = this.sourceOf(r.session_id, meta, casa);
      add(bySession, r.session_id, s, (g) => {
        g.project ??= project; g.source ??= src; g.account ??= r.account; g.runner ??= r.runner;
        g.first = Math.min(g.first ?? r.ts, r.ts); g.last = Math.max(g.last ?? 0, r.ts);
        if (!r.agent_id) { (g.curve ??= []).push([r.ts, s.ctx]); }
        if (r.sidechain) g.sub = (g.sub ?? 0) + s.actual;
      });
      add(byProject, projectOf(project), s, (g) => { (g.sessions ??= new Set()).add(r.session_id); });
      add(bySource, src, s);
      add(byModel, r.model, s);
      const tools = r.tools.length ? r.tools : ['(no tool call)'];
      for (const t of tools) {
        let g = byTool.get(t);
        if (!g) { g = { key: t, weighted: 0, calls: 0 }; byTool.set(t, g); }
        g.weighted += s.actual / tools.length; g.calls += 1;
      }
      const b = this.bucket(r.ts);
      add(byDay, b.day, s);
      if (b.dow >= 0) heat[b.dow]![b.hour]! += s.actual;
      add(byAccount, r.account, s);
      if (r.sidechain) { sideW += s.actual; add(byAgentType, r.agent_type ?? '(unnamed)', s); add(byAgentModel, r.model, s); }
    }

    // Fixed overhead of a fresh session: the context of its FIRST main-thread
    // response (system prompt, tools, CLAUDE.md, memory). Only sessions that
    // began inside the window, so a long-running one is not misread.
    const firstCtx = new Map<string, { ts: number; ctx: number }>();
    // Idle wakes: a main-thread response after more than resume_idle_min of
    // silence with the previous context above resume_ctx — the cache had
    // expired, so it re-stored everything. "Compact first" is the lever.
    const lastMain = new Map<string, { ts: number; ctx: number }>();
    const wakeSessions = new Set<string>();
    let wakes = 0;
    let wakeW = 0;
    for (const s of [...scored].sort((a, b) => a.r.ts - b.r.ts)) {
      if (s.r.agent_id) continue;
      const sid = s.r.session_id;
      if (!firstCtx.has(sid)) firstCtx.set(sid, { ts: s.r.ts, ctx: s.ctx });
      const prev = lastMain.get(sid);
      if (prev && s.r.ts - prev.ts > settings.resume_idle_min * 60_000 && prev.ctx > settings.resume_ctx) {
        wakes += 1; wakeW += s.actual; wakeSessions.add(sid);
      }
      lastMain.set(sid, { ts: s.r.ts, ctx: s.ctx });
    }
    const fresh = [...firstCtx.entries()].filter(([sid, f]) => (meta.get(sid)?.first_ts ?? f.ts) >= since).map(([, f]) => f.ctx);
    const wakeSessW = scored.filter((s) => wakeSessions.has(s.r.session_id)).reduce((a, s) => a + s.actual, 0);
    const T = total.total || 0;
    const share = (x: number) => (T > 0 ? x / T : null);
    const finish = (g: any) => ({ ...g, share: share(g.weighted), score: g.actual > 0 ? g.ideal / g.actual : null, sessions: g.sessions instanceof Set ? g.sessions.size : g.sessions });
    const sortW = (m: Map<string, any>) => [...m.values()].sort((a, b) => b.weighted - a.weighted).map(finish);

    const sessions = sortW(bySession).map((g) => {
      const ctxs = (g.curve ?? []).map((p: [number, number]) => p[1]);
      return {
        id: g.key, title: meta.get(g.key)?.title ?? null, project: g.project, source: g.source, account: g.account, runner: g.runner,
        weighted: g.weighted, share: g.share, score: g.score, responses: g.responses, first: g.first, last: g.last,
        rereads: g.rereads, restores: g.restores,
        peak_ctx: ctxs.length ? Math.max(...ctxs) : null, median_ctx: median(ctxs), sub_share: g.weighted > 0 ? (g.sub ?? 0) / g.weighted : 0,
        in_casa: casa.has(g.key),
        curve: downsample(g.curve ?? []),
      };
    });
    const top10 = sessions.slice(0, 10).reduce((a, s) => a + s.weighted, 0);

    // ---------------------------------------------------- accounts
    const allWeek = all.filter((s) => s.r.ts >= weekSince);
    const acctsOf = (r: { accounts: string[] }) => r.accounts;
    const accounts = [...new Set([...runners.flatMap(acctsOf), ...byAccount.keys()])].map((account) => {
      const rs = runners.filter((r) => acctsOf(r).includes(account));
      const wins = windowsOf(this.deps.snaps(account, now - 8 * 86_400_000), now, settings);
      const mine = allWeek.filter((s) => s.r.account === account);
      const wToday = mine.filter((s) => this.bucket(s.r.ts).day === today).reduce((a, s) => a + s.actual, 0);
      const wWeek = mine.reduce((a, s) => a + s.actual, 0);
      const wHour = mine.filter((s) => s.r.ts >= now - 3_600_000).reduce((a, s) => a + s.actual, 0);
      // An account none of whose runners has ever reported has NO data, which
      // is not the same as zero use: null, so the page draws a dash and the
      // problem above it says why.
      const reported = rs.some((r) => scans.some((x) => x.runner === r.id)) || mine.length > 0;
      return {
        account, machines: rs.map((r) => r.machine ?? r.id), online: rs.some((r) => r.online), reported,
        ...wins,
        weighted_today: reported ? wToday : null, weighted_week: reported ? wWeek : null, weighted_last_hour: reported ? wHour : null,
        efficiency: (() => { const e = sumEff(mine); return { score: e.score, rereads: e.actual ? e.rereads / e.actual : null, restores: e.actual ? e.restores / e.actual : null }; })(),
      };
    });

    const eff = sumEff(scored);
    const dayList = [...byDay.values()].sort((a, b) => (a.key < b.key ? -1 : 1)).map((g) => ({
      day: g.key, weighted: g.weighted, responses: g.responses,
      score: g.actual ? g.ideal / g.actual : null, rereads: g.actual ? g.rereads / g.actual : null, restores: g.actual ? g.restores / g.actual : null,
    }));

    return {
      generated: now, days, tz: this.deps.tz,
      settings, weights,
      problems,
      scans: scans.map((s) => ({ runner: s.runner, account: s.account, last_at: s.last_at, files: s.files, rows: s.rows, more: !!s.more })),
      totals: { responses: scored.length, weighted: total, tokens },
      efficiency: {
        cap: settings.cap, score: eff.score,
        rereads: eff.actual ? eff.rereads / eff.actual : null, restores: eff.actual ? eff.restores / eff.actual : null,
        by_day: dayList,
      },
      accounts,
      sessions: sessions.slice(0, 25), session_count: sessions.length,
      top10_share: share(top10), top1_share: sessions[0]?.share ?? null,
      projects: withRemainder(sortW(byProject), 15, share),
      sources: sortW(bySource),
      models: sortW(byModel),
      tools: [...byTool.values()].sort((a, b) => b.weighted - a.weighted).slice(0, 15).map((g) => ({ ...g, share: share(g.weighted) })),
      agent_types: sortW(byAgentType).slice(0, 10),
      agent_models: sortW(byAgentModel),
      fresh_overhead: { median: median(fresh), n: fresh.length, p90: fresh.length ? [...fresh].sort((a, b) => a - b)[Math.floor(0.9 * (fresh.length - 1))] : null },
      idle_wakes: {
        idle_min: settings.resume_idle_min, ctx: settings.resume_ctx,
        wakes, sessions: wakeSessions.size, wake_share: share(wakeW), session_share: share(wakeSessW),
      },
      subagent_share: share(sideW),
      heatmap: heat,
    };
  }

  /**
   * A cheap digest per session for the team panel: context now, weighted use,
   * last activity. One replay per session, not the account-wide meter.
   */
  brief(ids: string[]): Record<string, { ctx: number | null; weighted: number; responses: number; last_ts: number } | null> {
    const settings = this.store.settings();
    const weights = this.store.weights();
    const out: Record<string, { ctx: number | null; weighted: number; responses: number; last_ts: number } | null> = {};
    for (const id of ids) {
      const rows = this.store.rowsSince(0, id);
      if (!rows.length) { out[id] = null; continue; }
      const { scored } = replay(rows, settings.cap, weights);
      const main = scored.filter((s) => !s.r.agent_id);
      out[id] = {
        ctx: contextNow(main.map((s) => ({ ts: s.r.ts, ctx: s.ctx })), this.marksOf(id).compactions).ctx,
        weighted: scored.reduce((a, s) => a + s.actual, 0),
        responses: rows.length,
        last_ts: Math.max(...rows.map((r) => r.ts)),
      };
    }
    return out;
  }

  /**
   * The live meter for one session: context, weighted use per hour, its share
   * of today and of the last 7 days (its account's), its own score, and the
   * nudge and resume-after-idle states against the stored thresholds.
   */
  meter(sessionId: string, now = Date.now()) {
    const settings = this.store.settings();
    const weights = this.store.weights();
    const rows = this.store.rowsSince(0, sessionId);
    const base = { session_id: sessionId, settings, generated: now };
    if (!rows.length) {
      return { ...base, ok: false as const, error: 'No usage recorded for this session yet. The runner\'s scanner reports every ~15 s; if this persists, the scanner is not running or not reaching casa.' };
    }
    const account = rows[0]!.account;
    const { scored, unknown } = replay(rows, settings.cap, weights);
    const main = scored.filter((s) => !s.r.agent_id);
    const lastMain = main.at(-1) ?? null;
    const last_ts = Math.max(...rows.map((r) => r.ts));
    const eff = sumEff(scored);
    const hour = scored.filter((s) => s.r.ts >= now - 3_600_000).reduce((a, s) => a + s.actual, 0);
    // The account's denominators: today (house time) and the last 7 days.
    const acct = replay(this.store.rowsSince(now - 7 * 86_400_000).filter((r) => r.account === account), settings.cap, weights).scored;
    const today = this.bucket(now).day;
    const accToday = acct.filter((s) => this.bucket(s.r.ts).day === today).reduce((a, s) => a + s.actual, 0);
    const accWeek = acct.reduce((a, s) => a + s.actual, 0);
    const mineToday = scored.filter((s) => this.bucket(s.r.ts).day === today).reduce((a, s) => a + s.actual, 0);
    const mineWeek = scored.filter((s) => s.r.ts >= now - 7 * 86_400_000).reduce((a, s) => a + s.actual, 0);
    const marks = this.marksOf(sessionId);
    const m: Meter = { ...contextNow(main.map((s) => ({ ts: s.r.ts, ctx: s.ctx })), marks.compactions), ctx_at: lastMain?.r.ts ?? null, last_ts, sent_ts: marks.sent_ts };
    return {
      ...base, ok: true as const, account,
      ctx: m.ctx, conversation: m.conversation, ctx_at: m.ctx_at, last_ts,
      peak_ctx: main.length ? Math.max(...main.map((s) => s.ctx)) : null,
      responses: rows.length,
      weighted: eff.actual, per_hour: hour,
      share_today: accToday > 0 ? mineToday / accToday : null,
      share_week: accWeek > 0 ? mineWeek / accWeek : null,
      score: eff.score, rereads: eff.actual ? eff.rereads / eff.actual : null, restores: eff.actual ? eff.restores / eff.actual : null,
      unknown_models: [...unknown.entries()].map(([model, n]) => ({ model, n })),
      curve: downsample(main.map((s) => [s.r.ts, s.ctx] as [number, number]), 60),
      nudge: nudgeFor(m, settings, now),
      resume: resumeWarnFor(m, settings, now),
    };
  }
}

/** What the old session is asked to write for a Fresh start. Shown in its log as a normal prompt. */
export const HANDOFF_PROMPT = [
  'Fresh start requested from casa. Do not continue the task and do not use any tools.',
  'Write a handoff for a NEW session that will pick this work up with none of this conversation:',
  'the goal, what is done, what is in progress, the exact next steps, files and commands that matter,',
  'decisions made and why, and anything that must not be redone or undone.',
  'Be complete but tight. Put the whole handoff between <handoff> and </handoff>.',
].join(' ');

/** The handoff text from the old session's reply, or null if it did not write one. */
export function extractHandoff(text: string): string | null {
  const m = /<handoff>([\s\S]*?)<\/handoff>/i.exec(String(text ?? ''));
  const body = m?.[1]?.trim();
  return body ? body.slice(0, 60_000) : null;
}
