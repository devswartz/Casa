/**
 * What the clean-up of chat files (src/claude-file-retention.ts) would delete,
 * without deleting. Opens the database read-only and writes nothing.
 *
 *   docker exec casa-api node dist/claude-files-dry-run.js [--days 30] [--at 2027-01-15] [--list]
 *
 * --at counts as if it were that moment; --list adds one line per file (ids
 * and dates only). --db and --files point it at a copy.
 */
import Database from 'better-sqlite3';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { env } from './config.js';
import { planFiles } from './claude-file-retention.js';

const { values: a } = parseArgs({ options: { days: { type: 'string' }, at: { type: 'string' }, db: { type: 'string' }, files: { type: 'string' }, list: { type: 'boolean' } } });
const days = a.days === undefined ? env.claudeFileKeepDays : Number(a.days);
const now = a.at === undefined ? Date.now() : Date.parse(a.at);
if (!Number.isFinite(now)) throw new Error(`--at ${a.at} is not a date`);
const db = new Database(a.db ?? join(env.dataDir, 'casa.db'), { readonly: true, fileMustExist: true });
const p = await planFiles(db, a.files ?? join(env.dataDir, 'claude-files'), days, { now, pause: async () => {} });
const iso = (t: number | undefined) => (t === undefined ? null : new Date(t).toISOString());
console.log(JSON.stringify({
  at: iso(now), keep_days: days, on_disk: p.disk,
  would_delete: { files: p.due.length, bytes: p.dueBytes, chats: new Set(p.due.map((d) => d.session_id)).size, oldest_finish: iso(p.due[0]?.finished), newest_finish: iso(p.due.at(-1)?.finished) },
  kept: p.kept, orphans: p.orphans, leftovers: p.leftovers.length,
}, null, 2));
if (a.list) for (const d of p.due) console.log(`${d.id} ${d.bytes} finished ${iso(d.finished)} chats ${d.users.join(',')}`);
db.close();
