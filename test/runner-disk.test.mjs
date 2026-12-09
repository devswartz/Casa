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
import { ClaudeHub, ClaudeStore, FEATURES, authenticateRunner, checkDisk, checkWorktrees, parseRunners, secretHash } from '../dist/claude.js';
import { diskHtml, gb, machineCardHtml } from '../web/assets/machines-view.js';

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
