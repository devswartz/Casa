/**
 * Clean-up of the files attached to chats (<data>/claude-files, table
 * claude_files): deleted once every chat that uses them has been FINISHED for
 * CASA_CLAUDE_FILE_KEEP_DAYS (default 30, 0 = keep forever). Devon,
 * 2026-12-31. It runs like the message retention beside it
 * (src/claude-retention.ts) and shares its meaning of "finished".
 *
 * WHEN a chat finished (finishedAt) is the LATEST of, over the chat and every
 * session under it:
 *   - over_at: when it became over (archived, handed off, or a worker's state
 *     became done/failed/stopped/merged). Triggers on claude_sessions keep it,
 *     so no code path can forget: set on becoming over, cleared on reopening,
 *     and not moved when a finished worker is later archived with its manager;
 *   - last_activity: the last event of any kind.
 * Sessions that were over before over_at existed: workers and handed-off chats
 * use last_activity (finishing is itself an event). For a chat that was just
 * archived nothing recorded when, so its 30 days start at the migration.
 *
 * WHO uses a file: the session in its row, and any session with an event that
 * shows it (an id that merely appears in some printed text, such as a folder
 * listing, shows nothing). All of them must be finished and past the limit. An unknown
 * session, status or time means keep. A hand off is not a use by itself: the
 * successor counts when it shows the file.
 *
 * NEVER TOUCHED: anything outside claude-files, so not the Library (it stores
 * its own copy, src/library.ts), and in claude-files anything that is not a
 * plain file named by a row: files with no row are only counted, links and
 * files with a second hard link are kept.
 *
 * The row stays, with removed_at, so the chat can say "File removed after 30
 * days" and a runner's replay cannot bring the file back (addFile). It is
 * marked first and the file deleted after the commit: a crash in between
 * leaves a marked file, which the next run deletes. Any database or disk error
 * ends the run.
 */
import type Database from 'better-sqlite3';
import { lstatSync, readdirSync, unlinkSync, type Stats } from 'node:fs';
import { join } from 'node:path';
import { TREE_SQL, overSql, startDaily, whyUnfinished } from './claude-retention.js';

const DAY_MS = 86_400_000;
const PAUSE_MS = 25;
/** After the message retention's first run (10 min after a start), then daily. */
const FIRST_MS = 20 * 60_000;
/** The most files one run deletes; the rest waits for the next day. */
export const MAX_FILES_PER_RUN = 2000;
/** Files handled, and event rows read, between two rests. */
const FILE_BATCH = 50;
const EVENT_BATCH = 2000;
const NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const IDS = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

/** What the chat shows in the file's place. */
export const FILE_GONE = (days: number | null) => `File removed after ${days ?? 30} day${days === 1 ? '' : 's'}`;

/** Called from ClaudeStore's constructor, after every other column of claude_sessions it reads exists. */
export function migrateFileRetention(db: Database.Database, now = Date.now()): void {
  const has = (t: string, c: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).some((x) => x.name === c);
  const clock = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";
  db.transaction(() => {
    if (!has('claude_files', 'removed_at')) db.exec('ALTER TABLE claude_files ADD COLUMN removed_at INTEGER; ALTER TABLE claude_files ADD COLUMN removed_days INTEGER;');
    if (!has('claude_sessions', 'over_at')) {
      db.exec('ALTER TABLE claude_sessions ADD COLUMN over_at INTEGER');
      db.prepare(`UPDATE claude_sessions AS s SET over_at = CASE WHEN s.archived = 1 AND NOT ${overSql('s').replace('s.archived = 1', '0')} THEN ? ELSE s.last_activity END WHERE ${overSql('s')}`).run(now);
    }
    // Made again at every start, so they always follow overSql.
    db.exec(`DROP TRIGGER IF EXISTS claude_over_new; DROP TRIGGER IF EXISTS claude_over_set; DROP TRIGGER IF EXISTS claude_over_clear;
      CREATE TRIGGER claude_over_new AFTER INSERT ON claude_sessions WHEN ${overSql('NEW')} AND NEW.over_at IS NULL
        BEGIN UPDATE claude_sessions SET over_at = ${clock} WHERE id = NEW.id; END;
      CREATE TRIGGER claude_over_set AFTER UPDATE OF archived, moved_to, rotated_to, parent_id, team_state ON claude_sessions WHEN ${overSql('NEW')} AND NOT ${overSql('OLD')}
        BEGIN UPDATE claude_sessions SET over_at = ${clock} WHERE id = NEW.id; END;
      CREATE TRIGGER claude_over_clear AFTER UPDATE OF archived, moved_to, rotated_to, parent_id, team_state ON claude_sessions WHEN NOT ${overSql('NEW')} AND OLD.over_at IS NOT NULL
        BEGIN UPDATE claude_sessions SET over_at = NULL WHERE id = NEW.id; END;`);
  }).immediate();
}

