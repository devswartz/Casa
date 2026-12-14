/**
 * Agent jobs: sessions an agent (agent-c6, through casa-api.sh) starts with
 * `from: 'agent', as: '<name>'` on POST /api/v1/claude/sessions.
 *
 *   - not a project (homeProjects), no Needs-you card unless it needs Devon,
 *     never a push; still reachable by id, the Archive and the API
 *   - archived by sweepAgentJobs once idle/done for the grace period with
 *     nothing pending; a follow-up un-archives it, the next sweep refiles it
 *   - Devon's own starts unchanged; a device credential cannot start as an agent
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
import { homeProjects } from '../web/assets/claude-view.js';
import { AGENT_JOB_GRACE_MS } from '../dist/claude-archive.js';

const SECRET = 'q'.repeat(48);
const ENTRY = `ct105:personal:${secretHash(SECRET)}`;
const until = async (p, ms = 3000) => { const t = Date.now(); while (!p()) { if (Date.now() - t > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 5)); } };
const pause = (ms = 60) => new Promise((r) => setTimeout(r, ms));
const closers = [];
after(() => { for (const c of closers) c(); });

async function setup(deps = {}) {
  const store = new ClaudeStore(mkdtempSync(join(tmpdir(), 'casa-agentjobs-')));
  const audits = [];
  const sent = [];
  const push = { sent, configured: () => true, chatDonePref: () => true, devicesFor: () => ['tok1'], send: async (_t, p) => { sent.push(p); return { status: 200, body: '' }; } };
  const { entries } = parseRunners(ENTRY);
  const hub = new ClaudeHub(store, entries, { push, audit: { log: (e) => audits.push(e) }, log: () => {}, signingSecret: 's3cret', ...deps });
  const wss = new WebSocketServer({ port: 0 });
  wss.on('connection', (ws, req) => { const a = authenticateRunner(req.headers.authorization, entries); if (!a.ok) { ws.close(); return; } hub.attachRunner(ws, a.entry, '127.0.0.1'); });
  await new Promise((r) => wss.on('listening', r));
  const app = Fastify();
  app.addHook('preHandler', async (req) => { req.principal = req.headers['x-test-device'] ? { user: 'devon', role: 'admin', device: 'ipad', via: 'device' } : { user: 'devon', role: 'admin', device: null, via: 'oidc' }; });
  registerClaudeRoutes(app, { hub, policy: { surfaces: { claude: { roles: ['admin'] } } }, audit: { log: (e) => audits.push(e) }, signingSecret: 's3cret' });
  const close = () => { for (const c of wss.clients) c.terminate(); wss.close(); app.close(); };
  closers.push(close);
  const post = (url, payload = {}, headers = {}) => app.inject({ method: 'POST', url, payload, headers });
  return { hub, store, audits, sent, post, app, url: `ws://127.0.0.1:${wss.address().port}` };
}

/** A runner. `onReq(f)` may return data, an Error (refusal), or undefined for { ok: true }. */
async function fakeRunner(url, { onReq, features = ['team1', 'handoff1', 'accounts1', 'retire1', 'update1'] } = {}) {
  const ws = new WebSocket(url, { headers: { Authorization: `Bearer casarun1.ct105.${SECRET}` } });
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
  ws.send(JSON.stringify({ type: 'hello', v: 1, runner: 'ct105', account: 'personal', machine: 'TV box', projects: [{ name: 'proj', path: '/srv/proj' }], models: [], commands: [], live: [], features }));
  await until(() => got.some((f) => f.type === 'welcome'));
  closers.push(() => ws.terminate());
  const sends = () => got.filter((f) => f.type === 'req' && f.op === 'send');
  const textOf = (f) => f.args.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  const frame = (f) => ws.send(JSON.stringify(f));
  return { ws, got, sends, textOf, frame };
}

const notes = (h, sid) => h.store.events(sid).filter((x) => x.e.k === 'note').map((x) => x.e);
const users = (h, sid) => h.store.events(sid).filter((x) => x.e.k === 'user').map((x) => x.e);
const drop = async (h, r) => { r.ws.close(); await until(() => !h.hub.online('ct105')); };

// ------------------------------------------------- held while offline ---
const ev = async (r, sid, e) => {
  const id = `e-${Math.random()}`;
  r.frame({ type: 'ev', id, sid, ts: Date.now(), e });
  await until(() => r.got.some((f) => f.type === 'ack' && f.ids.includes(id)));
};
const LATER = () => Date.now() + AGENT_JOB_GRACE_MS + 1000;
const startAgent = async (h, extra = {}) => {
  const res = await h.post('/api/v1/claude/sessions', { runner: 'ct105', project: 'proj', text: 'READ-ONLY search for agent-c6', from: 'agent', as: 'agent-c6', ...extra });
  assert.equal(res.statusCode, 200, res.body);
  return res.json();
};

