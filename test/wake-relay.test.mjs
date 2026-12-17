/*
 * Wake relays (2026-12-17: CT105 was down and homepc could not be woken).
 * ClaudeHub.sendMagic is the ONE sender for the Wake button, wake_pc, a
 * queued message's auto-wake, the image paths' wake:true and the TV box:
 * casa itself first (src/wol.ts, unverified from Docker), then every relay
 * runner in CASA_CLAUDE_WAKE's `ct105+workpc` order until one confirms; when
 * nothing was sent, the error names every relay and why. The LAN probe falls
 * back to casa's own. A machine that failed to wake is not auto-woken again
 * by every message (AUTO_WAKE_GAP_MS).
 *
 * FAKE RUNNERS over a real WebSocket and a FAKE direct sender; no packet is
 * ever sent. Synthetic data only.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import Fastify from 'fastify';
import { WebSocketServer, WebSocket } from 'ws';
import { ClaudeHub, ClaudeStore, authenticateRunner, parseRunners, parseWake, secretHash } from '../dist/claude.js';
import { registerClaudeRoutes } from '../dist/claude-routes.js';
import { magicPacket, probeDirect, sendWakeDirect, wakeTargets } from '../dist/wol.js';

const SECRETS = { ct105: 'c'.repeat(48), homepc: 'h'.repeat(48), workpc: 'w'.repeat(48) };
const ENTRIES = `ct105:personal:${secretHash(SECRETS.ct105)},homepc:work:${secretHash(SECRETS.homepc)},workpc:work:${secretHash(SECRETS.workpc)}`;
const WAKE = 'homepc:08B4D2EC4F28:192.168.12.255:192.168.12.122:ct105+workpc';
const until = async (p, ms = 3000) => { const t = Date.now(); while (!p()) { if (Date.now() - t > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 5)); } };
const pause = (ms = 60) => new Promise((r) => setTimeout(r, ms));
const closers = [];
after(() => { for (const c of closers) c(); });

/** `direct`: 'ok' | 'fail' | null (off). The fake records what casa itself would have sent. */
async function setup({ wakeTimeoutMs = 60_000, wake = WAKE, direct = 'ok', probe = null, autoWakeGapMs } = {}) {
  const store = new ClaudeStore(mkdtempSync(join(tmpdir(), 'casa-wakerelay-')));
  const audits = [];
  const logs = [];
  const directSent = [];
  const { entries } = parseRunners(ENTRIES);
  const wakeDirect = direct === null ? null : async (a) => {
    directSent.push(a);
    if (direct === 'fail') throw new Error('the kernel refused every send (EPERM)');
    return { sent: [{ to: a.ip, port: 9 }, { to: a.ip, port: 7 }] };
  };
  const hub = new ClaudeHub(store, entries, {
    push: null, audit: { log: (e) => audits.push(e) }, log: (m) => logs.push(m), signingSecret: 's3cret',
    wake: parseWake(wake, entries.map((e) => e.id)).entries, wakeTimeoutMs, wakeDirect, probeDirect: probe, ...(autoWakeGapMs != null ? { autoWakeGapMs } : {}),
  });
  const wss = new WebSocketServer({ port: 0 });
  wss.on('connection', (ws, req) => { const a = authenticateRunner(req.headers.authorization, entries); if (!a.ok) { ws.close(); return; } hub.attachRunner(ws, a.entry, '127.0.0.1'); });
  await new Promise((r) => wss.on('listening', r));
  const app = Fastify();
  app.addHook('preHandler', async (req) => { req.principal = { user: 'devon', role: 'admin', device: 'test' }; });
  registerClaudeRoutes(app, { hub, policy: { surfaces: { claude: { roles: ['admin'] } } }, audit: { log: (e) => audits.push(e) }, signingSecret: 's3cret' });
  closers.push(() => { for (const c of wss.clients) c.terminate(); wss.close(); app.close(); });
  return { hub, store, audits, logs, directSent, post: (url, payload = {}) => app.inject({ method: 'POST', url, payload }), url: `ws://127.0.0.1:${wss.address().port}` };
}