/** When a finished chat finished; null when that is not known for it or for a session under it. */
export function finishedAt(db: Database.Database, sid: string): number | null {
  const r = db.prepare(`${TREE_SQL} SELECT MAX(MAX(s.over_at, s.last_activity)) AS at, SUM(COALESCE(s.over_at, 0) <= 0 OR s.last_activity <= 0) AS unknown
    FROM tree t CROSS JOIN claude_sessions s ON s.id = t.id`).get(sid) as { at: number | null; unknown: number | null };
  return r.unknown === 0 ? r.at : null;
}

/** Why this chat keeps its files (`keep`), or since when it no longer needs them (`at`). */
type Verdict = { keep: string; at?: undefined } | { keep: null; at: number };
function verdict(db: Database.Database, sid: string, cutoff: number): Verdict {
  const why = whyUnfinished(db, sid);
  if (why) return { keep: `chat not finished: ${why}` };
  const at = finishedAt(db, sid);
  if (at === null) return { keep: 'finish time unknown' };
  return at > cutoff ? { keep: 'finished too recently' } : { keep: null, at };
}

interface FileRow { id: string; session_id: string; size: number; created_at: number; removed_at: number | null }
export interface Tally { files: number; bytes: number }
export interface Due { id: string; session_id: string; bytes: number; finished: number; users: string[] }
export interface FilePlan {
  /** Everything in the folder now, and what is due for deletion. */
  disk: Tally; due: Due[]; dueBytes: number;
  /** Rows whose file stays, by reason. */
  kept: Record<string, Tally>;
  /** Entries in the folder with no row: never deleted. */
  orphans: Tally;
  /** Files marked as removed that are still there (a run that was cut off). */
  leftovers: { id: string; bytes: number }[];
}

/** A plain file of that name directly in the folder; null when there is none. Never follows a link. */
function look(dir: string, id: string): Stats | null {
  return lstatSync(join(dir, id), { throwIfNoEntry: false }) ?? null;
}
const notPlain = (id: string, st: Stats) => (!NAME.test(id) || !st.isFile() ? 'not a plain file' : st.nlink > 1 ? 'linked from elsewhere' : null);

/** Which of `ids` the events above `after` name, by session. Reads one batch; `last` is where the next one starts, `end` when there is none. */
function scanUses(db: Database.Database, ids: ReadonlySet<string>, uses: Map<string, Set<string>>, after: number): { last: number; end: boolean } {
  const top = (db.prepare('SELECT MAX(rowid) AS n FROM claude_events').get() as { n: number | null }).n ?? 0;
  const last = Math.min(top, after + EVENT_BATCH);
  const rows = db.prepare(`SELECT session_id, body FROM claude_events WHERE rowid > ? AND rowid <= ?
    AND (instr(body, '"fid":"') OR instr(body, '"files":["') OR instr(body, '"images":["'))`).all(after, last) as { session_id: string; body: string }[];
  for (const r of rows) for (const id of r.body.match(IDS) ?? []) {
    if (!ids.has(id)) continue;
    if (!uses.has(id)) uses.set(id, new Set());
    uses.get(id)!.add(r.session_id);
  }
  return { last: Math.max(after, last), end: last >= top };
}