test('AGENT JOB: started as agent-c6, it is marked, labelled, audited under that name, and sent as from: agent', async () => {
  const h = await setup();
  const r = await fakeRunner(h.url);
  const s = await startAgent(h);
  assert.equal(s.spawned_by, 'agent-c6');
  assert.equal(h.store.get(s.id).owner, 'devon', 'still Devon\'s session (his account, his Archive)');
  const start = r.got.find((f) => f.type === 'req' && f.op === 'start');
  assert.equal(start.args.from, 'agent');
  const u = users(h, s.id)[0];
  assert.equal(u.by, 'agent-c6');
  assert.equal(u.agent, 'agent-c6');
  const a = h.audits.filter((x) => x.target === 'ct105/proj').at(-1);
  assert.equal(a.user, 'agent-c6');
  assert.equal(a.params.signed_in_as, 'devon');
  r.ws.close();
});

test('AGENT JOB: hidden from Projects and Needs-you, never pushes; a pending question still shows in Needs-you', async () => {
  const h = await setup();
  const r = await fakeRunner(h.url);
  const s = await startAgent(h);
  await ev(r, s.id, { k: 'text', text: 'Found it.' });
  await ev(r, s.id, { k: 'turn', subtype: 'success', usage: {} });
  await ev(r, s.id, { k: 'status', status: 'error', detail: 'boom' });
  const ov = h.hub.overview();
  assert.ok(ov.sessions.some((x) => x.id === s.id), 'still in the overview (direct link, API)');
  assert.equal(homeProjects(ov).length, 0, 'not a project');
  assert.equal(ov.needs.length, 0, 'no fault card for an agent job');
  await ev(r, s.id, { k: 'status', status: 'waiting' });
  await ev(r, s.id, { k: 'ask', rid: 'q1', tool: 'AskUserQuestion', input: { questions: [{ question: 'Which repo?', options: [{ label: 'Casa' }] }] } });
  const needs = h.hub.overview().needs;
  assert.deepEqual(needs.map((n) => [n.kind, n.sid]), [['question', s.id]], 'what needs Devon is still visible');
  await pause();
  assert.equal(h.sent.length, 0, 'not one push: reply, finish, error or question');
  r.ws.close();
});

test('AGENT JOB: archived after it goes idle, not while running, not inside the grace period, not with a question pending; a follow-up brings it back', async () => {
  const h = await setup();
  const r = await fakeRunner(h.url);
  const s = await startAgent(h);
  await ev(r, s.id, { k: 'status', status: 'running' });
  assert.deepEqual(h.hub.sweepAgentJobs(LATER()), [], 'running');
  await ev(r, s.id, { k: 'status', status: 'waiting' });
  await ev(r, s.id, { k: 'ask', rid: 'q1', tool: 'AskUserQuestion', input: { questions: [{ question: 'Which repo?' }] } });
  await ev(r, s.id, { k: 'status', status: 'idle' });
  assert.deepEqual(h.hub.sweepAgentJobs(LATER()), [], 'a question is pending');
  await ev(r, s.id, { k: 'answered', rid: 'q1' });
  await ev(r, s.id, { k: 'status', status: 'idle' });
  assert.deepEqual(h.hub.sweepAgentJobs(), [], 'inside the grace period: its agent can still read the result');
  assert.deepEqual(h.hub.sweepAgentJobs(LATER()), [s.id]);
  assert.equal(h.store.get(s.id).archived, 1);
  assert.ok(!h.hub.overview().sessions.some((x) => x.id === s.id));
  const got = await h.app.inject({ method: 'GET', url: `/api/v1/claude/sessions/${s.id}` });
  assert.equal(got.statusCode, 200, 'still reachable by id');
  assert.equal(got.json().session.archived, 1);
  assert.ok((await h.app.inject({ method: 'GET', url: '/api/v1/claude/archived' })).json().sessions.some((x) => x.id === s.id), 'in the Archive');
  // A follow-up from its agent: out of the Archive while it works.
  const res = await h.post(`/api/v1/claude/sessions/${s.id}/message`, { text: 'Also check runner/', from: 'agent', as: 'agent-c6' });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(h.store.get(s.id).archived, 0);
  await ev(r, s.id, { k: 'status', status: 'running' });
  assert.deepEqual(h.hub.sweepAgentJobs(LATER()), []);
  await ev(r, s.id, { k: 'status', status: 'done' });
  assert.deepEqual(h.hub.sweepAgentJobs(LATER()), [s.id], 'filed again');
  assert.deepEqual(h.hub.sweepAgentJobs(LATER()), [], 'once');
  r.ws.close();
});

