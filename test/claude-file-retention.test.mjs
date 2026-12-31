/*
 * Clean-up of files attached to chats (src/claude-file-retention.ts; Devon,
 * 2026-12-31): a file goes once every chat that uses it has been finished for
 * 30 days, and nothing else ever does. Synthetic data only.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { WebSocketServer, WebSocket } from 'ws';
import { ClaudeHub, ClaudeStore, authenticateRunner, parseRunners, secretHash } from '../dist/claude.js';
import { registerClaudeRoutes } from '../dist/claude-routes.js';
import { setArchived } from '../dist/claude-archive.js';
import { purgeEvents } from '../dist/claude-retention.js';
import { finishedAt, planFiles, purgeFiles, startFilePurge } from '../dist/claude-file-retention.js';
import { Library } from '../dist/library.js';
import { logHtml } from '../web/assets/claude-view.js';

const DAY = 86_400_000;
const NOW = Date.now();
const OLD = NOW - 40 * DAY;
const SECRET = 'q'.repeat(48);
const until = async (p, ms = 3000) => { const t = Date.now(); while (!p()) { if (Date.now() - t > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 5)); } };
const closers = [];
after(() => { for (const c of closers) c(); });

function setup(data = mkdtempSync(join(tmpdir(), 'casa-files-'))) {
  const store = new ClaudeStore(data);
  const { entries } = parseRunners(`ct105:personal:${secretHash(SECRET)}`);
  const logs = [];
  const hub = new ClaudeHub(store, entries, { push: null, audit: { log: () => {} }, log: (m) => logs.push(m), signingSecret: 's3cret' });
  return { data, store, hub, entries, logs, db: store.db, dir: store.filesDir };
}
/** A session row, by default an archived, closed chat that finished 40 days ago. */
function session(db, id, over = {}) {
  const r = { id, runner: 'ct105', account: 'personal', machine: 'M', project: 'p', cwd: '/p', title: id, status: 'done', owner: 'devon', created_at: OLD, last_activity: OLD, archived: 1, over_at: OLD, ...over };
  const k = Object.keys(r);
  db.prepare(`INSERT INTO claude_sessions (${k.join(', ')}) VALUES (${k.map((x) => `@${x}`).join(', ')})`).run(r);
  return id;
}
const worker = (over = {}) => ({ parent_id: 'boss', root_id: 'boss', depth: 1, archived: 0, team_state: 'done', ...over });
/** A stored file of `sid`, 10 bytes, shown in the chat like show_user does. */
function file(h, sid, { at = OLD, show = true, mime = 'image/png' } = {}) {
  const id = randomUUID();
  h.store.addFile(id, sid, 'shot.png', mime, Buffer.from('0123456789'));
  h.db.prepare('UPDATE claude_files SET created_at = ? WHERE id = ?').run(at, id);
  if (show) h.store.append(sid, null, at, { k: 'show', fid: id, caption: 'Look' });
  return id;
}
const o = { now: NOW, pause: async () => {} };
const purge = (h, x = {}) => purgeFiles(h.db, h.dir, 30, { ...o, ...x });
const plan = (h, x = {}) => planFiles(h.db, h.dir, 30, { ...o, ...x });
const here = (h, id) => existsSync(join(h.dir, id));
const row = (h, id) => h.db.prepare('SELECT * FROM claude_files WHERE id = ?').get(id);
const reasons = (p) => Object.fromEntries(Object.entries(p.kept).map(([k, v]) => [k, v.files]));

test('30 days: gone at exactly 30 days, kept one millisecond before; a second run does nothing', async () => {
  const h = setup();
  const T = NOW - 30 * DAY;
  session(h.db, 'due', { last_activity: T, over_at: T });
  session(h.db, 'quiet-late', { last_activity: T + 1, over_at: T });
  session(h.db, 'archived-late', { last_activity: OLD, over_at: T + 1 });
  const [a, b, c] = ['due', 'quiet-late', 'archived-late'].map((s) => file(h, s));
  const r = await purge(h);
  assert.deepEqual([r.files, r.bytes, r.chats, r.waiting], [1, 10, 1, 0]);
  assert.deepEqual([a, b, c].map((f) => here(h, f)), [false, true, true]);
  assert.equal(row(h, a).removed_at, NOW);
  assert.deepEqual(reasons(r.plan), { 'finished too recently': 2 });
  const again = await purge(h, { now: NOW });
  assert.deepEqual([again.files, again.bytes, again.plan.due.length], [0, 0, 0]);
  assert.equal(row(h, a).removed_at, NOW);
});

