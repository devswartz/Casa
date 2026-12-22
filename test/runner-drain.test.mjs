/*
 * Update when idle (runner op drain, feature drain1) and live per-project
 * team limits (op project_limits, feature limits1) — casa's half:
 * POST /api/v1/claude/runners/:runner/drain, POST|PATCH
 * /api/v1/claude/runners/:runner/projects/:project/limits, the runner's
 * `drain` / `project_limits` frames, the overview, new sessions refused while
 * draining, and the Machines card (words, Cancel's inline confirm).
 *
 * Driven by a FAKE RUNNER over a real WebSocket. Synthetic data only.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { WebSocketServer, WebSocket } from 'ws';
import { ClaudeHub, ClaudeStore, FEATURES, agentLimitsProblem, authenticateRunner, checkDrain, checkLimitsList, checkPause, limitsProblem, parseRunners, secretHash } from '../dist/claude.js';
import { registerClaudeRoutes } from '../dist/claude-routes.js';
import { drainConfirm, drainHtml, machineCardHtml, pauseConfirm, pauseHtml } from '../web/assets/machines-view.js';
import { approvalWords, defaultsHtml, limitsHtml } from '../web/assets/team-view.js';

const SECRET = 'd'.repeat(48);
const ENTRY = `workpc:work:${secretHash(SECRET)}`;
const C = 'c'.repeat(40);
const SID = '77777777-7777-4777-8777-777777777777';
const until = async (p, ms = 3000) => { const t = Date.now(); while (!p()) { if (Date.now() - t > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 5)); } };
const LIM = [{ name: 'Notivelo', config: {}, live: {}, effective: { maxDepth: 2, maxWorkers: 6, budgetMinutes: 90, budgetUnits: 4_000_000 }, approved: null }];

const closers = [];
after(() => { for (const c of closers) c(); });

async function setup() {
  const store = new ClaudeStore(mkdtempSync(join(tmpdir(), 'casa-drain-')));
  const audits = [];
  const { entries } = parseRunners(ENTRY);
  const hub = new ClaudeHub(store, entries, { push: null, audit: { log: (e) => audits.push(e) }, log: () => {}, signingSecret: 's3cret', build: { commit: C, history: [{ c: C, t: 1 }] } });
  const wss = new WebSocketServer({ port: 0 });
  wss.on('connection', (ws, req) => {
    const a = authenticateRunner(req.headers.authorization, entries);
    if (!a.ok) { ws.close(); return; }
    hub.attachRunner(ws, a.entry, '127.0.0.1');
  });
  await new Promise((r) => wss.on('listening', r));
  const app = Fastify();
  app.addHook('preHandler', async (req) => { req.principal = { user: 'devon', role: 'admin', device: 'test' }; });
  registerClaudeRoutes(app, { hub, policy: { surfaces: { claude: { roles: ['admin'] } } }, audit: { log: (e) => audits.push(e) }, signingSecret: 's3cret' });
  closers.push(() => { for (const c of wss.clients) c.terminate(); wss.close(); app.close(); });
  const inject = (method, url, payload = {}) => app.inject({ method, url, payload });
  return { hub, store, audits, inject, url: `ws://127.0.0.1:${wss.address().port}` };
}

async function fakeRunner(url, { features = ['team1', 'update1', 'projects1', 'drain1', 'limits1'], onReq, drain = null, pause = null, limits = LIM } = {}) {
  const ws = new WebSocket(url, { headers: { Authorization: `Bearer casarun1.workpc.${SECRET}` } });
  const got = [];
  const reqs = [];
  ws.on('message', (b) => {
    const f = JSON.parse(String(b));
    got.push(f);
    if (f.type === 'req') {
      reqs.push(f);
      const data = onReq ? onReq(f) : { ok: true };
      ws.send(JSON.stringify({ type: 'reply', rid: f.rid, ok: !(data instanceof Error), ...(data instanceof Error ? { error: data.message } : { data }) }));
    }
  });
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'hello', v: 1, runner: 'workpc', account: 'work', machine: 'Work PC', platform: 'win32', projects: [{ name: 'Notivelo', path: 'C:/notivelo' }], models: [], commands: [], live: [], features,
    code: { commit: C, short: C.slice(0, 7), branch: 'main', date: 1, dirty: false, dirtyFiles: [] }, drain, pause, ...(limits ? { project_limits: limits } : {}) }));
  await until(() => got.some((f) => f.type === 'welcome' || f.type === 'reject'));
  return { ws, got, reqs, send: (f) => ws.send(JSON.stringify(f)) };
}

test('drain: casa welcomes drain1 and limits1; POST /drain sends op drain {on, update, by}; the state and the mid-turn count ride the overview; audited', async () => {
  assert.ok(FEATURES.includes('drain1') && FEATURES.includes('limits1'));
  const h = await setup();
  const r = await fakeRunner(h.url, { onReq: (f) => (f.op === 'drain' ? { drain: { on: true, update: true, since: 5, by: 'devon', waiting: 2, sessions: [{ sid: SID, title: 'CI watch', status: 'running', role: 'worker' }] } } : { ok: true }) });
  assert.ok(r.got.find((f) => f.type === 'welcome').features.includes('drain1'));
  const res = await h.inject('POST', '/api/v1/claude/runners/workpc/drain', { update: true });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(r.reqs.at(-1).args, { on: true, update: true, by: 'devon' });
  assert.equal(res.json().drain.waiting, 2);
  assert.equal(res.json().update, null);
  const ov = h.hub.overview().runners[0];
  assert.equal(ov.drain.on, true);
  assert.equal(ov.drain.waiting, 2);
  assert.ok(h.audits.some((a) => a.method === 'POST /api/v1/claude/runners/:runner/drain' && a.params.drain === true && a.params.update === true));
  assert.ok(h.audits.some((a) => a.method === 'claude.runner_drain' && a.user === 'devon'));
  // A turn ends: the runner's drain frame updates the count.
  r.send({ type: 'drain', drain: { on: true, update: true, since: 5, by: 'devon', waiting: 1, sessions: [] } });
  await until(() => h.hub.overview().runners[0].drain.waiting === 1);
  // The first idle moment: the update's frames take over; the update is the drain's (by devon, force).
  r.send({ type: 'update', id: 'u-9', state: 'running', step: 'start', text: 'Drain: no session was mid-turn after 3 min; updating now', from: C });
  await until(() => h.hub.overview().runners[0].update);
  const o2 = h.hub.overview().runners[0];
  assert.equal(o2.drain, null, 'no longer draining once the update runs');
  assert.equal(o2.update.by, 'devon');
  assert.equal(o2.update.force, true);
  assert.equal(o2.update.state, 'running');
  r.ws.close();
});

test('drain: already idle, the update starts at once and its record comes back; cancel sends on:false; an agent can ask (audited under its name)', async () => {
  const h = await setup();
  const r = await fakeRunner(h.url, { onReq: (f) => (f.op !== 'drain' ? { ok: true } : f.args.on ? { drain: null, update: { started: true, id: 'u-1', from: C, ended: 2 } } : { cancelled: true, drain: null }) });
  const res = await h.inject('POST', '/api/v1/claude/runners/workpc/drain', { update: true, from: 'agent', as: 'casa-manager' });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().update.id, 'u-1');
  assert.match(res.json().update.steps[0].text, /nothing was mid-turn.*ending 2 idle sessions/);
  assert.equal(r.reqs.at(-1).args.by, 'casa-manager');
  assert.ok(h.audits.some((a) => a.user === 'casa-manager' && a.params.from === 'agent'));
  assert.equal(h.hub.overview().runners[0].update.state, 'running');
  const off = await h.inject('POST', '/api/v1/claude/runners/workpc/drain', { on: false, update: true });
  assert.equal(off.statusCode, 200);
  assert.deepEqual(r.reqs.at(-1).args, { on: false });
  assert.equal(off.json().drain, null);
  r.ws.close();
});

test('drain: refusals — 400 bad on/update, 404 unknown runner, 409 offline, update_unavailable without drain1, 502 with the runner\'s words', async () => {
  const h = await setup();
  assert.equal((await h.inject('POST', '/api/v1/claude/runners/workpc/drain', { on: 'yes' })).json().error, 'bad_on');
  assert.equal((await h.inject('POST', '/api/v1/claude/runners/workpc/drain', { update: 1 })).json().error, 'bad_update');
  assert.equal((await h.inject('POST', '/api/v1/claude/runners/nope/drain', {})).statusCode, 404);
  assert.equal((await h.inject('POST', '/api/v1/claude/runners/workpc/drain', {})).json().error, 'runner_offline');
  const old = await fakeRunner(h.url, { features: ['team1', 'update1'] });
  const o = await h.inject('POST', '/api/v1/claude/runners/workpc/drain', { update: true });
  assert.equal(o.statusCode, 409);
  assert.equal(o.json().error, 'update_unavailable');
  assert.equal(old.reqs.length, 0, 'nothing sent to a runner that predates drain1');
  old.ws.close();
  await until(() => !h.hub.online('workpc'));
  const r = await fakeRunner(h.url, { onReq: () => new Error('drain not started: the update would be refused: the runner\'s checkout has uncommitted changes (runner/x.mjs)') });
  const bad = await h.inject('POST', '/api/v1/claude/runners/workpc/drain', { update: true });
  assert.equal(bad.statusCode, 422);
  assert.match(bad.json().detail, /uncommitted changes/);
  r.ws.close();
});

test('drain: while a runner drains, a NEW session there is refused 409 runner_draining (nothing sent); a refused update is shown', async () => {
  const h = await setup();
  const r = await fakeRunner(h.url, { drain: { on: true, update: true, since: 1, waiting: 1, sessions: [] } });
  await assert.rejects(h.hub.start({ runner: 'workpc', project: 'Notivelo', text: 'hi', owner: 'devon' }), (e) => e.constructor.name === 'DrainingError' && /Work PC is draining for an update/.test(e.message));
  assert.ok(!r.reqs.some((f) => f.op === 'start'));
  const res = await h.inject('POST', '/api/v1/claude/sessions', { runner: 'workpc', project: 'Notivelo', text: 'hi' });
  assert.equal(res.statusCode, 409, res.body);
  assert.equal(res.json().error, 'runner_draining');
  // The runner's update was refused at the idle moment: drain off, the reason kept.
  r.send({ type: 'drain', drain: { on: false, error: 'the runner\'s checkout has uncommitted changes (x.mjs)', at: 2 } });
  await until(() => h.hub.overview().runners[0].drain?.on === false);
  const card = machineCardHtml(h.hub.overview().runners[0], h.hub.overview(), {}, 10);
  assert.match(card, /Update when idle stopped: the update was refused: the runner&#39;s checkout has uncommitted changes|Update when idle stopped: the update was refused: the runner's checkout/);
  r.ws.close();
});

test('checkDrain: bounded and typed; garbage is null', () => {
  assert.equal(checkDrain(null), null);
  assert.equal(checkDrain({ on: false }), null);
  assert.deepEqual(checkDrain({ on: true, update: true, since: 3, waiting: -2, sessions: 'x' }), { on: true, update: true, since: 3, by: null, waiting: 0, sessions: [] });
});

test('page: the card says "Draining: waiting for N sessions to finish a turn; will update then" with Cancel; Cancel confirms INLINE; Update when idle offered only with drain1', () => {
  const base = { id: 'workpc', online: true, machine: 'Work PC', accounts: [{ name: 'work' }], projects: [{ name: 'Notivelo', path: 'C:/n' }], features: ['update1', 'drain1'], code: { commit: C }, code_status: { state: 'behind', behind: 2, head: C } };
  const idleCard = machineCardHtml(base, { runners: [base] }, {}, 10);
  assert.match(idleCard, /data-rdrain="workpc">Update when idle</);
  assert.doesNotMatch(machineCardHtml({ ...base, features: ['update1'] }, { runners: [] }, {}, 10), /Update when idle/);
  const r = { ...base, drain: { on: true, update: true, since: 0, waiting: 3, sessions: [{ sid: SID, title: 'CI watch' }] } };
  const card = machineCardHtml(r, { runners: [r] }, {}, 5 * 60_000);
  assert.match(card, /Draining: waiting for 3 sessions to finish a turn; will update then\./);
  assert.match(card, /CI watch and 2 more/);
  assert.match(card, /data-rdrain-cancel="workpc">Cancel</);
  assert.doesNotMatch(card, /data-rdrain="workpc"/, 'no second drain while one runs');
  // Cancel tapped: the confirm is in the card, two buttons, no window.confirm.
  const asked = machineCardHtml(r, { runners: [r] }, {}, 10, { drainAsk: 'workpc' });
  assert.match(asked, /Stop draining\? New sessions can start here again and no update happens\./);
  assert.match(asked, /data-rdrain-stop="workpc">Stop draining</);
  assert.match(asked, /data-rdrain-keep="workpc">Keep draining</);
  assert.equal(drainHtml({ ...r, drain: { ...r.drain, waiting: 1 } }).includes('1 session to finish a turn'), true);
  assert.equal(drainHtml({ ...r, online: false }), '', 'an offline runner is not draining');
  assert.match(drainHtml({ ...r, drain: { on: true, update: false, waiting: 0 } }), /Draining: no new sessions here; nothing is mid-turn\./);
  const c = drainConfirm(base, { runners: [base], sessions: [{ runner: 'workpc', status: 'running', id: SID }] });
  assert.equal(c.yes, 'Update when idle');
  assert.match(c.body, /stops taking new sessions and new workers now; messages to sessions already there still go through/);
  assert.match(c.body, /One session is mid-turn now/);
  // The project chip shows a live worker cap.
  const lim = { ...base, project_limits: [{ name: 'Notivelo', config: {}, live: { maxWorkers: 8 }, effective: { maxWorkers: 8 } }] };
  assert.match(machineCardHtml(lim, { runners: [lim] }, {}, 10), /Notivelo <s>· 8 workers<\/s>/);
});

// ------------------------------------------------------------------ limits ---

test('limits: PATCH and POST …/projects/:project/limits send op project_limits; the list rides the overview; audited; null drops a value', async () => {
  const h = await setup();
  const set = (live) => [{ ...LIM[0], live, effective: { ...LIM[0].effective, ...live } }];
  const r = await fakeRunner(h.url, { onReq: (f) => (f.op === 'project_limits' ? { project: 'Notivelo', limits: set({ maxWorkers: 8 })[0], project_limits: set(f.args.limits.maxWorkers === null ? {} : { maxWorkers: 8 }) } : { ok: true }) });
  assert.deepEqual(h.hub.overview().runners[0].project_limits, LIM);
  const res = await h.inject('PATCH', '/api/v1/claude/runners/workpc/projects/Notivelo/limits', { maxWorkers: 8 });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(r.reqs.at(-1).args, { name: 'Notivelo', limits: { maxWorkers: 8 } });
  assert.equal(res.json().limits.effective.maxWorkers, 8);
  assert.equal(h.hub.overview().runners[0].project_limits[0].live.maxWorkers, 8);
  assert.ok(h.audits.some((a) => a.target === 'workpc/Notivelo' && a.params.limits.maxWorkers === 8));
  const post = await h.inject('POST', '/api/v1/claude/runners/workpc/projects/Notivelo/limits', { maxWorkers: null, from: 'agent', as: 'casa-manager' });
  assert.equal(post.statusCode, 200, post.body);
  assert.deepEqual(r.reqs.at(-1).args.limits, { maxWorkers: null }, 'from/as are not limits');
  assert.deepEqual(h.hub.overview().runners[0].project_limits[0].live, {});
  // A frame from the runner (set elsewhere) updates the overview too.
  r.send({ type: 'project_limits', project_limits: set({ maxDepth: 3 }) });
  await until(() => h.hub.overview().runners[0].project_limits[0].live.maxDepth === 3);
  r.ws.close();
});

test('limits: refusals — 400 bad_limits (casa checks like the runner), 404 unknown runner/project, 409 offline / runner_needs_update', async () => {
  const h = await setup();
  const url = '/api/v1/claude/runners/workpc/projects/Notivelo/limits';
  assert.equal((await h.inject('PATCH', url, { maxWorkers: 8 })).statusCode, 404, 'offline: its projects are unknown');
  const r = await fakeRunner(h.url, { features: ['team1', 'update1', 'projects1'] });
  for (const [b, re] of [[{}, /no limit given/], [{ maxWorkers: 0 }, /between 1 and 50/], [{ maxWorkers: 2.5 }, /whole number/], [{ bogus: 1 }, /unknown limit bogus/], [{ budgetUnits: '9' }, /must be a number/]]) {
    const x = await h.inject('PATCH', url, b);
    assert.equal(x.statusCode, 400, JSON.stringify(b));
    assert.match(x.json().detail, re);
  }
  assert.equal((await h.inject('PATCH', '/api/v1/claude/runners/workpc/projects/Nope/limits', { maxWorkers: 2 })).statusCode, 404);
  assert.equal((await h.inject('PATCH', '/api/v1/claude/runners/zzz/projects/Notivelo/limits', { maxWorkers: 2 })).statusCode, 404);
  const old = await h.inject('PATCH', url, { maxWorkers: 2 });
  assert.equal(old.statusCode, 409);
  assert.equal(old.json().error, 'runner_needs_update');
  assert.equal(r.reqs.length, 0);
  assert.equal(limitsProblem({ maxWorkers: 8, budgetMinutes: null }), null);
  r.ws.close();
});

test('page: the project defaults carry the machine\'s team limits form (live values, config as the faded placeholder)', () => {
  const d = { runner: 'workpc', project: 'Notivelo', models: {} };
  const lim = { name: 'Notivelo', config: { budgetMinutes: 120 }, live: { maxWorkers: 8 }, effective: { maxDepth: 2, maxWorkers: 8, budgetMinutes: 120, budgetUnits: 4_000_000 } };
  const html = defaultsHtml(d, null, lim);
  assert.match(html, /data-form="tlimits" data-runner="workpc" data-project="Notivelo"/);
  assert.match(html, /name="maxWorkers" inputmode="numeric" value="8" placeholder="8" data-had="1"/);
  assert.match(html, /name="budgetMinutes" inputmode="numeric" value="" placeholder="120" data-had=""/);
  assert.equal(limitsHtml(d, null), '');
  assert.doesNotMatch(defaultsHtml(d), /tlimits/, 'an older runner: no limits form');
});

// ------------------------------------------------------ tiered worker cap ---

test('tiered cap: selfMax is a limit; an approval is only ever dropped by a limits change; an AGENT may not raise a cap above 10 (403 needs_devon), Devon may', async () => {
  assert.equal(limitsProblem({ selfMax: 8, maxWorkers: 6 }), null);
  assert.equal(limitsProblem({ approved: null }), null);
  assert.match(limitsProblem({ approved: { ceiling: 12, until: 1 } }), /approved is set only by Devon approving a manager's request_more_workers/);
  assert.match(limitsProblem({ selfMax: 51 }), /between 1 and 50/);
  assert.equal(agentLimitsProblem({ maxWorkers: 10, selfMax: 10 }), null);
  assert.match(agentLimitsProblem({ selfMax: 11 }), /an agent may not set selfMax above 10; .*request_more_workers/);
  const h = await setup();
  const r = await fakeRunner(h.url, { onReq: (f) => (f.op === 'project_limits' ? { project: 'Notivelo', limits: LIM[0], project_limits: LIM } : { ok: true }) });
  const url = '/api/v1/claude/runners/workpc/projects/Notivelo/limits';
  for (const b of [{ maxWorkers: 12, from: 'agent', as: 'casa-manager' }, { selfMax: 11, as: 'casa-manager' }]) {
    const x = await h.inject('PATCH', url, b);
    assert.equal(x.statusCode, 403, JSON.stringify(b));
    assert.equal(x.json().error, 'needs_devon');
  }
  assert.equal(r.reqs.length, 0, 'nothing reached the runner');
  assert.equal((await h.inject('PATCH', url, { selfMax: 10, from: 'agent', as: 'casa-manager' })).statusCode, 200, 'up to 10 is the manager\'s own call');
  assert.equal((await h.inject('PATCH', url, { maxWorkers: 12 })).statusCode, 200, 'Devon\'s own change from the page');
  assert.equal((await h.inject('PATCH', url, { approved: null, from: 'agent' })).statusCode, 200, 'ending an approval early is fine');
  assert.deepEqual(r.reqs.at(-1).args.limits, { approved: null });
  r.ws.close();
});

test('tiered cap: the runner\'s approval rides the limits list, typed; the limits panel and the machine chip show it with its expiry', () => {
  const now = Date.UTC(2026, 11, 15, 12, 0);
  const until = now + 4 * 3_600_000;
  const [l] = checkLimitsList([{ name: 'casa', config: {}, live: {}, effective: { maxWorkers: 10, selfMax: 10 }, approved: { ceiling: 15, until, at: now, why: 'x' } }]);
  assert.deepEqual(l.approved, { ceiling: 15, until, at: now });
  assert.equal(l.effective.selfMax, 10);
  assert.equal(checkLimitsList([{ name: 'casa', approved: { ceiling: 12, until } }])[0].approved.ceiling, 12, 'a runner not updated yet still reports 12');
  assert.equal(checkLimitsList([{ name: 'casa', approved: { ceiling: 30, until } }])[0].approved, null, 'a ceiling Devon is never offered is not shown');
  assert.equal(checkLimitsList([{ name: 'casa' }])[0].approved, null);
  const clock = new Date(until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  assert.equal(approvalWords(l, now), `Up to 15 workers until ${clock} (Devon approved)`);
  assert.equal(approvalWords(l, until), '', 'lapsed: shown no more');
  const html = limitsHtml({ runner: 'ct105', project: 'casa' }, l, null, now);
  assert.match(html, new RegExp(`<b>Up to 15 workers until ${clock} \\(Devon approved\\)</b>`));
  assert.match(html, /<span>Workers without asking<\/span><input name="selfMax" inputmode="numeric" value="" placeholder="10"/);
  assert.match(html, /<span>Workers normally<\/span><input name="maxWorkers"/);
  assert.doesNotMatch(limitsHtml({ runner: 'ct105', project: 'casa' }, l, null, until + 1), /Devon approved/);
  const base = { id: 'workpc', online: true, machine: 'Work PC', accounts: [{ name: 'work' }], projects: [{ name: 'Notivelo', path: 'C:/n' }], features: ['update1'], code: { commit: C }, code_status: { state: 'current' } };
  const r = { ...base, project_limits: [{ name: 'Notivelo', config: {}, live: { maxWorkers: 8 }, effective: { maxWorkers: 8 }, approved: { ceiling: 10, until: Date.now() + 3_600_000 } }] };
  assert.match(machineCardHtml(r, { runners: [r] }, {}, Date.now()), /Notivelo <s>· 10 workers until \d\d:\d\d<\/s>/);
});

// ------------------------------------------------------------------- pause ---
const PF = ['team1', 'update1', 'projects1', 'drain1', 'limits1', 'pause1'];

test('pause: casa welcomes pause1; POST /pause sends op pause {on, update, minutes, by}; the deadline and the mid-turn count ride the overview; audited; NEW sessions are not refused', async () => {
  assert.ok(FEATURES.includes('pause1'));
  const h = await setup();
  const view = { on: true, update: true, since: 1000, deadline: 1000 + 10 * 60_000, minutes: 10, by: 'devon', waiting: 2, told: 2, sessions: [{ sid: SID, title: 'CI watch', status: 'running', role: 'worker' }] };
  const r = await fakeRunner(h.url, { features: PF, onReq: (f) => (f.op === 'pause' ? { pause: view } : f.op === 'start' ? { cwd: 'C:/notivelo' } : { ok: true }) });
  assert.ok(r.got.find((f) => f.type === 'welcome').features.includes('pause1'));
  const res = await h.inject('POST', '/api/v1/claude/runners/workpc/pause', { update: true });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(r.reqs.at(-1).args, { on: true, update: true, minutes: 10, by: 'devon' });
  assert.equal(r.reqs.at(-1).op, 'pause');
  assert.equal(res.json().pause.deadline, view.deadline);
  assert.equal(res.json().update, null);
  const ov = h.hub.overview().runners[0];
  assert.equal(ov.pause.on, true);
  assert.equal(ov.pause.waiting, 2);
  assert.ok(h.audits.some((a) => a.method === 'POST /api/v1/claude/runners/:runner/pause' && a.params.pause === true && a.params.minutes === 10));
  assert.ok(h.audits.some((a) => a.method === 'claude.runner_pause' && a.user === 'devon'));
  // Nothing refused: a new session goes to the runner.
  await h.hub.start({ runner: 'workpc', project: 'Notivelo', text: 'hi', owner: 'devon' });
  await until(() => r.reqs.some((f) => f.op === 'start'));
  // A turn ends: the runner's pause frame updates the count.
  r.send({ type: 'pause', pause: { ...view, waiting: 1 } });
  await until(() => h.hub.overview().runners[0].pause.waiting === 1);
  // The update goes in: its frames take over, and the update is the pause's (by devon, force).
  r.send({ type: 'update', id: 'u-7', state: 'running', step: 'start', text: 'Pause: the 10-min deadline passed with 1 session mid-turn; stopping it at a safe point and updating now', from: C });
  await until(() => h.hub.overview().runners[0].update);
  const o2 = h.hub.overview().runners[0];
  assert.equal(o2.pause, null, 'no longer pausing once the update runs');
  assert.equal(o2.update.by, 'devon');
  assert.equal(o2.update.force, true);
  r.ws.close();
});

test('pause: minutes passed through; cancel sends on:false; already idle returns the update; an agent can ask', async () => {
  const h = await setup();
  const r = await fakeRunner(h.url, { features: PF, onReq: (f) => (f.op !== 'pause' ? { ok: true } : f.args.on ? { pause: null, update: { started: true, id: 'u-2', from: C, ended: 1 } } : { cancelled: true, pause: null }) });
  const res = await h.inject('POST', '/api/v1/claude/runners/workpc/pause', { minutes: 25, from: 'agent', as: 'casa-manager' });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(r.reqs.at(-1).args, { on: true, update: true, minutes: 25, by: 'casa-manager' });
  assert.equal(res.json().update.id, 'u-2');
  assert.match(res.json().update.steps[0].text, /nothing was mid-turn.*ending 1 idle session$/);
  const off = await h.inject('POST', '/api/v1/claude/runners/workpc/pause', { on: false });
  assert.equal(off.statusCode, 200);
  assert.deepEqual(r.reqs.at(-1).args, { on: false });
  assert.equal(off.json().pause, null);
  r.ws.close();
});

test('pause: a runner without pause1 gets the drain instead (fallback), on and off', async () => {
  const h = await setup();
  const r = await fakeRunner(h.url, { onReq: (f) => (f.op === 'drain' ? (f.args.on ? { drain: { on: true, update: true, since: 5, waiting: 1, sessions: [] } } : { cancelled: true, drain: null }) : { ok: true }) });
  const res = await h.inject('POST', '/api/v1/claude/runners/workpc/pause', {});
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(r.reqs.at(-1).op, 'drain');
  assert.deepEqual(r.reqs.at(-1).args, { on: true, update: true, by: 'devon' });
  assert.equal(res.json().fallback, 'drain');
  assert.equal(res.json().drain.on, true);
  assert.equal(res.json().pause, null);
  const off = await h.inject('POST', '/api/v1/claude/runners/workpc/pause', { on: false });
  assert.deepEqual(r.reqs.at(-1).args, { on: false });
  assert.equal(off.json().fallback, 'drain');
  assert.ok(!r.reqs.some((f) => f.op === 'pause'), 'nothing a pre-pause1 runner does not know');
  r.ws.close();
});

test('pause: refusals — 400 bad on/update/minutes, 404 unknown runner, 409 offline, 502 with the runner\'s words (dirty checkout)', async () => {
  const h = await setup();
  assert.equal((await h.inject('POST', '/api/v1/claude/runners/workpc/pause', { on: 'yes' })).json().error, 'bad_on');
  assert.equal((await h.inject('POST', '/api/v1/claude/runners/workpc/pause', { update: false })).json().error, 'bad_update');
  for (const m of [0, 121, '10', -1]) assert.equal((await h.inject('POST', '/api/v1/claude/runners/workpc/pause', { minutes: m })).json().error, 'bad_minutes', String(m));
  assert.equal((await h.inject('POST', '/api/v1/claude/runners/nope/pause', {})).statusCode, 404);
  assert.equal((await h.inject('POST', '/api/v1/claude/runners/workpc/pause', {})).json().error, 'runner_offline');
  const r = await fakeRunner(h.url, { features: PF, onReq: () => new Error('pause not started: the update would be refused: the runner\'s checkout has uncommitted changes (runner/x.mjs)') });
  const bad = await h.inject('POST', '/api/v1/claude/runners/workpc/pause', {});
  assert.equal(bad.statusCode, 422);
  assert.match(bad.json().detail, /pause not started: .*uncommitted changes/);
  r.ws.close();
});

test('checkPause: bounded and typed; garbage is null; a refused update is kept', () => {
  assert.equal(checkPause(null), null);
  assert.equal(checkPause({ on: false }), null);
  assert.deepEqual(checkPause({ on: false, error: 'dirty', at: 3 }), { on: false, error: 'dirty', at: 3 });
  assert.deepEqual(checkPause({ on: true, since: 'x', deadline: 9, waiting: -2, sessions: 'x' }), { on: true, update: true, since: null, deadline: 9, minutes: null, by: null, waiting: 0, told: 0, sessions: [] });
});

test('page: Update when idle uses pause (pause1) with "Drain (strict)" beside it; the card says "Pausing: N sessions finishing, update at HH:MM at the latest" with an inline Cancel; an older runner keeps the drain', () => {
  const base = { id: 'workpc', online: true, machine: 'Work PC', accounts: [{ name: 'work' }], projects: [{ name: 'Notivelo', path: 'C:/n' }], features: ['update1', 'drain1', 'pause1'], code: { commit: C }, code_status: { state: 'behind', behind: 2, head: C } };
  const idle = machineCardHtml(base, { runners: [base] }, {}, 10);
  assert.match(idle, /data-rpause="workpc">Update when idle</);
  assert.match(idle, /data-rdrain="workpc">Drain \(strict\)</);
  const old = machineCardHtml({ ...base, features: ['update1', 'drain1'] }, { runners: [] }, {}, 10);
  assert.match(old, /data-rdrain="workpc">Update when idle</);
  assert.doesNotMatch(old, /data-rpause/);
  const deadline = new Date(2026, 11, 9, 14, 5).getTime();
  const r = { ...base, pause: { on: true, update: true, since: deadline - 10 * 60_000, deadline, minutes: 10, waiting: 3, sessions: [{ sid: SID, title: 'CI watch' }] } };
  const card = machineCardHtml(r, { runners: [r] }, {}, deadline - 5 * 60_000);
  assert.match(card, /Pausing: 3 sessions finishing, update at 14:05 at the latest\./);
  assert.match(card, /CI watch and 2 more/);
  assert.match(card, /data-rpause-cancel="workpc">Cancel</);
  assert.doesNotMatch(card, /data-rpause="workpc"|data-rdrain="workpc"/, 'no second pause or drain while one runs');
  const asked = machineCardHtml(r, { runners: [r] }, {}, 10, { pauseAsk: 'workpc' });
  assert.match(asked, /Stop the pause\? No update happens; sessions told to stop are told to carry on\./);
  assert.match(asked, /data-rpause-stop="workpc">Stop pause</);
  assert.match(asked, /data-rpause-keep="workpc">Keep pausing</);
  assert.match(pauseHtml({ ...r, pause: { ...r.pause, waiting: 1 } }), /Pausing: 1 session finishing/);
  assert.equal(pauseHtml({ ...r, online: false }), '');
  assert.match(pauseHtml({ ...r, pause: { on: false, error: 'checkout dirty (x.mjs)' } }), /Update when idle stopped: the update was refused: checkout dirty/);
  const c = pauseConfirm(base, { runners: [base], sessions: [{ runner: 'workpc', status: 'running', id: SID }] });
  assert.equal(c.yes, 'Update when idle');
  assert.equal(c.minutes, 10);
  assert.match(c.body, /asked to commit its work, note where it is and end its turn at a safe point\. Nothing is refused/);
  assert.match(c.body, /in 10 min at the latest: anything still running then is stopped at a safe point and resumed automatically/);
  assert.match(c.body, /One session is mid-turn now/);
  assert.equal(drainConfirm(base, { runners: [base] }).yes, 'Drain (strict)');
});