test('AGENT JOB: a manager an agent starts is a standing project manager, never swept into the Archive (message_project needs it unarchived)', async () => {
  const h = await setup();
  const r = await fakeRunner(h.url);
  const s = await startAgent(h, { manager: true });
  assert.equal(s.role, 'manager');
  await ev(r, s.id, { k: 'status', status: 'idle' });
  assert.deepEqual(h.hub.sweepAgentJobs(LATER()), []);
  assert.equal(h.store.get(s.id).archived, 0);
  assert.ok(h.store.managers().some((m) => m.id === s.id));
  r.ws.close();
});

test('AGENT JOB: a manager an agent starts is not an agent job: it shows in Projects with its team (Stavro Graphics vanished)', async () => {
  const h = await setup();
  const r = await fakeRunner(h.url);
  const s = await startAgent(h, { manager: true });
  assert.equal(s.spawned_by ?? null, null, 'not marked as the agent\'s job');
  const start = r.got.find((f) => f.type === 'req' && f.op === 'start');
  assert.equal(start.args.from, 'agent', 'its first message is still the agent\'s');
  assert.equal(users(h, s.id)[0].agent, 'agent-c6');
  assert.deepEqual(homeProjects(h.hub.overview()).map((t) => t.manager.id), [s.id], 'a Projects row');
  r.ws.close();
});

test('AGENT JOB: migration clears the agent-job mark on top managers stored before the rule, not on plain agent jobs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'casa-agentjobs-mig-'));
  const store = new ClaudeStore(dir);
  const base = { runner: 'ct105', account: 'personal', machine: 'm', project: 'proj', cwd: '/p', title: 't', status: 'idle', mode: 'default', model: null, owner: 'devon',
    created_at: 1, last_activity: 1, fault: null, detail: null, tokens_in: 0, tokens_out: 0, origin: 'casa', api_key_source: null, archived: 0, kind: 'session' };
  store.create({ ...base, id: 'mgr', role: 'manager', root_id: 'mgr' });
  store.create({ ...base, id: 'job' });
  store.update('mgr', { spawned_by: 'casa-worker-x' });
  store.update('job', { spawned_by: 'casa-worker-x' });
  store.db.close();
  const again = new ClaudeStore(dir);
  assert.equal(again.get('mgr').spawned_by, null);
  assert.equal(again.get('job').spawned_by, 'casa-worker-x');
});

test('AGENT JOB: Devon\'s own start is unchanged (a project, pushes, never auto-archived)', async () => {
  const h = await setup();
  const r = await fakeRunner(h.url);
  const res = await h.post('/api/v1/claude/sessions', { runner: 'ct105', project: 'proj', text: 'Look at the logs' });
  assert.equal(res.statusCode, 200);
  const s = res.json();
  assert.equal(s.spawned_by ?? null, null);
  assert.equal(r.got.find((f) => f.type === 'req' && f.op === 'start').args.from, 'devon');
  await ev(r, s.id, { k: 'turn', subtype: 'success', usage: {} });
  await ev(r, s.id, { k: 'status', status: 'idle' });
  await until(() => h.sent.length === 1);
  assert.deepEqual(homeProjects(h.hub.overview()).map((t) => t.manager.id), [s.id]);
  assert.deepEqual(h.hub.sweepAgentJobs(LATER()), []);
  assert.equal(h.store.get(s.id).archived, 0);
  r.ws.close();
});

test('AGENT JOB: a device credential cannot start as an agent; bad names are refused; nothing is created', async () => {
  const h = await setup();
  const r = await fakeRunner(h.url);
  const dev = await h.post('/api/v1/claude/sessions', { runner: 'ct105', project: 'proj', text: 'x', from: 'agent', as: 'agent-c6' }, { 'x-test-device': '1' });
  assert.equal(dev.statusCode, 403);
  assert.equal(dev.json().error, 'agent_send_refused');
  assert.equal((await h.post('/api/v1/claude/sessions', { runner: 'ct105', project: 'proj', text: 'x', as: 'agent c6; rm' })).json().error, 'bad_agent_name');
  assert.equal((await h.post('/api/v1/claude/sessions', { runner: 'ct105', project: 'proj', text: 'x', from: 'devon', as: 'agent-c6' })).json().error, 'bad_from');
  assert.equal(h.store.list().length, 0);
  assert.ok(!r.got.some((f) => f.type === 'req' && f.op === 'start'));
  r.ws.close();
});