test('kept: every chat that is not finished, or of which something is unknown, with the reason', async () => {
  const cases = [
    ...['starting', 'running', 'waiting', 'idle'].map((s) => [`status ${s}`, { status: s }, 'chat not finished: a process is open']),
    ['an unknown status', { status: 'new-state' }, 'chat not finished: unknown status'],
    ['standing manager, long closed', { archived: 0, role: 'manager' }, 'chat not finished: still in the chat list'],
    ...['blocked', 'lost', 'working', 'asking', 'waiting', 'new-state', null].map((s) => [`worker ${s}`, worker({ team_state: s }), 'chat not finished: worker not finished']),
    ['will resume by itself', { resume_state: 'scheduled' }, 'chat not finished: something waits on it'],
    ['a finished chat with an open question', {}, 'chat not finished: something waits on it', (h) => h.store.addPending('s', 'r1', { q: 1 }, OLD)],
    ['a worker under it still works', {}, 'chat not finished: a session under it is not finished', (h) => session(h.db, 'w', worker({ parent_id: 's', team_state: 'working' }))],
    ['a worker under it finished later', {}, 'finished too recently', (h) => session(h.db, 'w', worker({ parent_id: 's', last_activity: NOW - DAY }))],
    ['no finish time', {}, 'finish time unknown', (h) => h.db.exec("UPDATE claude_sessions SET over_at = NULL WHERE id = 's'")],
    ['no finish time under it', {}, 'finish time unknown', (h) => { session(h.db, 'w', worker({ parent_id: 's' })); h.db.exec("UPDATE claude_sessions SET over_at = NULL WHERE id = 'w'"); }],
    ['no last activity', { last_activity: 0 }, 'finish time unknown'],
    ['a chat casa does not know', {}, 'chat not finished: unknown chat', (h) => h.db.exec("DELETE FROM claude_sessions WHERE id = 's'")],
  ];
  for (const [name, over, why, extra] of cases) {
    const h = setup();
    session(h.db, 's', over);
    const f = file(h, 's');
    extra?.(h);
    const r = await purge(h);
    assert.equal(r.files, 0, name);
    assert.ok(here(h, f), name);
    assert.deepEqual(reasons(r.plan), { [why]: 1 }, name);
    h.db.close();
  }
});

test('a finished worker loses its files while its manager stands; a hand off alone does not hold the old chat\'s files', async () => {
  const h = setup();
  session(h.db, 'boss', { archived: 0, role: 'manager', status: 'idle' });
  session(h.db, 'w', worker());
  session(h.db, 'before', { role: 'manager', rotated_to: 'boss', moved_to: 'boss' });
  const [b, w, p] = [file(h, 'boss'), file(h, 'w'), file(h, 'before')];
  await purge(h);
  assert.deepEqual([b, w, p].map((f) => here(h, f)), [true, false, false]);
});

test('a shared file stays while ANY chat that names it needs it, and goes when none does', async () => {
  const h = setup();
  session(h.db, 'a');
  session(h.db, 'next', { archived: 0, status: 'idle' });
  const shown = file(h, 'a'), read = file(h, 'a'), sent = file(h, 'a'), alone = file(h, 'a');
  h.store.append('next', null, OLD, { k: 'show', fid: shown });
  h.store.append('next', null, OLD, { k: 'result', id: 't', text: '', files: [read] });
  h.store.append('next', null, OLD, { k: 'user', text: 'x', files: [], images: [sent] });
  const r = await purge(h);
  assert.deepEqual([shown, read, sent, alone].map((f) => here(h, f)), [true, true, true, false]);
  assert.deepEqual(reasons(r.plan), { 'also used by a chat that still needs it': 3 });
  // Named by a chat casa no longer has: cannot be resolved, so kept.
  h.db.exec("DELETE FROM claude_sessions WHERE id = 'next'");
  assert.equal((await purge(h)).files, 0);
  session(h.db, 'next', { last_activity: NOW - 5 * DAY });
  assert.equal((await purge(h)).files, 0, 'finished, but not for 30 days');
  assert.equal((await purge(h, { now: NOW + 25 * DAY })).files, 3);
});