const MACHINE = { ct105: 'HomeLab', homepc: 'Home PC', workpc: 'Work PC' };
async function runner(url, id, { features = ['accounts1', 'wake1', 'probe1', 'team1'], onReq } = {}) {
  const ws = new WebSocket(url, { headers: { Authorization: `Bearer casarun1.${id}.${SECRETS[id]}` } });
  const got = [];
  ws.on('message', (b) => {
    const f = JSON.parse(String(b));
    got.push(f);
    if (f.type === 'req') {
      const data = (onReq && onReq(f)) ?? { ok: true };
      ws.send(JSON.stringify({ type: 'reply', rid: f.rid, ok: !(data instanceof Error), ...(data instanceof Error ? { error: data.message } : { data }) }));
    }
  });
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'hello', v: 1, runner: id, account: id === 'ct105' ? 'personal' : 'work', machine: MACHINE[id], platform: 'linux', projects: [{ name: 'home', path: '/h' }], models: [], commands: [], live: [], features }));
  await until(() => got.some((f) => f.type === 'welcome' || f.type === 'reject'));
  closers.push(() => ws.terminate());
  return { ws, got, reqs: (op) => got.filter((f) => f.type === 'req' && f.op === op) };
}
const okWaker = (f) => (f.op === 'wake' ? { sent: [{ to: '192.168.12.255', port: 9 }, { to: '192.168.12.255', port: 7 }] } : undefined);
const wakeOf = (h) => h.hub.runnerList().find((r) => r.id === 'homepc').wake;
const notes = (h, sid) => h.store.events(sid).filter((x) => x.e.k === 'note').map((x) => x.e);

test('parseWake: relays joined by + are tried in order; waker is the first; a bad, unknown, repeated or self relay is refused', () => {
  const ids = ['ct105', 'homepc', 'workpc'];
  assert.deepEqual(parseWake(WAKE, ids).entries[0], { runner: 'homepc', mac: '08B4D2EC4F28', broadcast: '192.168.12.255', ip: '192.168.12.122', waker: 'ct105', relays: ['ct105', 'workpc'] });
  for (const [spec, why] of [
    ['homepc:08B4D2EC4F28:192.168.12.255:192.168.12.122:ct105+nope', /waker nope is not a configured runner/],
    ['homepc:08B4D2EC4F28:192.168.12.255:192.168.12.122:ct105+ct105', /listed twice/],
    ['homepc:08B4D2EC4F28:192.168.12.255:192.168.12.122:ct105+homepc', /cannot wake itself/],
    ['homepc:08B4D2EC4F28:192.168.12.255:192.168.12.122:ct105+', /malformed|bad waker/],
    ['homepc:08B4D2EC4F28:192.168.12.255:192.168.12.122:ct105+Work PC', /bad waker/],
  ]) {
    const r = parseWake(spec, ids);
    assert.equal(r.entries.length, 0, spec);
    assert.match(r.problems[0], why, spec);
  }
});

test('CT105 DOWN: casa sends the packet itself and the wake is tracked as unverified; the hello finishes it', async () => {
  const h = await setup();
  await runner(h.url, 'homepc').then((pc) => pc.ws.close());
  await until(() => !h.hub.online('homepc'));
  assert.equal(wakeOf(h).ready, true, 'Wake stays available with every relay offline');
  assert.equal(wakeOf(h).waker, 'casa / ct105 / workpc');
  const r = await h.post('/api/v1/claude/runners/homepc/wake');
  assert.equal(r.statusCode, 202, r.body);
  assert.deepEqual(h.directSent, [{ runner: 'homepc', mac: '08B4D2EC4F28', broadcast: '192.168.12.255', ip: '192.168.12.122', waker: 'ct105', relays: ['ct105', 'workpc'] }]);
  const w = wakeOf(h);
  assert.equal(w.state, 'waiting');
  assert.deepEqual(w.via, ['casa']);
  assert.equal(w.verified, false);
  assert.deepEqual(w.tried.map((t) => t.split(':')[0]), ['casa itself', 'ct105', 'workpc']);
  assert.match(w.tried[1], /ct105: offline/);
  assert.ok(h.logs.some((m) => /only casa itself sent it/.test(m)));
  await runner(h.url, 'homepc');
  await until(() => wakeOf(h).state === 'done');
});

