/**
 * Retention for the stored chat history (claude_events): messages older than
 * CASA_CLAUDE_EVENT_KEEP_DAYS (default 30, 0 = keep forever) are deleted from
 * FINISHED chats (Devon, 2026-12-28). The transcripts on the runners are never
 * touched. docs/ops/ct117-disk.md section 4 has the numbers.
 *
 * FINISHED (isFinished) means ALL of:
 *   1. no process is open: status is not starting, running, waiting or idle;
 *   2. it is over, not merely closed: archived, OR handed off / rotated to a
 *      successor (read-only from then on), OR a worker whose team state is
 *      done, failed, stopped or merged. So a chat or a project's manager that
 *      is still in the list is NOT finished, however long its process has been
 *      closed (it resumes on the next message), and neither is a worker that
 *      is lost, blocked, working, asking or waiting;
 *   3. nothing waits on it: no open question or approval, no held message, no
 *      worker question, no pending auto-resume, no hand off in progress;
 *   4. every session under it (its workers, and theirs) is finished too.
 *
 * KEPT in a finished chat, whatever its age:
 *   - the newest event of every kind, so also the newest event of all. That
 *     one carries MAX(seq), from which append() numbers the next event: a
 *     sequence number is never used twice;
 *   - every compaction note, and the last message that was sent (usageMarks).
 * Every other table is left alone (sessions with their reports, turns, usage,
 * rate limits, hand offs). Attached files: src/claude-file-retention.ts.
 *
 * NO WAY BACK IN. casa drops a replayed runner event by its id (hasEvent), and
 * a deleted row's id is gone. claude_event_purges therefore keeps, per
 * session, the newest runner time among the deleted rows: a runner frame for
 * that session no newer than that is acked and not stored (purgedReplay). A
 * runner sends its events in order, so one casa never received is always newer.
 */
import type Database from 'better-sqlite3';
import { FINISHED_STATES } from './claude-archive.js';

/** Rows looked at in one go; each batch is its own short transaction. */
export const PURGE_BATCH = 200;
/** The rest between two batches, so requests are served in between. */
const PAUSE_MS = 25;
/** The first run after a start (never on the startup path), then daily. */
const FIRST_MS = 10 * 60_000;
const DAY_MS = 86_400_000;