test('a reference written, or a chat reopened, during the run is respected', async () => {
  const h = setup();
  session(h.db, 'a'); session(h.db, 'b'); session(h.db, 'live', { archived: 0, status: 'running' });
  const fa = file(h, 'a'), fb = file(h, 'b'), fc = file(h, 'b');
  let done = false;
  const r = await purge(h, { unlink: (p) => {
    rmSync(p);
    if (done) return; done = true;
    h.store.update('b', { status: 'running' });
  } });
  assert.equal(r.files, 1);
  assert.deepEqual([fa, fb, fc].map((f) => here(h, f)), [false, true, true]);
  h.store.update('b', { status: 'done' });
  done = false;
  await purge(h, { unlink: (p) => { rmSync(p); if (done) return; done = true; for (const f of [fb, fc]) h.store.append('live', null, NOW, { k: 'show', fid: f }); } });
  assert.equal([fb, fc].filter((f) => here(h, f)).length, 1);
});

test('the finish time: set on finishing, not moved by later archiving, cleared and set again by a resume', async () => {
  const h = setup();
  const at = (id) => h.db.prepare('SELECT over_at FROM claude_sessions WHERE id = ?').get(id).over_at;
  const recent = (t) => assert.ok(t !== null && Math.abs(Date.now() - t) < 60_000, String(t));
  // A chat quiet for 40 days and archived today finished today.
  session(h.db, 'top', { archived: 0, over_at: null });
  const f = file(h, 'top');
  assert.equal(at('top'), null);
  setArchived(h.db, ['top'], true);
  recent(at('top'));
  assert.equal((await purge(h)).files, 0);
  assert.equal(finishedAt(h.db, 'top'), at('top'));
  setArchived(h.db, ['top'], false);
  assert.equal(at('top'), null, 'taken out of the archive');
  // Resumed on day 29, then finished again: 30 days from there.
  h.db.prepare("UPDATE claude_sessions SET over_at = NULL, archived = 0 WHERE id = 'top'").run();
  setArchived(h.db, ['top'], true);
  h.db.prepare("UPDATE claude_sessions SET over_at = ? WHERE id = 'top'").run(OLD);
  h.hub.ingest(h.store.get('top'), null, NOW - DAY, { k: 'user', text: 'one more thing' });
  assert.equal((await purge(h)).files, 0, 'a message counts whatever over_at says');
  assert.ok(here(h, f));
  // Workers: the state counts, archiving with the manager does not.
  session(h.db, 'boss', { archived: 0, role: 'manager', over_at: null });
  session(h.db, 'w', worker({ team_state: 'working', over_at: null }));
  h.hub.ingest(h.store.get('w'), null, OLD, { k: 'team', state: 'done' });
  h.store.update('w', { team_state: 'done' });
  recent(at('w'));
  h.db.prepare("UPDATE claude_sessions SET over_at = ? WHERE id = 'w'").run(OLD);
  setArchived(h.db, ['boss', 'w'], true);
  assert.equal(at('w'), OLD);
  recent(at('boss'));
  h.store.update('w', { team_state: 'working' }); h.store.update('w', { archived: 0 });
  assert.equal(at('w'), null);
  // Created already over (a hand-off writer).
  session(h.db, 'born', { over_at: null });
  recent(at('born'));
});

