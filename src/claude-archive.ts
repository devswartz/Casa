/**
 * Archive, hide and delete on the Claude page (Devon, 2026-12-01: "there
 * seems to be no way to archive or delete projects or chats").
 *
 *   archive   a casa session, or a manager and its WHOLE tree (workers are
 *             listed under their manager, so they go with it). Anything live
 *             is stopped first through the team code's own paths: `stop_worker`
 *             for workers (the runner stops sub-workers children-first and
 *             tells nobody, since the manager is going too) and `close` for
 *             the top session. Reversible from the Archived filter.
 *   hide      a project, keyed by (runner, project) in claude_projects. The
 *             runner's config still decides what EXISTS; hiding only takes it
 *             out of casa's lists and the new-session picker.
 *   delete    only from the Archived filter. Removes casa's OWN records for a
 *             session or tree. Never touches a transcript on any machine.
 *
 * What delete does, table by table (every table keyed by a session id):
 *   claude_sessions        rows deleted.
 *   claude_events          rows deleted (casa's copy of the log).
 *   claude_event_purges    rows deleted (src/claude-retention.ts: what was deleted for its age).
 *   claude_pending         rows deleted.
 *   claude_files           rows deleted, and casa's stored copies of those
 *                          attachments under <data>/claude-files (a file that
 *                          src/claude-file-retention.ts removed has only a row).
 *   claude_turns           KEPT, session_id set to DELETED_SID: per-turn usage
 *                          is history, and session_id is NOT NULL, so the link
 *                          is replaced rather than nulled.
 *   claude_ratelimits      KEPT, session_id set to NULL (nullable column).
 *   claude_usage(_sessions) untouched: the scanner's mirror of transcripts that
 *                          still exist (and would be re-read anyway). This is
 *                          what the Usage view's totals are computed from.
 *   claude_handoffs        untouched: each row is shared with the session on
 *                          the other side, and the handoff document view
 *                          already copes with a source that is gone.
 *   claude_hidden          untouched: keyed by terminal transcript, not casa.
 *   claude_deleted         one tombstone per deleted id. Without it the
 *                          transcript would reappear as a "terminal session"
 *                          (the runner's list leaves out only ids casa owns),
 *                          and its usage would be re-attributed from casa to
 *                          the terminal.
 */
import type Database from 'better-sqlite3';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { SessionRow } from './claude.js';

/** What claude_turns.session_id becomes once its session is deleted. */
export const DELETED_SID = 'deleted';

/** Worker states still running (claude.ts TEAM_ACTIVE; a type-only import keeps this file out of an import cycle). */
const TEAM_ACTIVE = ['working', 'asking'];
/** Statuses with a process still open on the runner (claude.ts LIVE). */
const LIVE = ['starting', 'running', 'waiting', 'idle'];

/** The schema this feature adds. Called from ClaudeStore's constructor, beside the repo_url migration. */
export function migrateArchive(db: Database.Database): void {
  const pc = new Set((db.prepare('PRAGMA table_info(claude_projects)').all() as { name: string }[]).map((c) => c.name));
  for (const [n, t] of [['hidden', 'INTEGER NOT NULL DEFAULT 0'], ['hidden_at', 'INTEGER'], ['hidden_by', 'TEXT']]) if (!pc.has(n!)) db.exec(`ALTER TABLE claude_projects ADD COLUMN ${n} ${t}`);
  db.exec(`CREATE TABLE IF NOT EXISTS claude_deleted (
    id TEXT PRIMARY KEY, runner TEXT NOT NULL, title TEXT, deleted_at INTEGER NOT NULL, deleted_by TEXT
  )`);
}

// ------------------------------------------------------------- sessions ---

/** A top session and every member of its team (workers, sub-managers), top first. */
export function treeOf(db: Database.Database, row: SessionRow): SessionRow[] {
  const members = db.prepare(`SELECT * FROM claude_sessions WHERE root_id = ? AND parent_id IS NOT NULL AND id != ? ORDER BY depth, created_at`).all(row.id, row.id) as SessionRow[];
  return [row, ...members];
}