/** Called from ClaudeStore's constructor, beside the other migrations. */
export function migrateRetention(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS claude_event_purges (
    session_id TEXT PRIMARY KEY, first_seq INTEGER NOT NULL, runner_ts INTEGER, rows INTEGER NOT NULL,
    keep_days INTEGER NOT NULL, purged_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS claude_sessions_parent ON claude_sessions (parent_id);`);
}

/** claude.ts TEAM_UNFINISHED (importing it would make an import cycle). */
const TEAM_UNFINISHED = ['working', 'asking', 'waiting'];
const list = (xs: readonly string[]) => xs.map((x) => `'${x}'`).join(', ');

/** Point 2 of the definition, for the row called `s` (or NEW / OLD in a trigger): over, not merely closed. Never NULL. */
export const overSql = (s: string) => `(${s}.archived = 1 OR ${s}.moved_to IS NOT NULL OR ${s}.rotated_to IS NOT NULL
      OR (${s}.parent_id IS NOT NULL AND COALESCE(${s}.team_state, '') IN (${list(FINISHED_STATES)})))`;

/** The session with everything under it, as `tree(id)`. Join it with CROSS JOIN: SQLite otherwise reads every session for each tree (110 ms on CT117). */
export const TREE_SQL = 'WITH RECURSIVE tree(id) AS (SELECT ? UNION SELECT c.id FROM claude_sessions c JOIN tree t ON c.parent_id = t.id)';

/** Why a session at or under `sid` is unfinished (the definition at the top), its own reason first; no row when all are finished. */
const UNFINISHED_SQL = `${TREE_SQL}
  SELECT why, id FROM (SELECT s.id AS id, CASE
    WHEN s.status IN ('starting', 'running', 'waiting', 'idle') THEN 'a process is open'
    WHEN s.status NOT IN ('done', 'error', 'fault', 'lost') THEN 'unknown status'
    WHEN s.parent_id IS NOT NULL AND COALESCE(s.team_state, '') IN (${list(TEAM_UNFINISHED)}) THEN 'worker not finished'
    WHEN NOT ${overSql('s')} THEN CASE WHEN s.parent_id IS NULL THEN 'still in the chat list' ELSE 'worker not finished' END
    WHEN s.team_wait > 0 OR s.resume_state IS NOT NULL
      OR EXISTS (SELECT 1 FROM claude_pending p WHERE p.session_id = s.id)
      OR EXISTS (SELECT 1 FROM claude_queue q WHERE q.session_id = s.id AND q.state IN ('queued', 'sending'))
      OR EXISTS (SELECT 1 FROM claude_handoffs h WHERE h.state IN ('writing', 'running') AND s.id IN (h.old_id, h.new_id, h.writer_id, h.card_id))
      THEN 'something waits on it' END AS why
    FROM tree t CROSS JOIN claude_sessions s ON s.id = t.id) WHERE why IS NOT NULL ORDER BY id = ? DESC LIMIT 1`;

/** Null when this chat is over, with everything under it; otherwise why it is not. */
export function whyUnfinished(db: Database.Database, sid: string): string | null {
  if (!db.prepare('SELECT 1 FROM claude_sessions WHERE id = ?').get(sid)) return 'unknown chat';
  const r = db.prepare(UNFINISHED_SQL).get(sid, sid) as { why: string; id: string } | undefined;
  return !r ? null : r.id === sid ? r.why : 'a session under it is not finished';
}

/** Is this chat over, with everything under it? */
export function isFinished(db: Database.Database, sid: string): boolean { return whyUnfinished(db, sid) === null; }

/** What a walk down one session has met so far, newest first. */
interface Walk { before: number; kinds: Set<string>; sent: boolean }
const newWalk = (): Walk => ({ before: Number.MAX_SAFE_INTEGER, kinds: new Set(), sent: false });

/**
 * One batch of one session: reads PURGE_BATCH rows below `w.before`, newest
 * first, and deletes those older than `cutoff` that nothing needs. Newest
 * first, so the first row met of a kind IS the last of its kind; an event
 * that arrives between two batches is newer than all of them.
 */
function purgeBatch(db: Database.Database, sid: string, cutoff: number, keepDays: number, w: Walk, now: number): { deleted: number; end: boolean } {
  const rows = db.prepare(`SELECT seq, ts, kind, eid IS NOT NULL AS runner,
      CASE kind WHEN 'note' THEN body LIKE '%"compact":{%' WHEN 'user' THEN body NOT LIKE '%"command":true%' ELSE 0 END AS mark
    FROM claude_events WHERE session_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?`)
    .all(sid, w.before, PURGE_BATCH) as { seq: number; ts: number; kind: string; runner: number; mark: number }[];
  const gone: typeof rows = [];
  for (const r of rows) {
    w.before = r.seq;
    const lastOfKind = !w.kinds.has(r.kind);
    w.kinds.add(r.kind);
    const lastSent = r.kind === 'user' && !!r.mark && !w.sent;
    if (lastSent) w.sent = true;
    if (r.ts < cutoff && !lastOfKind && !lastSent && !(r.kind === 'note' && r.mark)) gone.push(r);
  }
  if (gone.length) {
    const del = db.prepare('DELETE FROM claude_events WHERE session_id = ? AND seq = ?');
    for (const r of gone) del.run(sid, r.seq);
    const runnerTs = gone.reduce<number | null>((m, r) => (r.runner ? Math.max(m ?? r.ts, r.ts) : m), null);
    db.prepare(`INSERT INTO claude_event_purges (session_id, first_seq, runner_ts, rows, keep_days, purged_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (session_id) DO UPDATE SET first_seq = MIN(first_seq, excluded.first_seq), rows = rows + excluded.rows,
      runner_ts = NULLIF(MAX(COALESCE(runner_ts, 0), COALESCE(excluded.runner_ts, 0)), 0), keep_days = excluded.keep_days, purged_at = excluded.purged_at`)
      .run(sid, gone.at(-1)!.seq, runnerTs, gone.length, keepDays, now);
  }
  return { deleted: gone.length, end: rows.length < PURGE_BATCH };
}

/**
 * One full pass. Every batch asks again whether its session is still
 * finished, in the same transaction as the delete, so a chat reopened during
 * the pass is left alone from that moment.
 */
export async function purgeEvents(db: Database.Database, keepDays: number, o: { now?: number; pause?: () => Promise<unknown>; stop?: () => boolean } = {}): Promise<{ events: number; sessions: number }> {
  const out = { events: 0, sessions: 0 };
  if (!(keepDays > 0)) return out;
  const now = o.now ?? Date.now();
  const cutoff = now - keepDays * DAY_MS;
  const pause = o.pause ?? (() => new Promise((r) => { setTimeout(r, PAUSE_MS).unref?.(); }));
  const old = db.prepare('SELECT id FROM claude_sessions WHERE created_at < ? ORDER BY created_at').all(cutoff) as { id: string }[];
  for (const { id: sid } of old) {
    const w = newWalk();
    let n = 0;
    for (;;) {
      if (o.stop?.()) return out;
      const r = db.transaction(() => (isFinished(db, sid) ? purgeBatch(db, sid, cutoff, keepDays, w, now) : null)).immediate();
      if (!r) break;
      n += r.deleted; out.events += r.deleted;
      await pause();
      if (r.end) break;
    }
    if (n) out.sessions += 1;
  }
  return out;
}

/** A runner frame that repeats an event already deleted (see NO WAY BACK IN). */
export function purgedReplay(db: Database.Database, sid: string, ts: number): boolean {
  const r = db.prepare('SELECT runner_ts FROM claude_event_purges WHERE session_id = ?').get(sid) as { runner_ts: number | null } | undefined;
  return r?.runner_ts != null && ts <= r.runner_ts;
}

/** The line the chat shows where its deleted messages were, at the first freed seq; null when nothing was deleted. */
export function purgeLine(db: Database.Database, sid: string): { seq: number; ts: number; e: Record<string, unknown> } | null {
  const r = db.prepare('SELECT first_seq, keep_days, purged_at FROM claude_event_purges WHERE session_id = ?').get(sid) as { first_seq: number; keep_days: number; purged_at: number } | undefined;
  return r ? { seq: r.first_seq, ts: r.purged_at, e: { k: 'note', purged: true, text: `Older messages were deleted after ${r.keep_days} day${r.keep_days === 1 ? '' : 's'}.` } } : null;
}

/** The daily run. Errors are logged and end that run only; the next day tries again. Returns a stop function. */
export function startEventPurge(db: Database.Database, keepDays: number, log: { info(m: string): void; error(m: string): void }, o: { firstMs?: number; everyMs?: number } = {}): () => void {
  if (!(keepDays > 0)) {
    log[keepDays === 0 ? 'info' : 'error'](`claude: chat history is kept forever (CASA_CLAUDE_EVENT_KEEP_DAYS=${keepDays})`);
    return () => {};
  }
  return startDaily(async (stop) => {
    const t = Date.now();
    try {
      const r = await purgeEvents(db, keepDays, { stop });
      log.info(`claude: deleted ${r.events} message event(s) older than ${keepDays} days from ${r.sessions} finished chat(s) in ${Math.round((Date.now() - t) / 1000)} s`);
    } catch (e) {
      log.error(`claude: deleting old chat history FAILED, will try again in a day: ${(e as Error)?.message ?? e}`);
    }
  }, o);
}

/** Runs `job` (which logs its own errors) some minutes after a start, then daily, never twice at once. Returns a stop function. */
export function startDaily(job: (stop: () => boolean) => Promise<void>, o: { firstMs?: number; everyMs?: number } = {}): () => void {
  let running = false, stopped = false;
  const run = async () => {
    if (running || stopped) return;
    running = true;
    try { await job(() => stopped); } finally { running = false; }
  };
  const first = setTimeout(() => { void run(); }, o.firstMs ?? FIRST_MS);
  const daily = setInterval(() => { void run(); }, o.everyMs ?? DAY_MS);
  first.unref?.(); daily.unref?.();
  return () => { stopped = true; clearTimeout(first); clearInterval(daily); };
}