test('an older database: workers and handed-off chats keep their last activity, archived chats start counting now; once only', () => {
  const h = setup();
  session(h.db, 'arch'); session(h.db, 'w', worker({ archived: 1 })); session(h.db, 'blocked', worker({ archived: 1, team_state: 'blocked' }));
  session(h.db, 'moved', { moved_to: 'x' }); session(h.db, 'open', { archived: 0, over_at: null });
  h.db.exec('DROP TRIGGER claude_over_new; DROP TRIGGER claude_over_set; DROP TRIGGER claude_over_clear; ALTER TABLE claude_sessions DROP COLUMN over_at; ALTER TABLE claude_files DROP COLUMN removed_at; ALTER TABLE claude_files DROP COLUMN removed_days');
  h.db.close();
  const before = Date.now();
  const read = (db) => Object.fromEntries(db.prepare('SELECT id, over_at FROM claude_sessions').all().map((r) => [r.id, r.over_at]));
  const h2 = setup(h.data);
  const first = read(h2.db);
  assert.equal(first.w, OLD); assert.equal(first.moved, OLD); assert.equal(first.open, null);
  assert.ok(first.arch >= before && first.blocked >= before);
  h2.db.close();
  assert.deepEqual(read(setup(h.data).db), first, 'a restart moves nothing');
});

test('never touched: files with no row, links, second hard links, odd names, anything outside the folder', async () => {
  const h = setup();
  session(h.db, 'a');
  const outside = join(h.data, 'outside.txt');
  writeFileSync(outside, 'precious');
  const orphan = randomUUID();
  writeFileSync(join(h.dir, orphan), 'orphan!');
  const add = (id) => h.db.prepare("INSERT INTO claude_files (id, session_id, name, mime, size, created_at) VALUES (?, 'a', 'x', 'text/plain', 8, ?)").run(id, OLD);
  const sym = randomUUID(); symlinkSync(outside, join(h.dir, sym)); add(sym);
  const hard = file(h, 'a'); linkSync(join(h.dir, hard), join(h.data, 'second-name'));
  const dir = randomUUID(); mkdirSync(join(h.dir, dir)); add(dir);
  add('../outside.txt'); writeFileSync(join(h.dir, 'notes.txt'), 'n'); add('notes.txt');
  const gone = randomUUID(); add(gone);
  const p = await plan(h);
  assert.deepEqual(p.orphans, { files: 1, bytes: 7 });
  const r = await purge(h);
  assert.equal(r.files, 0);
  assert.deepEqual(reasons(r.plan), { 'not a plain file': 3, 'linked from elsewhere': 1, 'missing from the disk': 2 });
  assert.equal(readFileSync(outside, 'utf8'), 'precious');
  assert.ok(here(h, orphan) && here(h, hard) && here(h, dir) && here(h, 'notes.txt'));
  assert.equal(row(h, gone).removed_at, null, 'a file that is just missing is not called removed for its age');
  // The folder itself replaced by a link: the run refuses.
  renameSync(h.dir, `${h.dir}-moved`); symlinkSync(`${h.dir}-moved`, h.dir);
  await assert.rejects(purge(h), /is not a folder/);
});

test('the Library: an item saved from a chat file has its own copy and survives with it, byte for byte', async () => {
  const h = setup();
  session(h.db, 'a');
  const f = file(h, 'a');
  const lib = new Library({ dataDir: h.data, freeBytes: async () => 100 * 1024 ** 3 });
  const saved = await lib.save(Readable.from([readFileSync(join(h.dir, f))]), { project: 'P', title: 'Shot', filename: 'shot.png', note: `from chat file ${f}`, saved_by: 'agent:test' });
  const blobs = join(h.data, 'library', 'blobs');
  const list = () => readdirSync(join(h.data, 'library'), { recursive: true }).sort();
  const before = list();
  const [blob] = readdirSync(blobs);
  assert.notEqual(statSync(join(blobs, blob)).ino, statSync(join(h.dir, f)).ino, 'a copy, not a hard link');
  assert.equal(statSync(join(blobs, blob)).nlink, 1);
  assert.equal((await purge(h)).files, 1);
  assert.ok(!here(h, f));
  assert.deepEqual(list(), before);
  assert.equal(readFileSync(join(blobs, blob), 'utf8'), '0123456789');
  assert.ok(saved);
  lib.close();
});