const isActiveWorker = (m: SessionRow) => !!m.parent_id
  && (TEAM_ACTIVE.includes(String(m.team_state)) || ['starting', 'running', 'waiting'].includes(m.status));

/**
 * What archiving `row` would do: every id that will be archived, the workers
 * that are still working (each gets `stop_worker`), and whether the top
 * session's own process is open (it gets `close`). The confirmation's numbers.
 */
export function archivePlan(db: Database.Database, row: SessionRow) {
  const tree = treeOf(db, row);
  const workers = tree.filter(isActiveWorker);
  return {
    ids: tree.map((s) => s.id),
    members: tree.length - 1,
    workers: workers.map((w) => ({ id: w.id, title: w.title, state: w.team_state, status: w.status })),
    live: LIVE.includes(row.status),
  };
}

export function setArchived(db: Database.Database, ids: string[], archived: boolean): void {
  const st = db.prepare('UPDATE claude_sessions SET archived = ? WHERE id = ?');
  db.transaction(() => { for (const id of ids) st.run(archived ? 1 : 0, id); })();
}

/** Ids casa has deleted: still "casa's" for the runner's terminal list and for usage attribution. */
export function deletedIds(db: Database.Database): string[] {
  return (db.prepare('SELECT id FROM claude_deleted').all() as { id: string }[]).map((r) => r.id);
}

/**
 * Removes casa's own records of a session tree (see the table at the top).
 * One transaction; the attachment files go after it commits.
 */
export function deleteTree(db: Database.Database, filesDir: string, row: SessionRow, by: string) {
  const tree = treeOf(db, row);
  const ids = tree.map((s) => s.id);
  const q = ids.map(() => '?').join(', ');
  const files = (db.prepare(`SELECT id FROM claude_files WHERE session_id IN (${q})`).all(...ids) as { id: string }[]).map((r) => r.id);
  const counts = db.transaction(() => {
    const tomb = db.prepare('INSERT OR REPLACE INTO claude_deleted (id, runner, title, deleted_at, deleted_by) VALUES (?, ?, ?, ?, ?)');
    const now = Date.now();
    for (const s of tree) tomb.run(s.id, s.runner, s.title, now, by);
    db.prepare(`DELETE FROM claude_event_purges WHERE session_id IN (${q})`).run(...ids);
    return {
      sessions: db.prepare(`DELETE FROM claude_sessions WHERE id IN (${q})`).run(...ids).changes,
      events: db.prepare(`DELETE FROM claude_events WHERE session_id IN (${q})`).run(...ids).changes,
      pending: db.prepare(`DELETE FROM claude_pending WHERE session_id IN (${q})`).run(...ids).changes,
      files: db.prepare(`DELETE FROM claude_files WHERE session_id IN (${q})`).run(...ids).changes,
      turns_unlinked: db.prepare(`UPDATE claude_turns SET session_id = ? WHERE session_id IN (${q})`).run(DELETED_SID, ...ids).changes,
      ratelimits_unlinked: db.prepare(`UPDATE claude_ratelimits SET session_id = NULL WHERE session_id IN (${q})`).run(...ids).changes,
    };
  })();
  for (const f of files) { try { rmSync(join(filesDir, f), { force: true }); } catch { /* the row is gone; a stray file is harmless */ } }
  return { ids, ...counts };
}

/** How long a finished agent job stays out of the Archive, so its agent can read the result first. */
export const AGENT_JOB_GRACE_MS = 2 * 60_000;

/**
 * Agent jobs (SessionRow.spawned_by) to archive now: top sessions (never a
 * project's top manager: it is standing, and message_project only finds
 * unarchived managers) that are
 * idle or done, quiet for AGENT_JOB_GRACE_MS, with nothing pending (an ask
 * waits for Devon in Needs-you) and no worker still working.
 */
export function agentJobsDone(db: Database.Database, now = Date.now()): string[] {
  return (db.prepare(`SELECT s.id FROM claude_sessions s WHERE s.spawned_by IS NOT NULL AND s.archived = 0 AND s.parent_id IS NULL AND s.role IS NOT 'manager'
    AND s.status IN ('idle', 'done') AND s.last_activity <= ?
    AND NOT EXISTS (SELECT 1 FROM claude_pending p WHERE p.session_id = s.id)
    AND NOT EXISTS (SELECT 1 FROM claude_sessions w WHERE w.root_id = s.id AND w.parent_id IS NOT NULL
      AND (w.team_state IN (${TEAM_ACTIVE.map(() => '?').join(', ')}) OR w.status IN ('starting', 'running', 'waiting')))`)
    .all(now - AGENT_JOB_GRACE_MS, ...TEAM_ACTIVE) as { id: string }[]).map((r) => r.id);
}