interface RunOpts { now?: number; pause?: () => Promise<unknown>; stop?: () => boolean; maxFiles?: number }
const rest = () => new Promise((r) => { setTimeout(r, PAUSE_MS).unref?.(); });

/** What a run would do, without changing anything: the dry run, and the first half of every real run. */
export async function planFiles(db: Database.Database, dir: string, keepDays: number, o: RunOpts = {}): Promise<FilePlan & { uses: Map<string, Set<string>>; scanned: number }> {
  if (!(keepDays > 0)) throw new Error(`keep days must be above 0, not ${keepDays}`);
  const cutoff = (o.now ?? Date.now()) - keepDays * DAY_MS;
  const pause = o.pause ?? rest;
  if (!lstatSync(dir).isDirectory()) throw new Error(`${dir} is not a folder`);
  const kept: Record<string, Tally> = {};
  const keep = (why: string, bytes: number) => { const k = (kept[why] ??= { files: 0, bytes: 0 }); k.files += 1; k.bytes += bytes; };
  const disk: Tally = { files: 0, bytes: 0 }, orphans: Tally = { files: 0, bytes: 0 };
  const leftovers: FilePlan['leftovers'] = [];
  // The folder is read before the rows: a file is written before its row, so one that arrives meanwhile may count as an orphan, never as due.
  const onDisk = new Map<string, Stats>();
  let n = 0;
  for (const name of readdirSync(dir)) {
    const st = look(dir, name);
    if (st) { onDisk.set(name, st); disk.files += 1; disk.bytes += st.size; }
    if (++n % 1000 === 0) await pause();
  }
  const rows = db.prepare('SELECT id, session_id, size, created_at, removed_at FROM claude_files').all() as FileRow[];
  const verdicts = new Map<string, Verdict>();
  const of = (sid: string) => { let v = verdicts.get(sid); if (!v) verdicts.set(sid, v = verdict(db, sid, cutoff)); return v; };
  const maybe: (Due & { created: number })[] = [];
  n = 0;
  for (const r of rows) {
    if (++n % 500 === 0) await pause();
    const st = onDisk.get(r.id);
    onDisk.delete(r.id);
    const odd = st && notPlain(r.id, st);
    if (r.removed_at != null) { if (st) { if (odd) keep(odd, st.size); else leftovers.push({ id: r.id, bytes: st.size }); } continue; }
    if (!st) { keep('missing from the disk', 0); continue; }
    if (odd) { keep(odd, st.size); continue; }
    const v = of(r.session_id);
    if (v.keep !== null) { keep(v.keep, st.size); continue; }
    if (r.created_at > cutoff) { keep('finished too recently', st.size); continue; }
    maybe.push({ id: r.id, session_id: r.session_id, bytes: st.size, finished: v.at, users: [r.session_id], created: r.created_at });
  }
  for (const st of onDisk.values()) { orphans.files += 1; orphans.bytes += st.size; }
  // Who else names them.
  const uses = new Map<string, Set<string>>();
  let scanned = 0;
  if (maybe.length) {
    const ids = new Set(maybe.map((m) => m.id));
    for (;;) {
      if (o.stop?.()) break;
      const s = scanUses(db, ids, uses, scanned);
      scanned = s.last;
      if (s.end) break;
      await pause();
    }
  }
  const due: Due[] = [];
  for (const { created, ...m } of maybe) {
    const users = [...new Set([m.session_id, ...(uses.get(m.id) ?? [])])];
    const others = users.slice(1).map(of);
    if (others.some((v) => v.keep !== null)) { keep('also used by a chat that still needs it', m.bytes); continue; }
    due.push({ ...m, users, finished: Math.max(m.finished, created, ...others.map((v) => v.at ?? 0)) });
  }
  due.sort((a, b) => a.finished - b.finished);
  return { disk, due, dueBytes: due.reduce((s, d) => s + d.bytes, 0), kept, orphans, leftovers, uses, scanned };
}

export interface FileRun extends Tally { chats: number; waiting: number; plan: FilePlan }

/**
 * One run. Each file is asked about again in the transaction that marks it, so
 * a chat reopened during the run keeps what is left of its files.
 */