test('a wake that only casa sent and that does not come back says so, with the relays that failed', async () => {
  const h = await setup({ wakeTimeoutMs: 60 });
  assert.equal((await h.post('/api/v1/claude/runners/homepc/wake')).statusCode, 202);
  await until(() => wakeOf(h).state === 'failed');
  assert.match(wakeOf(h).error, /did not come back.*Only casa itself sent the packet, which may not reach the LAN from its Docker network \(ct105: offline; workpc: offline\)/);
});

test('FALLBACK: ct105 offline, the next relay (workpc) sends it; casa\'s own packet goes too; verified', async () => {
  const h = await setup();
  const wp = await runner(h.url, 'workpc', { onReq: okWaker });
  const r = await h.post('/api/v1/claude/runners/homepc/wake');
  assert.equal(r.statusCode, 202, r.body);
  assert.equal(wp.reqs('wake').length, 1);
  assert.deepEqual(wp.reqs('wake')[0].args, { mac: '08B4D2EC4F28', broadcast: '192.168.12.255', ip: '192.168.12.122' });
  assert.deepEqual(wakeOf(h).via, ['casa', 'workpc']);
  assert.equal(wakeOf(h).verified, true);
  assert.equal(wakeOf(h).sent, 4);
});

test('FALLBACK: the first relay errors, the second sends; a confirmed relay stops the chain', async () => {
  const h = await setup({ direct: null });
  const ct = await runner(h.url, 'ct105', { onReq: (f) => (f.op === 'wake' ? new Error('EHOSTUNREACH') : undefined) });
  const wp = await runner(h.url, 'workpc', { onReq: okWaker });
  assert.equal((await h.post('/api/v1/claude/runners/homepc/wake')).statusCode, 202);
  assert.equal(ct.reqs('wake').length, 1);
  assert.equal(wp.reqs('wake').length, 1);
  assert.deepEqual(wakeOf(h).via, ['workpc']);
  assert.match(wakeOf(h).tried.join(' | '), /casa itself: off .*\| ct105: EHOSTUNREACH \| workpc: sent 2 packet/);
  // ct105 fine: workpc is not asked.
  const h2 = await setup({ direct: null });
  const ct2 = await runner(h2.url, 'ct105', { onReq: okWaker });
  const wp2 = await runner(h2.url, 'workpc', { onReq: okWaker });
  assert.equal((await h2.post('/api/v1/claude/runners/homepc/wake')).statusCode, 202);
  assert.equal(ct2.reqs('wake').length, 1);
  assert.equal(wp2.reqs('wake').length, 0);
});

test('NOTHING SENT: casa itself failing, ct105 offline and workpc too old: a 409 naming each, nothing tracked', async () => {
  const h = await setup({ direct: 'fail' });
  await runner(h.url, 'workpc', { features: ['accounts1'] });
  const r = await h.post('/api/v1/claude/runners/homepc/wake');
  assert.equal(r.statusCode, 409);
  assert.equal(r.json().error, 'wake_unavailable');
  assert.match(r.json().detail, /could not wake homepc: nothing was sent; tried casa itself: the kernel refused every send \(EPERM\); ct105: offline; workpc: its runner predates wake; update it first/);
  assert.equal(wakeOf(h).state, null);
  // Off and no relay up: Wake is not offered.
  const off = await setup({ direct: null });
  assert.equal(wakeOf(off).ready, false);
});

