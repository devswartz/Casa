/*
 * Adding a project live — casa's half (runner/src/projects.mjs is the
 * runner's): POST /api/v1/claude/runners/:runner/projects, its refusals, the
 * runner's `projects` frame, and the Claude page's New project form.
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
import { ClaudeHub, ClaudeStore, FEATURES, authenticateRunner, checkProjectList, parseRunners, secretHash } from '../dist/claude.js';
import { registerClaudeRoutes } from '../dist/claude-routes.js';
import { browseHtml, canAddProject, canBrowse, folderHint, listHtml, newHtml, newProjectHtml } from '../web/assets/claude-view.js';

const SECRET = 'p'.repeat(48);
const ENTRY = `ct105:personal:${secretHash(SECRET)},workpc:work:${secretHash('q'.repeat(48))}`;
const until = async (p, ms = 3000) => { const t = Date.now(); while (!p()) { if (Date.now() - t > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 5)); } };
const HOME = [{ name: 'Cooking app', path: '/home/agent/thymble' }, { name: 'home', path: '/home/agent' }];

const closers = [];
after(() => { for (const c of closers) c(); });

async function setup() {
  const store = new ClaudeStore(mkdtempSync(join(tmpdir(), 'casa-proj-')));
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
  const close = () => { for (const c of wss.clients) c.terminate(); wss.close(); app.close(); };
  closers.push(close);
  const post = (url, payload = {}) => app.inject({ method: 'POST', url, payload });
  const get = (url) => app.inject({ method: 'GET', url });
  return { get, hub, store, audits, post, url: `ws://127.0.0.1:${wss.address().port}` };
}

/** A runner that keeps its own list, as runner/src/runner.mjs addProject does. */
async function fakeRunner(url, { features = ['team1', 'handoff1', 'accounts1', 'retire1', 'update1', 'projects1', 'browse1'], onAdd } = {}) {
  const ws = new WebSocket(url, { headers: { Authorization: `Bearer casarun1.ct105.${SECRET}` } });
  const got = [];
  const projects = [...HOME];
  ws.on('message', (b) => {
    const f = JSON.parse(String(b));
    got.push(f);
    if (f.type !== 'req') return;
    let data = { ok: true };
    if (f.op === 'add_project') {
      data = onAdd ? onAdd(f.args) : null;
      if (!data) { const p = { name: f.args.name, path: f.args.path }; projects.splice(projects.length - 1, 0, p); data = { project: p, projects }; }
    }
    if (f.op === 'list_dirs') data = f.args.path === '/etc' ? new Error('/etc is outside the folders this runner may use') : { path: f.args.path || '/home/agent', parent: f.args.path ? '/home/agent' : null, roots: ['/home/agent'], dirs: ['a', 'b'], truncated: false, file: 'secret.txt' };
    ws.send(JSON.stringify({ type: 'reply', rid: f.rid, ok: !(data instanceof Error), ...(data instanceof Error ? { error: data.message } : { data }) }));
  });
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'hello', v: 1, runner: 'ct105', account: 'personal', machine: 'HomeLab', platform: 'linux', projects: HOME, models: [], commands: [], live: [], features }));
  await until(() => got.some((f) => f.type === 'welcome' || f.type === 'reject'));
  return { ws, got, send: (f) => ws.send(JSON.stringify(f)) };
}

const names = (h, id = 'ct105') => h.hub.runnerList().find((r) => r.id === id).projects.map((p) => p.name);

test('casa welcomes projects1', () => {
  assert.ok(FEATURES.includes('projects1'));
});

