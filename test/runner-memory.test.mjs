/*
 * Runner memory caps (runner/src/memcap.mjs): casa's half. The load view's
 * `memory` (checkMemory), "degraded: memory pressure" instead of "offline"
 * when a runner went quiet under pressure, the cap-kill alert pushed once per
 * id, and the Machines card's Memory row ("not memory-capped" said, never
 * silent). Driven by a FAKE RUNNER over a real WebSocket. Synthetic data only.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';
import { ClaudeHub, ClaudeStore, authenticateRunner, checkLoad, checkMemory, degradedOf, DEGRADED_FOR_MS, parseRunners, secretHash } from '../dist/claude.js';
import { machineCardHtml, memoryHtml } from '../web/assets/machines-view.js';

const SECRET = 'f'.repeat(48);
const ENTRY = `ct105:work:${secretHash(SECRET)}`;
const G = 1024 ** 3;
const until = async (p, ms = 3000) => { const t = Date.now(); while (!p()) { if (Date.now() - t > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 5)); } };
const closers = [];
after(() => { for (const c of closers) c(); });

const MEM = {
  capped: true, why: null,
  caps: { worker: { high: 6 * G, max: 8 * G }, manager: { high: 6 * G, max: 8 * G }, job: { high: null, max: 6 * G } },
  scopes: 3, jobs: [{ owner: 'casa abcdef12', what: 'python3 assemble.py', since: 1 }], kills: [], learned: [],
  pressure: { state: 'ok', availPct: 55.2, psiFull: 0, since: null }, alert: null,
};
const LOAD = { at: Date.now(), cpu: 12, load1: 1.1, cores: 8, nodeProcs: 9, hot: false, hotSince: null, noLoadAvg: false, errors: {}, heavy: null, priority: 'belownormal', memory: MEM };

async function setup() {
  const store = new ClaudeStore(mkdtempSync(join(tmpdir(), 'casa-mem-')));
  const { entries } = parseRunners(ENTRY);
  const pushed = [];
  const push = { configured: () => true, sendToUser: async (to, payload) => { pushed.push({ to, payload }); return { sent: 1, failed: 0, pruned: 0, errors: [] }; } };
  const hub = new ClaudeHub(store, entries, { push, audit: { log: () => {} }, log: () => {}, signingSecret: 's3cret' });
  const wss = new WebSocketServer({ port: 0 });
  wss.on('connection', (ws, req) => {
    const a = authenticateRunner(req.headers.authorization, entries);
    if (!a.ok) { ws.close(); return; }
    hub.attachRunner(ws, a.entry, '127.0.0.1');
  });
  await new Promise((r) => wss.on('listening', r));
  closers.push(() => { for (const c of wss.clients) c.terminate(); wss.close(); });
  return { hub, pushed, url: `ws://127.0.0.1:${wss.address().port}` };
}

test('checkMemory: bounded and typed; junk is null; an older runner\'s load has memory null', () => {
  assert.equal(checkMemory(null), null);
  assert.equal(checkMemory('x'), null);
  const m = checkMemory({ capped: 'yes', why: 'w'.repeat(900), pressure: { state: 'melting' }, kills: Array(20).fill({ text: 't'.repeat(500) }), alert: { id: '' } });
  assert.equal(m.capped, false);
  assert.equal(m.why.length, 300);
  assert.equal(m.pressure.state, 'unknown');
  assert.equal(m.kills.length, 5);
  assert.equal(m.kills[0].text.length, 200);
  assert.equal(m.alert, null);
  assert.equal(m.caps, null);
  assert.equal(checkLoad({ cpu: 1 }).memory, null);
  assert.equal(checkLoad(LOAD).memory.caps.worker.max, 8 * G);
});

test('degradedOf: pressure in the latest load, for at most DEGRADED_FOR_MS after it was heard', () => {
  const now = Date.now();
  const p = checkLoad({ ...LOAD, at: now, memory: { ...MEM, pressure: { state: 'pressure', availPct: 3, psiFull: 40, since: now } } });
  assert.equal(degradedOf(p, now, now), 'memory pressure');
  assert.equal(degradedOf(checkLoad(LOAD), now, now), null);
  assert.equal(degradedOf(null, now, now), null);
  assert.equal(degradedOf({ ...p, at: now - DEGRADED_FOR_MS - 1 }, now - DEGRADED_FOR_MS - 1, now), null, 'a day-old pressure does not explain an offline runner');
});

test('a runner that went quiet under memory pressure is "degraded: memory pressure", not offline; a cap kill pushes once', async () => {
  const h = await setup();
  const ws = new WebSocket(h.url, { headers: { Authorization: `Bearer casarun1.ct105.${SECRET}` } });
  const got = [];
  ws.on('message', (b) => got.push(JSON.parse(String(b))));
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'hello', v: 1, runner: 'ct105', account: 'work', machine: 'CT105', platform: 'linux', projects: [], models: [], commands: [], live: [], features: ['disk1'], load: LOAD }));
  await until(() => got.some((f) => f.type === 'welcome'));
  let r = h.hub.overview().runners[0];
  assert.equal(r.degraded, null);
  assert.equal(r.load.memory.capped, true);
  // A cap kill: one push, however many frames repeat it.
  const kill = { ...MEM, kills: [{ at: Date.now(), owner: 'casa abcdef12', text: 'killed: memory cap 6 GB (peak 6 GB) running python3 assemble.py' }], alert: { id: 'mem-abcdef12-0a1b2c3d4e5f', level: 'warn', at: Date.now(), text: 'casa abcdef12: killed: memory cap 6 GB (peak 6 GB) running python3 assemble.py' } };
  ws.send(JSON.stringify({ type: 'disk', disk: null, worktrees: null, load: { ...LOAD, memory: kill } }));
  ws.send(JSON.stringify({ type: 'disk', disk: null, worktrees: null, load: { ...LOAD, memory: kill } }));
  await until(() => h.hub.overview().runners[0].load?.memory?.kills?.length === 1);
  await until(() => h.pushed.length === 1);
  await new Promise((x) => setTimeout(x, 50));
  assert.equal(h.pushed.length, 1);
  assert.match(h.pushed[0].payload.aps.alert.title, /ct105: a job hit its memory cap/);
  assert.match(h.pushed[0].payload.aps.alert.body, /killed: memory cap 6 GB \(peak 6 GB\)/);
  // Pressure, then the link drops.
  ws.send(JSON.stringify({ type: 'disk', disk: null, worktrees: null, load: { ...LOAD, at: Date.now(), memory: { ...kill, pressure: { state: 'pressure', availPct: 3.1, psiFull: 42, since: Date.now() } } } }));
  await until(() => h.hub.overview().runners[0].degraded === 'memory pressure');
  ws.close();
  await until(() => !h.hub.overview().runners[0].online);
  r = h.hub.overview().runners[0];
  assert.equal(r.degraded, 'memory pressure');
  assert.equal(h.hub.offlineWords('ct105'), 'is degraded: memory pressure (not answering)');
  const card = machineCardHtml(r, h.hub.overview(), {}, Date.now());
  assert.match(card, /Degraded: memory pressure/);
  assert.doesNotMatch(card, /<s>Offline/);
  assert.equal(h.pushed.length, 1, 'pressure itself is not pushed');
});

test('Machines card: Memory row says the caps, capped jobs, kills and pressure; "not memory-capped" is said with why', () => {
  const now = Date.now();
  const base = { id: 'ct105', online: true, machine: 'CT105', accounts: [], projects: [], features: [] };
  const ok = memoryHtml({ ...base, load: LOAD }, now);
  assert.match(ok, /<dt>Memory<\/dt>/);
  assert.match(ok, /Caps: workers High 6 GB \/ Max 8 GB · managers High 6 GB \/ Max 8 GB · jobs Max 6 GB · no swap/);
  assert.match(ok, /Capped jobs: casa abcdef12: python3 assemble\.py/);
  assert.match(ok, /55\.2% available/);
  assert.doesNotMatch(ok, /merr/);
  const off = memoryHtml({ ...base, load: { ...LOAD, memory: { ...MEM, capped: false, caps: null, why: 'Windows has no systemd scopes' } } }, now);
  assert.match(off, /class="mmemrow merr"/);
  assert.match(off, /Not memory-capped: Windows has no systemd scopes/);
  const hot = memoryHtml({ ...base, load: { ...LOAD, memory: { ...MEM, pressure: { state: 'pressure', availPct: 4, psiFull: 30, since: now - 120_000 }, kills: [{ at: now - 60_000, owner: 'casa abcdef12', text: 'killed: memory cap 6 GB (peak 6 GB)' }] } } }, now);
  assert.match(hot, /Memory pressure for 2m: 4% available · stalled 30%/);
  assert.match(hot, /casa abcdef12: killed: memory cap 6 GB \(peak 6 GB\)/);
  assert.equal(memoryHtml({ ...base, online: false, load: LOAD }, now), '', 'offline: no stale numbers');
  assert.equal(memoryHtml({ ...base, load: { ...LOAD, memory: null } }, now), '', 'an older runner: no row');
  // Online under pressure: the header says so.
  assert.match(machineCardHtml({ ...base, degraded: 'memory pressure', load: LOAD }, { runners: [] }, {}, now), /Online · memory pressure/);
});
