/*
 * Lost workers — casa's half (Notivelo on the Work PC, 2026-12-09: 21
 * workers the runner held as lost sat under WORKING on the phone as "Active
 * 1 day 22 h ago").
 *   1) a lost worker is its own group, "Lost: needs resume", with its reason
 *      and Resume; never counted as working; rows stuck as working on an
 *      ended session are repaired;
 *   3) Resume: POST /sessions/:id/resume-lost -> runner op resume_lost;
 *   4) "List lost workers": GET/POST /runners/:runner/lost-workers -> op lost_workers.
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
import { ClaudeHub, ClaudeStore, authenticateRunner, parseRunners, secretHash, teamSummary, teamView } from '../dist/claude.js';
import { registerClaudeRoutes } from '../dist/claude-routes.js';
import { activityLine, stateOf, summarize, summaryLine, teamPageHtml, toneOf, workerHeadHtml, workerLine } from '../web/assets/team-view.js';

const SECRET = 'l'.repeat(48);
const ENTRY = `workpc:work:${secretHash(SECRET)}`;
const W1 = '98115a55-aaaa-4aaa-8aaa-111111111111';
const W2 = 'aff210ff-aaaa-4aaa-8aaa-222222222222';
const W3 = 'ba07d384-aaaa-4aaa-8aaa-333333333333';
const until = async (p, ms = 3000) => { const t = Date.now(); while (!p()) { if (Date.now() - t > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 5)); } };
const H = 3_600_000;

const closers = [];
after(() => { for (const c of closers) c(); });

async function setup() {
  const store = new ClaudeStore(mkdtempSync(join(tmpdir(), 'casa-lost-')));
  const audits = [];
  const { entries } = parseRunners(ENTRY);
  const hub = new ClaudeHub(store, entries, { push: null, audit: { log: (e) => audits.push(e) }, log: () => {}, signingSecret: 's3cret' });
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
  const inject = (method, url, payload) => app.inject({ method, url, ...(payload ? { payload } : {}) });
  return { hub, store, audits, inject, url: `ws://127.0.0.1:${wss.address().port}` };
}

async function fakeRunner(url, { features = ['team1', 'lost1'], onReq, live = [] } = {}) {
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
  ws.send(JSON.stringify({ type: 'hello', v: 1, runner: 'workpc', account: 'work', machine: 'Work PC', projects: [{ name: 'Notivelo', path: 'C:/notivelo' }], models: [], commands: [], live, features }));
  await until(() => got.some((f) => f.type === 'welcome' || f.type === 'reject'));
  let n = 0;
  const send = (f) => { const fid = `f-${++n}-${Math.random()}`; ws.send(JSON.stringify({ id: fid, ...f })); return fid; };
  const ev = (sid, e) => send({ type: 'ev', sid, ts: Date.now(), e });
  const acked = (fid) => until(() => got.some((f) => f.type === 'ack' && f.ids.includes(fid)));
  return { ws, got, reqs, send, ev, acked };
}

const spawn = (r, sid, parent) => r.send({ type: 'spawn', sid, parent, root: parent, depth: 1, role: 'worker', project: 'Notivelo', cwd: `C:/wt/${sid.slice(0, 8)}`, title: `task ${sid.slice(0, 8)}`, task: 'do it', model: 'sonnet', scope: ['src'], branch: `casa/${sid.slice(0, 8)}`, worktree: `C:/wt/${sid.slice(0, 8)}`, budget: { minutes: 90, units: 4e6 }, ts: Date.now() });

// ------------------------------------------------------------------- 1 ---
test('lost 1 (view): a lost worker reads "Lost: needs resume" in its own group, with its reason and Resume; it is never counted as working', () => {
  const NOW = Date.UTC(2026, 11, 9, 12);
  const root = { id: 'm', title: 'Notivelo manager', role: 'manager' };
  const members = [
    { id: 'run', title: 'Still running', state: 'working', status: 'running', last_activity: NOW - 60_000, created_at: 1 },
    // The runner told casa: lost, with the reason.
    { id: W1, title: 'Parser', state: 'lost', status: 'idle', last_activity: NOW - 46 * H, detail: 'the runner restarted while this was running; not resumed: it was lost 46h00m ago (over 24 h), so it is not resumed by itself: needs your decision', created_at: 2 },
    // An older runner never said: its session ended ("done") while its team state still claims working.
    { id: W2, title: 'Sync', state: 'working', status: 'done', last_activity: NOW - 46 * H, created_at: 3 },
    { id: W3, title: 'Done one', state: 'done', status: 'done', last_activity: NOW - H, created_at: 4 },
  ];
  assert.equal(stateOf(members[2]), 'lost', 'a "working" claim on an ended session is lost, not "Active 1 day 22 h ago"');
  assert.equal(toneOf(members[1]), 'warn');
  const c = summarize(members);
  assert.equal(c.working, 1);
  assert.equal(c.lost, 2);
  assert.equal(summaryLine(c), '1 working · 1 done · 2 lost (needs resume)');
  assert.equal(teamSummary(members.map((m) => ({ team_state: m.state, team_wait: 0, status: m.status }))).working, 1);
  assert.equal(teamSummary(members.map((m) => ({ team_state: m.state, team_wait: 0, status: m.status }))).lost, 2);
  const html = teamPageHtml({ root, members }, { now: NOW });
  const groups = [...html.matchAll(/<section class="tgrp (\w+)"><h3>([^<]+)<s>(\d+)<\/s>/g)].map((m) => [m[1], m[2], Number(m[3])]);
  assert.deepEqual(groups, [['working', 'Working', 1], ['lost', 'Lost: needs resume', 2], ['done', 'Done', 1]]);
  const working = html.slice(html.indexOf('tgrp working'), html.indexOf('tgrp lost'));
  assert.doesNotMatch(working, /Parser|Sync/);
  assert.match(html, new RegExp(`data-resume-lost="${W1}">Resume</button>`));
  assert.match(html, new RegExp(`data-resume-lost="${W2}">Resume</button>`));
  assert.equal(workerLine(members[1], NOW), 'Over 24 h: needs a decision · last active 1 day 22 h ago');
  assert.equal(workerLine({ ...members[1], detail: 'the runner restarted while this was running; not resumed: its time budget (90 min) is used up' }, NOW), 'Not resumed: time budget (90 min) is used up · last active 1 day 22 h ago');
  assert.equal(workerLine(members[2], NOW), 'The runner restarted while it was working · last active 1 day 22 h ago');
  assert.doesNotMatch(workerLine(members[2], NOW), /^Active/);
  // The manager's row: idle with lost workers says so, calmly, not "working".
  const [line, tone] = activityLine({ id: 'm', role: 'manager', status: 'idle' }, members.filter((m) => m.id !== 'run'));
  assert.equal(line, 'Idle · 2 workers lost (needs resume)');
  assert.equal(tone, 'warn');
  // The worker's own page: the reason and "Resume this worker"; no Stop.
  const head = workerHeadHtml({ id: W1, parent_id: 'm', role: 'worker', team_state: 'lost', status: 'idle', detail: members[1].detail, last_activity: members[1].last_activity }, { root, members });
  assert.match(head, /Resume this worker/);
  assert.match(head, /Over 24 h: needs a decision/);
  assert.doesNotMatch(head, /data-wstop/);
});

test('lost 1 (casa): rows stuck as working on an ended session are repaired; a lost team event keeps its reason; a runner coming back marks an idle mid-task worker lost', async () => {
  const h = await setup();
  const r = await fakeRunner(h.url);
  const mgr = await h.hub.start({ runner: 'workpc', project: 'Notivelo', text: 'lead', owner: 'devon', manager: true });
  for (const w of [W1, W2, W3]) await r.acked(spawn(r, w, mgr.id));
  // W1: its session "done" while its team state says working (an older runner's crash).
  await r.acked(r.ev(W1, { k: 'team', state: 'working' }));
  await r.acked(r.ev(W1, { k: 'status', status: 'done' }));
  // W3 finished properly: untouched.
  await r.acked(r.ev(W3, { k: 'team', state: 'done', report: { status: 'done', summary: 'ok' } }));
  await r.acked(r.ev(W3, { k: 'status', status: 'done' }));
  assert.equal(h.hub.backfillLostWorkers(), 1);
  assert.equal(h.store.get(W1).team_state, 'lost');
  assert.equal(h.store.get(W3).team_state, 'done');
  // The runner's sweep says why.
  await r.acked(r.ev(W2, { k: 'team', state: 'lost', detail: 'the runner restarted while this was running; not resumed: its time budget (90 min) is used up' }));
  const tv = teamView(h.hub, h.store.get(mgr.id));
  const m2 = tv.members.find((m) => m.id === W2);
  assert.equal(m2.state, 'lost');
  assert.match(m2.detail, /not resumed: its time budget/);
  assert.equal(tv.summary.lost, 2);
  assert.equal(tv.summary.working, 0);
  // A worker idle (paused mid-task) when the runner went away: lost, not "done".
  const W4 = '44444444-aaaa-4aaa-8aaa-444444444444';
  await r.acked(spawn(r, W4, mgr.id));
  await r.acked(r.ev(W4, { k: 'team', state: 'working' }));
  await r.acked(r.ev(W4, { k: 'status', status: 'idle' }));
  r.ws.close();
  await until(() => !h.hub.online('workpc'));
  const r2 = await fakeRunner(h.url);
  await until(() => h.store.get(W4).status === 'lost');
  assert.equal(h.store.get(W4).team_state, 'lost');
  r2.ws.close();
});

// ---------------------------------------------------------------- 3, 4 ---
test('lost 3/4 (routes): Resume sends op resume_lost; List lost workers sends op lost_workers (GET lists, POST sweeps); refused visibly on an older runner', async () => {
  const h = await setup();
  const LIST = [{ id: '98115a55', sid: W1, title: 'Parser', project: 'Notivelo', age_ms: 46 * H, reason: 'lost', auto_resume: 'no: lost over 24 h ago, needs its manager\'s decision', notified: 1 }];
  const r = await fakeRunner(h.url, { onReq: (f) => (f.op === 'lost_workers' ? { swept: f.args.sweep ? [{ sid: W1, resumed: false, why: 'old', decision: true }] : [], lost: LIST } : f.op === 'resume_lost' ? { resumed: true, sid: f.args.sid } : { ok: true }) });
  const mgr = await h.hub.start({ runner: 'workpc', project: 'Notivelo', text: 'lead', owner: 'devon', manager: true });
  await r.acked(spawn(r, W1, mgr.id));

  const g = await h.inject('GET', '/api/v1/claude/runners/workpc/lost-workers?project=Notivelo');
  assert.equal(g.statusCode, 200);
  assert.deepEqual(g.json(), { runner: 'workpc', swept: [], lost: LIST });
  assert.deepEqual(r.reqs.at(-1).args, { project: 'Notivelo', sweep: false });

  const p = await h.inject('POST', '/api/v1/claude/runners/workpc/lost-workers', { project: 'Notivelo', from: 'agent', as: 'casa-manager' });
  assert.equal(p.statusCode, 200);
  assert.equal(p.json().swept[0].decision, true);
  assert.deepEqual(r.reqs.at(-1).args, { project: 'Notivelo', sweep: true });
  assert.ok(h.audits.some((a) => JSON.stringify(a).includes('lost_sweep')));

  const res = await h.inject('POST', `/api/v1/claude/sessions/${W1}/resume-lost`, {});
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { ok: true, result: { resumed: true, sid: W1 } });
  assert.equal(r.reqs.at(-1).op, 'resume_lost');
  assert.equal((await h.inject('POST', `/api/v1/claude/sessions/${mgr.id}/resume-lost`, {})).statusCode, 400);
  assert.equal((await h.inject('GET', '/api/v1/claude/runners/nope/lost-workers')).statusCode, 404);
  r.ws.close();
  await until(() => !h.hub.online('workpc'));

  // An older runner (no lost1): a visible refusal, never an empty list.
  const old = await fakeRunner(h.url, { features: ['team1'] });
  const o = await h.inject('GET', '/api/v1/claude/runners/workpc/lost-workers');
  assert.equal(o.statusCode, 409);
  assert.equal(o.json().error, 'runner_needs_update');
  old.ws.close();
  await until(() => !h.hub.online('workpc'));
  const off = await h.inject('GET', '/api/v1/claude/runners/workpc/lost-workers');
  assert.equal(off.statusCode, 409);
  assert.equal(off.json().error, 'runner_offline');
});