test('POST …/projects: relayed to the runner, the new list live at once (before "home"), audited', async () => {
  const h = await setup();
  const r = await fakeRunner(h.url);
  const res = await h.post('/api/v1/claude/runners/ct105/projects', { name: '  Garden ', path: '/home/agent/garden ' });
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json();
  assert.deepEqual(body.project, { name: 'Garden', path: '/home/agent/garden' }, 'trimmed before it is sent');
  assert.deepEqual(body.projects.map((p) => p.name), ['Cooking app', 'Garden', 'home']);
  const req = r.got.find((f) => f.type === 'req' && f.op === 'add_project');
  assert.deepEqual(req.args, { name: 'Garden', path: '/home/agent/garden' });
  assert.deepEqual(names(h), ['Cooking app', 'Garden', 'home'], 'the overview has it with no new hello');
  assert.ok(h.audits.some((a) => a.method === 'POST /api/v1/claude/runners/:runner/projects' && a.params?.add_project === 'Garden'));
  // A session can now start there: start() finds the project in the hello.
  const s = await h.hub.start({ runner: 'ct105', project: 'Garden', text: 'hi', mode: 'default', owner: 'devon', manager: true });
  assert.equal(s.project, 'Garden');
  assert.equal(s.role, 'manager');
  const st = r.got.find((f) => f.type === 'req' && f.op === 'start');
  assert.equal(st.args.project, 'Garden');
  assert.equal(st.args.team?.role, 'manager');
  r.ws.close();
});

test('POST …/projects: agents may call it, audited under their name', async () => {
  const h = await setup();
  const r = await fakeRunner(h.url);
  const res = await h.post('/api/v1/claude/runners/ct105/projects', { name: 'Agentic', path: '/home/agent/agentic', from: 'agent', as: 'movies-mgr' });
  assert.equal(res.statusCode, 200, res.body);
  assert.ok(h.audits.some((a) => a.user === 'movies-mgr' && a.params?.from === 'agent' && a.params?.add_project === 'Agentic'));
  r.ws.close();
});

test('POST …/projects refusals: bad input 400, unknown runner 404, offline, old runner, duplicate (any case) 409, the runner\'s reason 502', async () => {
  const h = await setup();
  assert.equal((await h.post('/api/v1/claude/runners/ct105/projects', { path: '/x' })).json().error, 'name_required');
  assert.equal((await h.post('/api/v1/claude/runners/ct105/projects', { name: 'x'.repeat(61), path: '/x' })).json().error, 'name_required');
  assert.equal((await h.post('/api/v1/claude/runners/ct105/projects', { name: 'x' })).json().error, 'path_required');
  assert.equal((await h.post('/api/v1/claude/runners/nope/projects', { name: 'x', path: '/x' })).statusCode, 404);
  const off = await h.post('/api/v1/claude/runners/workpc/projects', { name: 'x', path: '/x' });
  assert.equal(off.statusCode, 409);
  assert.equal(off.json().error, 'runner_offline');

  const old = await fakeRunner(h.url, { features: ['team1', 'handoff1', 'update1'] });
  const o = await h.post('/api/v1/claude/runners/ct105/projects', { name: 'x', path: '/x' });
  assert.equal(o.statusCode, 409);
  assert.equal(o.json().error, 'runner_needs_update');
  assert.match(o.json().detail, /update it first/);
  assert.ok(!old.got.some((f) => f.op === 'add_project'), 'nothing is sent to an old runner');
  old.ws.close();
  await until(() => !h.hub.online('ct105'));

  const r = await fakeRunner(h.url, { onAdd: (a) => (a.path === '/nope' ? new Error('/nope does not exist on this machine') : null) });
  const d = await h.post('/api/v1/claude/runners/ct105/projects', { name: 'cooking APP', path: '/home/agent/x' });
  assert.equal(d.statusCode, 409);
  assert.equal(d.json().error, 'project_exists');
  assert.match(d.json().detail, /Cooking app/);
  const bad = await h.post('/api/v1/claude/runners/ct105/projects', { name: 'Nope', path: '/nope' });
  assert.equal(bad.statusCode, 502);
  assert.equal(bad.json().detail, '/nope does not exist on this machine');
  assert.deepEqual(names(h), ['Cooking app', 'home'], 'a refusal changes nothing');
  r.ws.close();
});

test('a runner reply without a list is an error, never an emptied project list', async () => {
  const h = await setup();
  const r = await fakeRunner(h.url, { onAdd: () => ({ ok: true }) });
  const res = await h.post('/api/v1/claude/runners/ct105/projects', { name: 'X', path: '/home/agent/x' });
  assert.equal(res.statusCode, 502);
  assert.match(res.json().detail, /no project list/);
  assert.deepEqual(names(h), ['Cooking app', 'home']);
  r.ws.close();
});