test('the TV box path (sendWakePacket) uses the same chain', async () => {
  const h = await setup();
  const box = { mac: '6c:4b:90:b0:a3:57', broadcast: '192.168.12.255', ip: '192.168.12.112' };
  assert.deepEqual(await h.hub.sendWakePacket(box), { by: 'casa', sent: 2 });
  const wp = await runner(h.url, 'workpc', { onReq: okWaker });
  assert.deepEqual(await h.hub.sendWakePacket(box), { by: 'casa+workpc', sent: 4 });
  assert.deepEqual(wp.reqs('wake').at(-1).args, box);
});

test('PROBE: a relay with probe1 first; with none up, casa probes itself; failures are named', async () => {
  const probed = [];
  const h = await setup({ probe: async (ip) => { probed.push(ip); return { up: true, open: [3389], refused: [] }; } });
  let p = await h.hub.probeHost('homepc');
  assert.equal(p.by, 'casa');
  assert.equal(p.up, true);
  assert.deepEqual(probed, ['192.168.12.122']);
  await runner(h.url, 'ct105', { onReq: (f) => (f.op === 'probe' ? { up: false, open: [], refused: [] } : undefined) });
  p = await h.hub.probeHost('homepc');
  assert.equal(p.by, 'ct105');
  assert.equal(p.up, false);
  assert.equal(probed.length, 1, 'casa not asked while a relay answered');
  const bad = await setup({ probe: async () => { throw new Error('EPERM'); } });
  assert.match((await bad.hub.probeHost('homepc')).error, /casa could not probe 192\.168\.12\.122: EPERM/);
  const none = await setup({ probe: null });
  assert.equal(await none.hub.probeHost('homepc'), null);
});

test('AUTO WAKE with CT105 down: a queued message wakes Home PC through casa itself and says so in the chat', async () => {
  const h = await setup();
  const pc = await runner(h.url, 'homepc');
  const row = await h.hub.start({ runner: 'homepc', project: 'home', text: 'hello', owner: 'devon' });
  pc.ws.close();
  await until(() => !h.hub.online('homepc'));
  await h.hub.send(h.store.get(row.id), { text: 'render this', by: 'devon' });
  await until(() => wakeOf(h).state === 'waiting');
  assert.equal(h.directSent.length, 1);
  assert.ok(notes(h, row.id).some((n) => /^Queued: waking Home PC… It delivers when Home PC is back\./.test(n.text)));
  const pc2 = await runner(h.url, 'homepc');
  await until(() => pc2.reqs('send').length === 1);
});