test('disk and database errors stop the run, are logged with the reason, and the next run finishes the job', async () => {
  const h = setup();
  session(h.db, 'a');
  const fs = [file(h, 'a'), file(h, 'a'), file(h, 'a')];
  let n = 0;
  await assert.rejects(purge(h, { unlink: (p) => { if (++n === 2) throw new Error('EIO: i/o error'); rmSync(p); } }), /EIO: i\/o error \(after 1 file\(s\), 10 bytes\)/);
  assert.equal(n, 2, 'it stopped there');
  assert.equal(fs.filter((f) => here(h, f)).length, 2);
  // The one that was marked but not deleted (as after a crash) goes first, also when its chat was reopened meanwhile.
  assert.equal((await plan(h)).leftovers.length, 1);
  const r = await purge(h);
  assert.equal(r.files, 2);
  assert.equal(fs.filter((f) => here(h, f)).length, 0);

  const f = file(h, 'a');
  h.db.exec("CREATE TRIGGER broken BEFORE UPDATE ON claude_files BEGIN SELECT RAISE(ABORT, 'disk trouble'); END");
  const info = []; const error = [];
  const stop = startFilePurge(h.db, h.dir, 30, { info: (m) => info.push(m), error: (m) => error.push(m) }, { firstMs: 5, everyMs: 20 });
  closers.push(stop);
  assert.ok(here(h, f), 'nothing happens at the start itself');
  await until(() => error.length);
  assert.match(error[0], /deleting old chat files FAILED, will try again in a day: disk trouble/);
  assert.ok(here(h, f));
  h.db.exec('DROP TRIGGER broken');
  await until(() => info.some((m) => /deleted 1 file\(s\), 0\.0 MB, from 1 chat\(s\) finished more than 30 days ago/.test(m)));
  stop();
  assert.ok(!here(h, f));
  rmSync(h.dir, { recursive: true });
  await assert.rejects(purge(h), /ENOENT/, 'a folder that is not there is an error, not an empty one');
});

test('a run is bounded, and the rest waits for the next one', async () => {
  const h = setup();
  session(h.db, 'a');
  for (let i = 0; i < 5; i++) file(h, 'a');
  const r = await purge(h, { maxFiles: 2 });
  assert.deepEqual([r.files, r.waiting], [2, 3]);
  assert.equal((await purge(h)).files, 3);
});

test('0 keeps files forever; a negative value or no number deletes nothing and is an error', async () => {
  const h = setup();
  session(h.db, 'a');
  const f = file(h, 'a');
  for (const days of [0, -1, NaN]) {
    await assert.rejects(purgeFiles(h.db, h.dir, days, o), /keep days/);
    const info = []; const error = [];
    startFilePurge(h.db, h.dir, days, { info: (m) => info.push(m), error: (m) => error.push(m) }, { firstMs: 1 })();
    assert.deepEqual([info.length, error.length], days === 0 ? [1, 0] : [0, 1]);
  }
  assert.ok(here(h, f));
});

test('the chat keeps its text and says the file was removed; its link answers 410; purged messages do not matter', async () => {
  const h = setup();
  session(h.db, 'a');
  const f = file(h, 'a', { at: NOW - 35 * DAY });
  h.store.append('a', null, NOW - 35 * DAY, { k: 'user', text: 'see photo', files: [], images: [f] });
  h.store.append('a', null, NOW - 35 * DAY, { k: 'tool', id: 't1', name: 'Read', input: { file_path: '/x.png' } });
  h.store.append('a', null, NOW - 35 * DAY, { k: 'result', id: 't1', text: '', files: [f] });
  const events = () => h.store.events('a').map((x) => ({ ...x, e: h.hub.decorate(x.e) }));
  const url = events().find((x) => x.e.k === 'show').e.file.url;
  const app = Fastify();
  app.addHook('preHandler', async (req) => { req.principal = { user: 'devon', role: 'admin', device: 'test' }; });
  registerClaudeRoutes(app, { hub: h.hub, policy: { surfaces: { claude: { roles: ['admin'] } } }, audit: { log: () => {} }, signingSecret: 's3cret' });
  closers.push(() => app.close());
  assert.equal((await app.inject({ method: 'GET', url })).statusCode, 200);
  await purgeEvents(h.db, 30, o);
  assert.equal((await purge(h)).files, 1);
  const gone = await app.inject({ method: 'GET', url });
  assert.equal(gone.statusCode, 410);
  assert.equal(gone.json().detail, 'File removed after 30 days');
  const html = logHtml(events(), {});
  assert.equal((html.match(/File removed after 30 days/g) || []).length, 3, 'shown file, Devon\'s photo, the image Claude read');
  assert.match(html, /see photo/);
  assert.match(html, /File removed after 30 days: Look/);
  assert.doesNotMatch(html, /<img|undefined|unavailable/);
});