export async function purgeFiles(db: Database.Database, dir: string, keepDays: number, o: RunOpts & { unlink?: (path: string) => void } = {}): Promise<FileRun> {
  const now = o.now ?? Date.now();
  const cutoff = now - keepDays * DAY_MS;
  const pause = o.pause ?? rest;
  const unlink = o.unlink ?? unlinkSync;
  const plan = await planFiles(db, dir, keepDays, o);
  const max = o.maxFiles ?? MAX_FILES_PER_RUN;
  const out: FileRun = { files: 0, bytes: 0, chats: 0, waiting: 0, plan };
  const chats = new Set<string>();
  const ids = new Set(plan.due.map((d) => d.id));
  let scanned = plan.scanned, n = 0;
  const remove = (id: string): boolean => {
    const st = look(dir, id);
    if (!st || notPlain(id, st)) return false;
    unlink(join(dir, id));
    out.files += 1; out.bytes += st.size;
    return true;
  };
  try {
    for (const l of plan.leftovers.slice(0, max)) {
      if (o.stop?.()) return out;
      remove(l.id);
      if (++n % FILE_BATCH === 0) await pause();
    }
    const mark = db.prepare('UPDATE claude_files SET removed_at = ?, removed_days = ? WHERE id = ? AND removed_at IS NULL');
    for (const d of plan.due) {
      if (o.stop?.()) return out;
      if (out.files >= max) break;
      const ok = db.transaction(() => {
        // Events written since the scan.
        for (;;) { const s = scanUses(db, ids, plan.uses, scanned); scanned = s.last; if (s.end) break; }
        const users = new Set([d.session_id, ...(plan.uses.get(d.id) ?? [])]);
        for (const sid of users) if (verdict(db, sid, cutoff).keep !== null) return false;
        const st = look(dir, d.id);
        return !!st && !notPlain(d.id, st) && mark.run(now, keepDays, d.id).changes === 1;
      }).immediate();
      if (ok && remove(d.id)) chats.add(d.session_id);
      if (++n % FILE_BATCH === 0) await pause();
    }
    out.waiting = Math.max(0, plan.due.length + plan.leftovers.length - n);
  } catch (e) {
    throw new Error(`${(e as Error)?.message ?? e} (after ${out.files} file(s), ${out.bytes} bytes)`, { cause: e });
  } finally { out.chats = chats.size; }
  return out;
}

const mb = (n: number) => `${(n / 1e6).toFixed(1)} MB`;
/** The kept files by reason, as one line. */
export const keptLine = (p: FilePlan) => Object.entries(p.kept).sort((a, b) => b[1].files - a[1].files).map(([w, t]) => `${t.files} ${w}`).join(', ') || 'none';

/** The daily run. Errors are logged and end that run only; the next day tries again. Returns a stop function. */
export function startFilePurge(db: Database.Database, dir: string, keepDays: number, log: { info(m: string): void; error(m: string): void }, o: { firstMs?: number; everyMs?: number } = {}): () => void {
  if (!(keepDays > 0)) {
    log[keepDays === 0 ? 'info' : 'error'](`claude: files in chats are kept forever (CASA_CLAUDE_FILE_KEEP_DAYS=${keepDays})`);
    return () => {};
  }
  return startDaily(async (stop) => {
    const t = Date.now();
    try {
      const r = await purgeFiles(db, dir, keepDays, { stop });
      log.info(`claude: deleted ${r.files} file(s), ${mb(r.bytes)}, from ${r.chats} chat(s) finished more than ${keepDays} days ago in ${Math.round((Date.now() - t) / 1000)} s${r.waiting ? `; ${r.waiting} more wait for the next run` : ''}. Kept: ${keptLine(r.plan)}. No record, left alone: ${r.plan.orphans.files}`);
    } catch (e) {
      log.error(`claude: deleting old chat files FAILED, will try again in a day: ${(e as Error)?.message ?? e}`);
    }
  }, { firstMs: o.firstMs ?? FIRST_MS, everyMs: o.everyMs });
}