test('the runner\'s projects frame replaces the list; a malformed one is ignored', async () => {
  const h = await setup();
  const r = await fakeRunner(h.url);
  r.send({ type: 'projects', projects: [{ name: 'A', path: '/a' }, ...HOME] });
  await until(() => names(h).includes('A'));
  r.send({ type: 'projects', projects: [] });
  r.send({ type: 'projects', projects: [{ name: 'B' }] });
  r.send({ type: 'projects', projects: 'nope' });
  await new Promise((x) => setTimeout(x, 100));
  assert.deepEqual(names(h), ['A', 'Cooking app', 'home']);
  assert.equal(checkProjectList([{ name: 'a', path: '/a' }])?.length, 1);
  assert.equal(checkProjectList([{ name: 'a', path: 3 }]), null);
  r.ws.close();
  // The last list survives the runner going offline (lastHello).
  await until(() => !h.hub.online('ct105'));
  assert.deepEqual(names(h), ['A', 'Cooking app', 'home']);
});

// ------------------------------------------------------------------ page ---

const runner = (o = {}) => ({ id: 'ct105', machine: 'HomeLab', account: 'personal', online: true, features: ['team1', 'projects1'], projects: HOME, accounts: [], models: [], ...o });

test('page: Projects offers New project when a machine is configured; the form names the machine, hints a folder, and lists what is there', () => {
  const ov = { runners: [runner()], sessions: [], projects: [] };
  const home = listHtml(ov);
  assert.match(home, /data-proj-new>New project</);
  assert.ok(!listHtml({ runners: [], sessions: [] }).includes('data-proj-new'));
  const f = newProjectHtml(ov);
  assert.match(f, /data-form="newproj"/);
  assert.match(f, /<input type="hidden" name="runner" value="ct105">/);
  assert.match(f, /name="name"/);
  assert.match(f, /placeholder="\/home\/agent\/folder"/);
  assert.match(f, /under its user's home/);
  assert.match(f, /<button class="cnew" type="submit">Add project<\/button>/);
  assert.match(f, /Already on HomeLab/);
  assert.equal(folderHint(runner({ projects: [{ name: 'a', path: '/srv/a' }] })), '/srv/folder');
});

test('page: an old runner is named and the button is off; a refusal shows its reason; busy shows Adding…', () => {
  const old = runner({ features: ['team1'] });
  assert.ok(!canAddProject(old));
  assert.ok(!canAddProject(runner({ online: false })));
  const f = newProjectHtml({ runners: [old], sessions: [] });
  assert.match(f, /HomeLab's runner needs an update before it can add projects/);
  assert.match(f, /type="submit" disabled>Add project/);
  const e = newProjectHtml({ runners: [runner()], sessions: [] }, { name: 'G<b>', path: '/x' }, { error: '/x is outside the folders' });
  assert.match(e, /Not added: \/x is outside the folders/);
  assert.match(e, /value="G&lt;b&gt;"/, 'escaped');
  assert.match(newProjectHtml({ runners: [runner()] }, {}, { busy: true }), /disabled>Adding…/);
  assert.match(newProjectHtml({ runners: [runner({ online: false })] }), /No machine is online/);
  // Two machines: a picker, defaulting to one that can add projects.
  const two = newProjectHtml({ runners: [old, runner({ id: 'homepc', machine: 'Home PC' })] });
  assert.match(two, /<option value="homepc" selected>Home PC<\/option>/);
});

test('page: after adding, New session opens on the new project with Manager on', () => {
  const r = runner({ projects: [HOME[0], { name: 'Garden', path: '/home/agent/garden' }, HOME[1]] });
  const html = newHtml({ runners: [r], sessions: [], projects: [] }, { runner: 'ct105', project: 'Garden', manager: true });
  assert.match(html, /value="Garden" checked/);
  assert.match(html, /name="manager" checked/);
});

// ----------------------------------------------------------------- browse ---

test('GET …/dirs: relayed to the runner (home when no path), only the known fields come back, audited', async () => {
  const h = await setup();
  const r = await fakeRunner(h.url);
  const home = await h.get('/api/v1/claude/runners/ct105/dirs');
  assert.equal(home.statusCode, 200, home.body);
  assert.deepEqual(home.json(), { runner: 'ct105', path: '/home/agent', parent: null, roots: ['/home/agent'], dirs: ['a', 'b'], truncated: false });
  assert.deepEqual(r.got.find((f) => f.op === 'list_dirs').args, {}, 'no path = the runner picks home');
  const sub = await h.get('/api/v1/claude/runners/ct105/dirs?path=' + encodeURIComponent('/home/agent/a'));
  assert.equal(sub.json().path, '/home/agent/a');
  assert.equal(sub.json().parent, '/home/agent');
  assert.ok(h.audits.some((a) => a.method === 'GET /api/v1/claude/runners/:runner/dirs'));
  r.ws.close();
});

test('GET …/dirs refusals: unknown runner 404, offline 409, old runner 409 and nothing sent, the runner\'s reason 502', async () => {
  const h = await setup();
  assert.equal((await h.get('/api/v1/claude/runners/nope/dirs')).statusCode, 404);
  assert.equal((await h.get('/api/v1/claude/runners/workpc/dirs')).json().error, 'runner_offline');
  const old = await fakeRunner(h.url, { features: ['team1', 'projects1'] });
  const o = await h.get('/api/v1/claude/runners/ct105/dirs');
  assert.equal(o.statusCode, 409);
  assert.equal(o.json().error, 'runner_needs_update');
  assert.ok(!old.got.some((f) => f.op === 'list_dirs'));
  old.ws.close();
  await until(() => !h.hub.online('ct105'));
  const r = await fakeRunner(h.url);
  const bad = await h.get('/api/v1/claude/runners/ct105/dirs?path=/etc');
  assert.equal(bad.statusCode, 502);
  assert.match(bad.json().detail, /outside the folders/);
  r.ws.close();
});

test('page: Browse is offered with browse1 and off, with the update notice, without it; the panel shows path, folders, Up and Select', () => {
  const f = newProjectHtml({ runners: [runner({ features: ['team1', 'projects1', 'browse1'] })], sessions: [] });
  assert.match(f, /data-browse-open>Browse…/);
  const old = newProjectHtml({ runners: [runner()], sessions: [] });
  assert.match(old, /data-browse-open disabled>Browse…/);
  assert.match(old, /Browse needs a runner update/);
  assert.match(old, /name="path"/, 'typing still works');
  assert.ok(canBrowse(runner({ features: ['browse1'] })) && !canBrowse(runner()) && !canBrowse(runner({ features: ['browse1'], online: false })));
  const b = { runner: 'ct105', path: '/home/agent/x', parent: '/home/agent', roots: ['/home/agent'], dirs: ['a<b>', 'c'], truncated: false, loading: false, error: '' };
  const html = browseHtml(b);
  assert.match(html, /<b>\/home\/agent\/x<\/b>/);
  assert.match(html, /data-browse-go="\/home\/agent\/x\/a&lt;b&gt;"/, 'escaped, joined onto the path');
  assert.match(html, /data-browse-up data-browse-go="\/home\/agent"/);
  assert.match(html, /data-browse-pick>Select this folder/);
  assert.match(browseHtml({ ...b, parent: null }), /data-browse-up disabled/);
  assert.match(browseHtml({ ...b, error: 'nope' }), /data-browse-pick disabled/);
  const win = browseHtml({ ...b, parent: null, path: 'C:\\Users\\d', roots: ['C:\\Users\\d', 'R:\\'] });
  assert.ok(win.includes('data-browse-go="C:\\Users\\d\\a&lt;b&gt;"'), 'joined with a backslash');
  assert.ok(win.includes('class="cbroot" data-browse-go="R:\\"'), 'other drives are offered');
  assert.match(newProjectHtml({ runners: [runner({ features: ['projects1', 'browse1'] })] }, {}, {}, b), /class="cbrowse"/);
});
