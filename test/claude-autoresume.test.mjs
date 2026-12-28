/*
 * Auto-resume after a usage limit, casa's half (runner feature resume1): the
 * runner's `autoresume` events land on the session row (resume_state,
 * resume_at, resume_note), "Don't resume" reaches the runner, and archiving a
 * session turns its auto-resume off — at once, or at the runner's next hello
 * when it was offline. The page's words for it (team-view.js, claude-view.js).
 *
 * Driven by a FAKE RUNNER over a real WebSocket. Synthetic data only.
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { WebSocketServer, WebSocket } from 'ws';
import { ClaudeHub, ClaudeStore, authenticateRunner, parseRunners, secretHash } from '../dist/claude.js';
import { registerClaudeRoutes } from '../dist/claude-routes.js';
import { activityLine, resumeBannerHtml, resumeWords, workerLine } from '../web/assets/team-view.js';
import { logHtml, sessionHeadHtml } from '../web/assets/claude-view.js';

const SECRET = 'r'.repeat(48);
const ENTRY = `ct105:personal:${secretHash(SECRET)},other:personal:${secretHash('o'.repeat(48))}`;
const until = async (p, ms = 3000) => { const t = Date.now(); while (!p()) { if (Date.now() - t > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 5)); } };
const W1 = '11111111-aaaa-4aaa-8aaa-111111111111';
const W2 = '22222222-aaaa-4aaa-8aaa-222222222222';
const SUBW = '33333333-aaaa-4aaa-8aaa-333333333333';
const F1 = '55555555-aaaa-4aaa-8aaa-555555555555';
const F2 = '66666666-aaaa-4aaa-8aaa-666666666666';

const closers = [];
after(() => { for (const c of closers) c(); });

async function setup({ push = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'casa-autoresume-'));
  const store = new ClaudeStore(dir);
  const { entries } = parseRunners(ENTRY);
  const hub = new ClaudeHub(store, entries, { push, audit: { log: () => {} }, log: () => {}, signingSecret: 's3cret' });
  const wss = new WebSocketServer({ port: 0 });
  wss.on('connection', (ws, req) => {
    const a = authenticateRunner(req.headers.authorization, entries);
    if (!a.ok) { ws.close(); return; }
    hub.attachRunner(ws, a.entry, '127.0.0.1');
  });
  await new Promise((r) => wss.on('listening', r));
  const app = Fastify();
  app.addHook('preHandler', async (req) => { req.principal = { user: 'devon', role: 'admin', device: 'test' }; });
  registerClaudeRoutes(app, { hub, policy: { surfaces: { claude: { roles: ['admin'] } } }, audit: { log: () => {} }, signingSecret: 's3cret' });
  const call = (method, url, payload) => app.inject({ method, url, ...(payload !== undefined ? { payload } : {}) });
  const close = () => { for (const c of wss.clients) c.terminate(); wss.close(); app.close(); };
  closers.push(close); // a failed assertion must not leave sockets holding the process open
  return { dir, hub, store, app, call, url: `ws://127.0.0.1:${wss.address().port}`, close };
}

async function fakeRunner(url, { onReq, features = ['team1'] } = {}) {
  const ws = new WebSocket(url, { headers: { Authorization: `Bearer casarun1.ct105.${SECRET}` } });
  const got = [];
  ws.on('message', (b) => {
    const f = JSON.parse(String(b));
    got.push(f);
    if (f.type === 'req') {
      const data = onReq ? onReq(f) : { ok: true };
      ws.send(JSON.stringify({ type: 'reply', rid: f.rid, ok: !(data instanceof Error), ...(data instanceof Error ? { error: data.message } : { data }) }));
    }
  });
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'hello', v: 1, runner: 'ct105', account: 'personal', machine: 'TESTBOX', projects: [{ name: 'proj', path: '/srv/proj' }, { name: 'other', path: '/srv/other' }], models: [], commands: [], live: [], features }));
  await until(() => got.some((f) => f.type === 'welcome' || f.type === 'reject'));
  let n = 0;
  const send = (f) => { const fid = `f-${++n}-${Math.random()}`; ws.send(JSON.stringify({ id: fid, ...f })); return fid; };
  const acked = (fid) => until(() => got.some((f) => f.type === 'ack' && f.ids.includes(fid)));
  const ev = async (sid, e) => { const fid = send({ type: 'ev', sid, ts: Date.now(), e }); await acked(fid); };
  const reqs = (op) => got.filter((f) => f.type === 'req' && f.op === op);
  return { ws, got, send, ev, acked, reqs };
}


const NOW = Date.UTC(2026, 11, 3, 18, 0, 0);
const DUE = NOW + 2 * 3600_000;

test('autoresume events set and clear the row; the overview carries them', async () => {
  const h = await setup();
  const r = await fakeRunner(h.url, { features: ['team1', 'resume1'] });
  const s = await h.hub.start({ runner: 'ct105', project: 'proj', text: 'hi', owner: 'devon' });
  await r.ev(s.id, { k: 'autoresume', state: 'scheduled', at: DUE - 60_000, due: DUE, type: 'five_hour', count: 0, cap: 3 });
  let row = h.store.get(s.id);
  assert.deepEqual([row.resume_state, row.resume_at, row.resume_note], ['scheduled', DUE, null]);
  assert.equal(h.hub.overview().sessions.find((x) => x.id === s.id).resume_at, DUE);
  await r.ev(s.id, { k: 'autoresume', state: 'unknown', at: null, due: null, count: 0, cap: 3, why: 'no reset time came with it' });
  row = h.store.get(s.id);
  assert.deepEqual([row.resume_state, row.resume_at, row.resume_note], ['unknown', null, 'no reset time came with it']);
  await r.ev(s.id, { k: 'autoresume', state: 'resumed', count: 1, cap: 3 });
  row = h.store.get(s.id);
  assert.deepEqual([row.resume_state, row.resume_at, row.resume_note], [null, null, null]);
  h.close();
});

test('push: a session stopped by a limit that resumes itself says nothing; one that will not does', async () => {
  const sent = [];
  const push = { configured: () => true, chatDonePref: () => true, devicesFor: () => ['t'], forget: () => true, send: async (_t, p) => { sent.push(p.aps.alert); return { status: 200, body: '' }; } };
  const h = await setup({ push });
  const r = await fakeRunner(h.url, { features: ['team1', 'resume1'] });
  const hit = async (e) => {
    const s = await h.hub.start({ runner: 'ct105', project: 'proj', text: 'hi', owner: 'devon' });
    sent.length = 0;
    await r.ev(s.id, { k: 'autoresume', count: 0, cap: 3, ...e });
    await r.ev(s.id, { k: 'turn', limited: true, subtype: 'error', error: true, cost: 0, usage: {} });
    await r.ev(s.id, { k: 'status', status: 'error', detail: 'limit' });
    await new Promise((x) => setTimeout(x, 30));
    return sent.map((a) => a.body);
  };
  assert.deepEqual(await hit({ state: 'scheduled', at: DUE, due: DUE }), []);
  for (const [state, why] of [['unknown', 'no reset time came with it'], ['capped', 'resumed 3 times already']]) {
    const got = await hit({ state, at: null, due: null, why });
    assert.equal(got.length, 1, `${state}: ${JSON.stringify(got)}`);
    assert.ok(got[0].includes(why));
  }
  h.close();
});

test("Don't resume: reaches the runner as autoresume_cancel; a runner with nothing pending clears the stale row; offline is an error", async () => {
  const h = await setup();
  let answer = { cancelled: true };
  const r = await fakeRunner(h.url, { features: ['team1', 'resume1'], onReq: (f) => (f.op === 'autoresume_cancel' ? answer : { ok: true }) });
  const s = await h.hub.start({ runner: 'ct105', project: 'proj', text: 'hi', owner: 'devon' });
  await r.ev(s.id, { k: 'autoresume', state: 'scheduled', at: DUE, due: DUE, count: 0, cap: 3 });
  let res = await h.call('POST', `/api/v1/claude/sessions/${s.id}/autoresume/cancel`, {});
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().cancelled, true);
  assert.deepEqual(r.reqs('autoresume_cancel').map((f) => f.args.sid), [s.id]);
  // (the runner's own 'off' event is what clears the row then)
  await r.ev(s.id, { k: 'autoresume', state: 'off', why: 'Devon cancelled the auto-resume', by: 'devon' });
  assert.equal(h.store.get(s.id).resume_state, null);

  await r.ev(s.id, { k: 'autoresume', state: 'scheduled', at: DUE, due: DUE, count: 0, cap: 3 });
  answer = { cancelled: false };
  res = await h.call('POST', `/api/v1/claude/sessions/${s.id}/autoresume/cancel`, {});
  assert.equal(res.json().cancelled, false);
  assert.equal(h.store.get(s.id).resume_state, null, 'a stale row is cleared');

  await r.ev(s.id, { k: 'autoresume', state: 'scheduled', at: DUE, due: DUE, count: 0, cap: 3 });
  r.ws.close();
  await until(() => !h.hub.online('ct105'));
  res = await h.call('POST', `/api/v1/claude/sessions/${s.id}/autoresume/cancel`, {});
  assert.notEqual(res.statusCode, 200, 'offline: said, not pretended');
  assert.equal(h.store.get(s.id).resume_state, 'scheduled');
  h.close();
});

test('archive turns a pending auto-resume off; archived while the runner was away, it is turned off at its next hello', async () => {
  const h = await setup();
  const onReq = (f) => (f.op === 'autoresume_cancel' ? { cancelled: true } : { ok: true });
  let r = await fakeRunner(h.url, { features: ['team1', 'resume1'], onReq });
  const a = await h.hub.start({ runner: 'ct105', project: 'proj', text: 'one', owner: 'devon' });
  const b = await h.hub.start({ runner: 'ct105', project: 'proj', text: 'two', owner: 'devon' });
  for (const s of [a, b]) {
    await r.ev(s.id, { k: 'status', status: 'done' });
    await r.ev(s.id, { k: 'autoresume', state: 'scheduled', at: DUE, due: DUE, count: 0, cap: 3 });
  }
  assert.equal((await h.call('POST', `/api/v1/claude/sessions/${a.id}/archive`, {})).statusCode, 200);
  await until(() => r.reqs('autoresume_cancel').some((f) => f.args.sid === a.id));
  // b is archived while the runner is offline (nothing runs, so no stop is needed).
  r.ws.close();
  await until(() => !h.hub.online('ct105'));
  assert.equal((await h.call('POST', `/api/v1/claude/sessions/${b.id}/archive`, {})).statusCode, 200);
  assert.equal(h.store.get(b.id).resume_state, 'scheduled');
  r = await fakeRunner(h.url, { features: ['team1', 'resume1'], onReq });
  await until(() => r.reqs('autoresume_cancel').some((f) => f.args.sid === b.id));
  h.close();
});

test('page: "Resumes at HH:MM" with Don\'t resume in the header and on the row; unknown and capped say so, with no button', () => {
  const at = new Date(DUE).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const s = { id: 'x', title: 't', status: 'idle', runner: 'ct105', resume_state: 'scheduled', resume_at: DUE, resume_note: null };
  assert.equal(resumeWords(s, NOW), `Usage limit · resumes at ${at}`);
  const head = sessionHeadHtml(s, { runners: [] }, true);
  assert.match(head, new RegExp(`Resumes at ${at}`));
  assert.match(head, /data-resume-cancel/);
  assert.deepEqual(activityLine({ ...s, status: 'done' }, []), [`Usage limit · resumes at ${at}`, '']);
  assert.equal(workerLine({ ...s, state: 'working' }, NOW), `Usage limit · resumes at ${at}`);
  const unknown = resumeBannerHtml({ ...s, resume_state: 'unknown', resume_at: null }, NOW);
  assert.match(unknown, /Limit hit, reset time unknown/);
  assert.match(unknown, /cline bad/);
  assert.doesNotMatch(unknown, /data-resume-cancel/);
  const capped = resumeBannerHtml({ ...s, resume_state: 'capped', resume_at: null, resume_note: 'auto-resumed 3 times in 24 hours' }, NOW);
  assert.match(capped, /auto-resume cap reached/);
  assert.match(capped, /3 times in 24 hours/);
  assert.equal(resumeBannerHtml({ ...s, resume_state: null }, NOW), '');
  assert.match(resumeWords({ ...s, resume_at: NOW + 3 * 86_400_000 }, NOW), /resumes at \w{3} \d\d:\d\d/, 'days away: the weekday too');
  const log = logHtml([{ seq: 1, ts: NOW, e: { k: 'autoresume', state: 'capped', count: 3, cap: 3 } }], NOW);
  assert.match(log, /not resuming by itself \(3 of 3 in 24 h\)/);
});