/** Worker states that mean the work is over. NOT 'lost' (needs a decision), 'rotated' or 'blocked'. */
export const FINISHED_STATES = ['done', 'failed', 'stopped', 'merged'];

/**
 * Finished workers / sub-managers quiet for `days` days: what the bulk
 * "archive old" archives. Hide-only (archived = 1, like any archive). A row
 * qualifies only when it is a worker (parent_id set, so never a top manager
 * or a phone chat), its team_state is finished, its process is not open, it
 * has nothing pending, and nothing under it is unfinished (a sub-manager with
 * a live team is kept). Lost/error rows with an unfinished state are kept.
 */
export function oldFinishedWorkers(db: Database.Database, days: number, now = Date.now()): SessionRow[] {
  const all = db.prepare(`SELECT s.*, (SELECT COUNT(*) FROM claude_pending p WHERE p.session_id = s.id) AS pending FROM claude_sessions s WHERE s.archived = 0 AND s.parent_id IS NOT NULL`).all() as SessionRow[];
  const done = (m: SessionRow) => FINISHED_STATES.includes(String(m.team_state)) && !LIVE.includes(m.status) && !(m.pending > 0);
  const byId = new Map(all.map((m) => [m.id, m]));
  const blocked = new Set<string>();   // ancestors of anything unfinished
  for (const m of all) {
    if (done(m)) continue;
    for (let p = m.parent_id, n = 0; p && n < 50 && !blocked.has(p); p = byId.get(p)?.parent_id ?? null, n += 1) blocked.add(p);
  }
  const cutoff = now - days * 86_400_000;
  return all.filter((m) => done(m) && !blocked.has(m.id) && m.last_activity < cutoff);
}

// ------------------------------------------------------------- projects ---

export interface HiddenProject { runner: string; project: string; hidden_at: number | null; hidden_by: string | null }

export function hiddenProjects(db: Database.Database): HiddenProject[] {
  return db.prepare('SELECT runner, project, hidden_at, hidden_by FROM claude_projects WHERE hidden = 1 ORDER BY hidden_at DESC').all() as HiddenProject[];
}

/** Hides or restores a project. Never touches its other settings. */
export function setProjectHidden(db: Database.Database, runner: string, project: string, hidden: boolean, by: string): void {
  db.prepare(`INSERT INTO claude_projects (runner, project, hidden, hidden_at, hidden_by) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (runner, project) DO UPDATE SET hidden = excluded.hidden, hidden_at = excluded.hidden_at, hidden_by = excluded.hidden_by`)
    .run(runner, project, hidden ? 1 : 0, hidden ? Date.now() : null, hidden ? by : null);
}

/**
 * The overview as the page sees it: each runner's projects without the hidden
 * ones (so the picker, the machine popover and Hand off's targets lose them),
 * and the hidden list beside it. Sessions are NOT filtered: a session in a
 * hidden project stays visible until it is archived itself.
 */
export function withHiddenProjects<T extends { runners: { id: string; projects: { name: string }[] }[] }>(db: Database.Database, ov: T): T & { hidden_projects: HiddenProject[] } {
  const hidden = hiddenProjects(db);
  if (!hidden.length) return { ...ov, hidden_projects: [] };
  const key = new Set(hidden.map((h) => `${h.runner}\u0000${h.project}`));
  return {
    ...ov,
    runners: ov.runners.map((r) => ({ ...r, projects: (r.projects ?? []).filter((p) => !key.has(`${r.id}\u0000${p.name}`)) })),
    hidden_projects: hidden,
  };
}

// ------------------------------------------------------------ stopping ---