test('a runner replaying the file does not bring it back', async () => {
  const h = setup();
  const wss = new WebSocketServer({ port: 0 });
  wss.on('connection', (ws, req) => { const a = authenticateRunner(req.headers.authorization, h.entries); if (a.ok) h.hub.attachRunner(ws, a.entry, '127.0.0.1'); else ws.close(); });
  await new Promise((r) => wss.on('listening', r));
  const ws = new WebSocket(`ws://127.0.0.1:${wss.address().port}`, { headers: { Authorization: `Bearer casarun1.ct105.${SECRET}` } });
  closers.push(() => { ws.close(); for (const c of wss.clients) c.terminate(); wss.close(); });
  const got = [];
  ws.on('message', (b) => got.push(JSON.parse(String(b))));
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'hello', v: 1, runner: 'ct105', account: 'personal', machine: 'M', projects: [{ name: 'p', path: '/p' }], models: [], commands: [], live: [], features: ['team1'] }));
  await until(() => got.some((f) => f.type === 'welcome'));
  session(h.db, 'a');
  const fid = randomUUID();
  const send = async (id) => { ws.send(JSON.stringify({ type: 'file', id, sid: 'a', fid, name: 'x.png', mime: 'image/png', data: Buffer.from('hello').toString('base64') })); await until(() => got.some((f) => f.type === 'ack' && JSON.stringify(f).includes(`"${id}"`))); };
  await send('f1');
  assert.ok(here(h, fid));
  h.db.prepare('UPDATE claude_files SET created_at = ?').run(OLD);
  assert.equal((await purge(h)).files, 1);
  await send('f2');
  assert.ok(!here(h, fid));
});

test('the dry run lists count, bytes and reasons, and changes nothing', async () => {
  const h = setup();
  session(h.db, 'a'); session(h.db, 'b', { archived: 0 });
  const f = file(h, 'a'); file(h, 'b');
  writeFileSync(join(h.dir, randomUUID()), 'orphan!');
  h.db.close();
  chmodSync(h.dir, 0o500);
  const r = spawnSync(process.execPath, [fileURLToPath(new URL('../dist/claude-files-dry-run.js', import.meta.url)), '--days', '30', '--list', '--db', join(h.data, 'casa.db'), '--files', h.dir], { encoding: 'utf8' });
  chmodSync(h.dir, 0o700);
  assert.equal(r.status, 0, r.stderr);
  const [json, line] = r.stdout.split(/^}\n/m);
  const out = JSON.parse(`${json}}`);
  assert.deepEqual([out.on_disk, out.would_delete.files, out.would_delete.bytes, out.orphans], [{ files: 3, bytes: 27 }, 1, 10, { files: 1, bytes: 7 }]);
  assert.equal(out.would_delete.oldest_finish, new Date(OLD).toISOString());
  assert.deepEqual(out.kept, { 'chat not finished: still in the chat list': { files: 1, bytes: 10 } });
  assert.match(line, new RegExp(`^${f} 10 finished .* chats a\n$`));
  assert.ok(here(h, f));
  assert.equal(new Database(join(h.data, 'casa.db'), { readonly: true }).prepare('SELECT COUNT(*) AS n FROM claude_files WHERE removed_at IS NOT NULL').get().n, 0);
});
