/*
 * Runner disk hygiene (feature disk1, runner/src/hygiene.mjs) — casa's half:
 * the hello's `disk` and `worktrees`, `disk` frames, the overview, and the
 * Machines card's Disk row (free space, the warning state, worktree sizes,
 * the janitor's last pass).
 *
 * Driven by a FAKE RUNNER over a real WebSocket. Synthetic data only.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';
import { ClaudeHub, ClaudeStore, FEATURES, authenticateRunner, checkDisk, checkLoad, checkWorktrees, parseRunners, secretHash } from '../dist/claude.js';
import { diskHtml, gb, loadHtml, machineCardHtml } from '../web/assets/machines-view.js';

const SECRET = 'e'.repeat(48);
const ENTRY = `workpc:work:${secretHash(SECRET)}`;
const G = 1024 ** 3;
const until = async (p, ms = 3000) => { const t = Date.now(); while (!p()) { if (Date.now() - t > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 5)); } };
const closers = [];
after(() => { for (const c of closers) c(); });

const OK = { at: 1, state: 'ok', warning: null, refusal: null, volumes: [{ volume: 'C:', free: 120 * G, total: 500 * G, need: 40 * G, state: 'ok', error: null }] };
const LOW = { at: 2, state: 'low', warning: null, refusal: 'disk low: 12.0 GB free on C:, need 40.0 GB; clean worktrees', volumes: [{ volume: 'C:', free: 12 * G, total: 500 * G, need: 40 * G, state: 'low', error: null }] };
const WT = { mode: 'on', running: false, at: Date.now() - 60_000, bytes: 30 * G, projects: [{ project: 'Notivelo', worktrees: 7, bytes: 25 * G }, { project: 'casa', worktrees: 2, bytes: 5 * G }],
  last: { at: Date.now() - 3_600_000, reason: 'daily', aggressive: false, dry: false, removed: 4, cleaned: 3, kept: 1, skipped: 2, freed: 80 * G, would: 0, errors: [] } };

async function setup() {
  const store = new ClaudeStore(mkdtempSync(join(tmpdir(), 'casa-disk-')));
  const { entries } = parseRunners(ENTRY);
  const hub = new ClaudeHub(store, entries, { push: null, audit: { log: () => {} }, log: () => {}, signingSecret: 's3cret' });
  const wss = new WebSocketServer({ port: 0 });
  wss.on('connection', (ws, req) => {
    const a = authenticateRunner(req.headers.authorization, entries);
    if (!a.ok) { ws.close(); return; }
    hub.attachRunner(ws, a.entry, '127.0.0.1');
  });
  await new Promise((r) => wss.on('listening', r));
  closers.push(() => { for (const c of wss.clients) c.terminate(); wss.close(); });
  return { hub, url: `ws://127.0.0.1:${wss.address().port}` };
}

test('disk1: casa welcomes it; the hello\'s disk and worktrees ride the overview; a disk frame updates them', async () => {
  assert.ok(FEATURES.includes('disk1'));
  const h = await setup();
  const ws = new WebSocket(h.url, { headers: { Authorization: `Bearer casarun1.workpc.${SECRET}` } });
  const got = [];
  ws.on('message', (b) => got.push(JSON.parse(String(b))));
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'hello', v: 1, runner: 'workpc', account: 'work', machine: 'Work PC', platform: 'win32', projects: [{ name: 'Notivelo', path: 'C:/n' }], models: [], commands: [], live: [], features: ['disk1'], disk: OK, worktrees: WT }));
  await until(() => got.some((f) => f.type === 'welcome'));
  assert.ok(got.find((f) => f.type === 'welcome').features.includes('disk1'));
  let r = h.hub.overview().runners[0];
  assert.equal(r.disk.state, 'ok');
  assert.equal(r.disk.volumes[0].free, 120 * G);
  assert.equal(r.worktrees.projects[0].project, 'Notivelo');
  ws.send(JSON.stringify({ type: 'disk', disk: LOW, worktrees: { ...WT, running: true } }));
  await until(() => h.hub.overview().runners[0].disk?.state === 'low');
  r = h.hub.overview().runners[0];
  assert.match(r.disk.refusal, /^disk low: 12\.0 GB free on C:/);
  assert.equal(r.worktrees.running, true);
  ws.close();
  await until(() => !h.hub.overview().runners[0].online);
  r = h.hub.overview().runners[0];
  assert.equal(r.disk, null, 'an offline runner\'s free space would be stale');
  assert.equal(r.worktrees.bytes, 30 * G, 'its last size report stays');
});

test('checkDisk / checkWorktrees: bounded and typed; junk is null', () => {
  assert.equal(checkDisk(null), null);
  assert.equal(checkDisk({ state: 'weird', volumes: [{ volume: 'C:', free: 'x' }] }).state, 'unknown');
  assert.equal(checkDisk({ state: 'ok', volumes: [{ volume: 'C:', free: 'x' }] }).volumes[0].free, null);
  assert.equal(checkWorktrees('x'), null);
  assert.equal(checkWorktrees({ mode: 'bogus', projects: Array(80).fill({ project: 'p', worktrees: 1, bytes: 1 }) }).projects.length, 50);
});

test('Machines card: Disk row says free space, the warning state, worktrees per project and the janitor', () => {
  assert.equal(gb(12 * G), '12.0 GB');
  assert.equal(gb(250 * G), '250 GB');
  assert.equal(gb(3 * 1024 ** 2), '3 MB');
  const now = Date.now();
  const base = { id: 'workpc', online: true, machine: 'Work PC', accounts: [], projects: [], features: [] };
  const ok = diskHtml({ ...base, disk: OK, worktrees: WT }, now);
  assert.match(ok, /<dt>Disk<\/dt>/);
  assert.match(ok, /free 120 GB on C: of 500 GB · needs 40\.0 GB/);
  assert.doesNotMatch(ok, /merr/);
  assert.match(ok, /Worktrees: 30\.0 GB \(Notivelo 7 · 25\.0 GB, casa 2 · 5\.0 GB\)/);
  assert.match(ok, /Janitor: released 4, cleaned 3, freed 80\.0 GB · 1h ago|Janitor: released 4, cleaned 3, freed 80\.0 GB · 60 min ago/);
  const low = diskHtml({ ...base, disk: LOW, worktrees: null }, now);
  assert.match(low, /class="mdiskrow merr"/);
  assert.match(low, /free 12\.0 GB on C: .* low: new sessions and workers are refused until there is room/);
  const unk = diskHtml({ ...base, disk: { at: 1, state: 'unknown', warning: 'disk free space NOT measured (C:: statfs EPERM)', refusal: null, volumes: [{ volume: 'C:', free: null, total: null, need: null, state: 'unknown', error: 'statfs EPERM' }] } }, now);
  assert.match(unk, /merr/);
  assert.match(unk, /Disk not measured on C:: statfs EPERM/);
  const dry = diskHtml({ ...base, worktrees: { ...WT, mode: 'dry', last: { ...WT.last, dry: true, would: 9 * G } } }, now);
  assert.match(dry, /Janitor \(dry run\): would free 9\.0 GB/);
  assert.equal(diskHtml({ ...base }, now), '', 'an older runner: no row');
  assert.match(machineCardHtml({ ...base, disk: LOW }, { runners: [] }, {}, now), /<dt>Disk<\/dt>/);
});

const LOAD = { at: Date.now(), cpu: 42, noLoadAvg: false, errors: {}, load1: 3.5, cores: 16, nodeProcs: 23, hot: false, hotSince: null, priority: 'belownormal',
  heavy: { slots: 4, used: 2, runs: [{ owner: 'Notivelo 1a2b3c4d', what: 'npm test', kind: 'test', since: 4, background: false }, { owner: 'Church 5e6f7a8b', what: 'npm run dev', kind: 'dev', since: 3, background: true }] } };

test('load: the hello\'s load rides the overview while online; a disk frame updates it; offline it is gone', async () => {
  const h = await setup();
  const ws = new WebSocket(h.url, { headers: { Authorization: `Bearer casarun1.workpc.${SECRET}` } });
  const got = [];
  ws.on('message', (b) => got.push(JSON.parse(String(b))));
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'hello', v: 1, runner: 'workpc', account: 'work', machine: 'Work PC', platform: 'win32', projects: [], models: [], commands: [], live: [], features: ['disk1'], disk: OK, worktrees: WT, load: LOAD }));
  await until(() => got.some((f) => f.type === 'welcome'));
  let r = h.hub.overview().runners[0];
  assert.equal(r.load.cpu, 42);
  assert.equal(r.load.heavy.used, 2);
  ws.send(JSON.stringify({ type: 'disk', disk: OK, worktrees: WT, load: { ...LOAD, cpu: 97, hot: true, hotSince: Date.now() - 6 * 60_000 } }));
  await until(() => h.hub.overview().runners[0].load?.hot === true);
  r = h.hub.overview().runners[0];
  assert.equal(r.load.cpu, 97);
  ws.close();
  await until(() => !h.hub.overview().runners[0].online);
  assert.equal(h.hub.overview().runners[0].load, null);
});

test('checkLoad: bounded and typed; junk is null', () => {
  assert.equal(checkLoad(null), null);
  assert.equal(checkLoad('x'), null);
  const l = checkLoad({ cpu: 'lots', hot: 'yes', priority: 'turbo', heavy: { slots: 2, used: 1, runs: Array(30).fill({ owner: 'o'.repeat(200), what: 'w' }) } });
  assert.equal(l.cpu, null);
  assert.equal(l.hot, false);
  assert.equal(l.priority, null);
  assert.equal(l.heavy.runs.length, 12);
  assert.equal(l.heavy.runs[0].owner.length, 80);
  assert.equal(checkLoad({ cpu: 5 }).heavy, null, 'no heavy guard');
});

test('Machines card: Load row says CPU, load, node processes and heavy runs K of N with their owners; hot is a warning', () => {
  const now = Date.now();
  const base = { id: 'workpc', online: true, machine: 'Work PC', accounts: [], projects: [], features: [] };
  const ok = loadHtml({ ...base, load: LOAD }, now);
  assert.match(ok, /<dt>Load<\/dt>/);
  assert.match(ok, /CPU 42% · load 3\.5 on 16 cores · 23 node processes/);
  assert.match(ok, /Heavy runs: 2 of 4 slots \(Notivelo 1a2b3c4d: npm test, Church 5e6f7a8b: npm run dev \(background\)\)/);
  assert.doesNotMatch(ok, /merr/);
  assert.doesNotMatch(ok, /priority/, 'the default priority is not worth a line');
  const win = loadHtml({ ...base, load: { ...LOAD, load1: null, noLoadAvg: true, cores: 8, nodeProcs: 1, heavy: { slots: 1, used: 0, runs: [] }, priority: 'normal' } }, now);
  assert.match(win, /CPU 42% · load — \(8 cores\) · 1 node process</);
  assert.match(win, /Heavy runs: 0 of 1 slot</);
  assert.match(win, /Workers run at normal priority/);
  const hot = loadHtml({ ...base, load: { ...LOAD, cpu: 96, hot: true, hotSince: now - 7 * 60_000 } }, now);
  assert.match(hot, /class="mloadrow merr"/);
  // Never a blank or 'null': measuring only while fresh, else the reason, else stale is said.
  const first = loadHtml({ ...base, load: { ...LOAD, at: now - 2000, cpu: null, nodeProcs: null, load1: null } }, now);
  assert.match(first, /CPU measuring…/);
  assert.doesNotMatch(first, /null/);
  const bad = loadHtml({ ...base, load: { ...LOAD, cpu: null, nodeProcs: null, errors: { cpu: 'os.cpus() returned nothing', nodeProcs: 'tasklist exited 1: denied' } } }, now);
  assert.match(bad, /CPU unavailable: os\.cpus\(\) returned nothing/);
  assert.match(bad, /node processes unavailable: tasklist exited 1: denied/);
  assert.match(bad, /class="merr"/);
  const old = loadHtml({ ...base, load: { ...LOAD, at: now - 10 * 60_000 } }, now);
  assert.match(old, /CPU unavailable: no fresh reading \(runner last measured/);
  assert.doesNotMatch(old, /CPU 42%/);
  assert.match(hot, /CPU above 85% for 7m · CPU 96%/);
  assert.equal(loadHtml({ ...base, online: false, load: LOAD }, now), '', 'offline: no stale numbers');
  assert.equal(loadHtml({ ...base }, now), '', 'an older runner: no row');
  assert.match(machineCardHtml({ ...base, load: LOAD }, { runners: [] }, {}, now), /Heavy runs: 2 of 4 slots/);
});