/** The slice of ClaudeHub that stopping a tree uses (a fake in tests). */
export interface StopHub {
  store: { get(id: string): SessionRow | null; events(sid: string, after?: number): { seq: number; e: Record<string, unknown> }[]; lastSeq(sid: string): number };
  online(runner: string): boolean;
  /** The runner's advertised feature flags ([] while offline). */
  features(runner: string): string[];
  request<T = unknown>(runner: string, op: string, args: Record<string, unknown>): Promise<T>;
  stopWorker(row: SessionRow): Promise<unknown>;
  ingest(row: SessionRow, eid: string | null, ts: number, e: Record<string, unknown>): number;
}

/** A top manager on a runner that can retire it outright (op `stop_manager`, feature `retire1`). */
export const canRetire = (hub: Pick<StopHub, 'features'>, row: SessionRow): boolean =>
  row.role === 'manager' && !row.parent_id && hub.features(row.runner).includes('retire1');

/**
 * Stops what archiving `row` would leave running. A top manager on a runner
 * with `retire1` gets ONE op, `stop_manager`: the runner stops its active
 * workers (telling nobody), closes it, and marks its team retired so no
 * worker report can resume it. Otherwise, the older path: each still-working
 * worker through `stop_worker` (Devon's own Stop: the runner stops its
 * sub-workers children-first; a worker already stopped by its parent answers
 * "already"), then the top session through `close` (and the caller runs
 * watchForWake). Throws on the first failure, so nothing is archived on a
 * half-known state.
 */
export async function stopTree(hub: StopHub, row: SessionRow, plan: ReturnType<typeof archivePlan>): Promise<{ stopped: number; closed: boolean; mark: number; retired: boolean }> {
  if (canRetire(hub, row)) {
    const r = await hub.request<{ stopped?: number; closed?: boolean }>(row.runner, 'stop_manager', { sid: row.id, why: 'archived by Devon' });
    return { stopped: Number(r?.stopped) || 0, closed: !!r?.closed, mark: 0, retired: true };
  }
  let stopped = 0;
  for (const w of plan.workers) {
    const cur = hub.store.get(w.id);
    if (!cur) continue;
    await hub.stopWorker(cur);
    stopped += 1;
  }
  // The newest seq, not the last of a capped read: past one page that was an old event, and every later 'running' read as a wake.
  const mark = hub.store.lastSeq(row.id);
  let closed = false;
  if (plan.live || stopped) {
    await hub.request(row.runner, 'close', { sid: row.id });
    closed = true;
  }
  return { stopped, closed, mark, retired: false };
}

/**
 * ONLY for a runner without `retire1`. The runner (team.mjs) tells a manager
 * "worker X was stopped" when Devon stops a worker, and wake() RESUMES a
 * closed manager to deliver it, ~1.5 s later (wakeDebounceMs). An older
 * runner has no op that stops a top manager outright, so casa watches for
 * that wake on a manager it has just archived and closes it again on sight,
 * with a note in its log saying so. Racy by nature; `stop_manager` replaces it.
 */
export function watchForWake(hub: StopHub, row: SessionRow, mark: number, o: { ms?: number; every?: number } = {}): Promise<boolean> {
  const until = Date.now() + (o.ms ?? 10_000);
  return new Promise((resolve) => {
    const tick = async () => {
      if (!hub.store.get(row.id)) return resolve(false); // deleted meanwhile: nothing left to guard
      const woke = hub.store.events(row.id, mark).some((x) => (x.e.k === 'user' && x.e.by === 'team') || (x.e.k === 'status' && ['starting', 'running'].includes(String(x.e.status))));
      if (woke) {
        const cur = hub.store.get(row.id) ?? row;
        try {
          await hub.request(row.runner, 'close', { sid: row.id });
          hub.ingest(cur, null, Date.now(), { k: 'note', level: 'warn', text: 'The runner woke this archived manager to report its stopped workers; casa closed it again.' });
        } catch (err) {
          hub.ingest(cur, null, Date.now(), { k: 'note', level: 'error', text: `This archived manager was woken by its runner and casa could not close it: ${(err as Error).message}` });
        }
        return resolve(true);
      }
      if (Date.now() > until) return resolve(false);
      setTimeout(tick, o.every ?? 100).unref?.();
    };
    void tick();
  });
}
