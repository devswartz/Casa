/*
 * Remote runner update — casa's half (runner/src/update.mjs is the runner's):
 * the build's head and history (src/build-info.ts), each runner's commit
 * against it, POST /api/v1/claude/runners/:runner/update, the progress and
 * result from the runner's `update` frames and its next hello, the audit
 * entries, and the Machines section's Runner row, button and confirm.
 *
 * Driven by a FAKE RUNNER over a real WebSocket. Synthetic data only.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { WebSocketServer, WebSocket } from 'ws';
import { ClaudeHub, ClaudeStore, FEATURES, authenticateRunner, parseRunners, secretHash } from '../dist/claude.js';
import { registerClaudeRoutes } from '../dist/claude-routes.js';
import { buildInfoFrom, codeStatus, loadBuildInfo, parseHistory } from '../dist/build-info.js';
import { codeWords, machineCardHtml, updateConfirm, updateStateHtml } from '../web/assets/machines-view.js';

const SECRET = 'u'.repeat(48);
const ENTRY = `ct105:personal:${secretHash(SECRET)}`;
const sha = (ch) => ch.repeat(40);
// casa's build: H0 newest (head) … H4.
const HIST = ['0', '1', '2', '3', '4'].map((d, i) => ({ c: sha(d), t: 1_800_000_000 - i * 1000 }));
const BUILD = { commit: HIST[0].c, history: HIST };
const SID = '77777777-7777-4777-8777-777777777777';
const until = async (p, ms = 3000) => { const t = Date.now(); while (!p()) { if (Date.now() - t > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 5)); } };

const closers = [];
after(() => { for (const c of closers) c(); });

async function setup({ build = BUILD } = {}) {
  const store = new ClaudeStore(mkdtempSync(join(tmpdir(), 'casa-upd-')));
  const audits = [];
  const { entries } = parseRunners(ENTRY);
  const hub = new ClaudeHub(store, entries, { push: null, audit: { log: (e) => audits.push(e) }, log: () => {}, signingSecret: 's3cret', build });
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
  return { hub, store, audits, app, post, url: `ws://127.0.0.1:${wss.address().port}`, close };
}

async function fakeRunner(url, { commit = HIST[2].c, features = ['team1', 'handoff1', 'accounts1', 'retire1', 'update1'], onReq, updating = null } = {}) {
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
  const code = commit ? { commit, short: commit.slice(0, 7), branch: 'main', date: 1_799_000_000, dirty: false, dirtyFiles: [] } : undefined;
  ws.send(JSON.stringify({ type: 'hello', v: 1, runner: 'ct105', account: 'personal', machine: 'HomeLab', platform: 'linux', projects: [{ name: 'proj', path: '/srv/proj' }], models: [], commands: [], live: [], features, ...(code ? { code } : {}), updating }));
  await until(() => got.some((f) => f.type === 'welcome' || f.type === 'reject'));
  return { ws, got, send: (f) => ws.send(JSON.stringify(f)) };
}

// ------------------------------------------------------------ build info ---

test('build info: deploy.sh\'s history string parses; the head leads; a missing file is a build with no head', () => {
  const s = HIST.map((h) => `${h.c}:${h.t}`).join(' ') + ' ';
  assert.deepEqual(parseHistory(s), HIST);
  assert.deepEqual(parseHistory('nonsense abc:1'), []);
  const b = buildInfoFrom({ commit: HIST[0].c, history: s });
  assert.equal(b.commit, HIST[0].c);
  assert.equal(b.history.length, 5);
  assert.deepEqual(buildInfoFrom({ commit: null, history: s }), { commit: null, history: [] });
  assert.deepEqual(buildInfoFrom({ commit: 'not-a-sha' }), { commit: null, history: [] });
  assert.deepEqual(loadBuildInfo(join(tmpdir(), 'no-such-build-info.json')), { commit: null, history: [] });
});

test('codeStatus: current, N behind, ahead, far, off main, unknown, no head', () => {
  const at = (commit, date = 1_799_000_000, branch = 'main') => ({ commit, date, branch });
  assert.equal(codeStatus(at(HIST[0].c), BUILD).state, 'current');
  assert.deepEqual(codeStatus(at(HIST[3].c), BUILD), { state: 'behind', behind: 3, head: HIST[0].c, known: 5 });
  assert.equal(codeStatus(at(sha('9'), 1_900_000_000), BUILD).state, 'ahead', 'newer than the build: origin/main moved since the deploy');
  assert.equal(codeStatus(at(sha('9'), 1_000_000_000), BUILD).state, 'far');
  assert.equal(codeStatus(at(sha('9'), 1_799_998_500), BUILD).state, 'off_main');
  assert.equal(codeStatus(at(sha('9'), 1_900_000_000, 'feature'), BUILD).state, 'off_main', 'newer but on a branch is not "ahead"');
  assert.equal(codeStatus(null, BUILD).state, 'unknown');
  assert.equal(codeStatus({ commit: null, error: 'not a git repository' }, BUILD).state, 'unknown');
  assert.equal(codeStatus(at(HIST[0].c), { commit: null, history: [] }).state, 'no_head');
});

test('deploy contract: deploy.sh passes CASA_COMMIT and CASA_HISTORY in the format build-info parses; the Dockerfile writes them', () => {
  const deploy = readFileSync(new URL('../scripts/deploy.sh', import.meta.url), 'utf8');
  const docker = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
  assert.match(deploy, /--build-arg CASA_COMMIT="\$commit"/);
  assert.match(deploy, /--build-arg CASA_HISTORY="\$history"/);
  assert.match(deploy, /git log -n \d+ --format='%H:%ct'/);
  assert.match(docker, /ARG CASA_COMMIT=/);
  assert.match(docker, /ARG CASA_HISTORY=/);
  assert.match(docker, /writeFileSync\('build-info\.json'/);
  // In the RUNTIME stage (after the last FROM), where /app/build-info.json is read.
  assert.ok(docker.lastIndexOf('ARG CASA_COMMIT') > docker.lastIndexOf('\nFROM '));
});

// ------------------------------------------------------------- the hub ---

test('overview: each runner\'s commit against the build\'s head; casa welcomes update1', async () => {
  const h = await setup();
  const r = await fakeRunner(h.url);
  assert.ok(r.got.find((f) => f.type === 'welcome').features.includes('update1'));
  assert.ok(FEATURES.includes('update1'));
  const ov = h.hub.overview();
  assert.deepEqual(ov.head, { commit: HIST[0].c, short: HIST[0].c.slice(0, 7), date: HIST[0].t });
  const run = ov.runners[0];
  assert.equal(run.code.commit, HIST[2].c);
  assert.equal(run.code_status.state, 'behind');
  assert.equal(run.code_status.behind, 2);
  assert.equal(run.update, null);
  r.ws.close();
});

test('route: refused with the live sessions named (409 sessions_live); force goes through; audited', async () => {
  const h = await setup();
  const reqs = [];
  const r = await fakeRunner(h.url, {
    onReq: (f) => {
      reqs.push(f);
      if (f.op !== 'self_update') return { ok: true };
      return f.args.force ? { started: true, id: 'u-1', from: HIST[2].c, short: HIST[2].c.slice(0, 7), ended: 1 } : { started: false, refused: 'live', live: [{ sid: SID, status: 'running', role: 'session' }] };
    },
  });
  h.store.create({ id: SID, runner: 'ct105', account: 'personal', machine: 'HomeLab', project: 'proj', cwd: '/srv/proj', title: 'Fix the gate', status: 'running', mode: 'default', model: null, owner: 'devon', created_at: 1, last_activity: 1, fault: null, detail: null, tokens_in: 0, tokens_out: 0, origin: 'casa', api_key_source: null, archived: 0 });

  const no = await h.post('/api/v1/claude/runners/ct105/update', {});
  assert.equal(no.statusCode, 409);
  assert.equal(no.json().error, 'sessions_live');
  assert.deepEqual(no.json().live, [{ sid: SID, status: 'running', role: 'session', title: 'Fix the gate', project: 'proj' }]);
  assert.deepEqual(reqs.at(-1).args, {});
  assert.equal(h.hub.updates.get('ct105'), undefined);

  const yes = await h.post('/api/v1/claude/runners/ct105/update', { force: true });
  assert.equal(yes.statusCode, 202);
  assert.deepEqual(reqs.at(-1).args, { force: true });
  assert.equal(yes.json().state, 'running');
  assert.equal(yes.json().from, HIST[2].c);
  assert.match(yes.json().steps[0].text, /started by devon, ending 1 idle session/);
  const audited = h.audits.filter((a) => a.method === 'POST /api/v1/claude/runners/:runner/update');
  assert.equal(audited.length, 2);
  assert.deepEqual(audited.map((a) => a.params), [{ update: true, force: false }, { update: true, force: true }]);
  assert.ok(audited.every((a) => a.user === 'devon' && a.target === 'ct105'));

  // A second press while it runs.
  const again = await h.post('/api/v1/claude/runners/ct105/update', { force: true });
  assert.equal(again.statusCode, 409);
  assert.equal(again.json().error, 'update_unavailable');
  r.ws.close();
});

test('route: unknown runner 404; offline 409; a runner without update1 is told to update by hand; a runner refusal is a 502 with its words', async () => {
  const h = await setup();
  assert.equal((await h.post('/api/v1/claude/runners/nope/update')).statusCode, 404);
  const off = await h.post('/api/v1/claude/runners/ct105/update');
  assert.equal(off.statusCode, 409);
  assert.equal(off.json().error, 'runner_offline');
  const old = await fakeRunner(h.url, { commit: null, features: ['team1', 'handoff1', 'accounts1'] });
  const res = await h.post('/api/v1/claude/runners/ct105/update');
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().error, 'update_unavailable');
  assert.match(res.json().detail, /predates remote update.*BOOTSTRAP\.md/);
  assert.ok(!old.got.some((f) => f.type === 'req' && f.op === 'self_update'), 'never asked');
  assert.equal(h.hub.overview().runners[0].code_status.state, 'unknown');
  old.ws.close();
  await until(() => !h.hub.online('ct105'));
  const dirty = await fakeRunner(h.url, { onReq: (f) => (f.op === 'self_update' ? new Error("the runner's checkout has uncommitted changes (runner/src/x.mjs); commit or discard them by hand first") : { ok: true }) });
  const d = await h.post('/api/v1/claude/runners/ct105/update');
  assert.equal(d.statusCode, 502);
  assert.match(d.json().detail, /uncommitted changes \(runner\/src\/x\.mjs\)/);
  dirty.ws.close();
});

test('progress: update frames stream into the overview; the runner coming back on the new commit is "done"; audited with the outcome', async () => {
  const h = await setup();
  const r = await fakeRunner(h.url, { onReq: (f) => (f.op === 'self_update' ? { started: true, id: 'u-2', from: HIST[2].c, ended: 0 } : { ok: true }) });
  assert.equal((await h.post('/api/v1/claude/runners/ct105/update', {})).statusCode, 202);
  r.send({ type: 'update', id: 'u-2', state: 'running', step: 'fetch', text: 'Fetching origin/main', from: HIST[2].c });
  r.send({ type: 'update', id: 'u-2', state: 'running', step: 'npm', text: 'npm ci --omit=dev', from: HIST[2].c });
  await until(() => h.hub.updates.get('ct105').steps.length === 3);
  assert.equal(h.hub.overview().runners[0].update.state, 'running');
  r.send({ type: 'update', id: 'u-2', state: 'done', step: 'restart', text: 'Restarting', from: HIST[2].c, to: HIST[0].c, commits: 2 });
  await until(() => h.hub.updates.get('ct105').state === 'restarting');
  assert.equal(h.hub.updates.get('ct105').to, HIST[0].c);
  r.ws.close();
  await until(() => !h.hub.online('ct105'));
  assert.equal(h.hub.overview().runners[0].update.state, 'restarting', 'going away is expected now');
  const back = await fakeRunner(h.url, { commit: HIST[0].c });
  const u = h.hub.overview().runners[0];
  assert.equal(u.update.state, 'done');
  assert.equal(u.code_status.state, 'current');
  const out = h.audits.find((a) => a.method === 'claude.runner_update');
  assert.equal(out.decision, 'allow');
  assert.equal(out.reason, `${HIST[2].c.slice(0, 7)} -> ${HIST[0].c.slice(0, 7)}`);
  back.ws.close();
});

test('progress: a failure with rollback is shown and audited as denied; a link drop mid-update is not a failure; coming back on the wrong commit is', async () => {
  const h = await setup();
  let n = 0;
  const onReq = (f) => (f.op === 'self_update' ? { started: true, id: `u-${++n}`, from: HIST[2].c, ended: 0 } : { ok: true });
  const r = await fakeRunner(h.url, { onReq });
  await h.post('/api/v1/claude/runners/ct105/update', {});
  r.send({ type: 'update', id: 'u-1', state: 'failed', step: 'failed', text: 'npm ERR! EBUSY', error: 'npm ci --omit=dev: npm ERR! code EBUSY', from: HIST[2].c, to: HIST[2].c, rolled_back: true });
  await until(() => h.hub.updates.get('ct105').state === 'failed');
  const u = h.hub.overview().runners[0].update;
  assert.match(u.error, /EBUSY/);
  assert.equal(u.rolled_back, true);
  assert.equal(h.audits.find((a) => a.method === 'claude.runner_update').decision, 'deny');

  // Another attempt; the link drops while it runs, and the same process says hello again.
  await h.post('/api/v1/claude/runners/ct105/update', {});
  r.ws.close();
  await until(() => !h.hub.online('ct105'));
  const again = await fakeRunner(h.url, { onReq, updating: 'u-2' });
  assert.equal(h.hub.updates.get('ct105').state, 'running', 'a link drop is not a restart');
  again.send({ type: 'update', id: 'u-2', state: 'done', step: 'restart', text: 'Restarting', from: HIST[2].c, to: HIST[0].c, commits: 2 });
  await until(() => h.hub.updates.get('ct105').state === 'restarting');
  again.ws.close();
  await until(() => !h.hub.online('ct105'));
  const wrong = await fakeRunner(h.url, { commit: HIST[2].c });
  const v = h.hub.updates.get('ct105');
  assert.equal(v.state, 'failed');
  assert.match(v.error, /came back on 2222222, not 0000000/);
  wrong.ws.close();
});

// -------------------------------------------------------------- the page ---

const OV = { head: { commit: HIST[0].c, short: HIST[0].c.slice(0, 7) }, sessions: [], runners: [] };
const runner = (o = {}) => ({
  id: 'workpc', account: 'work', machine: 'Work PC', online: true, features: ['accounts1', 'update1'], projects: [], accounts: [{ name: 'work', default: true }],
  code: { commit: HIST[3].c, short: HIST[3].c.slice(0, 7), branch: 'main', dirty: false }, code_status: { state: 'behind', behind: 3, head: HIST[0].c, known: 5 }, update: null,
  ...o,
});

test('page: the Runner row shows the commit, "N commits behind" the head, and Update', () => {
  const card = machineCardHtml(runner(), OV);
  assert.match(card, /<dt>Runner<\/dt>/);
  assert.match(card, /<code>3333333<\/code> · 3 commits behind <code>0000000<\/code>/);
  assert.match(card, /data-rupdate="workpc"/);
  assert.doesNotMatch(card, /data-rupdate="workpc" disabled/);
  assert.match(machineCardHtml(runner({ code: { commit: HIST[0].c, branch: 'main' }, code_status: { state: 'current', behind: 0 } }), OV), /<code>0000000<\/code> · up to date/);
  assert.match(machineCardHtml(runner({ code: { commit: HIST[3].c, branch: 'fix', dirty: true } }), OV), /<s>modified · on fix<\/s>/);
  assert.equal(codeWords({ code_status: { state: 'behind', behind: 1 } }, OV), '1 commit behind <code>0000000</code>');
  assert.match(codeWords({ code_status: { state: 'no_head' } }, OV), /does not know main/);
  // Offline: no button. Too old: told to update by hand, no button.
  assert.doesNotMatch(machineCardHtml(runner({ online: false }), OV), /data-rupdate/);
  const old = machineCardHtml(runner({ features: ['accounts1'], code: null, code_status: { state: 'unknown' } }), OV);
  assert.doesNotMatch(old, /data-rupdate/);
  assert.match(old, /does not report its commit/);
  assert.match(old, /update it once by hand \(runner\/windows\/BOOTSTRAP\.md/);
});

test('page: progress, success (old → new) and failure ("still on <old>")', () => {
  const steps = [{ at: 1, step: 'start', text: 'Update started by devon' }, { at: 2, step: 'npm', text: 'npm ci --omit=dev' }];
  const running = machineCardHtml(runner({ update: { state: 'running', from: HIST[3].c, to: null, steps } }), OV);
  assert.match(running, /Updating… npm ci --omit=dev/);
  assert.match(running, /data-rupdate="workpc" disabled>Updating…/);
  assert.match(updateStateHtml({ state: 'restarting', from: HIST[3].c, to: HIST[0].c, steps }), /Updated <code>3333333<\/code> → <code>0000000<\/code>; restarting/);
  assert.match(updateStateHtml({ state: 'done', from: HIST[3].c, to: HIST[0].c, commits: 3, steps, ended: 1000 }, 61_000), /Updated <code>3333333<\/code> → <code>0000000<\/code> \(3 commits\) · 1m ago/);
  assert.match(updateStateHtml({ state: 'done', from: HIST[0].c, to: HIST[0].c, steps, ended: 1000 }, 2000), /Already up to date/);
  const failed = updateStateHtml({ state: 'failed', from: HIST[3].c, to: HIST[3].c, error: 'npm ci: EBUSY <locked>\nmore', rolled_back: true, steps });
  assert.match(failed, /Update failed: npm ci: EBUSY &lt;locked&gt; Still on <code>3333333<\/code>\./);
  assert.doesNotMatch(failed, /more/);
  assert.match(updateStateHtml({ state: 'failed', from: HIST[3].c, to: HIST[3].c, error: 'x', rolled_back: false, steps }), /Rollback failed/);
});

test('page: the confirm names live sessions and offers "Update anyway" (force); none, plain Update', () => {
  const r = runner();
  const calm = updateConfirm(r, OV);
  assert.equal(calm.title, 'Update Work PC?');
  assert.equal(calm.yes, 'Update');
  assert.equal(calm.force, false);
  assert.match(calm.body, /from 3333333 to origin\/main \(casa's build is 0000000\).*rolls back and stays on 3333333/);
  const ov = { ...OV, sessions: [
    { id: SID, runner: 'workpc', status: 'running', title: 'Port the build', role: null, parent_id: null },
    { id: 'w1', runner: 'workpc', status: 'idle', title: 'tests', parent_id: SID },
    { id: 'x', runner: 'workpc', status: 'done', title: 'old' },
    { id: 'y', runner: 'ct105', status: 'running', title: 'elsewhere' },
  ] };
  const busy = updateConfirm(r, ov);
  assert.equal(busy.yes, 'Update anyway');
  assert.equal(busy.force, true);
  assert.match(busy.body, /Live there now: Port the build, tests \(worker\)\. Updating ends them/);
  assert.doesNotMatch(busy.body, /old|elsewhere/);
  // After a 409, the runner's own list.
  const told = updateConfirm(r, OV, [{ sid: SID, title: null, role: 'manager' }]);
  assert.match(told.body, /Live there now: 77777777 \(manager\)\. Updating ends it/);
});

test('drain: Update anyway on a busy runner is draining; the status names the turns it waits for (casa titles), one line kept current, overdue said; cleared when it moves on', async () => {
  const h = await setup();
  const r = await fakeRunner(h.url, { onReq: (f) => (f.op === 'self_update' ? { started: true, id: 'u-d', from: HIST[2].c, ended: 1, draining: [{ sid: SID, status: 'running', role: 'worker', title: null }] } : { ok: true }) });
  h.store.create({ id: SID, runner: 'ct105', account: 'personal', machine: 'HomeLab', project: 'proj', cwd: '/srv/proj', title: 'Notivelo CI', status: 'running', mode: 'default', model: null, owner: 'devon', created_at: 1, last_activity: 1, fault: null, detail: null, tokens_in: 0, tokens_out: 0, origin: 'casa', api_key_source: null, archived: 0 });
  const res = await h.post('/api/v1/claude/runners/ct105/update', { force: true });
  assert.equal(res.statusCode, 202);
  assert.match(res.json().steps[0].text, /ending 1 idle session; waiting for 1 turn to end/);
  assert.deepEqual(res.json().draining.sessions, [{ sid: SID, title: 'Notivelo CI', status: 'running', role: 'worker' }]);
  for (let i = 0; i < 3; i++) r.send({ type: 'update', id: 'u-d', state: 'running', step: 'drain', text: `Draining: waiting for ${SID.slice(0, 8)} (${i})`, waiting: [{ sid: SID, status: 'running', role: 'worker' }], overdue: i === 2, since: 5, from: HIST[2].c });
  await until(() => h.hub.updates.get('ct105').steps.at(-1).text.endsWith('(2)'));
  const u = h.hub.overview().runners[0].update;
  assert.equal(u.steps.filter((s) => s.step === 'drain').length, 1, 'heartbeats replace the drain line');
  assert.equal(u.draining.overdue, true);
  assert.equal(u.draining.sessions[0].title, 'Notivelo CI');
  assert.match(updateStateHtml(u), /Draining: waiting for Notivelo CI.*past the limit; not interrupting/);
  r.send({ type: 'update', id: 'u-d', state: 'running', step: 'drained', text: 'Every turn has ended', waiting: [], from: HIST[2].c });
  r.send({ type: 'update', id: 'u-d', state: 'running', step: 'fetch', text: 'Fetching origin/main', from: HIST[2].c });
  await until(() => h.hub.updates.get('ct105').steps.at(-1).step === 'fetch');
  assert.equal(h.hub.updates.get('ct105').draining, null);
  assert.match(updateStateHtml(h.hub.overview().runners[0].update), /Updating… Fetching origin\/main/);
  r.ws.close();
});

test('page: draining reads "Draining: waiting for <title>"; the confirm says mid-turn sessions finish first', () => {
  const u = { state: 'running', from: HIST[3].c, steps: [{ at: 1, step: 'drain', text: 'x' }], draining: { sessions: [{ sid: SID, title: 'Port the build', status: 'running' }], overdue: false, since: 1000 } };
  assert.match(updateStateHtml(u, 1000 + 5 * 60_000), /<p class="mupd run">Draining: waiting for Port the build · 5m<\/p>/);
  const ov = { ...OV, sessions: [{ id: SID, runner: 'workpc', status: 'running', title: 'Port the build', role: null, parent_id: null }] };
  assert.match(updateConfirm(runner(), ov).body, /One is mid-turn: the update waits for it to finish \(never interrupted\)/);
  assert.doesNotMatch(updateConfirm(runner(), OV, [{ sid: SID, status: 'idle', role: 'session' }]).body, /mid-turn/);
});