test('NO WAKE LOOPS: after a wake that failed, more messages do not wake the machine again until the gap passes; the chat says why', async () => {
  const h = await setup({ wakeTimeoutMs: 40, autoWakeGapMs: 400 });
  const pc = await runner(h.url, 'homepc');
  const row = await h.hub.start({ runner: 'homepc', project: 'home', text: 'hello', owner: 'devon' });
  pc.ws.close();
  await until(() => !h.hub.online('homepc'));
  await h.hub.send(h.store.get(row.id), { text: 'one', by: 'devon' });
  await until(() => wakeOf(h).state === 'failed');
  await until(() => notes(h, row.id).some((n) => n.level === 'error' && /^Home PC didn't wake: homepc did not come back/.test(n.text)));
  await h.hub.send(h.store.get(row.id), { text: 'two', by: 'devon' });
  await h.hub.send(h.store.get(row.id), { text: 'three', by: 'devon' });
  await pause();
  assert.equal(h.directSent.length, 1, 'one attempt, not three');
  assert.ok(notes(h, row.id).some((n) => /^Queued: delivers when Home PC reconnects \(Home PC is offline; it did not wake \d+ min ago, so it is not woken again until \d\d:\d\d UTC/.test(n.text)));
  // The Wake button (by hand) is not rate-limited.
  assert.equal((await h.post('/api/v1/claude/runners/homepc/wake')).statusCode, 202);
  assert.equal(h.directSent.length, 2);
  await until(() => wakeOf(h).state === 'failed');
  await pause(450);
  await h.hub.send(h.store.get(row.id), { text: 'four', by: 'devon' });
  await until(() => h.directSent.length === 3);
});

test('AUTO WAKE: a machine with no wake entry (Work PC) is never woken', async () => {
  const h = await setup();
  const wp = await runner(h.url, 'workpc');
  const row = await h.hub.start({ runner: 'workpc', project: 'home', text: 'hello', owner: 'devon' });
  wp.ws.close();
  await until(() => !h.hub.online('workpc'));
  await h.hub.send(h.store.get(row.id), { text: 'x', by: 'devon' });
  await pause();
  assert.equal(h.directSent.length, 0);
  assert.ok(notes(h, row.id).some((n) => /^Queued: delivers when Work PC reconnects \(Work PC is offline\)$/.test(n.text)));
});

// ------------------------------------------------------------ src/wol.ts ---
class FakeSock extends EventEmitter {
  constructor(fail = new Set()) { super(); this.sent = []; this.fail = fail; this.broadcast = false; this.closed = false; }
  bind(_p, cb) { cb(); }
  setBroadcast(v) { this.broadcast = v; }
  send(buf, port, host, cb) { if (this.fail.has(host)) cb(Object.assign(new Error('x'), { code: 'ENETUNREACH' })); else { this.sent.push({ host, port, len: buf.length }); cb(null); } }
  close() { this.closed = true; }
}

test('wol.ts: the magic packet, the targets in order, partial failures kept, all failing rejects', async () => {
  const p = magicPacket('08:b4:d2:ec:4f:28');
  assert.equal(p.length, 102);
  assert.ok(p.subarray(0, 6).every((b) => b === 0xff));
  assert.equal(p.subarray(96).toString('hex'), '08b4d2ec4f28');
  assert.throws(() => magicPacket('08b4'), /12 hex/);
  assert.deepEqual(wakeTargets({ broadcast: '192.168.12.255', ip: '192.168.12.122' }), ['192.168.12.255', '255.255.255.255', '192.168.12.122']);
  const s = new FakeSock(new Set(['255.255.255.255']));
  const r = await sendWakeDirect({ mac: '08B4D2EC4F28', broadcast: '192.168.12.255', ip: '192.168.12.122' }, { socket: () => s });
  assert.deepEqual(r.sent.map((x) => `${x.to}:${x.port}`), ['192.168.12.255:9', '192.168.12.255:7', '192.168.12.122:9', '192.168.12.122:7']);
  assert.equal(r.failed.length, 2);
  assert.ok(s.broadcast && s.closed);
  const dead = new FakeSock(new Set(['192.168.12.255', '255.255.255.255', '192.168.12.122']));
  await assert.rejects(sendWakeDirect({ mac: '08B4D2EC4F28', broadcast: '192.168.12.255', ip: '192.168.12.122' }, { socket: () => dead }), /refused every send.*ENETUNREACH/);
});

test('wol.ts probeDirect: accept or refuse = up; only timeouts/unreachable = down', async () => {
  const fake = (byPort) => (port) => {
    const s = new EventEmitter();
    s.destroy = () => {};
    setImmediate(() => { const r = byPort[port]; if (r === 'open') s.emit('connect'); else if (r) s.emit('error', Object.assign(new Error(r), { code: r })); });
    return s;
  };
  assert.deepEqual(await probeDirect('192.168.12.122', { connect: fake({ 3389: 'open', 445: 'ECONNREFUSED', 135: 'EHOSTUNREACH' }), timeoutMs: 50 }), { up: true, open: [3389], refused: [445] });
  assert.deepEqual(await probeDirect('192.168.12.122', { connect: fake({ 3389: 'EHOSTUNREACH' }), timeoutMs: 30 }), { up: false, open: [], refused: [] });
  await assert.rejects(probeDirect('homepc'), /IPv4/);
});
