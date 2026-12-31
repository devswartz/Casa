/*
 * Manager/worker teams, end to end inside the runner: a real Runner, the
 * scripted SDK (spends nothing), and REAL git in a throwaway repository.
 *
 * The manager's tools are called directly (the way Claude Code would call
 * them); workers are scripted sessions that edit, commit, ask and report.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Runner, fromDevon, gitEnv } from '../src/runner.mjs';
import { parseConfig } from '../src/config.mjs';
import { loadLimits, mergeLimits, workerCaps } from '../src/projects.mjs';
import {
  MANAGER_BUILTINS, Team, UPDATE_GAP_MS, accountLines, capList, capText, collapseHints, WAKE_DEBOUNCE_MS, WORKER_DISALLOWED, managerPrompt, normScope, overlaps, unitsOf, within, workerPrompt,
} from '../src/team.mjs';
import { isForbidden } from '../src/safety.mjs';
import { GIT_ENV, git, makeRepo } from './git-repo.mjs';
import { TOKEN, fakeSdk, fakeZ, limitTurn } from './fake-sdk.mjs';
import { RESUME_MARGIN_MS } from '../src/autoresume.mjs';

const LIMIT_RESET = Math.floor(Date.now() / 1000) + 3600;

const until = async (p, ms = 4000, what = 'condition') => { const t = Date.now(); while (!p()) { if (Date.now() - t > ms) throw new Error(`timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 5)); } };
const MGR = 'aaaaaaaa-1111-4111-8111-111111111111';

function fakeLink() {
  const l = new EventEmitter();
  l.durable = []; l.sent = [];
  l.sendDurable = (f) => l.durable.push(f);
  l.send = (f) => l.sent.push(f);
  return l;
}

const role = (options) => (/You are a WORKER/.test(options.systemPrompt?.append ?? '') ? 'worker' : /SUB-MANAGER/.test(options.systemPrompt?.append ?? '') ? 'sub' : /MANAGER/.test(options.systemPrompt?.append ?? '') ? 'manager' : 'plain');
const textOf = (msg) => (typeof msg.message.content === 'string' ? msg.message.content : msg.message.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n'));
const toolIn = (options, name) => options.mcpServers.casa.tools.find((t) => t.name === name)?.handler;

/**
 * Workers act on their task text:
 *   "write F TEXT"  edit file F, commit, report done
 *   "ask"           AskUserQuestion, then report what the manager said
 *   "askm"          the ask_manager tool, then report
 *   "upd"           update_manager (timed into options.updTook), work a bit, then report
 *   "burn"          one huge response (for the budget)
 *   "silent"        end without a report
 *   "bg T1 T2"      start background jobs T1, T2 and end its turn waiting on them
 *   "held TASK"     wait until releaseHeld(), then do TASK (holdWorkers() re-arms it per test)
 *   follow-up "rebase B onto T, resolve F[, G]"  rebase, settle conflicts as "resolved", report
 */
let held;
const holdWorkers = () => { held = Promise.withResolvers(); };
const releaseHeld = () => held.resolve();
holdWorkers();
async function* teamScript(msg, options) {
  const r = role(options);
  let text = textOf(msg);
  if (r === 'manager' || r === 'sub' || r === 'plain') {
    yield { type: 'assistant', parent_tool_use_id: null, message: { id: `m-${Math.random()}`, content: [{ type: 'text', text: `ok: ${text.slice(0, 40)}` }], usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 1000, cache_creation_input_tokens: 100 } } };
    yield { type: 'result', subtype: 'success', num_turns: 1, usage: { input_tokens: 10, output_tokens: 5 } };
    return;
  }
  const rb = /^\[team\] From your manager: .*?rebase \S+ onto (\S+), resolve (.+?), commit/.exec(text);
  if (rb) {
    const g = (...a) => execFileSync('git', a, { cwd: options.cwd, env: GIT_ENV, encoding: 'utf8', stdio: 'pipe' });
    try { g('rebase', rb[1]); } catch {
      for (const f of rb[2].split(', ')) { writeFileSync(join(options.cwd, f), 'resolved\n'); g('add', f); }
      g('-c', 'core.editor=true', 'rebase', '--continue');
    }
    await toolIn(options, 'report')({ status: 'done', summary: `rebased onto ${rb[1]}` });
    yield { type: 'result', subtype: 'success', num_turns: 1 };
    return;
  }
  if (/^\[team\] From your manager/.test(text)) {
    yield { type: 'assistant', parent_tool_use_id: null, message: { id: `m-${Math.random()}`, content: [{ type: 'text', text: `follow-up done: ${text.slice(30, 80)}` }] } };
    await toolIn(options, 'report')({ status: 'done', summary: `follow-up: ${text.slice(30, 80)}` });
    yield { type: 'result', subtype: 'success', num_turns: 1 };
    return;
  }
  const hd = /^held (.+)$/s.exec(text);
  if (hd) { await held.promise; text = hd[1]; }
  const w = /^write (\S+) (.+)$/s.exec(text);
  if (w) {
    writeFileSync(join(options.cwd, w[1]), `${w[2]}\n`);
    execFileSync('git', ['add', w[1]], { cwd: options.cwd, env: GIT_ENV });
    execFileSync('git', ['commit', '-q', '-m', `edit ${w[1]}`], { cwd: options.cwd, env: GIT_ENV });
    await toolIn(options, 'report')({ status: 'done', summary: `wrote ${w[1]}`, files_changed: [w[1]], tests: 'none' });
    yield { type: 'assistant', parent_tool_use_id: null, message: { id: `m-${Math.random()}`, content: [{ type: 'text', text: 'done' }], usage: { input_tokens: 5, output_tokens: 5 } } };
    yield { type: 'result', subtype: 'success', num_turns: 2 };
    return;
  }
  if (text === 'ask') {
    const q = { questions: [{ question: 'Which colour?', header: 'Colour', multiSelect: false, options: [{ label: 'Red', description: '' }, { label: 'Blue', description: '' }] }] };
    const a = await options.canUseTool('AskUserQuestion', q, { signal: new AbortController().signal });
    await toolIn(options, 'report')({ status: 'done', summary: `answers: ${JSON.stringify(a.updatedInput?.answers ?? a.message)}` });
    yield { type: 'result', subtype: 'success', num_turns: 2 };
    return;
  }
  if (text === 'askm') {
    const res = await toolIn(options, 'ask_manager')({ question: 'May I delete tmp/?' }, {});
    await toolIn(options, 'report')({ status: 'done', summary: res.content[0].text });
    yield { type: 'result', subtype: 'success', num_turns: 2 };
    return;
  }
  if (text === 'upd') {
    const t0 = Date.now();
    const res = await toolIn(options, 'update_manager')({ text: 'all 8 queued' }, {});
    options.updTook = { ms: Date.now() - t0, text: res.content[0].text };
    await new Promise((r) => setTimeout(r, 300));
    await toolIn(options, 'report')({ status: 'done', summary: 'queued' });
    yield { type: 'result', subtype: 'success', num_turns: 2 };
    return;
  }
  if (text === 'burn') {
    yield { type: 'assistant', parent_tool_use_id: null, message: { id: 'big', content: [{ type: 'text', text: 'thinking hard' }], usage: { input_tokens: 0, output_tokens: 100_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } };
    await new Promise((r) => setTimeout(r, 200));
    yield { type: 'result', subtype: 'success', num_turns: 1 };
    return;
  }
  const bg = /^bg (.+)$/.exec(text);
  if (bg) {
    yield bgChanged(...bg[1].split(' '));
    yield said('Started the jobs; I will continue when they finish');
    yield turnDone;
    return;
  }
  if (text === 'limit') { yield* limitTurn(LIMIT_RESET); return; }
  if (/^\[auto-resume\]/.test(text)) {
    await toolIn(options, 'report')({ status: 'done', summary: 'carried on after the reset' });
    yield { type: 'result', subtype: 'success', num_turns: 1 };
    return;
  }
  if (text === 'longreport') {
    const summary = Array.from({ length: 60 }, (_, i) => `Step ${i + 1} changed the parser so that case ${i} is handled.`).join(' ');
    await toolIn(options, 'report')({ status: 'done', summary, files_changed: Array.from({ length: 45 }, (_, i) => `src/f${i}.mjs`),
      tests: 'npm test\n312 tests\n312 pass\n0 fail\n' + 'x'.repeat(400), notes: 'n'.repeat(900) });
    yield { type: 'result', subtype: 'success', num_turns: 1 };
    return;
  }
  if (text === 'hang') { await new Promise((r) => setTimeout(r, 3000)); return; }
  yield { type: 'assistant', parent_tool_use_id: null, message: { id: `m-${Math.random()}`, content: [{ type: 'text', text: 'my last words' }] } };
  yield { type: 'result', subtype: 'success', num_turns: 1 };
}

function setup({ limits = {}, sdkOpts = {}, parentEnv = null, features = ['scan1', 'team1'], runnerOpts = {}, idleMinutes = 20, projectLimits = undefined, extraConfig = {} } = {}) {
  const { base, repo } = makeRepo();
  const config = parseConfig(JSON.stringify({ ...extraConfig,
    runner: 'testrun', account: 'personal', machine: 'TEST', casa: 'wss://example.invalid/api/v1/claude/runner',
    secretFile: '/dev/null', tokenFile: '/dev/null', configDir: join(base, 'cfg'),
    projects: [{ name: 'proj', path: repo, ...(projectLimits ? { teamLimits: projectLimits } : {}) }], worktreeRoot: join(base, 'worktrees'), teamLimits: limits, idleMinutes,
  }));
  const sdk = fakeSdk({ script: teamScript, ...sdkOpts });
  const link = fakeLink();
  const r = new Runner({
    config, sdk, z: fakeZ, link, readToken: () => TOKEN, log: () => {}, wakeDebounceMs: 5, gateSettleMs: 50, ...runnerOpts,
    parentEnv: parentEnv ?? { PATH: process.env.PATH, HOME: tmpdir() },
  });
  link.emit('ready', { type: 'welcome', features });
  const req = async (op, args) => {
    const rid = Math.random().toString(36).slice(2);
    link.emit('frame', { type: 'req', rid, op, args });
    await until(() => link.sent.find((f) => f.rid === rid), 4000, `reply to ${op}`);
    return link.sent.find((f) => f.rid === rid);
  };
  const optsOf = (sid) => [...sdk.calls.queries].reverse().find((q) => (q.options.sessionId ?? q.options.resume) === sid)?.options;
  const call = async (sid, name, args = {}) => {
    const h = toolIn(optsOf(sid), name);
    assert.ok(h, `${name} is not one of ${sid.slice(0, 8)}'s tools`);
    const res = await h(args);
    const t = res.content[0].text;
    let data;
    try { data = JSON.parse(t); } catch { data = t; }
    return { error: res.isError ? t : null, data };
  };
  const events = (sid, k) => link.durable.filter((f) => f.type === 'ev' && f.sid === sid && (!k || f.e.k === k)).map((f) => f.e);
  const startManager = async (extra = {}) => {
    const res = await req('start', { sid: MGR, project: 'proj', mode: 'default', content: [{ type: 'text', text: 'lead the team' }], title: 'lead', team: { role: 'manager', ask_deploy: false, ...extra } });
    assert.equal(res.ok, true, res.error);
    await until(() => r.live(MGR)?.status === 'idle', 4000, 'manager idle');
    return res;
  };
  // What the old blocking wait_for_workers was used for in these tests: until
  // the named workers (default: every worker in the team) are no longer working.
  const settle = async (sids = null, ms = 4000) => {
    const list = () => (sids ?? [...r.team.nodes.values()].filter((n) => n.parent).map((n) => n.sid)).map((x) => r.team.get(x));
    await until(() => list().every((n) => n && n.state !== 'working'), ms, 'workers to settle');
  };
  return { base, repo, r, sdk, link, req, call, optsOf, events, startManager, settle, team: () => r.team };
}

// ---------------------------------------------------------------- scopes ---

test('scope paths: normalised, relative only, no climbing, no globs', () => {
  assert.deepEqual(normScope(['./src/', 'docs/**', '.', 'a\\b']), ['src', 'docs', '', 'a/b']);
  assert.throws(() => normScope([]), /at least one/);
  assert.throws(() => normScope(['/etc']), /relative/);
  assert.throws(() => normScope(['src/../..']), /climbs out/);
  assert.throws(() => normScope(['src/*.js']), /not glob/);
});

test('overlap: same path, parent/child and the whole tree collide; siblings and prefixes do not', () => {
  assert.ok(overlaps(['src/a'], ['src/a']));
  assert.ok(overlaps(['src'], ['src/a/b.js']));
  assert.ok(overlaps(['src/a/b.js'], ['src']));
  assert.ok(overlaps([''], ['anything']));
  assert.equal(overlaps(['src/a'], ['src/ab']), null, 'a name prefix is not a path prefix');
  assert.equal(overlaps(['a.txt'], ['b.txt']), null);
  assert.ok(within(['src/a/x'], ['src/a']));
  assert.ok(!within(['src/b'], ['src/a']));
  assert.ok(within(['x'], ['']));
});

test('usage units weight output and cache writes above reads', () => {
  assert.equal(unitsOf({ input: 100, output: 10, cache_read: 1000, cache_write: 40 }), 100 + 50 + 100 + 50);
});

// --------------------------------------------------------------- prompts ---

test('the deploy flag is in the manager prompt, both ways; worker prompts carry scope and branch', () => {
  const n = { sid: MGR, parent: null, depth: 0, project: 'proj', cwd: '/p', askDeploy: true, models: { light: 'haiku' } };
  const on = managerPrompt(n, { machine: 'TEST', account: 'personal', maxWorkers: 6, maxDepth: 2 });
  assert.match(on, /ASK BEFORE DEPLOY IS ON/);
  assert.match(on, /Light "haiku"/);
  assert.match(on, /Devon talks only to you/);
  assert.match(managerPrompt({ ...n, askDeploy: false }, {}), /Ask before deploy is OFF: you may deploy on your own/);
  const sub = managerPrompt({ ...n, parent: MGR, depth: 1, branch: 'casa/x' }, {});
  assert.match(sub, /SUB-MANAGER/);
  assert.match(sub, /never talk to Devon/);
  assert.doesNotMatch(sub, /DEPLOY IS ON/, 'only the top manager is told about deploys');
  const w = workerPrompt({ parent: MGR, scope: ['src', ''], branch: 'casa/w', cwd: '/wt', budget: { minutes: 30, units: 500_000 }, role: 'worker' }, {});
  assert.match(w, /never talk to Devon/);
  assert.match(w, /src, \(whole tree\)/);
  assert.match(w, /branch casa\/w/);
  assert.match(w, /mcp__casa__report/);
  assert.match(w, /progress or status with mcp__casa__update_manager/);
  assert.match(w, /mcp__casa__ask_manager\) only what you cannot continue without: it blocks you until answered/);
  assert.match(sub, /Status goes to mcp__casa__update_manager/);
  assert.match(sub, /only what you cannot continue without: it blocks you until answered/);
  assert.match(on, /An "asks:" line blocks that worker until you answer with message_worker/);
  assert.match(on, /"update:" lines need no answer/);
  // Parallel by default (Devon, 2026-12-02): one clause each, no lock talk.
  assert.match(on, /Unrelated work gets a NEW worker in parallel; message_worker is only for a worker's own task/);
  assert.match(on, /review its branch before every merge_worker into the project's main branch/);
  assert.doesNotMatch(on, /overlap no active worker/);
  assert.match(sub, /review its branch before every merge_worker into your branch casa\/x/);
  assert.match(w, /Do not push, merge or rebase unless your manager asks/);
});

test('a manager session: read-only built-ins, the team tools, its prompt, phone approvals untouched', async () => {
  const h = setup();
  const res = await h.startManager({ ask_deploy: true });
  assert.deepEqual(res.data.team, { repo: true, branch: 'main' });
  const o = h.optsOf(MGR);
  assert.deepEqual(o.tools, [...MANAGER_BUILTINS]);
  assert.ok(!o.tools.includes('Bash') && !o.tools.includes('Edit') && !o.tools.includes('Write'));
  for (const t of ['start_worker', 'list_workers', 'message_worker', 'wait_for_workers', 'get_result', 'stop_worker', 'merge_worker', 'compact_self', 'rotate_self', 'notify_devon']) {
    assert.ok(o.allowedTools.includes(`mcp__casa__${t}`), t);
  }
  assert.ok(o.allowedTools.includes('mcp__casa__show_user'), 'the top manager can still show Devon things');
  assert.match(o.systemPrompt.append, /driven from Devon's phone/);
  assert.match(o.systemPrompt.append, /ASK BEFORE DEPLOY IS ON/);
  assert.equal(o.permissionMode, 'bypassPermissions', 'casa asked for default; a manager never prompts');
  for (const t of ['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Bash']) { assert.ok(!o.tools.includes(t) && o.disallowedTools.includes(t), t); }
  assert.deepEqual(MANAGER_BUILTINS, ['Read', 'Grep', 'Glob', 'AskUserQuestion']);
  assert.equal(h.r.hello().features.includes('team1'), true);
});

// ------------------------------------------------------ the happy path ---

test('two workers on separate files edit and commit in their own worktrees; the manager merges both', async () => {
  const h = setup();
  await h.startManager();
  const w1 = await h.call(MGR, 'start_worker', { task: 'write a.txt AAA', scope: { paths: ['a.txt'] }, model: 'haiku', model_reason: 'mechanical edit' });
  const w2 = await h.call(MGR, 'start_worker', { task: 'write b.txt BBB', scope: { paths: ['b.txt'] }, model: 'haiku', model_reason: 'mechanical edit' });
  assert.equal(w1.error, null, w1.error);
  assert.equal(w2.error, null, w2.error);
  assert.notEqual(w1.data.worktree, w2.data.worktree);
  assert.ok(w1.data.worktree.startsWith(join(h.base, 'worktrees')), 'worktrees live in the runner-owned root');
  assert.ok(!w1.data.worktree.startsWith(h.repo));

  // casa learns of each worker BEFORE any of its events.
  const spawnAt = h.link.durable.findIndex((f) => f.type === 'spawn' && f.sid === w1.data.sid);
  const firstEv = h.link.durable.findIndex((f) => f.type === 'ev' && f.sid === w1.data.sid);
  assert.ok(spawnAt > -1 && spawnAt < firstEv, 'spawn precedes the worker\'s events');
  const spawn = h.link.durable[spawnAt];
  assert.deepEqual([spawn.parent, spawn.root, spawn.depth, spawn.role, spawn.model, spawn.model_reason], [MGR, MGR, 1, 'worker', 'haiku', 'mechanical edit']);
  assert.deepEqual(spawn.scope, ['a.txt']);

  // Workers run free, in their worktree, without the routes to Devon.
  const wo = h.optsOf(w1.data.sid);
  assert.equal(wo.permissionMode, 'bypassPermissions');
  assert.equal(wo.cwd, w1.data.worktree);
  assert.equal(wo.model, 'haiku');
  assert.deepEqual(wo.settingSources, ['user', 'project', 'local'], 'the guard hook still loads');
  for (const t of ['PushNotification', 'SendMessage', 'RemoteTrigger']) assert.ok(wo.disallowedTools.includes(t), t);
  assert.ok(!wo.allowedTools.includes('mcp__casa__show_user'), 'nothing a worker does is shown to Devon');
  assert.ok(wo.allowedTools.includes('mcp__casa__report'));

  // (The test's manager is idle between tool calls, so an early report may
  // already have woken it; name both workers.)
  await h.settle([w1.data.sid, w2.data.sid]);
  const wait = await h.call(MGR, 'wait_for_workers', { ids: [w1.data.id, w2.data.id], mode: 'all', timeout_sec: 5, detail: true });
  assert.equal(wait.data.result, 'snapshot');
  assert.equal(wait.data.running, 0);
  assert.deepEqual(wait.data.workers.map((w) => w.state).sort(), ['done', 'done']);

  const g1 = await h.call(MGR, 'get_result', { id: w1.data.id, detail: true });
  assert.equal(g1.data.report.status, 'done');
  assert.deepEqual(g1.data.files, ['a.txt']);
  assert.equal(g1.data.commits.length, 1);

  const m1 = await h.call(MGR, 'merge_worker', { id: w1.data.id });
  const m2 = await h.call(MGR, 'merge_worker', { id: w2.data.id });
  assert.equal(m1.data.merged, true, JSON.stringify(m1));
  assert.equal(m2.data.merged, true, JSON.stringify(m2));
  assert.deepEqual([m1.data.how, m2.data.how], ['fast-forward', 'merge']);
  assert.equal(readFileSync(join(h.repo, 'a.txt'), 'utf8'), 'AAA\n');
  assert.equal(readFileSync(join(h.repo, 'b.txt'), 'utf8'), 'BBB\n');
  // Cleaned up: no worktree on disk, no branch left.
  assert.equal(existsSync(w1.data.worktree), false);
  assert.equal(git(h.repo, 'branch', '--list', 'casa/*'), '');
  assert.equal(git(h.repo, 'worktree', 'list').split('\n').length, 1);
  assert.deepEqual(h.events(w1.data.sid, 'team').map((e) => e.state), ['done', 'merged']);
  h.r.live(MGR)?.close();
});

// -------------------------------------------------------------- locks ---

test('git: overlapping workers run AT ONCE (a hint, never a refusal); both branches merge; a conflict is routed back and resolves', async () => {
  holdWorkers();
  const h = setup();
  await h.startManager();
  const w1 = await h.call(MGR, 'start_worker', { task: 'held write a.txt from one', scope: { paths: ['a.txt'] } });
  const w2 = await h.call(MGR, 'start_worker', { task: 'held write a.txt from two', scope: { paths: ['a.txt'] } });
  const w3 = await h.call(MGR, 'start_worker', { task: 'held write c.txt sea', scope: { paths: ['.'] } });
  for (const w of [w1, w2, w3]) assert.equal(w.error, null, w.error);
  assert.match(w2.data.warnings[0], new RegExp(`a\\.txt overlaps a\\.txt of ${w1.data.id} .*any conflict shows at merge`));
  assert.equal(w3.data.warnings.length, 0, 'the whole tree (".") hints nothing');
  // All three mid-turn at the same moment, each on its own branch.
  await until(() => [w1, w2, w3].every((w) => h.r.live(w.data.sid)?.status === 'running'), 4000, 'three workers running');
  assert.equal(new Set([w1, w2, w3].map((w) => w.data.branch)).size, 3);
  releaseHeld();
  await h.settle();

  const m1 = await h.call(MGR, 'merge_worker', { id: w1.data.id });
  const m3 = await h.call(MGR, 'merge_worker', { id: w3.data.id });
  assert.deepEqual([m1.data.how, m3.data.how], ['fast-forward', 'merge'], 'w3 left an older main and still merges clean');
  const m2 = await h.call(MGR, 'merge_worker', { id: w2.data.id });
  assert.equal(m2.data.merged, false);
  assert.deepEqual(m2.data.conflicts, ['a.txt']);
  assert.equal(m2.data.resolve, `message_worker ${w2.data.id}: rebase ${w2.data.branch} onto main, resolve a.txt, commit and report; then merge_worker again`);
  assert.equal(git(h.repo, 'status', '--porcelain'), '', 'main is never left mid-merge');

  // The manager does what the result says.
  const sent = await h.call(MGR, 'message_worker', { id: w2.data.id, text: m2.data.resolve });
  assert.equal(sent.error, null, sent.error);
  await h.settle([w2.data.sid]);
  const again = await h.call(MGR, 'merge_worker', { id: w2.data.id });
  assert.equal(again.data.merged, true, JSON.stringify(again));
  assert.equal(again.data.how, 'fast-forward', 'rebased onto the merged main');
  assert.equal(readFileSync(join(h.repo, 'a.txt'), 'utf8'), 'resolved\n');
  assert.equal(readFileSync(join(h.repo, 'c.txt'), 'utf8'), 'sea\n');
  h.r.live(MGR)?.close();
});

test('message_worker to a worker mid-turn says it is queued and points at start_worker; an idle one gets no hint', async () => {
  holdWorkers();
  const h = setup();
  await h.startManager();
  const busy = await h.call(MGR, 'start_worker', { task: 'held write a.txt x', title: 'fetch audiobooks', scope: { paths: ['a.txt'] } });
  await until(() => h.r.live(busy.data.sid)?.status === 'running', 4000, 'worker running');
  const q = await h.call(MGR, 'message_worker', { id: busy.data.id, text: 'set up remote desktop' });
  assert.equal(q.data.delivered, true);
  assert.equal(q.data.queued, `${busy.data.id} is busy with "fetch audiobooks"; it will see this when its current step ends. If this is a separate task, start_worker instead.`);
  releaseHeld();
  await h.settle();
  await until(() => h.r.live(busy.data.sid)?.status !== 'running', 4000, 'worker idle');
  const idle = await h.call(MGR, 'message_worker', { id: busy.data.id, text: 'one correction' });
  assert.equal(idle.data.delivered, true);
  assert.equal(idle.data.queued, undefined);
  for (const s of h.r.sessions.values()) s.close();
});

test('caps: a project\'s own teamLimits override the runner\'s for its teams only', async () => {
  const h = setup({ limits: { maxWorkers: 1, selfMax: 1, maxDepth: 2 }, projectLimits: { maxWorkers: 2, selfMax: 2 } });
  await h.startManager();
  assert.match(h.optsOf(MGR).systemPrompt.append, /at most 2 active at once/);
  assert.equal((await h.call(MGR, 'start_worker', { task: 'hang', scope: { paths: ['one'] } })).error, null);
  assert.equal((await h.call(MGR, 'start_worker', { task: 'hang', scope: { paths: ['two'] } })).error, null);
  assert.match((await h.call(MGR, 'start_worker', { task: 'hang', scope: { paths: ['three'] } })).error, /concurrency cap: 2 workers are already active .*\(cap 2\)/);
  assert.equal((await h.call(MGR, 'list_workers', { detail: true })).data.caps.max_active, 2);
  for (const s of h.r.sessions.values()) s.close();
});

test('caps: without a project override the runner-wide limit applies', async () => {
  const h = setup({ limits: { maxWorkers: 1, selfMax: 1 } });
  await h.startManager();
  assert.match(h.optsOf(MGR).systemPrompt.append, /at most 1 active at once/);
  assert.equal((await h.call(MGR, 'start_worker', { task: 'hang', scope: { paths: ['one'] } })).error, null);
  assert.match((await h.call(MGR, 'start_worker', { task: 'hang', scope: { paths: ['two'] } })).error, /\(cap 1\)/);
  for (const s of h.r.sessions.values()) s.close();
});

test('caps: a project\'s teamLimits are validated like the global ones', () => {
  const base = { runner: 'r', account: 'a', machine: 'm', casa: 'ws://x', secretFile: '/s', tokenFile: '/t' };
  const c = parseConfig(JSON.stringify({ ...base, projects: [
    { name: 'a', path: '/a', teamLimits: { maxWorkers: 8, maxDepth: -1, budgetMinutes: 'x', bogus: 3 } },
    { name: 'b', path: '/b' },
  ] }));
  assert.deepEqual(c.projectLimits, { a: { maxWorkers: 8 } });
  assert.deepEqual(c.projects, [{ name: 'a', path: '/a' }, { name: 'b', path: '/b' }]); // not advertised to casa
  assert.throws(() => parseConfig(JSON.stringify({ ...base, projects: [{ name: 'a', path: '/a', teamLimits: 8 }] })), /project a teamLimits must be an object/);
});

test('caps: concurrent workers per tree, and depth', async () => {
  const h = setup({ limits: { maxWorkers: 2, selfMax: 2, maxDepth: 2 } });
  await h.startManager();
  assert.equal((await h.call(MGR, 'start_worker', { task: 'hang', scope: { paths: ['one'] } })).error, null);
  const sub = await h.call(MGR, 'start_worker', { task: 'lead part two', role: 'manager', scope: { paths: ['two'] } });
  assert.equal(sub.error, null, sub.error);
  assert.match((await h.call(MGR, 'start_worker', { task: 'hang', scope: { paths: ['three'] } })).error, /concurrency cap: 2 workers are already active/);

  // The sub-manager (depth 1) gets the manager tools, read-only built-ins, and the cap counts its workers too.
  const so = h.optsOf(sub.data.sid);
  assert.deepEqual(so.tools, [...MANAGER_BUILTINS]);
  assert.ok(so.allowedTools.includes('mcp__casa__start_worker') && so.allowedTools.includes('mcp__casa__report'));
  assert.ok(!so.allowedTools.includes('mcp__casa__rotate_self'));
  assert.equal(so.permissionMode, 'bypassPermissions');
  assert.ok(so.disallowedTools.includes('Bash') && so.disallowedTools.includes('Edit'));
  assert.match((await h.call(sub.data.sid, 'start_worker', { task: 'x', scope: { paths: ['two/a'] } })).error, /concurrency cap/);
  h.team().L.maxWorkers = 6;
  h.team().L.selfMax = 6;
  // Its workers must stay inside its scope, and cannot be managers at depth 2.
  assert.match((await h.call(sub.data.sid, 'start_worker', { task: 'x', scope: { paths: ['one'] } })).error, /outside your own scope/);
  assert.match((await h.call(sub.data.sid, 'start_worker', { task: 'x', role: 'manager', scope: { paths: ['two/a'] } })).error, /depth cap: a manager at level 2/);
  const leaf = await h.call(sub.data.sid, 'start_worker', { task: 'hang', scope: { paths: ['two/a'] } });
  assert.equal(leaf.error, null, 'a sub-worker inside its manager\'s scope does not collide with that manager');
  assert.equal(h.link.durable.find((f) => f.type === 'spawn' && f.sid === leaf.data.sid).depth, 2);
  // Branches off the sub-manager's branch, not main.
  assert.equal(git(leaf.data.worktree, 'merge-base', '--is-ancestor', h.team().get(sub.data.sid).branch, 'HEAD'), '');
  h.team().L.maxDepth = 1;
  assert.match((await h.call(sub.data.sid, 'start_worker', { task: 'x', scope: { paths: ['two/b'] } })).error, /depth cap/);
  for (const s of h.r.sessions.values()) s.close();
});

test('a plain worker has no manager tools', async () => {
  const h = setup();
  await h.startManager();
  const w = await h.call(MGR, 'start_worker', { task: 'hang', scope: { paths: ['a'] } });
  const o = h.optsOf(w.data.sid);
  assert.equal(o.tools, undefined, 'a worker keeps the full built-in set, minus the disallowed ones');
  assert.ok(!o.allowedTools.includes('mcp__casa__start_worker'));
  assert.ok(!o.allowedTools.includes('mcp__casa__message_worker'));
  assert.deepEqual(o.disallowedTools, [...WORKER_DISALLOWED]);
  for (const s of h.r.sessions.values()) s.close();
});

// --------------------------------------------------------- questions ---

test('a worker\'s question reaches its MANAGER, never the phone; message_worker answers it', async () => {
  const h = setup();
  await h.startManager();
  const before = h.sdk.calls.prompts.length;
  const w = await h.call(MGR, 'start_worker', { task: 'ask', scope: { paths: ['c'] } });
  await until(() => h.events(w.data.sid, 'wask').length === 1, 4000, 'the question');
  // Nothing that casa would show as an approval card or push.
  assert.equal(h.link.durable.filter((f) => f.type === 'ev' && f.e.k === 'ask').length, 0, 'no phone approval exists anywhere');
  assert.equal(h.r.live(w.data.sid).pendingAsks().length, 0);
  assert.match(h.events(w.data.sid, 'wask')[0].text, /Which colour\? \(options: Red \/ Blue\)/);
  // The idle manager is woken with a [team] message carrying the question.
  await until(() => h.sdk.calls.prompts.length > before + 1 && h.events(MGR, 'user').some((e) => e.by === 'team'), 4000, 'manager wake');
  const wake = h.events(MGR, 'user').find((e) => e.by === 'team');
  assert.match(wake.text, /asks: Which colour\?/);
  assert.match(wake.text, /blocked until you answer with message_worker/);
  // casa cannot answer it: the phone path refuses worker sessions outright.
  assert.match((await h.req('answer', { sid: w.data.sid, rid: 'x', answer: { behavior: 'allow' } })).error, /worker sessions answer only to their manager/);
  assert.match((await h.req('send', { sid: w.data.sid, cwd: w.data.worktree, content: 'hi' })).error, /answer only to their manager/);

  const ans = await h.call(MGR, 'message_worker', { id: w.data.id, text: 'Blue' });
  assert.equal(ans.error, null);
  await h.settle([w.data.sid]);
  const g = await h.call(MGR, 'get_result', { id: w.data.id, detail: true });
  assert.match(g.data.report.summary, /"Which colour\?":"Blue"/);
  assert.deepEqual(h.events(w.data.sid, 'wanswer').map((e) => [e.by, e.text]), [['manager', 'Blue']]);
  h.r.live(MGR)?.close();
});

test('ask_manager blocks the worker until its manager answers', async () => {
  const h = setup();
  await h.startManager();
  const w = await h.call(MGR, 'start_worker', { task: 'askm', scope: { paths: ['d'] } });
  await h.settle([w.data.sid]);
  const wait = await h.call(MGR, 'wait_for_workers', { timeout_sec: 5, detail: true });
  assert.equal(wait.data.workers[0].state, 'asking');
  assert.match(wait.data.workers[0].question, /May I delete tmp/);
  await h.call(MGR, 'message_worker', { id: w.data.id, text: 'yes, only tmp/' });
  await h.settle([w.data.sid]);
  assert.match((await h.call(MGR, 'get_result', { id: w.data.id, detail: true })).data.report.summary, /Your manager answered: yes, only tmp\//);
  h.r.live(MGR)?.close();
});

test('update_manager returns at once, reaches the idle manager as a [team] update line, and never blocks the worker', async () => {
  const h = setup();
  await h.startManager();
  const w = await h.call(MGR, 'start_worker', { task: 'upd', scope: { paths: ['u'] } });
  const states = [];
  const node = h.team().get(w.data.sid);
  const set = h.team().setState.bind(h.team());
  h.team().setState = (n, st, ...rest) => { if (n.sid === node.sid) states.push(st); return set(n, st, ...rest); };
  await until(() => h.events(MGR, 'user').some((e) => e.by === 'team' && /update:/.test(e.text)), 4000, 'the update wake');
  const wake = h.events(MGR, 'user').find((e) => e.by === 'team' && /update:/.test(e.text));
  assert.match(wake.text, new RegExp(`^\\[team\\] Updates from your workers:\\n- ${w.data.id} .*update: all 8 queued`));
  assert.doesNotMatch(wake.text, /reported/, 'it arrived mid-task, before the report');
  assert.equal(node.state, 'working');
  await h.settle([w.data.sid]);
  const took = h.optsOf(w.data.sid).updTook;
  assert.ok(took.ms < 100, `returned in ${took.ms}ms`);
  assert.match(took.text, /Sent/);
  assert.ok(!states.includes('asking'), `states: ${states}`);
  assert.equal(h.team().asksOf(w.data.sid).length, 0);
  assert.equal(h.events(w.data.sid, 'wask').length, 0);
  assert.ok(h.optsOf(w.data.sid).allowedTools.includes('mcp__casa__update_manager'));
  h.r.live(MGR)?.close();
});

test('update_manager is throttled per worker: one wake per gap, the latest update wins, nothing is lost; sub-managers have it too', async () => {
  const launched = [];
  const team = new Team({ sdk: fakeSdk(), z: fakeZ, wt: {}, launch: (m, c) => launched.push(c[0].text), live: () => null, sendDurable: () => {}, emit: () => {}, casaFeatures: () => ['team1'], wakeDebounceMs: 1, updateGapMs: 200 });
  team.nodes.set('m', { sid: 'm', parent: null, role: 'manager', state: 'idle' });
  const n = { sid: 'w1234567', parent: 'm', role: 'worker', state: 'working', title: 'books' };
  team.nodes.set(n.sid, n);
  const upd = team.workerTools(n).find((t) => t.name === 'update_manager').handler;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  await upd({ text: 'queued 1 of 8' });
  await sleep(30);
  assert.equal(launched.length, 1, 'the first update wakes the manager');
  assert.match(launched[0], /- w1234567 \(books\) update: queued 1 of 8/);
  for (const k of [2, 3, 4, 5]) await upd({ text: `queued ${k} of 8` });
  await sleep(60);
  assert.equal(launched.length, 1, 'inside the gap: no further wake');
  await sleep(200);
  assert.equal(launched.length, 2, 'one wake when the gap ends');
  assert.match(launched[1], /update: queued 5 of 8/);
  assert.doesNotMatch(launched[1], /of 8[\s\S]*of 8/, 'coalesced to the latest line');
  assert.equal(n.state, 'working', 'never asking');
  assert.equal((await upd({ text: '  ' })).isError, true);
  assert.equal(UPDATE_GAP_MS, 60_000, 'the production gap');
  const sub = { sid: 's1234567', parent: 'm', role: 'manager', depth: 1, state: 'working' };
  team.nodes.set(sub.sid, sub);
  assert.ok(team.extrasFor(sub.sid).tools.some((t) => t.name === 'update_manager'));
  team.stopAll();
});

test('questions bubble to the DIRECT parent only, and nobody below can answer a manager\'s own phone approval', async () => {
  const h = setup();
  await h.startManager();
  const sub = await h.call(MGR, 'start_worker', { task: 'lead', role: 'manager', scope: { paths: ['s'] } });
  const leaf = await h.call(sub.data.sid, 'start_worker', { task: 'ask', scope: { paths: ['s/x'] } });
  await until(() => h.events(leaf.data.sid, 'wask').length === 1);
  await until(() => h.events(sub.data.sid, 'user').some((e) => e.by === 'team'), 4000, 'sub-manager wake');
  assert.equal(h.events(MGR, 'user').filter((e) => e.by === 'team' && /asks/.test(e.text)).length, 0, 'the top manager is not asked');
  // The top manager cannot answer its grandchild directly.
  assert.match((await h.call(MGR, 'message_worker', { id: leaf.data.id, text: 'Red' })).error, /belongs to sub-manager/);

  // A phone approval pending on the TOP manager…
  const mgr = h.r.live(MGR);
  const pending = mgr.canUseTool('AskUserQuestion', { questions: [{ question: 'Ship it?', options: [] }] }, {});
  const ask = h.events(MGR, 'ask')[0];
  assert.ok(ask, 'the manager\'s own question is a phone approval');
  // …cannot be reached by the sub-manager (not its worker) …
  assert.match((await h.call(sub.data.sid, 'message_worker', { id: MGR.slice(0, 8), text: 'yes' })).error, /no worker/);
  assert.match((await h.call(sub.data.sid, 'message_worker', { id: MGR, text: 'yes' })).error, /no worker/);
  // …nor by the top manager messaging itself.
  assert.match((await h.call(MGR, 'message_worker', { id: MGR, text: 'yes' })).error, /no worker/);
  assert.equal(mgr.pendingAsks().length, 1, 'still waiting for Devon');
  // Only the phone's `answer` resolves it.
  assert.equal((await h.req('answer', { sid: MGR, rid: ask.rid, answer: { behavior: 'allow', answers: { 'Ship it?': 'yes' } } })).ok, true);
  assert.equal((await pending).behavior, 'allow');
  await h.call(sub.data.sid, 'message_worker', { id: leaf.data.id, text: 'Red' });
  for (const s of h.r.sessions.values()) s.close();
});

// ------------------------------------------------------------ merges ---

test('merge_worker REFUSES on conflict, names the file, leaves main alone and keeps the worker\'s branch', async () => {
  const h = setup();
  await h.startManager();
  const w1 = await h.call(MGR, 'start_worker', { task: 'write a.txt from-one', scope: { paths: ['a.txt'] } });
  await h.settle();
  assert.equal((await h.call(MGR, 'merge_worker', { id: w1.data.id })).data.merged, true);
  // A second worker branched BEFORE that merge would conflict; simulate with a commit on main.
  const w2 = await h.call(MGR, 'start_worker', { task: 'write a.txt from-two', scope: { paths: ['a.txt'] } });
  await h.settle();
  writeFileSync(join(h.repo, 'a.txt'), 'main moved on\n');
  git(h.repo, 'commit', '-qam', 'main moved');
  const head = git(h.repo, 'rev-parse', 'HEAD');
  const m = await h.call(MGR, 'merge_worker', { id: w2.data.id });
  assert.equal(m.data.merged, false);
  assert.deepEqual(m.data.conflicts, ['a.txt']);
  assert.equal(git(h.repo, 'rev-parse', 'HEAD'), head);
  assert.equal(git(h.repo, 'status', '--porcelain'), '');
  assert.ok(existsSync(w2.data.worktree), 'the worker and its branch are kept for a fix');
  assert.equal(h.team().get(w2.data.sid).state, 'done');
  assert.ok(h.events(MGR, 'note').some((e) => /Merge of .* refused/.test(e.text)));
  h.r.live(MGR)?.close();
});

test('merge refuses a worker that is still working, or has uncommitted files', async () => {
  const h = setup();
  await h.startManager();
  const w = await h.call(MGR, 'start_worker', { task: 'hang', scope: { paths: ['z'] } });
  assert.match((await h.call(MGR, 'merge_worker', { id: w.data.id })).error, /still working/);
  h.team().get(w.data.sid).state = 'done';
  writeFileSync(join(w.data.worktree, 'loose.txt'), 'x');
  assert.match((await h.call(MGR, 'merge_worker', { id: w.data.id })).error, /uncommitted file/);
  for (const s of h.r.sessions.values()) s.close();
});

// --------------------------------------------------------- stop / budget ---

test('stop: the worktree goes, a branch with commits stays; Devon\'s Stop reaches the manager', async () => {
  const h = setup();
  await h.startManager();
  const w = await h.call(MGR, 'start_worker', { task: 'write a.txt kept', scope: { paths: ['a.txt'] } });
  await h.settle();
  const s = await h.call(MGR, 'stop_worker', { id: w.data.id });
  assert.equal(s.data.stopped, true);
  assert.equal(existsSync(w.data.worktree), false);
  assert.match(git(h.repo, 'branch', '--list', 'casa/*'), /casa\//, 'unmerged commits are not thrown away');
  assert.match(s.data.cleanup.kept.join(), /1 commit\(s\) not in main/);

  const w2 = await h.call(MGR, 'start_worker', { task: 'hang', scope: { paths: ['q'] } });
  assert.match((await h.req('stop_worker', { sid: MGR })).error, /not a worker/);
  assert.equal((await h.req('stop_worker', { sid: w2.data.sid })).ok, true);
  assert.equal(h.team().get(w2.data.sid).state, 'stopped');
  await until(() => h.events(MGR, 'user').some((e) => e.by === 'team' && /Devon stopped it/.test(e.text)), 4000, 'manager told');
  // Discard removes the kept branch too.
  h.r.live(MGR)?.close();
});

test('a worker over its usage budget is told to finish, gets a grace, then is stopped and its manager told', async () => {
  const h = setup();
  await h.startManager();
  const w = await h.call(MGR, 'start_worker', { task: 'burn', scope: { paths: ['b'] }, budget: { units: 10_000 } });
  const n = h.team().get(w.data.sid);
  await until(() => n.budgetOver, 4000, 'grace');
  assert.equal(n.state, 'working', 'not killed mid-step: it gets a grace to commit and report');
  assert.equal(n.budgetOver.kind, 'units');
  assert.match(n.detail, /^budget used up: finishing \(commit \+ report\); stopped at \d\d:\d\d UTC/, 'shown on its row');
  assert.ok(h.events(w.data.sid, 'user').some((e) => e.by === 'casa' && /used your whole usage budget .*commit what you have.*call report/.test(e.text)), 'the worker is told');
  await until(() => h.events(MGR, 'user').some((e) => e.by === 'team' && /used its whole usage budget.*message_worker it with a larger budget/.test(e.text)), 4000, 'manager told of the grace');
  // The grace runs out: stopped, as before, and the manager hears it.
  n.budgetOver.at -= 16 * 60_000;
  h.team().checkBudget(n);
  await until(() => n.state === 'stopped', 4000, 'budget stop');
  assert.match(n.detail, /over its usage budget .*told to commit and report 16 min ago/);
  await until(() => h.events(MGR, 'user').some((e) => e.by === 'team' && /was stopped: over its usage budget/.test(e.text)), 4000, 'manager told');
  h.r.live(MGR)?.close();
});

test('budget: a warning at 80 %, and the manager can raise it (out of the grace)', async () => {
  const h = setup();
  await h.startManager();
  const w = await h.call(MGR, 'start_worker', { task: 'hang', scope: { paths: ['c'] }, budget: { units: 1_000_000, minutes: 60 } });
  const n = h.team().get(w.data.sid);
  n.usage.units = 850_000;
  h.team().checkBudget(n);
  assert.equal(n.budgetWarned, true);
  assert.equal(n.budgetOver ?? null, null);
  assert.ok(h.events(w.data.sid, 'user').some((e) => e.by === 'casa' && /used 85 % of your usage budget \(850K of 1000K usage units\)/.test(e.text)));
  n.usage.units = 1_050_000;
  h.team().checkBudget(n);
  assert.ok(n.budgetOver, 'in its grace');
  const r = await h.call(MGR, 'message_worker', { id: w.data.id, text: 'carry on', budget: { units: 3_000_000 } });
  assert.equal(r.error, null);
  assert.equal(n.budget.units, 3_000_000);
  assert.equal(n.budgetOver, null, 'out of the grace');
  assert.equal(n.budgetWarned, false);
  assert.ok(h.events(w.data.sid, 'user').some((e) => e.by === 'manager' && /raised your budget to 60 minutes and 3000K usage units/.test(e.text)));
  // Never lowered.
  h.team().raiseBudget(n, { units: 10 });
  assert.equal(n.budget.units, 3_000_000);
  // The time budget too: 50 of 60 minutes is a warning.
  n.usage.units = 0; n.started = Date.now() - 50 * 60_000;
  h.team().checkBudget(n);
  assert.equal(n.budgetWarned, true);
  assert.ok(h.events(w.data.sid, 'user').some((e) => e.by === 'casa' && /of your time budget \(50 of 60 minutes\)/.test(e.text)));
  for (const s of h.r.sessions.values()) s.close();
});

test('budget maximum: a sub-manager 48 h and 200M units, a plain or deploy worker 24 h and 100M, at start and when raised', async () => {
  const h = setup({ extraConfig: { projectLimitsFile: join(mkdtempSync(join(tmpdir(), 'casa-limits-')), 'project-limits.json') } });
  await h.startManager();
  const huge = { minutes: 99_999, units: 999_000_000 };
  const start = async (role, path, budget = huge) => {
    const w = await h.call(MGR, 'start_worker', { task: 'hang', role, scope: { paths: [path] }, budget });
    assert.equal(w.error, null);
    return { id: w.data.id, n: h.team().get(w.data.sid) };
  };
  const mgr = await start('manager', 'a');
  assert.deepEqual(mgr.n.budget, { minutes: 2880, units: 200_000_000 });
  for (const [role, path] of [['worker', 'b'], ['deploy', 'c']]) {
    const w = await start(role, path);
    assert.deepEqual(w.n.budget, { minutes: 1440, units: 100_000_000 }, role);
    assert.deepEqual(h.team().raiseBudget(w.n, huge), { minutes: 1440, units: 100_000_000 }, `${role} raised`);
  }
  const small = await start('manager', 'd', { minutes: 60, units: 1_000_000 });
  const r = await h.call(MGR, 'message_worker', { id: small.id, text: 'carry on', budget: huge });
  assert.equal(r.error, null);
  assert.deepEqual(small.n.budget, { minutes: 2880, units: 200_000_000 });
  // The defaults are unchanged; a project default above a plain worker's maximum is cut to it.
  const dflt = await start('manager', 'e', null);
  assert.deepEqual(dflt.n.budget, { minutes: 240, units: 12_000_000 });
  const set = await h.req('project_limits', { name: 'proj', limits: { budgetMinutes: 2880, budgetUnits: 200_000_000 } });
  assert.equal(set.ok, true);
  assert.deepEqual((await start('manager', 'f', null)).n.budget, { minutes: 2880, units: 200_000_000 });
  assert.deepEqual((await start('worker', 'g', null)).n.budget, { minutes: 1440, units: 100_000_000 });
  for (const s of h.r.sessions.values()) s.close();
});

// A worker's pause is not its end (AudioBooks, 2026-12-02): it ends turns to
// wait on background jobs, and the SDK resumes it when one finishes.
const bgChanged = (...ids) => ({ type: 'system', subtype: 'background_tasks_changed', tasks: ids.map((task_id) => ({ task_id, task_type: 'local_bash', description: 'download' })) });
const said = (text) => ({ type: 'assistant', parent_tool_use_id: null, message: { id: `m-${Math.random()}`, content: [{ type: 'text', text }] } });
const teamWakes = (h) => h.events(MGR, 'user').filter((e) => e.by === 'team');
const injectInto = (h, sid, msgs) => [...h.sdk.calls.queries].reverse().find((q) => q.options.sessionId === sid || q.options.resume === sid).inject(msgs);

// ------------------------------------------- a sub-manager that reported ---

/** MGR > a sub-manager with two workers of its own that are still busy. */
async function reportingSub(h) {
  await h.startManager();
  const sub = await h.call(MGR, 'start_worker', { task: 'lead', title: 'lead part', role: 'manager', scope: { paths: ['.'] }, budget: { minutes: 2880 } });
  assert.equal(sub.error, null, sub.error);
  await until(() => h.r.live(sub.data.sid)?.status === 'idle', 4000, 'sub-manager idle');
  const long = await h.call(sub.data.sid, 'start_worker', { task: 'held write a.txt live', title: 'long test', scope: { paths: ['a.txt'] } });
  const asks = await h.call(sub.data.sid, 'start_worker', { task: 'askm', title: 'asker', scope: { paths: ['b.txt'] } });
  const n = h.team().get(sub.data.sid);
  const news = (sid) => h.events(sid, 'user').filter((e) => e.by === 'team').map((e) => e.text).join('\n');
  await until(() => /May I delete/.test(news(n.sid)), 4000, 'the sub-manager heard the question');
  await until(() => h.r.live(n.sid)?.status === 'idle', 4000, 'sub-manager idle again');
  const report = async (status = 'blocked') => {
    await h.call(n.sid, 'report', { status, summary: 'two live tests still run' });
    h.r.live(n.sid).push([{ type: 'text', text: 'end of turn' }]);
  };
  return { n, long: h.team().get(long.data.sid), asks: h.team().get(asks.data.sid), news, report };
}

test('a sub-manager\'s report is delivered and sets its state; idle without one it keeps waiting for its workers', async () => {
  holdWorkers();
  const h = setup();
  const { n, long, news, report } = await reportingSub(h);
  assert.equal(n.state, 'working', 'idle without a report: still working');
  assert.doesNotMatch(news(n.sid), /ended your turn without/, 'and not nudged');
  assert.doesNotMatch(news(MGR), new RegExp(n.sid.slice(0, 8)), 'nor said to be finished');
  await report();
  await until(() => n.state === 'blocked', 4000, 'its state follows its report');
  await until(() => /reported blocked: two live tests still run/.test(news(MGR)), 4000, 'its manager gets the report');
  assert.match(news(MGR), /its workers still running, now yours: .*long test.*asks: May I delete/, 'with its running workers and the open question');
  // Its budget runs out: neither it nor its workers are stopped.
  n.started = Date.now() - 2881 * 60_000;
  n.budgetOver = { at: Date.now() - 16 * 60_000, kind: 'time' };
  h.team().checkBudget(n);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(n.state, 'blocked');
  assert.equal(long.state, 'working');
  releaseHeld();
  for (const s of h.r.sessions.values()) s.close();
});

test('the workers of a sub-manager that reported answer to its manager: news, questions, restart and merge', async () => {
  holdWorkers();
  const h = setup();
  const { n, long, asks, news, report } = await reportingSub(h);
  assert.match((await h.call(MGR, 'message_worker', { id: asks.sid, text: 'yes' })).error, /belongs to sub-manager/, 'not before it reported');
  await report('done');
  await until(() => n.state === 'done', 4000, 'reported');
  const before = news(n.sid);
  assert.equal(h.team().restartBlock(long)?.startsWith('its manager') ?? false, false, 'a restart resumes them: they still have a manager');
  assert.equal((await h.call(MGR, 'wait_for_workers')).data.running, 1);
  assert.equal((await h.call(MGR, 'message_worker', { id: asks.sid, text: 'yes, delete it' })).data.answered, 'May I delete tmp/?');
  releaseHeld();
  await until(() => /long test\) reported done/.test(news(MGR)) && /yes, delete it/.test(news(MGR)), 4000, 'both reports reach the manager');
  assert.doesNotMatch(news(MGR), /hygiene failed/, 'their worktrees are judged against its branch, not the released one');
  assert.equal(news(n.sid), before, 'the finished sub-manager is not woken');
  assert.equal(n.state, 'done');
  assert.equal((await h.call(MGR, 'merge_worker', { id: long.sid })).data.merged, true);
  // Messaged again it is working again, and its workers are its own again.
  await h.call(MGR, 'message_worker', { id: n.sid, text: 'one more thing' });
  assert.equal(n.state, 'working');
  assert.match((await h.call(MGR, 'message_worker', { id: asks.sid, text: 'x' })).error, /belongs to sub-manager/);
  for (const s of h.r.sessions.values()) s.close();
});

test('message_worker says when the budget it was given was cut to the maximum', async () => {
  const h = setup();
  await h.startManager();
  const sub = await h.call(MGR, 'start_worker', { task: 'lead', role: 'manager', scope: { paths: ['s'] } });
  const r = await h.call(MGR, 'message_worker', { id: sub.data.id, text: 'carry on', budget: { minutes: 4320, units: 20_000_000 } });
  assert.equal(r.data.budget, 'capped: 2880 minutes is the most a manager can have (you asked for 4320)');
  assert.deepEqual(h.team().get(sub.data.sid).budget, { minutes: 2880, units: 20_000_000 });
  const w = await h.call(MGR, 'start_worker', { task: 'askm', scope: { paths: ['w'] } });
  await until(() => h.team().get(w.data.sid).state === 'asking', 4000, 'asking');
  const a = await h.call(MGR, 'message_worker', { id: w.data.id, text: 'yes', budget: { minutes: 600, units: 150_000_000 } });
  assert.equal(a.data.answered, 'May I delete tmp/?');
  assert.equal(a.data.budget, 'capped: 100000K usage units is the most a worker can have (you asked for 150000K)');
  const ok = await h.call(MGR, 'message_worker', { id: sub.data.id, text: 'go', budget: { minutes: 2880 } });
  assert.equal(ok.data.budget, undefined, 'nothing to say when it fits');
  for (const s of h.r.sessions.values()) s.close();
});

test('a worker that ends a turn without a report is paused, still active, and its manager is not woken', async () => {
  const h = setup();
  await h.startManager();
  const w = await h.call(MGR, 'start_worker', { task: 'silent', scope: { paths: ['s'] } });
  await until(() => h.team().get(w.data.sid).paused, 4000, 'paused');
  const n = h.team().get(w.data.sid);
  assert.equal(n.state, 'working');
  assert.equal(n.detail, 'paused without a report');
  assert.equal(h.events(w.data.sid, 'user').filter((e) => e.by === 'team' && /without calling mcp__casa__report/.test(e.text)).length, 1, 'reminded once');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(teamWakes(h).length, 0, 'no "finished without a report" wake');
  assert.equal(h.r.live(w.data.sid).closed, false);
  for (const s of h.r.sessions.values()) s.close();
});

test('a paused worker waiting on background jobs resumes itself to working, and its later report delivers with what it said', async () => {
  const h = setup();
  await h.startManager();
  // The worker backgrounds two jobs and ends its turn while they run.
  const w = await h.call(MGR, 'start_worker', { task: 'bg t1 t2', scope: { paths: ['s'] } });
  await until(() => h.team().get(w.data.sid).paused, 4000, 'paused');
  assert.equal(h.events(w.data.sid, 'user').filter((e) => e.by === 'team').length, 0, 'no reminder while its jobs run');
  assert.match(h.team().get(w.data.sid).detail, /waiting on its background jobs/);
  // A job finishes: the SDK resumes the session by itself.
  injectInto(h, w.data.sid, [bgChanged('t2'), said('VPN region fixed: 1.2 to 4.9 MB/s')]);
  await until(() => !h.team().get(w.data.sid).paused, 4000, 'working again');
  assert.equal(h.team().get(w.data.sid).detail, null);
  assert.equal(h.r.live(w.data.sid).status, 'running');
  await toolIn(h.optsOf(w.data.sid), 'report')({ status: 'done', summary: 'VPN fixed, downloads at 4.9 MB/s' });
  injectInto(h, w.data.sid, [bgChanged(), turnDone]);
  await until(() => h.team().get(w.data.sid).state === 'done', 4000, 'reported');
  assert.notEqual(h.team().get(w.data.sid).report.synthetic, true);
  await until(() => teamWakes(h).length === 1, 4000, 'manager woken');
  const wake = teamWakes(h)[0].text;
  assert.match(wake, /reported done: VPN fixed/);
  assert.match(wake, /\(said\) Started the jobs; I will continue when they finish/, 'its words from the pause ride the same wake');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(teamWakes(h).length, 1, 'one wake');
  for (const s of h.r.sessions.values()) s.close();
});

test('background jobs keep a paused worker open past its idle time; once they end and it stays silent, its manager hears ONCE', async () => {
  const h = setup({ idleMinutes: 0.003 }); // ~180 ms
  await h.startManager();
  const w = await h.call(MGR, 'start_worker', { task: 'bg t1', scope: { paths: ['s'] } });
  await until(() => h.team().get(w.data.sid).paused, 4000, 'paused');
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(h.r.live(w.data.sid)?.closed, false, 'not closed while its job runs');
  assert.equal(teamWakes(h).length, 0);
  injectInto(h, w.data.sid, [bgChanged()]);
  await until(() => h.team().get(w.data.sid).state === 'done', 4000, 'closed idle, then done');
  assert.equal(h.team().get(w.data.sid).report.synthetic, true);
  await until(() => teamWakes(h).length === 1, 4000, 'manager told');
  assert.match(teamWakes(h)[0].text, /stopped without a report.*I will continue when they finish/s);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(teamWakes(h).length, 1, 'told once');
  for (const s of h.r.sessions.values()) s.close();
});

test('control: a worker that reports in its first turn is done at once, with no pause', async () => {
  const h = setup();
  await h.startManager();
  const w = await h.call(MGR, 'start_worker', { task: 'write c.txt hi', scope: { paths: ['c.txt'] } });
  await until(() => h.team().get(w.data.sid).state === 'done', 4000, 'done');
  assert.ok(!h.team().get(w.data.sid).paused);
  await until(() => teamWakes(h).length === 1, 4000, 'manager woken');
  assert.match(teamWakes(h)[0].text, /reported done: wrote c.txt/);
  assert.doesNotMatch(teamWakes(h)[0].text, /\(said\)|without a report/);
  for (const s of h.r.sessions.values()) s.close();
});

// ------------------------------------------------------------- guards ---

test('BILLING GUARDS apply to every worker: env from scratch, preflight, init mode', async () => {
  // A dirty parent env: nothing of it may reach a worker.
  const dirty = { PATH: process.env.PATH, HOME: tmpdir(), ANTHROPIC_API_KEY: 'sk-ant-api03-synthetic', CASA_SECRET: 'x', CLAUDE_CODE_USE_BEDROCK: '1' };
  const h = setup({ parentEnv: dirty });
  await h.startManager();
  const w = await h.call(MGR, 'start_worker', { task: 'write a.txt x', scope: { paths: ['a.txt'] } });
  const env = h.optsOf(w.data.sid).env;
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, TOKEN);
  for (const k of Object.keys(env)) assert.ok(!isForbidden(k), `${k} leaked into a worker`);
  assert.equal(env.CASA_SECRET, undefined);
  assert.equal(h.events(w.data.sid, 'init')[0]?.apiKeySource ?? (await until(() => h.events(w.data.sid, 'init').length), h.events(w.data.sid, 'init')[0].apiKeySource), 'none');
  h.r.live(MGR)?.close();
});

test('FORCED FAULT: a worker whose preflight reports an API key never sends a prompt, and its manager hears', async () => {
  const h = setup({ sdkOpts: { accountOverride: (o) => (/You are a WORKER/.test(o.systemPrompt?.append ?? '') ? { tokenSource: 'CLAUDE_CODE_OAUTH_TOKEN', apiKeySource: 'ANTHROPIC_API_KEY' } : null) } });
  await h.startManager();
  const prompts = h.sdk.calls.prompts.length;
  const w = await h.call(MGR, 'start_worker', { task: 'write a.txt x', scope: { paths: ['a.txt'] } });
  await until(() => h.team().get(w.data.sid).state === 'failed', 4000, 'worker failed');
  assert.equal(h.events(w.data.sid, 'fault')[0].code, 'api_key_in_use');
  assert.equal(h.sdk.calls.prompts.length, prompts, 'the worker\'s task was never released to Claude Code');
  await until(() => h.events(MGR, 'user').some((e) => e.by === 'team' && /session stopped \(fault: api_key_in_use: /.test(e.text)), 4000, 'manager told');
  h.r.live(MGR)?.close();
});

test('FORCED FAULT: a worker that does not come up in bypassPermissions is aborted', async () => {
  const h = setup({ sdkOpts: { initMode: (o) => (o.permissionMode === 'bypassPermissions' && role(o) === 'worker' ? 'default' : undefined) } });
  await h.startManager();
  const w = await h.call(MGR, 'start_worker', { task: 'write a.txt x', scope: { paths: ['a.txt'] } });
  await until(() => h.events(w.data.sid, 'fault').length, 4000, 'fault');
  assert.equal(h.events(w.data.sid, 'fault')[0].code, 'permission_mode_mismatch');
  assert.ok(!existsSync(join(w.data.worktree, 'x')));
  h.r.live(MGR)?.close();
});

// --------------------------------------------------------- deploy flag ---

test('ask before deploy ON: a deploy worker needs Devon\'s phone approval; declined means not started', async () => {
  const h = setup();
  await h.startManager({ ask_deploy: true });
  const p = h.call(MGR, 'start_worker', { task: 'deploy it', role: 'deploy', scope: { paths: ['.'] }, model: 'haiku' });
  await until(() => h.events(MGR, 'ask').length === 1, 4000, 'phone approval');
  const ask = h.events(MGR, 'ask')[0];
  assert.equal(ask.tool, 'casa_deploy');
  assert.match(ask.input.task, /deploy it/);
  await h.req('answer', { sid: MGR, rid: ask.rid, answer: { behavior: 'deny', message: 'not today' } });
  assert.match((await p).error, /Devon declined the deploy: not today/);
  assert.equal(h.link.durable.filter((f) => f.type === 'spawn').length, 0);

  // Turned OFF from the phone: the manager is told on its next input, and deploys freely.
  assert.equal((await h.req('team_settings', { sid: MGR, ask_deploy: false })).ok, true);
  const d = await h.call(MGR, 'start_worker', { task: 'write deploy.log ok', role: 'deploy', scope: { paths: ['deploy.log'] } });
  assert.equal(d.error, null);
  assert.match(d.data.notice, /ask before deploy OFF/);
  assert.match(h.optsOf(d.data.sid).systemPrompt.append, /Your task is a DEPLOY/);
  h.r.live(MGR)?.close();
});

test('a setting changed while idle rides Devon\'s next message', async () => {
  const h = setup();
  await h.startManager();
  await h.req('team_settings', { sid: MGR, ask_deploy: true });
  const n = h.sdk.calls.prompts.length;
  await h.req('send', { sid: MGR, cwd: h.repo, content: [{ type: 'text', text: 'carry on' }], team: { role: 'manager', ask_deploy: true } });
  await until(() => h.sdk.calls.prompts.length > n);
  const sent = h.sdk.calls.prompts.at(-1).message.content;
  assert.match(sent[0].text, /^\[team\] Devon turned ASK BEFORE DEPLOY ON/);
  assert.equal(sent[1].text, 'carry on');
  h.r.live(MGR)?.close();
});

// ------------------------------------------------------- rotate / misc ---

test('rotate_self: a new manager starts from the handoff when the turn ends, and inherits the team', async () => {
  const h = setup();
  await h.startManager();
  const w = await h.call(MGR, 'start_worker', { task: 'hang', scope: { paths: ['r'] } });
  assert.match((await h.call(MGR, 'rotate_self', { handoff: 'short' })).error, /complete handoff/);
  const r = await h.call(MGR, 'rotate_self', { handoff: 'Goal: ship r. Worker on r is running; merge it when it reports. Next: deploy.' });
  assert.equal(r.error, null);
  const spawn = h.link.durable.find((f) => f.type === 'spawn' && f.rotate_of === MGR);
  assert.ok(spawn);
  assert.equal(h.team().get(w.data.sid).parent, spawn.sid, 'workers re-parented');
  // The old manager's turn ends -> the new one starts with the handoff.
  h.team().turnEnded(h.team().get(MGR), { subtype: 'success' });
  await until(() => h.r.live(spawn.sid), 4000, 'new manager');
  assert.equal(h.team().get(MGR).state, 'rotated');
  await until(() => h.sdk.calls.prompts.some((p) => /Its handoff:\n\nGoal: ship r/.test(textOf(p))));
  const o = h.optsOf(spawn.sid);
  assert.equal(o.sessionId, spawn.sid);
  assert.ok(o.allowedTools.includes('mcp__casa__merge_worker'));
  const list = await h.call(spawn.sid, 'list_workers', { detail: true });
  assert.deepEqual(list.data.workers.map((x) => x.id), [w.data.id]);
  for (const s of h.r.sessions.values()) s.close();
});

test('Fable for a new manager is only Devon\'s pick: rotate_self drops it, a sub-manager asks him', async () => {
  const h = setup();
  await h.startManager();
  const p = h.call(MGR, 'start_worker', { task: 'lead r', role: 'manager', model: 'fable', scope: { paths: ['r'] } });
  await until(() => h.events(MGR, 'ask').length === 1, 4000, 'phone approval');
  const ask = h.events(MGR, 'ask')[0];
  assert.equal(ask.tool, 'casa_manager_fable');
  await h.req('answer', { sid: MGR, rid: ask.rid, answer: { behavior: 'deny', message: 'use Opus' } });
  assert.match((await p).error, /Devon declined a Fable sub-manager: use Opus/);
  assert.equal(h.link.durable.filter((f) => f.type === 'spawn').length, 0);

  h.team().get(MGR).model = 'claude-fable-5-2';
  assert.equal((await h.call(MGR, 'rotate_self', { handoff: 'Goal: ship r. No worker is running. Next: deploy the merged work.' })).error, null);
  const spawn = h.link.durable.find((f) => f.type === 'spawn' && f.rotate_of === MGR);
  assert.equal(spawn.model, 'opus');
  h.team().turnEnded(h.team().get(MGR), { subtype: 'success' });
  await until(() => h.r.live(spawn.sid), 4000, 'new manager');
  assert.equal(h.optsOf(spawn.sid).model, 'opus');
  for (const s of h.r.sessions.values()) s.close();
});

test('list_workers reports context, cache, usage and the caps; compact_self queues /compact', async () => {
  const h = setup();
  await h.startManager();
  const w = await h.call(MGR, 'start_worker', { task: 'write a.txt x', scope: { paths: ['a.txt'] }, model: 'haiku', model_reason: 'cheap' });
  await h.settle();
  const l = await h.call(MGR, 'list_workers', { detail: true });
  assert.equal(l.data.self.context_tokens, 1110);
  assert.deepEqual(l.data.caps, { max_active: 10, soft: 10, self_max: 10, active: 0, max_depth: 2 });
  const x = l.data.workers[0];
  assert.deepEqual([x.id, x.state, x.model, x.model_reason, x.cache, x.branch.startsWith('casa/')], [w.data.id, 'done', 'haiku', 'cheap', 'warm', true]);
  assert.ok(x.usage_units > 0);
  const c = await h.call(MGR, 'compact_self');
  assert.match(c.data, /Queued \/compact/);
  await until(() => h.sdk.calls.prompts.some((p) => p.message.content === '/compact'));
  h.r.live(MGR)?.close();
});

test('start_worker is refused while casa has not confirmed team support', async () => {
  const h = setup({ features: ['scan1'] });
  await h.startManager();
  assert.match((await h.call(MGR, 'start_worker', { task: 'x', scope: { paths: ['a'] } })).error, /feature team1/);
  h.r.live(MGR)?.close();
});

test('a non-git project: no worktree, workers run at once, an overlapping named path only warns', async () => {
  const base = mkdtempSync(join(tmpdir(), 'casa-plain-'));
  const proj = join(base, 'plain');
  mkdirSync(proj);
  const config = parseConfig(JSON.stringify({
    runner: 'testrun', account: 'personal', machine: 'TEST', casa: 'wss://x.invalid/', secretFile: '/dev/null', tokenFile: '/dev/null',
    configDir: join(base, 'cfg'), projects: [{ name: 'plain', path: proj }], worktreeRoot: join(base, 'wt'),
  }));
  const sdk = fakeSdk({ script: teamScript });
  const link = fakeLink();
  const r = new Runner({ config, sdk, z: fakeZ, link, readToken: () => TOKEN, log: () => {}, parentEnv: { PATH: process.env.PATH, HOME: tmpdir() } });
  link.emit('ready', { features: ['team1'] });
  link.emit('frame', { type: 'req', rid: 's', op: 'start', args: { sid: MGR, project: 'plain', mode: 'default', content: 'go', team: { role: 'manager' } } });
  await until(() => r.live(MGR));
  const start = toolIn(sdk.calls.queries[0].options, 'start_worker');
  const a = JSON.parse((await start({ task: 'hang', scope: { paths: ['x'] } })).content[0].text);
  assert.equal(a.branch, null);
  assert.match(a.warnings[0], /not a git repository/);
  assert.equal(sdk.calls.queries[1].options.cwd, proj);
  const b = JSON.parse((await start({ task: 'hang', scope: { paths: ['x/y'] } })).content[0].text);
  assert.match(b.warnings[0], new RegExp(`x/y overlaps x of ${a.id} .*you share the folder`));
  await until(() => [a, b].every((w) => r.live(w.sid)?.status === 'running'), 4000, 'both running');
  for (const s of r.sessions.values()) s.close();
});

test('team state persists; after a runner restart, in-flight workers are LOST, not silently fine', async () => {
  const base = mkdtempSync(join(tmpdir(), 'casa-state-'));
  const path = join(base, 'team-state.json');
  const mk = () => new Team({ sdk: fakeSdk(), z: fakeZ, wt: {}, launch: () => {}, live: () => null, sendDurable: () => {}, emit: () => {}, casaFeatures: () => ['team1'], statePath: path });
  const t = mk();
  t.nodes.set('w', { sid: 'w', parent: 'm', state: 'working', scope: ['a'] });
  t.nodes.set('d', { sid: 'd', parent: 'm', state: 'done', scope: ['b'] });
  t.save();
  await until(() => existsSync(path) && !t.saving);
  const t2 = mk();
  assert.equal(t2.get('w').state, 'lost');
  assert.match(t2.get('w').detail, /runner restarted/);
  assert.equal(t2.get('d').state, 'done');
});

test('after a runner restart a top manager is still working, and can start workers; one an older runner saved as lost is put back', async () => {
  const base = mkdtempSync(join(tmpdir(), 'casa-state-'));
  const path = join(base, 'team-state.json');
  const mk = () => new Team({ sdk: fakeSdk(), z: fakeZ, wt: {}, launch: () => {}, live: () => null, sendDurable: () => {}, emit: () => {}, casaFeatures: () => ['team1'], statePath: path });
  const t = mk();
  t.nodes.set('m', { sid: 'm', parent: null, root: 'm', depth: 0, role: 'manager', state: 'working', scope: [''] });
  t.nodes.set('old', { sid: 'old', parent: null, root: 'old', depth: 0, role: 'manager', state: 'lost', detail: 'the runner restarted while this was running', scope: [''] });
  t.nodes.set('gone', { sid: 'gone', parent: null, root: 'gone', depth: 0, role: 'manager', state: 'rotated', scope: [''] });
  t.save();
  await until(() => existsSync(path) && !t.saving);
  const t2 = mk();
  assert.equal(t2.get('m').state, 'working');
  assert.equal(t2.get('old').state, 'working');
  assert.equal(t2.get('old').detail, null);
  assert.equal(t2.get('gone').state, 'rotated');
  // The refusal Devon saw on the TV box manager is not what stops it now.
  await assert.rejects(t2.startWorker(t2.get('old'), { task: '' }), (e) => !/this manager is/.test(e.message));
});

test('a worktree root inside a project\'s repository turns teams off at probe', async () => {
  const { repo, base } = makeRepo();
  const config = parseConfig(JSON.stringify({
    runner: 'testrun', account: 'personal', machine: 'TEST', casa: 'wss://x.invalid/', secretFile: '/dev/null', tokenFile: '/dev/null',
    configDir: join(base, 'cfg'), projects: [{ name: 'p', path: repo }], worktreeRoot: join(repo, '.casa-worktrees'),
  }));
  const r = new Runner({ config, sdk: fakeSdk(), z: fakeZ, link: fakeLink(), readToken: () => TOKEN, log: () => {}, parentEnv: { PATH: process.env.PATH, HOME: tmpdir() } });
  assert.ok(r.team);
  await r.probe();
  assert.equal(r.team, null);
  assert.deepEqual(r.hello().features, ['handoff1', 'accounts1', 'retire1', 'wake1', 'probe1', 'browse1', 'resume1', 'mkdir1', 'comfy1', 'harness1', 'drain1', 'disk1']); // teams off; Hand off and accounts stay
});

test('gitEnv carries no secrets', () => {
  const e = gitEnv({ PATH: '/bin', HOME: '/h', ANTHROPIC_API_KEY: 'x', GITHUB_TOKEN: 'y', CLAUDE_CODE_OAUTH_TOKEN: 'z' });
  assert.deepEqual(Object.keys(e).sort(), ['GIT_TERMINAL_PROMPT', 'HOME', 'PATH']);
});

// ------------------------------- the 2026-12-02 TV-box incident, replayed ---
//
// Session 19309b3b, seq 262-321: Devon wrote at 02:01; the manager started a
// worker and called wait_for_workers(3000 s) without a word. He wrote again at
// 02:08; the wait ended ("message_from_devon"), and the manager went straight
// back into start_worker and another 3000 s wait. It told its workers he had
// "been asked to look at the TV" (he had not), and its first words to him came
// at 02:28, after another agent intervened.
//
// `cli()` below does what Claude Code does before every tool call: PreToolUse
// hooks first, in every permission mode, and canUseTool only when the mode
// asks (never under bypassPermissions, the manager's mode).

async function cli(options, name, input) {
  for (const m of options.hooks?.PreToolUse ?? []) {
    for (const hook of m.hooks) {
      const out = await hook({ hook_event_name: 'PreToolUse', tool_name: name, tool_input: input, tool_use_id: 'tu' }, 'tu', { signal: new AbortController().signal });
      const o = out?.hookSpecificOutput;
      if (o?.permissionDecision === 'deny') return { denied: o.permissionDecisionReason };
    }
  }
  if (options.permissionMode !== 'bypassPermissions') {
    const r = await options.canUseTool(name, input, { signal: new AbortController().signal });
    if (r.behavior !== 'allow') return { denied: r.message };
  }
  const h = toolIn(options, name.replace(/^mcp__casa__/, ''));
  if (!h) return { ran: name };
  const res = await h(input, {});
  const t = res.content[0].text;
  let data;
  try { data = JSON.parse(t); } catch { data = t; }
  return { error: res.isError ? t : null, data };
}

const say = (text) => ({ type: 'assistant', parent_tool_use_id: null, message: { id: `m-${Math.random()}`, content: [{ type: 'text', text }] } });
const useMsg = (name, input) => ({ type: 'assistant', parent_tool_use_id: null, message: { id: `m-${Math.random()}`, content: [{ type: 'tool_use', id: 'tu', name, input }] } });
const resultOf = (r) => ({ type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 'tu', content: JSON.stringify(r) }] } });
const turnDone = { type: 'result', subtype: 'success', num_turns: 1, usage: { input_tokens: 1, output_tokens: 1 } };
let scopeN = 0;

/**
 * A manager that behaves the way the incident's did: on "devon: start TASK" it
 * goes straight for start_worker without a word, then wait_for_workers(3000 s).
 * Refused, it does what the refusal says. On a "[team]" report it reviews and
 * merges each worker. Anything else from Devon gets a one-line answer.
 */
function incidentScript(log = []) {
  return async function* (msg, options) {
    if (role(options) !== 'manager') { yield* teamScript(msg, options); return; }
    const text = textOf(msg);
    log.push(text);
    const tool = async function* (name, input) {
      yield useMsg(name, input);
      const r = await cli(options, name, input);
      log.push(`${name.replace('mcp__casa__', '')}:${r.denied ? 'DENIED' : 'ran'}`);
      if (r.denied) (log.denials ??= []).push(r.denied);
      yield resultOf(r);
      return r;
    };
    const st = /devon: start (.+)$/s.exec(text);
    if (st) {
      const input = { task: st[1], scope: { paths: [`tv${++scopeN}`] }, model: 'haiku' };
      let r = yield* tool('mcp__casa__start_worker', input);
      if (r.denied) {
        yield say('On it: I am starting a worker to check the TV box now.');
        r = yield* tool('mcp__casa__start_worker', input);
      }
      const w = yield* tool('mcp__casa__wait_for_workers', { mode: 'all', timeout_sec: 3000 });
      log.push(`wait:${w.data?.result}:running=${w.data?.running}`);
      yield say(`Started ${r.data?.id}; I will tell you when it reports.`);
      yield turnDone;
      return;
    }
    if (text.startsWith('[team] Updates')) {
      for (const [, id] of text.matchAll(/^- (\w{8})/gm)) {
        yield* tool('mcp__casa__get_result', { id });
        const m = yield* tool('mcp__casa__merge_worker', { id });
        log.push(`merged:${id}:${m.data?.merged}`);
      }
      yield say('Merged what came in.');
      yield turnDone;
      return;
    }
    yield say(`ok: ${text.slice(0, 40)}`);
    yield turnDone;
  };
}

/** A worker whose task is "held NAME" commits NAME.txt and reports only when the test releases it. */
const holds = new Map();
const release = (name) => holds.get(name)?.();
function heldScript(inner) {
  return async function* (msg, options) {
    const t = role(options) === 'worker' ? textOf(msg) : '';
    const m = /^held (\S+)$/.exec(t);
    if (m) {
      await new Promise((r) => holds.set(m[1], r));
      yield* teamScript({ message: { content: `write ${m[1]}.txt ${m[1]}` } }, options);
      return;
    }
    yield* inner(msg, options);
  };
}

const prompts = (h, sid = MGR) => h.sdk.calls.prompts.filter((p) => p.session_id === sid).map(textOf);
const devon = (h, text, extra = {}) => h.req('send', { sid: MGR, cwd: h.repo, mode: 'default', content: [{ type: 'text', text }], team: { role: 'manager' }, from: 'devon', ...extra });

test('the manager prompt: reply first, end the turn after delegating, notify_devon for anything Devon must do; a sub-manager hears none of the Devon rules', () => {
  const n = { sid: MGR, parent: null, depth: 0, project: 'proj', cwd: '/p', askDeploy: false };
  const top = managerPrompt(n, { machine: 'TEST', account: 'personal', maxWorkers: 6, maxDepth: 2 });
  assert.match(top, /A message from Devon outranks everything: reply to him in one or two lines straight away\. A quick lookup first is fine, but about 20 seconds after his message, tool calls are refused until you have written to him\./);
  assert.match(top, /After delegating, reply to Devon in a line and END YOUR TURN\./);
  assert.match(top, /wait_for_workers returns a snapshot at once and never waits/);
  assert.match(top, /Whenever Devon must DO something \(press a button, plug a cable, approve, decide\), call notify_devon/);
  assert.match(top, /Never tell a worker that Devon has been asked unless you called notify_devon or he said so himself\./);
  assert.doesNotMatch(top, /Use wait_for_workers to block|Waiting is a choice/);
  assert.match(top, /Brief each worker for the first result Devon can see \(found, queued, answered\) and tell him when it lands; long waits or monitoring are a later step\./);
  assert.match(top, /started in the project folder .*so it loads the project's CLAUDE\.md/);
  const sub = managerPrompt({ ...n, parent: MGR, depth: 1, branch: 'casa/x' }, {});
  assert.doesNotMatch(sub, /outranks everything|notify_devon/);
  assert.match(sub, /After delegating, END YOUR TURN/);
});

test('HARD GATE (replay of 02:01, past the grace): the manager goes for start_worker without a word; the PreToolUse hook refuses it until it has written to Devon', async () => {
  const log = [];
  const h = setup({ sdkOpts: { script: incidentScript(log) }, runnerOpts: { gateGraceMs: 0 } });
  await h.startManager();
  const o = h.optsOf(MGR);
  assert.equal(o.permissionMode, 'bypassPermissions', 'the mode under which canUseTool is never consulted');
  assert.equal(o.hooks.PreToolUse.length, 1, 'the gate is a PreToolUse hook');
  assert.equal(o.hooks.PreToolUse[0].hooks.length, 2, 'kill guard + reply-first gate');
  assert.equal(o.hooks.PreToolUse[0].matcher, undefined, 'every tool, not just wait_for_workers');
  const spawns0 = h.link.durable.filter((f) => f.type === 'spawn').length;

  const sent = await devon(h, 'devon: start hang');
  assert.equal(sent.ok, true, sent.error);
  await until(() => log.some((l) => l.startsWith('wait:')), 4000, 'the turn');
  assert.deepEqual(log.slice(-5), ['devon: start hang', 'start_worker:DENIED', 'start_worker:ran', 'wait_for_workers:ran', 'wait:snapshot:running=1']);
  // The refusal the model saw, word for word.
  assert.equal(log.denials.length, 1);
  assert.match(log.denials[0], /^You haven't replied to Devon yet and he's been waiting \d+s\. His message \(the one you just read\): "devon: start hang"\. Write him a one-line reply now, then continue\. casa kept this start_worker call: after your reply, call start_worker \{"again":true\} instead of repeating it\.$/);
  assert.ok(h.events(MGR, 'note').some((e) => /Refused mcp__casa__start_worker: Devon has not had a reply yet/.test(e.text)), 'the refusal is visible on the stream');
  // His reply reached the stream BEFORE anything was started.
  const d = h.link.durable;
  const replyAt = d.findIndex((f) => f.type === 'ev' && f.sid === MGR && f.e.k === 'text' && /On it/.test(f.e.text));
  const spawnAt = d.indexOf(d.filter((f) => f.type === 'spawn')[spawns0]);
  assert.ok(replyAt >= 0 && spawnAt > replyAt, 'his reply first, then the worker');
  assert.equal(d.filter((f) => f.type === 'spawn').length, spawns0 + 1, 'one worker, started after the reply');
  assert.equal(h.team().devonOwed.has(MGR), false);
  assert.equal(h.team().heldStart.has(MGR), false, 'the kept call is dropped once a start succeeds');
  for (const s of h.r.sessions.values()) s.close();
});

test('HARD GATE: past the grace the deny message is exact; every tool (MCP or built-in) is refused while owed; text clears it; it is never canUseTool', async () => {
  const h = setup({ runnerOpts: { gateSettleMs: 20 } });
  await h.startManager();
  const o = h.optsOf(MGR);
  let clock = 1_000_000;
  h.team().now = () => clock;
  h.team().userArrived(MGR, { text: 'Plugged in' });
  clock += 25_000;
  for (const name of ['Read', 'Grep', 'mcp__casa__start_worker', 'mcp__casa__wait_for_workers', 'mcp__casa__notify_devon', 'mcp__casa__list_workers']) {
    const r = await cli(o, name, { file_path: '/etc/hostname' });
    assert.equal(r.denied, 'You haven\'t replied to Devon yet and he\'s been waiting 25s. His message (the one you just read): "Plugged in". Write him a one-line reply now, then continue.', name);
  }
  // canUseTool is not the mechanism: under bypassPermissions the CLI never calls it.
  assert.equal(h.events(MGR, 'ask').length, 0);
  h.r.emitFor(MGR)({ k: 'text', text: 'Looking at it now.' });
  assert.equal((await cli(o, 'Read', { file_path: '/etc/hostname' })).denied, undefined);
  assert.equal((await cli(o, 'mcp__casa__list_workers', {})).error, null);
  for (const s of h.r.sessions.values()) s.close();
});

test('GATE WORDING (replay of 03:15:14, past the grace): the refusal quotes Devon\'s actual latest message, says it is the one just read, and asks for a one-line reply', async () => {
  const log = [];
  const h = setup({ sdkOpts: { script: incidentScript(log) }, runnerOpts: { gateGraceMs: 0 } });
  await h.startManager();
  const sent = await devon(h, 'devon: start Plugged in');
  assert.equal(sent.ok, true, sent.error);
  await until(() => log.some((l) => l.startsWith('wait:')), 4000, 'the turn');
  assert.equal(log.denials.length, 1);
  const d = log.denials[0];
  assert.match(d, /"devon: start Plugged in"/, 'his words, quoted');
  assert.match(d, /the one you just read/);
  assert.match(d, /Write him a one-line reply now, then continue\./);
  assert.doesNotMatch(d, /has had no reply/, 'never the wording the model took for a hidden second message');
  for (const s of h.r.sessions.values()) s.close();
});

test('GATE WORDING: the quote is Devon\'s LATEST message, compact (cut near 160 characters); an attachment-only message says so', async () => {
  const h = setup({ runnerOpts: { gateSettleMs: 20, gateGraceMs: 0 } });
  await h.startManager();
  const t = h.team();
  t.userArrived(MGR, { text: 'first one' });
  t.userArrived(MGR, { text: `second ${'x'.repeat(600)}` });
  const r = await t.gate(MGR, { tool_name: 'Read' });
  const why = r.hookSpecificOutput.permissionDecisionReason;
  assert.match(why, /"second x+…"/);
  assert.doesNotMatch(why, /first one/);
  assert.ok(why.length < 160 + 150, `bounded (${why.length})`);
  t.devonOwed.delete(MGR);
  t.userArrived(MGR, { text: '' });
  assert.match((await t.gate(MGR, { tool_name: 'Read' })).hookSpecificOutput.permissionDecisionReason, /\(an attachment, no text\)/);
  for (const s of h.r.sessions.values()) s.close();
});

test('HARD GATE: text already on its way when the hook fires is waited for, not refused', async () => {
  const h = setup({ runnerOpts: { gateSettleMs: 1000, gateGraceMs: 0 } });
  await h.startManager();
  h.team().userArrived(MGR);
  setTimeout(() => h.r.emitFor(MGR)({ k: 'text', text: 'On it.' }), 60);
  const t0 = Date.now();
  const out = await h.team().gate(MGR, { tool_name: 'Read' });
  assert.deepEqual(out, { continue: true });
  assert.ok(Date.now() - t0 < 900);
  for (const s of h.r.sessions.values()) s.close();
});

test('HARD GATE: mid-turn, text written before the model could read Devon does not count; text after the next tool result does', () => {
  const h = setup();
  const t = h.team();
  t.nodes.set(MGR, { sid: MGR, parent: null, root: MGR, depth: 0, role: 'manager', state: 'working', scope: [''], usage: { input: 0, output: 0, cache_read: 0, cache_write: 0, units: 0 } });
  const n = t.get(MGR);
  t.userArrived(MGR, { busy: true });
  t.replied(MGR); // "Starting the worker now" - streamed before his message was attached
  assert.equal(t.devonOwed.has(MGR), true);
  t.observe(n, { type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result' }] } });
  t.replied(MGR);
  assert.equal(t.devonOwed.has(MGR), false);
  // A second message while the first is unanswered keeps the older debt.
  t.userArrived(MGR, { busy: false });
  const at = t.devonOwed.get(MGR).at;
  t.userArrived(MGR, { busy: true });
  assert.equal(t.devonOwed.get(MGR).at, at);
});

test('GATE GRACE (replay of Drawing Automation 16:41): a quick tool right after Devon\'s message runs; nothing is refused', async () => {
  const log = [];
  const h = setup({ sdkOpts: { script: incidentScript(log) } });
  await h.startManager();
  assert.equal((await devon(h, 'devon: start draw the plan')).ok, true);
  await until(() => log.some((l) => l.startsWith('wait:')), 4000, 'the turn');
  assert.deepEqual(log.slice(-4), ['devon: start draw the plan', 'start_worker:ran', 'wait_for_workers:ran', 'wait:snapshot:running=1']);
  assert.equal(log.denials, undefined, 'no refusal inside the grace');
  assert.equal(h.events(MGR, 'note').filter((e) => /^Refused/.test(e.text)).length, 0);
  for (const s of h.r.sessions.values()) s.close();
});

test('GATE GRACE: quick tools within ~20 s pass; past it they are refused, the same short refusal every retry; text clears it; a fresh message restarts the grace (control: no debt, no refusal)', async () => {
  const h = setup({ runnerOpts: { gateSettleMs: 20 } });
  await h.startManager();
  const o = h.optsOf(MGR);
  const t = h.team();
  let clock = 5_000_000;
  t.now = () => clock;
  // Control: nothing owed, nothing refused, even long after anything.
  clock += 3_600_000;
  assert.equal((await cli(o, 'Glob', { pattern: '*' })).denied, undefined, 'control: no debt');
  t.userArrived(MGR, { text: 'Use the new layout' });
  for (const dt of [0, 2_000, 8_000, 19_000]) {
    clock = 5_000_000 + 3_600_000 + dt;
    assert.equal((await cli(o, 'Glob', { pattern: '*' })).denied, undefined, `within the grace (+${dt} ms)`);
  }
  assert.equal(t.devonOwed.has(MGR), true, 'still owed: the grace allows tools, it does not clear the debt');
  clock = 5_000_000 + 3_600_000 + 21_000;
  const first = (await cli(o, 'Glob', { pattern: '*' })).denied;
  assert.equal(first, 'You haven\'t replied to Devon yet and he\'s been waiting 21s. His message (the one you just read): "Use the new layout". Write him a one-line reply now, then continue.');
  const again = (await cli(o, 'Glob', { pattern: '*' })).denied;
  assert.equal(again, first, 'a retry gets the same short refusal');
  h.r.emitFor(MGR)({ k: 'text', text: 'On it: switching to the new layout.' });
  assert.equal((await cli(o, 'Glob', { pattern: '*' })).denied, undefined, 'text clears it');
  // "Go ahead": a new message gets a new grace.
  t.userArrived(MGR, { text: 'Go ahead' });
  clock += 5_000;
  assert.equal((await cli(o, 'Read', { file_path: '/etc/hostname' })).denied, undefined, 'a quick tool after "Go ahead"');
  clock += 20_000;
  assert.match((await cli(o, 'Read', { file_path: '/etc/hostname' })).denied, /waiting 25s.*"Go ahead"/);
  for (const s of h.r.sessions.values()) s.close();
});

test('GATE GRACE: a message that lands mid-turn starts its grace when the model can read it (the next tool result), not on arrival', () => {
  const h = setup();
  const t = h.team();
  let clock = 0;
  t.now = () => clock;
  t.nodes.set(MGR, { sid: MGR, parent: null, root: MGR, depth: 0, role: 'manager', state: 'working', scope: [''], usage: { input: 0, output: 0, cache_read: 0, cache_write: 0, units: 0 } });
  t.userArrived(MGR, { busy: true, text: 'also check the porch' });
  assert.equal(t.devonOwed.get(MGR).seen, null);
  clock = 60_000; // a long tool call finishes; the CLI attaches his message to its result
  t.observe(t.get(MGR), { type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result' }] } });
  assert.equal(t.devonOwed.get(MGR).seen, 60_000);
  assert.equal(t.devonOwed.get(MGR).at, 0, 'the wait he is told about still counts from arrival');
});

test('HARD GATE: sub-managers and workers are never gated; casa\'s own prompts (Hand off, /compact) owe Devon nothing', async () => {
  const h = setup();
  await h.startManager();
  const sub = await h.call(MGR, 'start_worker', { task: 'lead', role: 'manager', scope: { paths: ['s'] } });
  const w = await h.call(MGR, 'start_worker', { task: 'hang', scope: { paths: ['w'] } });
  await until(() => h.optsOf(sub.data.sid) && h.optsOf(w.data.sid));
  assert.equal(h.optsOf(sub.data.sid).hooks.PreToolUse[0].hooks.length, 1, 'a sub-manager has the kill guard only, no gate');
  assert.equal(h.optsOf(w.data.sid).hooks.PreToolUse[0].hooks.length, 1, 'a worker has the kill guard only, no gate');
  assert.equal(h.team().userArrived(sub.data.sid), false);
  assert.equal(h.team().userArrived(w.data.sid), false);
  assert.equal(h.team().devonOwed.size, 0);
  await until(() => h.r.live(MGR)?.status === 'idle');
  assert.equal((await devon(h, 'Write the handoff now.', { from: 'handoff' })).ok, true);
  assert.equal(h.team().devonOwed.has(MGR), false, 'the Hand off procedure is not Devon');
  await until(() => h.r.live(MGR)?.status === 'idle');
  assert.equal((await h.req('send', { sid: MGR, cwd: h.repo, content: '/compact', team: { role: 'manager' } })).ok, true);
  assert.equal(h.team().devonOwed.has(MGR), false, 'an older casa\'s /compact is not Devon either');
  assert.equal(fromDevon({ content: [{ type: 'text', text: 'hi' }] }), true, 'an older casa: his message');
  assert.equal(fromDevon({ from: 'casa', content: [] }), false);
  for (const s of h.r.sessions.values()) s.close();
});

test('notify_devon: only the top manager has it; it puts a notify event on the stream for casa to push and card', async () => {
  const h = setup();
  await h.startManager();
  const r = await h.call(MGR, 'notify_devon', { text: '  Please power-cycle the   TV box. ', urgent: true });
  assert.equal(r.error, null);
  assert.match(r.data, /Sent to Devon's phone/);
  assert.deepEqual(h.events(MGR, 'notify').at(-1), { k: 'notify', text: 'Please power-cycle the TV box.', urgent: true });
  assert.match((await h.call(MGR, 'notify_devon', { text: '   ' })).error, /text is required/);
  const sub = await h.call(MGR, 'start_worker', { task: 'lead', role: 'manager', scope: { paths: ['s'] } });
  const w = await h.call(MGR, 'start_worker', { task: 'hang', scope: { paths: ['w'] } });
  await until(() => h.optsOf(sub.data.sid) && h.optsOf(w.data.sid));
  assert.equal(toolIn(h.optsOf(sub.data.sid), 'notify_devon'), undefined);
  assert.equal(toolIn(h.optsOf(w.data.sid), 'notify_devon'), undefined);
  for (const s of h.r.sessions.values()) s.close();
});

// --------------------------------------------- fix B: no blocking waits ---

test('FIX B: wait_for_workers is a snapshot that returns at once; the manager ends its turn after start_worker while the worker runs', async () => {
  const log = [];
  const h = setup({ sdkOpts: { script: incidentScript(log) } });
  await h.startManager();
  const t0 = Date.now();
  await devon(h, 'devon: start hang');
  await until(() => log.some((l) => l.startsWith('wait:')), 4000);
  await until(() => h.r.live(MGR)?.status === 'idle', 4000, 'the manager\'s turn to end');
  assert.ok(Date.now() - t0 < 2500, 'not held for the 3000 s it asked for');
  assert.equal(log.find((l) => l.startsWith('wait:')), 'wait:snapshot:running=1');
  const w = [...h.team().nodes.values()].find((n) => n.parent === MGR);
  assert.equal(w.state, 'working', 'the worker is still running while its manager is idle');
  assert.equal(h.team().waiters, undefined, 'there is no wait machinery left to hang on');
  for (const s of h.r.sessions.values()) s.close();
});

test('FIX B: a worker finishing wakes the idle manager with a [team] message, and it merges', async () => {
  const log = [];
  const h = setup({ sdkOpts: { script: heldScript(incidentScript(log)) } });
  await h.startManager();
  await devon(h, 'devon: start held fixb1');
  await until(() => h.r.live(MGR)?.status === 'idle' && holds.has('fixb1'), 4000);
  release('fixb1');
  await until(() => log.some((l) => /^merged:\w{8}:true$/.test(l)), 4000, 'the merge');
  assert.ok(prompts(h).some((p) => /^\[team\] Updates from your workers:\n- \w{8} .*reported done: wrote fixb1\.txt/.test(p)));
  assert.equal(readFileSync(join(h.repo, 'fixb1.txt'), 'utf8'), 'fixb1\n');
  for (const s of h.r.sessions.values()) s.close();
});

test('FIX B: two workers finishing together are ONE wake (the debounce batches them)', async () => {
  const log = [];
  const h = setup({ sdkOpts: { script: heldScript(incidentScript(log)) }, runnerOpts: { wakeDebounceMs: 150 } });
  await h.startManager();
  await devon(h, 'devon: start held twoa');
  await until(() => h.r.live(MGR)?.status === 'idle' && holds.has('twoa'));
  await devon(h, 'devon: start held twob');
  await until(() => h.r.live(MGR)?.status === 'idle' && holds.has('twob'));
  release('twoa'); release('twob');
  await until(() => log.filter((l) => /^merged:/.test(l)).length === 2, 4000, 'both merged');
  const wakes = h.events(MGR, 'user').filter((e) => e.by === 'team');
  assert.equal(wakes.length, 1, 'one [team] message, not two');
  assert.match(wakes[0].text, /twoa\.txt[\s\S]*twob\.txt|twob\.txt[\s\S]*twoa\.txt/);
  assert.equal(WAKE_DEBOUNCE_MS, 1500, 'the production debounce');
  for (const s of h.r.sessions.values()) s.close();
});

test('FIX B (replay of 02:08): Devon writing while the manager is idle with workers running starts a turn at once, and he is answered', async () => {
  const log = [];
  const h = setup({ sdkOpts: { script: incidentScript(log) } });
  await h.startManager();
  await devon(h, 'devon: start hang');
  await until(() => h.r.live(MGR)?.status === 'idle');
  const t0 = Date.now();
  await devon(h, 'devon: is the TV box back?');
  await until(() => h.events(MGR, 'text').some((e) => /ok: devon: is the TV box back/.test(e.text)), 2000, 'his answer');
  assert.ok(Date.now() - t0 < 1000, 'answered at once, not after a wait');
  assert.equal(h.team().devonOwed.has(MGR), false);
  for (const s of h.r.sessions.values()) s.close();
});

test('FIX B: a [team] wake and a Devon message arriving together are both handled', async () => {
  const log = [];
  const h = setup({ sdkOpts: { script: heldScript(incidentScript(log)) } });
  await h.startManager();
  await devon(h, 'devon: start held both1');
  await until(() => h.r.live(MGR)?.status === 'idle' && holds.has('both1'));
  release('both1');
  await until(() => h.team().get([...h.team().nodes.values()].find((n) => n.parent === MGR).sid).state === 'done');
  // The report's wake is pending (debounced) as Devon's message lands.
  await devon(h, 'devon: what happened?');
  await until(() => log.some((l) => /^merged:\w{8}:true$/.test(l)) && h.events(MGR, 'text').some((e) => /ok: devon: what happened/.test(e.text)), 4000, 'both handled');
  assert.equal((h.team().inbox.get(MGR) ?? []).length, 0, 'nothing left undelivered');
  await until(() => h.r.live(MGR)?.status === 'idle');
  for (const s of h.r.sessions.values()) s.close();
});

test('FIX B: a manager closed after being idle is resumed by a worker\'s report', async () => {
  const log = [];
  const h = setup({ sdkOpts: { script: heldScript(incidentScript(log)) } });
  await h.startManager();
  await devon(h, 'devon: start held closed1');
  await until(() => h.r.live(MGR)?.status === 'idle' && holds.has('closed1'));
  h.r.live(MGR).close('idle');
  await until(() => !h.r.live(MGR), 2000, 'the idle close');
  const q0 = h.sdk.calls.queries.length;
  release('closed1');
  await until(() => log.some((l) => /^merged:\w{8}:true$/.test(l)), 4000, 'resumed and merged');
  const resumed = h.sdk.calls.queries.slice(q0).find((q) => q.options.resume === MGR);
  assert.ok(resumed, 'a new process resuming the manager\'s transcript');
  assert.ok(resumed.options.hooks?.PreToolUse, 'the resumed manager is gated too');
  for (const s of h.r.sessions.values()) s.close();
});

test('FIX B: a retired manager is never woken by a report', async () => {
  const log = [];
  const h = setup({ sdkOpts: { script: heldScript(incidentScript(log)) } });
  await h.startManager();
  await devon(h, 'devon: start held retired1');
  await until(() => h.r.live(MGR)?.status === 'idle' && holds.has('retired1'));
  const w = [...h.team().nodes.values()].find((n) => n.parent === MGR);
  const q0 = h.sdk.calls.queries.filter((q) => (q.options.sessionId ?? q.options.resume) === MGR).length;
  await h.req('stop_manager', { sid: MGR });
  await until(() => !h.r.live(MGR));
  h.team().tell(w, { kind: 'report', text: 'reported done: late' });
  release('retired1');
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(h.sdk.calls.queries.filter((q) => (q.options.sessionId ?? q.options.resume) === MGR).length, q0, 'never resumed');
  assert.equal(h.events(MGR, 'user').filter((e) => e.by === 'team').length, 0);
  for (const s of h.r.sessions.values()) s.close();
});

// ------------------------------------------------ an archived manager stays down ---
test('stop_manager: stops the active workers and the manager, marks it retired; reports and wakes never resume it; unretire clears it', async () => {
  const h = setup();
  await h.startManager();
  const done = await h.call(MGR, 'start_worker', { task: 'write k.txt done', scope: { paths: ['k.txt'] } });
  await h.settle([done.data.sid]);
  const a = await h.call(MGR, 'start_worker', { task: 'hang', scope: { paths: ['l'] } });
  const b = await h.call(MGR, 'start_worker', { task: 'hang', scope: { paths: ['m'] } });

  assert.match((await h.req('stop_manager', { sid: a.data.sid })).error, /worker sessions answer only to their manager/);
  // The finished worker's report woke the (idle) manager before the archive; only later wakes count.
  await until(() => h.r.live(MGR)?.status === 'idle');
  const wakesBefore = h.events(MGR, 'user').filter((e) => e.by === 'team').length;
  const res = await h.req('stop_manager', { sid: MGR });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.data.retired, true);
  assert.equal(res.data.stopped, 2, 'the two working workers; the finished one is left as it was');
  assert.equal(h.team().get(a.data.sid).state, 'stopped');
  assert.equal(h.team().get(b.data.sid).state, 'stopped');
  assert.equal(h.team().get(done.data.sid).state, 'done');
  const m = h.team().get(MGR);
  assert.ok(m.retired);
  assert.equal(m.state, 'stopped');
  await until(() => !h.r.live(MGR), 2000, 'the manager closed');
  assert.ok(h.events(MGR, 'team').some((e) => e.retired === true));

  // A late report (the old archive path's race) must not resume it.
  const queries = () => h.sdk.calls.queries.filter((q) => (q.options.sessionId ?? q.options.resume) === MGR).length;
  const q0 = queries();
  h.team().tell(h.team().get(done.data.sid), { kind: 'report', text: 'late news' });
  h.team().wake(MGR);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(queries(), q0, 'never resumed');
  assert.equal(h.events(MGR, 'user').filter((e) => e.by === 'team').length, wakesBefore);

  // Unarchive: the mark goes; the next report resumes it as before.
  const un = await h.req('unretire', { sid: MGR });
  assert.deepEqual(un.data, { unretired: true });
  assert.equal(h.team().get(MGR).retired, undefined);
  assert.equal(h.team().get(MGR).state, 'working');
  h.team().tell(h.team().get(done.data.sid), { kind: 'report', text: 'news after unarchive' });
  await until(() => queries() > q0, 2000, 'resumed by the wake');
  for (const s of h.r.sessions.values()) s.close();
});

test('stop_manager on a session the team does not know just closes it; Devon resuming a retired manager through casa clears the mark', async () => {
  const h = setup();
  const PLAIN = 'bbbbbbbb-2222-4222-8222-222222222222';
  assert.equal((await h.req('start', { sid: PLAIN, project: 'proj', mode: 'default', content: [{ type: 'text', text: 'hi' }] })).ok, true);
  await until(() => h.r.live(PLAIN)?.status === 'idle');
  assert.deepEqual((await h.req('stop_manager', { sid: PLAIN })).data, { known: false, stopped: 0, closed: true });

  await h.startManager();
  await h.req('stop_manager', { sid: MGR });
  await until(() => !h.r.live(MGR));
  const sent = await h.req('send', { sid: MGR, cwd: h.repo, mode: 'default', content: [{ type: 'text', text: 'back to work' }], team: { role: 'manager' } });
  assert.equal(sent.ok, true, sent.error);
  assert.equal(h.team().get(MGR).retired, undefined);
  assert.equal(h.team().get(MGR).state, 'working');
  assert.deepEqual(h.events(MGR, 'team').map((e) => [e.state, e.retired]).slice(-2), [['stopped', true], ['working', false]], 'casa sees it working again');
  await until(() => h.r.live(MGR)?.status === 'idle');
  for (const s of h.r.sessions.values()) s.close();
});

test('the retired mark persists across a runner restart', async () => {
  const base = mkdtempSync(join(tmpdir(), 'casa-retired-'));
  const path = join(base, 'team-state.json');
  const launched = [];
  const mk = () => new Team({ sdk: fakeSdk(), z: fakeZ, wt: {}, launch: (n) => launched.push(n.sid), live: () => null, sendDurable: () => {}, emit: () => {}, casaFeatures: () => ['team1'], statePath: path, wakeDebounceMs: 1 });
  const t = mk();
  t.nodes.set('m', { sid: 'm', parent: null, root: 'm', role: 'manager', state: 'working', scope: [''] });
  t.nodes.set('w', { sid: 'w', parent: 'm', root: 'm', role: 'worker', state: 'done', scope: ['a'] });
  await t.retire('m');
  await until(() => existsSync(path) && !t.saving);
  const t2 = mk();
  assert.ok(t2.get('m').retired);
  t2.tell(t2.get('w'), { kind: 'report', text: 'x' });
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(launched, []);
});

test('reply first: while Devon is owed, the wait_for_workers snapshot says so; the manager\'s text clears it, a worker\'s never does', async () => {
  const h = setup();
  await h.startManager();
  const w = await h.call(MGR, 'start_worker', { task: 'hang', scope: { paths: ['r'] } });
  assert.equal(w.error, null);
  h.team().userArrived(MGR, { text: 'Plugged in' });
  const again = await h.call(MGR, 'wait_for_workers', { mode: 'all', timeout_sec: 1800 });
  assert.equal(again.data.result, 'snapshot');
  // The c26474e path quotes his message too (GATE WORDING): never "has had no reply".
  assert.match(again.data.devon, /^You haven't replied to Devon yet and he's been waiting \d+s\. His message \(the one you just read\): "Plugged in"\. Write him a one-line reply now, then continue\.$/);
  h.r.emitFor(MGR)({ k: 'text', text: 'Still on the display bring-up; about 10 more minutes.' });
  assert.equal(h.team().devonOwed.has(MGR), false);
  assert.equal((await h.call(MGR, 'wait_for_workers', {})).data.devon, undefined);
  h.team().userArrived(MGR);
  h.r.emitFor('someone-else')({ k: 'text', text: 'not the manager' });
  assert.equal(h.team().devonOwed.has(MGR), true);
  for (const s of h.r.sessions.values()) s.close();
});

// ------------------------------------------- non-git locks, project dir ---

/** A runner over plain (non-git) directories: `projects` = [[name, dir relative to a fresh base ('' = the base)]], in config order. */
function plainSetup(projects) {
  const base = mkdtempSync(join(tmpdir(), 'casa-plain-'));
  const list = projects.map(([name, rel]) => { const path = rel ? join(base, rel) : base; mkdirSync(path, { recursive: true }); return { name, path }; });
  const config = parseConfig(JSON.stringify({
    runner: 'testrun', account: 'personal', machine: 'TEST', casa: 'wss://x.invalid/', secretFile: '/dev/null', tokenFile: '/dev/null',
    configDir: join(base, 'cfg'), projects: list, worktreeRoot: join(base, 'wt'),
  }));
  const sdk = fakeSdk({ script: teamScript });
  const link = fakeLink();
  const r = new Runner({ config, sdk, z: fakeZ, link, readToken: () => TOKEN, log: () => {}, wakeDebounceMs: 5, parentEnv: { PATH: process.env.PATH, HOME: tmpdir() } });
  link.emit('ready', { features: ['team1'] });
  const req = async (op, args) => {
    const rid = Math.random().toString(36).slice(2);
    link.emit('frame', { type: 'req', rid, op, args });
    await until(() => link.sent.find((f) => f.rid === rid), 4000, `reply to ${op}`);
    return link.sent.find((f) => f.rid === rid);
  };
  const call = async (name, args = {}) => {
    const q = [...sdk.calls.queries].reverse().find((x) => (x.options.sessionId ?? x.options.resume) === MGR);
    const t = (await toolIn(q.options, name)(args)).content[0];
    try { return JSON.parse(t.text); } catch { return t.text; }
  };
  return { base, list, r, sdk, req, call };
}

test('non-git: a running whole-folder worker never blocks a parallel one, and a finished one can be messaged back while another runs', async () => {
  const h = plainSetup([['plain', '']]);
  assert.equal((await h.req('start', { sid: MGR, project: 'plain', mode: 'default', content: 'go', team: { role: 'manager' } })).ok, true);
  // The AudioBooks refusal (2026-12-02): a RUNNING "." worker refused a parallel search.
  const a = await h.call('start_worker', { task: 'hang', title: 'fetch audiobooks', scope: { paths: ['.'] } });
  const b = await h.call('start_worker', { task: 'hang', title: 'Percy Jackson search', scope: { paths: ['.'] } });
  assert.equal(typeof b, 'object', b);
  assert.deepEqual(b.warnings, ['this project is not a git repository: the worker works in the shared directory with no worktree or branch']);
  await until(() => [a, b].every((w) => h.r.live(w.sid)?.status === 'running'), 4000, 'both running');
  const c = await h.call('start_worker', { task: 'map the services', scope: { paths: ['.'] } });
  await until(() => h.r.team.get(c.sid).paused, 4000, 'mapper paused');
  const back = await h.call('message_worker', { id: c.id, text: 'one more thing' });
  assert.equal(back.delivered, true, JSON.stringify(back));
  for (const s of h.r.sessions.values()) s.close();
});

test('a done but unmerged git worker\'s paths still hint (its branch carries them); a merged one\'s do not', async () => {
  const h = setup();
  await h.startManager();
  const w = await h.call(MGR, 'start_worker', { task: 'write a.txt x', scope: { paths: ['a.txt'] } });
  await h.settle();
  const next = await h.call(MGR, 'start_worker', { task: 'write b.txt y', scope: { paths: ['a.txt', 'b.txt'] } });
  assert.equal(next.error, null);
  assert.match(next.data.warnings[0], new RegExp(`of ${w.data.id} .*\\(done\\)`));
  assert.equal((await h.call(MGR, 'merge_worker', { id: w.data.id })).data.merged, true);
  assert.deepEqual((await h.call(MGR, 'start_worker', { task: 'write a.txt z', scope: { paths: ['a.txt'] } })).data.warnings.filter((x) => x.includes(w.data.id)), []);
  for (const s of h.r.sessions.values()) s.close();
});

test('a manager whose session runs in an ancestor of its project folder starts workers in the project folder', async () => {
  // AudioBooks: the session started in /home/agent ("home") and was moved to the AudioBooks project.
  const h = plainSetup([['Books', 'books'], ['home', '']]);
  const books = h.list.find((p) => p.name === 'Books').path;
  const res = await h.req('send', { sid: MGR, project: 'Books', cwd: h.base, mode: 'default', content: [{ type: 'text', text: 'resume' }], team: { role: 'manager' } });
  assert.equal(res.ok, true, res.error);
  const n = h.r.team.get(MGR);
  assert.deepEqual([n.project, n.cwd, n.path], ['Books', h.base, books]);
  assert.match(managerPrompt(n, {}), new RegExp(`project "Books" \\(${books}\\)`));
  const w = await h.call('start_worker', { task: 'hang', scope: { paths: ['x'] } });
  assert.equal(h.r.team.get(w.sid).cwd, books);
  assert.equal(h.sdk.calls.queries.at(-1).options.cwd, books, 'the project CLAUDE.md loads from here');
  // An unrelated or absent project name changes nothing.
  await h.r.team.addManager({ sid: 'other', project: 'home', cwd: h.base });
  assert.equal(h.r.team.get('other').path, null);
  for (const s of h.r.sessions.values()) s.close();
});

// ------------------------------------------------------------- progress ---

test('list_workers / wait_for_workers show each worker\'s latest line and its current or last tool call, with ages', () => {
  let t = 1_000_000;
  const team = new Team({ sdk: fakeSdk(), z: fakeZ, wt: {}, launch: () => {}, live: () => null, sendDurable: () => {}, emit: () => {}, casaFeatures: () => ['team1'], now: () => t });
  const n = { sid: 'w1234567', parent: 'm', role: 'worker', state: 'working', scope: [''], usage: { input: 0, output: 0, cache_read: 0, cache_write: 0, units: 0 }, lastTs: t };
  team.nodes.set(n.sid, n);
  assert.deepEqual([team.describe(n).said, team.describe(n).tool], [null, null]);
  const long = 'x'.repeat(300);
  team.observe(n, { type: 'assistant', parent_tool_use_id: null, message: { content: [
    { type: 'text', text: `Logged in.\n\n7 requests exist; waiting for the search queue ${long}` },
    { type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'sleep 90 &&\n  curl -s http://shelfarr/requests', description: 'wait' } },
  ] } });
  t += 95_000;
  let d = team.describe(n);
  assert.ok(d.said.startsWith('7 requests exist; waiting for the search queue xxx'));
  assert.ok(d.said.length < 180, 'about 160 characters');
  assert.match(d.said, /… \(1m ago\)$/);
  assert.equal(d.tool, 'Bash sleep 90 && curl -s http://shelfarr/requests (running for 1m)');
  // A subagent's tool result does not end the main thread's call; its own result does.
  team.observe(n, { type: 'user', parent_tool_use_id: 'task', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1' }] } });
  assert.match(team.describe(n).tool, /running for/);
  team.observe(n, { type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 'tu1' }] } });
  t += 30_000;
  d = team.describe(n);
  assert.equal(d.tool, 'Bash sleep 90 && curl -s http://shelfarr/requests (finished 30s ago)');
  assert.match(d.said, /\(2m ago\)$/);
});

// ------------------------------------------------------ message_project ---

test('message_project: a top manager sends project_msg up to casa and returns its answer (delivered, queued, refused); never a worker\'s tool', async () => {
  const h = setup({ features: ['scan1', 'team1', 'xproj1'] });
  await h.startManager();
  assert.ok(h.optsOf(MGR).allowedTools.includes('mcp__casa__message_project'));
  assert.match(h.optsOf(MGR).systemPrompt.append, /"\[From the … manager" ones from another manager \(answer with message_project\)/);
  // casa's side, faked: answer each frame by its id.
  const answer = (data) => { const f = h.link.durable.filter((x) => x.type === 'project_msg').at(-1); h.link.emit('frame', { type: 'project_msg_result', id: f.id, ...data }); return f; };
  const call = (args) => h.call(MGR, 'message_project', args);

  let p = call({ project: 'drawing automation', text: 'How does the SolidWorks engine export DXF?' });
  await until(() => h.link.durable.some((x) => x.type === 'project_msg'));
  const f = answer({ ok: true, data: { delivered: true, to: 'Drawing Automation (Work PC)' } });
  assert.deepEqual([f.sid, f.project, f.text], [MGR, 'drawing automation', 'How does the SolidWorks engine export DXF?']);
  assert.deepEqual((await p).data, { delivered: true, to: 'Drawing Automation (Work PC)' });

  p = call({ project: 'Sleepy', text: 'hi' });
  await until(() => h.link.durable.filter((x) => x.type === 'project_msg').length === 2);
  answer({ ok: true, data: { queued: true, to: 'Sleepy (Home PC)' } });
  assert.equal((await p).data.queued, true);

  p = call({ project: 'nope', text: 'hi' });
  await until(() => h.link.durable.filter((x) => x.type === 'project_msg').length === 3);
  answer({ ok: false, error: 'No project "nope" with a manager. Projects with a manager: Drawing Automation.' });
  assert.match((await p).error, /Projects with a manager: Drawing Automation/);

  const w = await h.call(MGR, 'start_worker', { task: 'write a.txt A', scope: { paths: ['a.txt'] }, model: 'haiku', model_reason: 't' });
  await h.settle();
  assert.ok(!h.optsOf(w.data.sid).allowedTools.includes('mcp__casa__message_project'), 'workers have no message_project');
});

test('message_project: an older casa is named, not silently dropped; no answer within the wait says it is still on its way', async () => {
  const old = setup();
  await old.startManager();
  assert.match((await old.call(MGR, 'message_project', { project: 'x', text: 'hi' })).error, /casa is too old for message_project/);
  assert.equal(old.link.durable.filter((x) => x.type === 'project_msg').length, 0);

  const h = setup({ features: ['team1', 'xproj1'] });
  await h.startManager();
  h.r.team.o.xpReplyMs = 30;
  const r = await h.call(MGR, 'message_project', { project: 'x', text: 'hi' });
  assert.equal(r.data.pending, true);
  assert.match(r.data.note, /do not send it again/);
});

// ----------------------------------------------------------- auto-resume ---

test('a worker stopped by the usage limit is not nudged, failed or marked done; it resumes after the reset and reports', async () => {
  let clock = Date.now();
  const h = setup({ runnerOpts: { now: () => clock, random: () => 0 } });
  await h.startManager();
  const w = await h.call(MGR, 'start_worker', { task: 'limit', scope: { paths: ['s'] } });
  const sid = w.data.sid;
  await until(() => h.events(sid, 'autoresume').length === 1, 4000, 'scheduled');
  const ev = h.events(sid, 'autoresume')[0];
  assert.equal(ev.state, 'scheduled');
  assert.equal(ev.at, LIMIT_RESET * 1000);
  assert.equal(ev.due, LIMIT_RESET * 1000 + RESUME_MARGIN_MS);
  const n = h.team().get(sid);
  assert.equal(n.state, 'working');
  assert.match(n.detail, /hit the usage limit; it resumes by itself/);
  assert.equal(n.paused, false);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(h.events(sid, 'user').filter((e) => /without calling mcp__casa__report/.test(e.text)).length, 0, 'no report reminder: it would only hit the limit again');
  assert.equal(teamWakes(h).length, 0, 'its manager hears without being woken');
  // The idle close does not turn it into "stopped without a report".
  h.r.live(sid).close('idle');
  await until(() => !h.r.sessions.has(sid), 4000, 'closed');
  assert.equal(h.team().get(sid).state, 'working');
  // Before the reset: nothing. After: one carry-on message, and the worker finishes.
  assert.deepEqual(await h.r.resumer.tick(), []);
  clock = LIMIT_RESET * 1000 + RESUME_MARGIN_MS;
  assert.deepEqual(await h.r.resumer.tick(), [sid]);
  await until(() => h.team().get(sid).state === 'done', 4000, 'reported after resume');
  assert.equal(h.team().get(sid).report.summary, 'carried on after the reset');
  assert.equal(h.events(sid, 'user').filter((e) => e.by === 'autoresume').length, 1);
  assert.equal(h.events(sid, 'autoresume').at(-1).state, 'resumed');
  for (const s of h.r.sessions.values()) s.close();
});

test('a worker stopped while waiting for the reset is never auto-resumed, and the wait is cleared visibly at once', async () => {
  let clock = Date.now();
  const h = setup({ runnerOpts: { now: () => clock, random: () => 0 } });
  await h.startManager();
  const w = await h.call(MGR, 'start_worker', { task: 'limit', scope: { paths: ['s'] } });
  await until(() => h.events(w.data.sid, 'autoresume').length === 1, 4000, 'scheduled');
  const res = await h.req('stop_worker', { sid: w.data.sid });
  assert.equal(res.ok, true, res.error);
  assert.equal(h.r.resumer.has(w.data.sid), false);
  assert.equal(h.events(w.data.sid, 'autoresume').at(-1).state, 'off');
  clock = LIMIT_RESET * 1000 + 10 * RESUME_MARGIN_MS;
  assert.deepEqual(await h.r.resumer.tick(), []);
  assert.equal(h.events(w.data.sid, 'user').filter((e) => e.by === 'autoresume').length, 0);
  for (const s of h.r.sessions.values()) s.close();
});

// ------------------------------------------- drain (drain1) and live limits (limits1) ---

test('drain: start_worker is refused runner_draining (the manager reads it); its own messages and running workers carry on; cancel lets workers start again', async () => {
  const h = setup();
  await h.startManager();
  assert.equal((await h.call(MGR, 'start_worker', { task: 'hang', scope: { paths: ['one'] } })).error, null);
  assert.equal((await h.req('drain', { on: true })).ok, true);
  const refused = await h.call(MGR, 'start_worker', { task: 'hang', scope: { paths: ['two'] } });
  assert.match(refused.error, /runner_draining: this runner is draining for an update/);
  assert.equal([...h.r.team.nodes.values()].filter((n) => n.parent).length, 1, 'no second worker was created');
  // Devon's message into the live manager still goes in.
  const sent = await h.req('send', { sid: MGR, cwd: h.repo, mode: 'default', content: [{ type: 'text', text: 'how is it going' }], team: { role: 'manager' } });
  assert.equal(sent.ok, true, sent.error);
  assert.equal((await h.req('drain', { on: false })).data.cancelled, true);
  assert.equal((await h.call(MGR, 'start_worker', { task: 'hang', scope: { paths: ['three'] } })).error, null);
  for (const s of h.r.sessions.values()) s.close();
});

test('live limits: set from casa (project_limits), applied to the very next start_worker, persisted in their own file (not config.jsonc), loaded at restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'casa-limits-'));
  const file = join(dir, 'project-limits.json');
  const h = setup({ limits: { maxWorkers: 1, selfMax: 1 }, extraConfig: { projectLimitsFile: file } });
  // parseConfig keeps the path; main.mjs defaults it beside the config.
  assert.equal(h.r.c.projectLimitsFile, file);
  assert.ok(h.r.hello().features.includes('limits1'));
  assert.deepEqual(h.r.hello().project_limits, [{ name: 'proj', config: {}, live: {}, effective: { maxDepth: 2, maxWorkers: 1, selfMax: 1, budgetMinutes: 240, budgetUnits: 12_000_000 }, approved: null }]);
  await h.startManager();
  assert.equal((await h.call(MGR, 'start_worker', { task: 'hang', scope: { paths: ['one'] } })).error, null);
  assert.match((await h.call(MGR, 'start_worker', { task: 'hang', scope: { paths: ['two'] } })).error, /\(cap 1\)/);
  const set = await h.req('project_limits', { name: 'proj', limits: { maxWorkers: 3, budgetMinutes: 120 } });
  assert.equal(set.ok, true, set.error);
  assert.deepEqual(set.data.limits.live, { maxWorkers: 3, budgetMinutes: 120 });
  assert.equal(set.data.limits.effective.maxWorkers, 3);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { proj: { maxWorkers: 3, budgetMinutes: 120 } });
  // No restart: the next start_worker sees the new cap.
  assert.equal((await h.call(MGR, 'start_worker', { task: 'hang', scope: { paths: ['two'] } })).error, null);
  assert.equal((await h.call(MGR, 'list_workers', { detail: true })).data.caps.max_active, 3);
  // Refusals: nothing changes.
  for (const [args, re] of [
    [{ name: 'proj', limits: { maxWorkers: 0 } }, /maxWorkers must be between 1 and 50/],
    [{ name: 'proj', limits: { maxWorkers: 2.5 } }, /whole number/],
    [{ name: 'proj', limits: { bogus: 1 } }, /unknown limit bogus/],
    [{ name: 'proj', limits: {} }, /no limit given/],
    [{ name: 'proj', limits: { maxWorkers: '8' } }, /must be a number/],
    [{ name: 'nope', limits: { maxWorkers: 2 } }, /no project named nope/],
  ]) assert.match((await h.req('project_limits', args)).error, re);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { proj: { maxWorkers: 3, budgetMinutes: 120 } });
  // null drops one live value.
  assert.deepEqual((await h.req('project_limits', { name: 'proj', limits: { budgetMinutes: null } })).data.limits.live, { maxWorkers: 3 });
  for (const s of h.r.sessions.values()) s.close();
  // A new process reads them back.
  const h2 = setup({ limits: { maxWorkers: 1 }, extraConfig: { projectLimitsFile: file } });
  assert.deepEqual(h2.r.projectLimitsList()[0].live, { maxWorkers: 3 });
  assert.equal(h2.r.team.limitsFor === undefined, false);
  // Dropping the last value removes the project from the file.
  await h2.req('project_limits', { name: 'proj', limits: { maxWorkers: null } });
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {});
});

test('live limits: a broken file is reported and never written over; no file path, no limits1', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'casa-limits-'));
  const file = join(dir, 'project-limits.json');
  writeFileSync(file, '{ not json');
  const logs = [];
  const h = setup({ extraConfig: { projectLimitsFile: file }, runnerOpts: { log: (m) => logs.push(m) } });
  assert.ok(logs.some((m) => /live project limits NOT loaded: .*does not parse/.test(m)), logs.join('\n'));
  assert.match((await h.req('project_limits', { name: 'proj', limits: { maxWorkers: 2 } })).error, /live limits file is broken, so nothing was changed/);
  assert.equal(readFileSync(file, 'utf8'), '{ not json');
  const plain = setup();
  assert.ok(!plain.r.hello().features.includes('limits1'));
  assert.equal(plain.r.hello().project_limits, undefined);
  assert.match((await plain.req('project_limits', { name: 'proj', limits: { maxWorkers: 2 } })).error, /no live limits file/);
});

// ------------------------------------------------------- disk hygiene ---
// src/hygiene.mjs wired into the runner and the team (test/hygiene.test.mjs has the git edge cases).

const GiB = 1024 ** 3;
function diskSetup(measure, extra = {}) {
  const h = setup({ runnerOpts: { measureDisk: (p) => measure(p), janitorDelayMs: 3_600_000, aggressiveGapMs: 3_600_000, ...extra } });
  return h;
}

test('disk guard: below the floor a new session and a new worker are refused verbatim; running sessions carry on', async () => {
  let free = 50 * GiB;
  const h = diskSetup(async () => ({ free, total: 200 * GiB }));
  await h.r.startHygiene();
  try {
    await h.startManager();
    assert.equal(h.r.hello().disk.state, 'ok');
    assert.ok(h.r.hello().worktrees, 'the size report rides the hello');
    free = 7 * GiB;
    await h.r.diskTick();
    const w = await h.call(MGR, 'start_worker', { task: 'write a.txt AAA', scope: { paths: ['a.txt'] } });
    assert.match(w.error, /disk low: 7\.0 GB free on .*, need 20\.0 GB; clean worktrees/);
    assert.equal([...h.r.team.nodes.values()].filter((n) => n.parent).length, 0, 'nothing was created');
    const other = await h.req('start', { sid: 'bbbbbbbb-2222-4222-8222-222222222222', project: 'proj', mode: 'default', content: [{ type: 'text', text: 'hi' }], title: 't' });
    assert.match(other.error, /^disk low: 7\.0 GB free/);
    // The manager already running still takes messages.
    const sent = await h.req('send', { sid: MGR, content: [{ type: 'text', text: 'carry on' }], cwd: h.repo });
    assert.equal(sent.ok, true, sent.error);
    assert.equal(h.r.hello().disk.state, 'low');
    assert.match(h.r.hello().disk.refusal, /^disk low/);
    // Room again: starts work.
    free = 60 * GiB;
    await h.r.diskTick();
    await until(() => h.r.live(MGR)?.status === 'idle');
    const ok = await h.call(MGR, 'start_worker', { task: 'write a.txt AAA', scope: { paths: ['a.txt'] } });
    assert.equal(ok.error, null, ok.error);
    await h.settle();
  } finally { h.r.stopHygiene(); for (const s of h.r.sessions.values()) s.close(); }
});

test('disk gate: a normal worker is refused and told a cleanup worker may start; a cleanup worker starts with no worktree or branch, cannot be merged; below the hard floor it is refused too', async () => {
  let free = 50 * GiB;
  const h = diskSetup(async () => ({ free, total: 200 * GiB }));
  await h.r.startHygiene();
  try {
    await h.startManager();
    free = 10 * GiB;
    await h.r.diskTick();
    // Normal block, and the message says what IS allowed.
    const w = await h.call(MGR, 'start_worker', { task: 'write a.txt AAA', scope: { paths: ['a.txt'] } });
    assert.match(w.error, /^disk low: 10\.0 GB free on .*, need 20\.0 GB; clean worktrees/);
    assert.match(w.error, /A cleanup worker is still allowed: start_worker \{"purpose":"cleanup","task":"\.\.\."\}.*down to 2\.0 GB free/);
    assert.equal([...h.r.team.nodes.values()].filter((n) => n.parent).length, 0);
    // Cleanup above the floor: started, in a scratch dir under the worktree root, no worktree, no branch.
    await until(() => h.r.live(MGR)?.status === 'idle');
    const c = await h.call(MGR, 'start_worker', { purpose: 'cleanup', task: 'free disk space', title: 'cleanup' });
    assert.equal(c.error, null, c.error);
    assert.equal(c.data.purpose, 'cleanup');
    assert.equal(c.data.branch, null);
    assert.equal(c.data.worktree, null);
    assert.match(c.data.cwd, /[\\/]\.cleanup[\\/][0-9a-f]{8}$/);
    assert.ok(existsSync(c.data.cwd));
    const brief = h.sdk.calls.queries.find((q) => q.options.sessionId === c.data.sid);
    assert.ok(brief, 'launched');
    const n = h.r.team.get(c.data.sid);
    assert.equal(n.purpose, 'cleanup');
    assert.equal(n.repo, null);
    await until(() => h.sdk.calls.prompts.some((p) => JSON.stringify(p).includes('CLEANUP worker')), 4000, 'the brief');
    const said = h.sdk.calls.prompts.map((p) => p?.message?.content?.map?.((c) => c.text).join('') ?? '').find((t) => t.includes('CLEANUP worker'));
    assert.equal(brief.options.cwd, c.data.cwd, 'it runs in the scratch dir');
    assert.match(said, /^\[casa: CLEANUP worker\].*NO git worktree and NO branch/);
    assert.match(said, /never delete uncommitted, untracked or unmerged work/);
    assert.match(said, /\n---\n\nfree disk space$/);
    // It can never be merged.
    await until(() => h.r.live(MGR)?.status === 'idle');
    const m = await h.call(MGR, 'merge_worker', { id: c.data.id });
    assert.match(m.error, /cleanup worker: it has no branch and is never merged/);
    // Only "cleanup" is a purpose; a cleanup worker is never a manager.
    assert.match((await h.call(MGR, 'start_worker', { purpose: 'cleanup', role: 'manager', task: 'x' })).error, /plain worker/);
    // Below the hard floor: refused with the reason.
    free = 1.5 * GiB;
    await h.r.diskTick();
    const low = await h.call(MGR, 'start_worker', { purpose: 'cleanup', task: 'free disk space' });
    assert.match(low.error, /disk too low even for a cleanup worker: 1\.5 GB free on .*, hard floor 2\.0 GB/);
    const plain = await h.call(MGR, 'start_worker', { task: 'write a.txt AAA', scope: { paths: ['a.txt'] } });
    assert.match(plain.error, /below the 2\.0 GB hard floor even a cleanup worker is refused/);
    assert.doesNotMatch(plain.error, /is still allowed/);
  } finally { h.r.stopHygiene(); for (const s of h.r.sessions.values()) s.close(); }
});

test('disk gate: the floor is configurable (CASA_RUNNER_CLEANUP_MIN_FREE_GB); the hello carries the alert once per trip', async () => {
  let free = 50 * GiB;
  const h = setup({ parentEnv: { PATH: process.env.PATH, HOME: tmpdir(), CASA_RUNNER_CLEANUP_MIN_FREE_GB: '5' }, runnerOpts: { measureDisk: async () => ({ free, total: 200 * GiB }), janitorDelayMs: 3_600_000, aggressiveGapMs: 3_600_000, diskAlertFile: null } });
  await h.r.startHygiene();
  try {
    await h.startManager();
    assert.equal(h.r.hello().disk.alert, null);
    free = 4 * GiB;
    await h.r.diskTick();
    const a = h.r.hello().disk.alert;
    assert.equal(a.level, 'gate');
    assert.match(a.text, /4\.0 GB free .*cleanup worker can still be started .*down to 5\.0 GB/);
    const c = await h.call(MGR, 'start_worker', { purpose: 'cleanup', task: 'free disk space' });
    assert.match(c.error, /hard floor 5\.0 GB/);
    await h.r.diskTick();
    assert.equal(h.r.hello().disk.alert.id, a.id, 'same trip, same alert');
  } finally { h.r.stopHygiene(); for (const s of h.r.sessions.values()) s.close(); }
});

test('disk guard: a failed measurement warns visibly (log, hello, the new worker\'s warnings) and does not refuse', async () => {
  const logs = [];
  const h = diskSetup(async () => { throw new Error('statfs: EPERM'); }, { log: (m) => logs.push(m) });
  await h.r.startHygiene();
  try {
    await h.startManager();
    assert.ok(h.events(MGR, 'note').some((e) => e.level === 'warn' && /disk free space NOT measured/.test(e.text)), 'said on the new session');
    const w = await h.call(MGR, 'start_worker', { task: 'write a.txt AAA', scope: { paths: ['a.txt'] } });
    assert.equal(w.error, null);
    assert.ok(w.data.warnings.some((x) => /disk free space NOT measured .*EPERM/.test(x)));
    assert.equal(h.r.hello().disk.state, 'unknown');
    assert.match(h.r.hello().disk.warning, /NOT measured/);
    assert.ok(logs.some((m) => /^WARNING disk free space NOT measured/.test(m)));
    await h.settle();
  } finally { h.r.stopHygiene(); for (const s of h.r.sessions.values()) s.close(); }
});

test('disk guard: critical warns every live manager once with a [team] note', async () => {
  let free = 50 * GiB;
  const h = diskSetup(async () => ({ free, total: 200 * GiB }));
  await h.r.startHygiene();
  try {
    await h.startManager();
    free = 2 * GiB;
    await h.r.diskTick();
    await h.r.diskTick();
    const notes = h.events(MGR, 'user').filter((e) => /^\[team\] Disk CRITICAL on TEST: 2\.0 GB free/.test(e.text));
    assert.equal(notes.length, 1, 'once');
    free = 30 * GiB; await h.r.diskTick();
    free = 2 * GiB; await h.r.diskTick();
    assert.equal(h.events(MGR, 'user').filter((e) => /Disk CRITICAL/.test(e.text)).length, 2, 'again after recovering');
  } finally { h.r.stopHygiene(); for (const s of h.r.sessions.values()) s.close(); }
});

test('a finished worker: build outputs cleaned and said in its report; released after its branch is pushed; message_worker puts it back', async () => {
  const h = setup();
  writeFileSync(join(h.repo, '.gitignore'), 'target/\n');
  git(h.repo, 'add', '.gitignore'); git(h.repo, 'commit', '-q', '-m', 'ignore');
  const origin = join(h.base, 'origin.git');
  git(h.base, 'init', '-q', '--bare', origin);
  git(h.repo, 'remote', 'add', 'origin', origin);
  await h.startManager();
  holdWorkers();
  const w = await h.call(MGR, 'start_worker', { task: 'held write a.txt AAA', scope: { paths: ['a.txt'] } });
  assert.equal(w.error, null, w.error);
  mkdirSync(join(w.data.worktree, 'target', 'debug'), { recursive: true });
  writeFileSync(join(w.data.worktree, 'target', 'debug', 'big'), 'B'.repeat(100_000));
  releaseHeld();
  await h.settle([w.data.sid]);
  await until(() => h.events(MGR, 'user').some((e) => /reported done/.test(e.text)), 4000, 'the report');
  const said = h.events(MGR, 'user').find((e) => /reported done/.test(e.text)).text;
  assert.match(said, /\[worktree kept because unpushed: .*; build outputs cleaned: 0 MB\]/);
  assert.equal(existsSync(join(w.data.worktree, 'target')), false);
  assert.ok(existsSync(join(w.data.worktree, 'a.txt')));
  // Pushed (as a manager pushing branch:main would make it): the janitor releases it, even though it is recent, when aggressive.
  git(h.repo, 'push', '-q', 'origin', `${w.data.branch}:main`);
  // Finishing closed its session (the reaper ends a finished worker's process and what it started).
  await until(() => !h.r.live(w.data.sid) || h.r.live(w.data.sid).closed, 4000, 'its session closed');
  const sum = await h.r.runJanitor('test', true);
  assert.equal(sum.removed, 1, JSON.stringify(sum.items));
  assert.equal(existsSync(w.data.worktree), false);
  const n = h.r.team.get(w.data.sid);
  assert.equal(n.worktreeGone, true);
  assert.ok(n.released);
  // Its manager asks for more: the worktree comes back on its branch and the worker carries on.
  await until(() => h.r.live(MGR)?.status === 'idle');
  const m = await h.call(MGR, 'message_worker', { id: w.data.id, text: 'one more thing' });
  assert.equal(m.error, null, m.error);
  assert.equal(git(w.data.worktree, 'symbolic-ref', '--short', 'HEAD'), w.data.branch);
  await h.settle([w.data.sid]);
  assert.equal(n.state, 'done');
  for (const s of h.r.sessions.values()) s.close();
});

test('worker processes: a worker (only) gets the low-priority spawner and the heavy guard; slots show in the hello; stopping it reaps before the worktree goes', async () => {
  const heavyDir = mkdtempSync(join(tmpdir(), 'casa-heavy-team-'));
  const reaps = [];
  let h;
  h = setup({
    extraConfig: { heavyDir, heavySlots: 1, heavyWaitSeconds: 1, workerPriority: 'low' },
    runnerOpts: { reap: async (o) => { reaps.push({ ...o, wtExists: !!(o.dir && existsSync(o.dir)) }); return { killed: [], errors: [] }; } },
  });
  await h.startManager();
  holdWorkers();
  const w = await h.call(MGR, 'start_worker', { task: 'held write a.txt AAA', scope: { paths: ['a.txt'] } });
  assert.equal(w.error, null, w.error);
  const wo = h.optsOf(w.data.sid);
  const mo = h.optsOf(MGR);
  assert.equal(typeof wo.spawnClaudeCodeProcess, 'function', 'the worker is spawned by the runner');
  assert.equal(mo.spawnClaudeCodeProcess, undefined, 'a manager keeps the SDK spawn (normal priority)');
  assert.equal(wo.hooks.PreToolUse.length, 2);
  assert.equal(wo.hooks.PreToolUse[1].timeout, 61);
  assert.ok(wo.hooks.PostToolUse && wo.hooks.PostToolUseFailure);
  assert.equal(mo.hooks.PostToolUse, undefined);
  assert.equal(h.r.workerPriority, 'low');
  // The worker's heavy run takes the one slot; the hello says so.
  const pre = wo.hooks.PreToolUse[1].hooks[0];
  assert.deepEqual(await pre({ tool_name: 'Bash', tool_input: { command: 'npm test' } }, 'tu-1', {}), { continue: true });
  const load = h.r.hello().load;
  assert.deepEqual({ slots: load.heavy.slots, used: load.heavy.used, owner: load.heavy.runs[0].owner, what: load.heavy.runs[0].what }, { slots: 1, used: 1, owner: `proj ${w.data.sid.slice(0, 8)}`, what: 'npm test' });
  assert.equal(load.priority, 'low');
  assert.ok('cpu' in load && 'cores' in load && 'hot' in load);
  // Stop it: its session ends (slot released) and it is reaped while its worktree still exists.
  const s = await h.call(MGR, 'stop_worker', { id: w.data.id });
  assert.equal(s.error, null, s.error);
  await until(() => h.r.hello().load.heavy.used === 0, 4000, 'the slot released at the session end');
  const r = reaps.find((x) => x.dir === w.data.worktree);
  assert.ok(r, JSON.stringify(reaps));
  assert.equal(r.wtExists, true, 'reaped before the worktree was removed');
  assert.equal(r.self, true);
  assert.ok(r.protect([{ pid: process.pid, ppid: process.ppid }]).includes(process.pid), 'never the runner');
  releaseHeld();
  for (const x of h.r.sessions.values()) x.close();
});

// ------------------------------------------- release vs launch (2026-12-09) ---
// Work PC, runner d6be06a: worker 8a24158c's turn-end hygiene removed its
// worktree while message_worker's resume launched into it; the spawn's missing
// cwd came back as "native binary ... exists but failed to launch", and the
// fresh-session fallback failed the same way. The fake SDK's checkCwd fails a
// launch exactly so.

/** A started worker that reported done; `push` its branch to a bare origin. */
async function doneWorker(h, { origin = true } = {}) {
  if (origin) {
    const o = join(h.base, 'origin.git');
    git(h.base, 'init', '-q', '--bare', o);
    git(h.repo, 'remote', 'add', 'origin', o);
  }
  await h.startManager();
  holdWorkers();
  const w = await h.call(MGR, 'start_worker', { task: 'held write a.txt AAA', scope: { paths: ['a.txt'] } });
  assert.equal(w.error, null, w.error);
  return w.data;
}

/** Holds Worktrees.cleanup AFTER it removed the worktree, until `gate` resolves. */
function holdAfterRemoval(h) {
  const st = { gate: null, removed: 0 };
  const wt = h.r.team.o.wt;
  const real = wt.cleanup.bind(wt);
  wt.cleanup = async (a) => { const r = await real(a); st.removed += 1; if (st.gate) await st.gate.promise; return r; };
  return st;
}

test('a locked worktree is left alone when its worker finishes, is stopped, and by the janitor: nothing killed by folder, cleaned or removed', async () => {
  const reaps = [];
  const h = setup({ runnerOpts: { reap: async (o) => { reaps.push(o); return { killed: [], errors: [] }; } } });
  const w = await doneWorker(h);
  // Someone else runs in the worker's worktree and says so; the build output is theirs too.
  git(h.repo, 'worktree', 'lock', '--reason', 'gate run of 3506ce37', w.worktree);
  mkdirSync(join(w.worktree, '__pycache__'));
  writeFileSync(join(w.worktree, '__pycache__', 'x.pyc'), 'x');
  const untouched = (when) => {
    assert.ok(existsSync(join(w.worktree, '__pycache__', 'x.pyc')), `${when}: not cleaned`);
    assert.deepEqual(reaps.filter((r) => r.dir), [], `${when}: nothing is looked for by folder`);
  };
  releaseHeld();
  await h.settle([w.sid]);
  await until(() => h.events(MGR, 'user').some((e) => /reported done/.test(e.text)), 4000, 'the report');
  git(h.repo, 'push', '-q', 'origin', w.branch);   // pushed and done: it would be released
  const r = await h.r.team.hygiene(h.r.team.get(w.sid));
  assert.equal(r.action, 'skipped');
  assert.match(r.text, /locked \(gate run of 3506ce37\)/);
  untouched('finish');
  const s = await h.call(MGR, 'stop_worker', { id: w.id });
  assert.equal(s.error, null, s.error);
  untouched('stop');
  const j = await h.r.runJanitor('test', true);
  assert.equal(j.removed, 0, JSON.stringify(j.items));
  assert.deepEqual(j.locked.map((l) => l.why), ['gate run of 3506ce37']);
  untouched('janitor');
  for (const x of h.r.sessions.values()) x.close();
});

test('RACE: message_worker during the worker\'s own turn-end release waits for it, puts the worktree back and resumes (no "failed to launch")', async () => {
  const h = setup({ sdkOpts: { checkCwd: true } });
  const w = await doneWorker(h);
  const hold = holdAfterRemoval(h);
  hold.gate = Promise.withResolvers();
  // Pushed before it finishes: its turn-end hygiene will release (remove) the worktree.
  let pushed = false;
  const realReap = h.r.reap.bind(h.r);
  h.r.reap = async (o) => { if (!pushed) { git(h.repo, 'push', '-q', 'origin', w.branch); pushed = true; } return realReap(o); };
  releaseHeld();
  await until(() => hold.removed === 1, 6000, 'the release to remove the worktree');
  assert.equal(existsSync(w.worktree), false, 'removed; the release has not returned yet');
  // The manager messages it NOW, mid-release: exactly the incident's window.
  const pending = h.call(MGR, 'message_worker', { id: w.id, text: 'one more thing' });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(h.sdk.calls.queries.filter((q) => q.options.resume === w.sid).length, 0, 'no launch while the release holds the worktree');
  hold.gate.resolve();
  const m = await pending;
  assert.equal(m.error, null, m.error);
  assert.match(m.data.worktree, /put back on its branch/);
  assert.equal(git(w.worktree, 'symbolic-ref', '--short', 'HEAD'), w.branch);
  await h.settle([w.sid]);
  const n = h.r.team.get(w.sid);
  assert.equal(h.events(w.sid, 'fault').length, 0, JSON.stringify(h.events(w.sid, 'fault')));
  assert.equal(n.continuedAs, undefined, 'its own session resumed; no fresh-session fallback');
  assert.equal(n.state, 'done');
  assert.match(n.report.summary, /follow-up/);
  for (const s of h.r.sessions.values()) s.close();
});

test('RACE, other order: a release that gets the lock while a launch is pending, or within 10 min of a message (aggressive too), leaves the worktree alone', async () => {
  const h = setup({ sdkOpts: { checkCwd: true } });
  const w = await doneWorker(h);
  releaseHeld();
  await h.settle([w.sid]);
  await until(() => h.events(MGR, 'user').some((e) => /reported done/.test(e.text)), 4000, 'the report');
  git(h.repo, 'push', '-q', 'origin', w.branch);
  const n = h.r.team.get(w.sid);
  // A launch is pending (registered synchronously as its session is created): no release, turn-end or stop alike.
  const key = h.r.team.lockKey(n);
  const drop = h.r.team.locks.intend(key);
  const r1 = await h.r.team.hygiene(n);
  assert.equal(r1.action, 'skipped');
  assert.match(r1.why, /a session is starting in it/);
  const j1 = await h.r.runJanitor('test', true);
  assert.equal(j1.removed, 0, JSON.stringify(j1.items));
  assert.ok(existsSync(w.worktree));
  drop();
  // A message stamps the grace period the janitor keeps, aggressive or not (hygiene.test.mjs: janitor grace).
  const t0 = Date.now();
  await until(() => h.r.live(MGR)?.status === 'idle');
  const m = await h.call(MGR, 'message_worker', { id: w.id, text: 'again' });
  assert.equal(m.error, null, m.error);
  assert.ok(n.touchedAt >= t0, 'message_worker stamps touchedAt');
  assert.ok(h.r.team.locks.touchedAt(key) >= t0);
  await h.settle([w.sid]);
  for (const s of h.r.sessions.values()) s.close();
});

test('a done worker whose worktree was released resumes fine on message_worker; one whose resume fails continues fresh in the restored worktree', async () => {
  let noTranscript = null;
  const h = setup({ sdkOpts: { checkCwd: true, accountOverride: (o) => { if (o.resume && o.resume === noTranscript) throw new Error(`No conversation found with session ID: ${o.resume}`); return null; } } });
  const w = await doneWorker(h);
  releaseHeld();
  await h.settle([w.sid]);
  git(h.repo, 'push', '-q', 'origin', w.branch);
  await until(() => !h.r.live(w.sid) || h.r.live(w.sid).closed, 4000, 'its session closed');
  const j = await h.r.runJanitor('test', true);
  assert.equal(j.removed, 1, JSON.stringify(j.items));
  assert.equal(existsSync(w.worktree), false);
  // Its transcript cannot be opened: the resume fails, and the fresh session runs in the put-back worktree.
  noTranscript = w.sid;
  await until(() => h.r.live(MGR)?.status === 'idle');
  const m = await h.call(MGR, 'message_worker', { id: w.id, text: 'one more thing' });
  assert.equal(m.error, null, m.error);
  const n = h.r.team.get(w.sid);
  await until(() => n.continuedAs, 6000, 'the fresh-session fallback');
  const nu = h.r.team.get(n.continuedAs);
  await until(() => h.events(nu.sid, 'init').length === 1, 4000, 'the fresh session to start');
  assert.equal(h.events(nu.sid, 'fault').length, 0, JSON.stringify(h.events(nu.sid, 'fault')));
  assert.equal(nu.worktree, w.worktree);
  assert.equal(git(w.worktree, 'symbolic-ref', '--short', 'HEAD'), w.branch);
  for (const s of h.r.sessions.values()) s.close();
});

test('continueFresh on a released worktree puts it back first and launches there', async () => {
  const h = setup({ sdkOpts: { checkCwd: true } });
  const w = await doneWorker(h);
  releaseHeld();
  await h.settle([w.sid]);
  git(h.repo, 'push', '-q', 'origin', w.branch);
  await until(() => !h.r.live(w.sid) || h.r.live(w.sid).closed, 4000, 'its session closed');
  assert.equal((await h.r.runJanitor('test', true)).removed, 1);
  const n = h.r.team.get(w.sid);
  n.state = 'working';
  const nu = await h.r.team.continueFresh(n, 'its old session could not be resumed (test)');
  assert.ok(existsSync(w.worktree));
  await until(() => h.events(nu.sid, 'init').length === 1, 4000, 'the fresh session to start');
  assert.equal(h.events(nu.sid, 'fault').length, 0, JSON.stringify(h.events(nu.sid, 'fault')));
  assert.equal(git(w.worktree, 'symbolic-ref', '--short', 'HEAD'), w.branch);
  for (const s of h.r.sessions.values()) s.close();
});

test('branch deleted locally after its worktree was released: restored from origin/<branch> (fetched when not known locally)', async () => {
  const h = setup({ sdkOpts: { checkCwd: true } });
  const w = await doneWorker(h);
  releaseHeld();
  await h.settle([w.sid]);
  git(h.repo, 'push', '-q', 'origin', w.branch);
  const tip = git(h.repo, 'rev-parse', w.branch);
  await until(() => !h.r.live(w.sid) || h.r.live(w.sid).closed, 4000, 'its session closed');
  assert.equal((await h.r.runJanitor('test', true)).removed, 1);
  git(h.repo, 'branch', '-D', w.branch);
  git(h.repo, 'update-ref', '-d', `refs/remotes/origin/${w.branch}`);
  await until(() => h.r.live(MGR)?.status === 'idle');
  const m = await h.call(MGR, 'message_worker', { id: w.id, text: 'one more thing' });
  assert.equal(m.error, null, m.error);
  assert.match(m.data.worktree, new RegExp(`restored from origin/${w.branch.replace(/[/]/g, '\\/')}`));
  assert.equal(git(w.worktree, 'rev-parse', 'HEAD'), tip);
  assert.equal(git(w.worktree, 'symbolic-ref', '--short', 'HEAD'), w.branch);
  await h.settle([w.sid]);
  assert.equal(h.events(w.sid, 'fault').length, 0);
  assert.match(h.events(w.sid, 'user').at(-1).text, /recreated from origin\//);
  for (const s of h.r.sessions.values()) s.close();
});

test('branch merged and deleted everywhere: a fresh worktree from main on a new branch, and its manager is told', async () => {
  const h = setup({ sdkOpts: { checkCwd: true } });
  const w = await doneWorker(h, { origin: false });
  releaseHeld();
  await h.settle([w.sid]);
  git(h.repo, 'merge', '-q', '--no-ff', '-m', 'merge it', w.branch);
  await until(() => !h.r.live(w.sid) || h.r.live(w.sid).closed, 4000, 'its session closed');
  const j = await h.r.runJanitor('test', true);
  assert.equal(j.removed, 1, JSON.stringify(j.items));
  if (git(h.repo, 'branch', '--list', w.branch)) git(h.repo, 'branch', '-D', w.branch);
  const main = git(h.repo, 'rev-parse', 'main');
  // Devon's Resume / a restart resume (no tool call to answer): the manager hears it as a [team] update.
  const n = h.r.team.get(w.sid);
  await until(() => h.r.live(MGR)?.status === 'idle');
  const m = await h.call(MGR, 'message_worker', { id: w.id, text: 'one more thing' });
  assert.equal(m.error, null, m.error);
  assert.match(m.data.worktree, /its work is merged .*continuing in a fresh worktree from main/);
  assert.equal(git(w.worktree, 'rev-parse', 'HEAD'), main);
  assert.equal(n.base, main);
  await h.settle([w.sid]);
  assert.match(h.events(w.sid, 'user').at(-1).text, /\[casa\] Your branch .* no longer exists/);
  assert.equal(h.events(w.sid, 'fault').length, 0);
  // The same through a launch the runner makes itself (e.g. Devon's Resume): told as a [team] update.
  await until(() => !h.r.live(w.sid) || h.r.live(w.sid).closed, 4000, 'its session closed');
  n.touchedAt = 0;
  h.r.team.locks.touched.clear();
  git(h.repo, 'merge', '-q', '--no-ff', '-m', 'again', w.branch);
  if (existsSync(w.worktree)) assert.equal((await h.r.runJanitor('test', true)).removed, 1);
  if (git(h.repo, 'branch', '--list', w.branch)) git(h.repo, 'branch', '-D', w.branch);
  n.state = 'lost';
  h.r.team.resumeLostByDevon(w.sid);
  await until(() => h.events(w.sid, 'init').length >= 3, 4000, 'its session');
  await until(() => (h.r.team.inbox.get(MGR) ?? []).some((i) => /its work is merged/.test(i.text)) || h.events(MGR, 'user').some((e) => /its work is merged/.test(e.text)), 4000, 'the manager told');
  for (const s of h.r.sessions.values()) s.close();
});

/** A finished worker whose branch is pushed and whose worktree is half removed: files left, no .git, no registration, branch kept. */
async function halfRemoved(h) {
  const w = await doneWorker(h);
  releaseHeld();
  await h.settle([w.sid]);
  git(h.repo, 'push', '-q', 'origin', w.branch);
  await until(() => !h.r.live(w.sid) || h.r.live(w.sid).closed, 4000, 'its session closed');
  const tip = git(h.repo, 'rev-parse', w.branch);
  rmSync(join(w.worktree, '.git'));
  rmSync(join(w.worktree, 'a.txt'));
  writeFileSync(join(w.worktree, 'notes.txt'), 'only here\n');
  git(h.repo, 'worktree', 'prune');
  await until(() => h.r.live(MGR)?.status === 'idle');
  return { ...w, tip };
}

test('a finished worker whose worktree was only partly removed is resumed: put back on its branch, what was left moved aside whole', async () => {
  const h = setup({ sdkOpts: { checkCwd: true } });
  const w = await halfRemoved(h);
  const m = await h.call(MGR, 'message_worker', { id: w.id, text: 'one more thing' });
  assert.equal(m.error, null, m.error);
  const aside = `${w.worktree}.leftover-${w.tip.slice(0, 12)}`;
  assert.match(m.data.worktree, /had been only partly removed; put back on its branch/);
  assert.ok(m.data.worktree.includes(aside), m.data.worktree);
  assert.equal(readFileSync(join(aside, 'notes.txt'), 'utf8'), 'only here\n');
  assert.equal(existsSync(join(w.worktree, 'notes.txt')), false);
  assert.equal(git(w.worktree, 'symbolic-ref', '--short', 'HEAD'), w.branch);
  await h.settle([w.sid]);
  assert.equal(h.events(w.sid, 'fault').length, 0, JSON.stringify(h.events(w.sid, 'fault')));
  assert.match(h.r.team.get(w.sid).report.summary, /follow-up/);
  assert.ok(h.events(w.sid, 'user').some((e) => e.text.includes(aside)), 'the worker is told where the old files are');
  for (const s of h.r.sessions.values()) s.close();
});

test('worktree missing and not restorable (what is left cannot be moved): a clear error, no launch', async () => {
  const h = setup({ sdkOpts: { checkCwd: true } });
  const w = await halfRemoved(h);
  const before = h.sdk.calls.queries.length;
  chmodSync(dirname(w.worktree), 0o555);
  let m = await h.call(MGR, 'message_worker', { id: w.id, text: 'one more thing' });
  chmodSync(dirname(w.worktree), 0o755);
  assert.match(m.error, /worktree missing and could not be restored: .* exists but is not a git worktree, and what is in it \(\d+ entr.*\) could not be moved aside: a file in it is probably in use/);
  assert.ok(existsSync(join(w.worktree, 'notes.txt')));
  assert.equal(h.sdk.calls.queries.length, before);
  for (const s of h.r.sessions.values()) s.close();
});

// ------------------------------------------- manager default model (Opus) ---

test('MANAGER MODEL: a manager with no model runs Opus, a sub-manager too, a worker its tier; an explicit model wins', async () => {
  const h = setup();
  await h.startManager();
  assert.equal(h.optsOf(MGR).model, 'opus', 'top manager default');
  const sub = await h.call(MGR, 'start_worker', { task: 'lead part two', role: 'manager', scope: { paths: ['two'] } });
  assert.equal(sub.data.model, 'opus', 'sub-manager default');
  const w = await h.call(MGR, 'start_worker', { task: 'write a.txt A', scope: { paths: ['a.txt'] } });
  assert.equal(w.data.model, 'sonnet', 'worker keeps the standard tier');
  const sub2 = await h.call(MGR, 'start_worker', { task: 'lead three', role: 'manager', scope: { paths: ['three'] }, model: 'haiku' });
  assert.equal(sub2.data.model, 'haiku', 'explicit model honoured');
  const h2 = setup();
  const res = await h2.req('start', { sid: MGR, project: 'proj', mode: 'default', model: 'sonnet', content: [{ type: 'text', text: 'go' }], title: 't', team: { role: 'manager' } });
  assert.equal(res.ok, true, res.error);
  assert.equal(h2.optsOf(MGR).model, 'sonnet', 'Devon chose sonnet');
});

/** The bundled Claude Code's aliases, before and after an SDK bump. */
const aliases = (v) => (m) => ({ opus: `claude-opus-${v}`, sonnet: `claude-sonnet-${v}` })[m] ?? m;
const rotated = async (h, from) => {
  await until(() => h.r.live(from)?.status === 'idle', 4000, 'manager idle');
  const r = await h.call(from, 'rotate_self', { handoff: 'Goal: ship r. Nothing is running. Next: deploy, then report to Devon.' });
  assert.equal(r.error, null);
  const spawn = h.link.durable.find((f) => f.type === 'spawn' && f.rotate_of === from);
  h.team().turnEnded(h.team().get(from), { subtype: 'success' });
  await until(() => h.r.live(spawn.sid)?.status === 'idle', 4000, 'new manager');
  return spawn;
};

test('MANAGER MODEL: a rotation carries the CHOSEN model (alias or deliberate id), never the id it resolved to', async () => {
  for (const [chosen, runs] of [['sonnet', 'claude-sonnet-5-5'], ['claude-opus-5-5', 'claude-opus-5-5'], [undefined, 'claude-opus-5-5']]) {
    const h = setup({ sdkOpts: { resolveModel: aliases('5-5') } });
    const res = await h.req('start', { sid: MGR, project: 'proj', mode: 'default', model: chosen, content: [{ type: 'text', text: 'go' }], title: 't', team: { role: 'manager' } });
    assert.equal(res.ok, true, res.error);
    const spawn = await rotated(h, MGR);
    assert.equal(h.r.live(spawn.sid).model, runs, 'the session shows what it runs on');
    assert.equal(h.optsOf(spawn.sid).model, chosen ?? 'opus');
    assert.equal(spawn.model, chosen ?? 'opus', 'casa is told the choice');
    for (const s of h.r.sessions.values()) s.close();
  }
});

test('MANAGER MODEL: a model picked mid-session is the one its successor gets', async () => {
  const h = setup({ sdkOpts: { resolveModel: aliases('5-6') } });
  await h.startManager();
  await until(() => h.r.live(MGR)?.status === 'idle', 4000, 'manager idle');
  assert.equal((await h.req('model', { sid: MGR, model: 'sonnet' })).ok, true);
  const spawn = await rotated(h, MGR);
  assert.equal(h.optsOf(spawn.sid).model, 'sonnet');
  for (const s of h.r.sessions.values()) s.close();
});

test('MANAGER MODEL: a plain (non-manager) session still gets no model of its own', async () => {
  const h = setup();
  const res = await h.req('start', { sid: MGR, project: 'proj', mode: 'default', content: [{ type: 'text', text: 'go' }], title: 't' });
  assert.equal(res.ok, true, res.error);
  assert.equal(h.optsOf(MGR).model, undefined);
});

// ------------------------------------------- compact manager tools (token waste) ---

test('capText cuts at a sentence or line end and says how much is left; capList counts the rest', () => {
  assert.equal(capText('short.', 100), 'short.');
  const t = 'One sentence here. Two sentence here. Three sentence here.';
  assert.equal(capText(t, 45), 'One sentence here. Two sentence here. … (21 more chars: get_result detail:true)');
  assert.match(capText('line one is long enough\nline two goes past', 30, 'x'), /^line one is long enough … \(\d+ more chars: x\)$/);
  assert.match(capText('a'.repeat(50), 20), /^a{20} … \(30 more chars/);
  assert.deepEqual(capList([1, 2, 3], 3), [1, 2, 3]);
  assert.deepEqual(capList([1, 2, 3, 4, 5], 2), [1, 2, '… 3 more']);
  assert.equal(capList(null, 2), null);
});

test('collapseHints: at most 3 kept as they are, more become one line with a count and 3 examples', () => {
  const h = (i) => `worker w${i} "t${i}" also covers src: any conflict shows at merge`;
  assert.deepEqual(collapseHints([h(1), h(2)]), [h(1), h(2)]);
  const one = collapseHints([1, 2, 3, 4, 5, 6, 7].map(h));
  assert.equal(one.length, 1);
  assert.match(one[0], /^7 live workers overlap these paths/);
  assert.equal((one[0].match(/worker w\d/g) ?? []).length, 3);
});

test('accountLines: one line per account (both windows, resets, faults) and the routing', () => {
  const now = 1_800_000_000_000;
  const lines = accountLines({ mode: 'auto', accounts: [
    { name: 'personal', token_state: 'ok', usage: { windows: { five_hour: { utilization: 0.42, resetsAt: now / 1000 + 2 * 3600 }, seven_day: { utilization: 0.613, resetsAt: now / 1000 + 3 * 86400 } } } },
    { name: 'work', token_state: 'missing', usage: null, fault: { code: 'usage_unreadable', detail: 'HTTP 500' } },
  ] }, now);
  assert.deepEqual(lines, [
    'personal: 5h 42% (resets in 2 h), week 61% (resets in 3 d)',
    'work: 5h ?, week ?, token missing, fault: HTTP 500',
    'new workers: casa picks the account per worker',
  ]);
  assert.equal(accountLines({ mode: 'work', accounts: [] }).at(-1), 'new workers: pinned to work');
  assert.equal(accountLines(null), null);
});

test('get_result is compact by default (capped summary, notes, files, one-line tests; no budget/usage/account); detail:true gives the full report', async () => {
  const h = setup();
  await h.startManager();
  const w = await h.call(MGR, 'start_worker', { task: 'longreport', scope: { paths: ['r'] } });
  assert.equal(w.error, null, w.error);
  await h.settle();
  const c = await h.call(MGR, 'get_result', { id: w.data.id });
  assert.equal(c.error, null, c.error);
  assert.equal(c.data.status, 'done');
  assert.ok(c.data.summary.length < 1600, `summary ${c.data.summary.length}`);
  assert.match(c.data.summary, /\.\s… \(\d+ more chars: get_result detail:true\)$/, 'cut at a sentence end, with the marker');
  assert.match(c.data.notes, /more chars: get_result detail:true/);
  assert.equal(c.data.files_changed.length, 26);
  assert.equal(c.data.files_changed.at(-1), '… 20 more');
  assert.ok(!c.data.tests.includes('\n') && c.data.tests.length < 260);
  for (const k of ['budget', 'usage', 'account', 'account_reason', 'cache', 'report']) assert.equal(k in c.data, false, `${k} is not in the compact form`);
  assert.ok('branch' in c.data && 'commits' in c.data && 'merged' in c.data);
  const d = await h.call(MGR, 'get_result', { id: w.data.id, detail: true });
  assert.equal(d.data.report.summary.length > 2000, true);
  assert.equal(d.data.report.files_changed.length, 45);
  assert.ok('budget' in d.data);
  assert.ok(JSON.stringify(c.data).length < JSON.stringify(d.data).length * 0.6, "compact is much smaller");
  for (const s of h.r.sessions.values()) s.close();
});

test('list_workers is compact by default: active or unread workers as one line each, a hidden count, self/caps lines; all:true and detail:true still work', async () => {
  const h = setup({ limits: { maxWorkers: 8 } });
  await h.startManager();
  const done = await h.call(MGR, 'start_worker', { task: 'write a.txt A', scope: { paths: ['a.txt'] } });
  await h.settle();
  await h.call(MGR, 'get_result', { id: done.data.id }); // read: no unread news left
  const live = await h.call(MGR, 'start_worker', { task: 'hang', title: 'the long one', scope: { paths: ['b'] } });
  assert.equal(live.error, null, live.error);
  const c = await h.call(MGR, 'list_workers');
  assert.equal(c.error, null, c.error);
  assert.equal(typeof c.data.self, 'string');
  assert.match(c.data.self, /^context .*compaction/);
  assert.match(c.data.caps, /^1 of 10 active/);
  assert.equal(c.data.workers.length, 1);
  assert.match(c.data.workers[0], new RegExp(`^${live.data.id.slice(0, 8)} working .*"the long one"`));
  assert.match(c.data.hidden, /^1 finished\/stopped not shown \(all:true\); done, not merged: /);
  assert.ok(JSON.stringify(c.data).length < 3000);
  const all = await h.call(MGR, 'list_workers', { all: true });
  assert.equal(all.data.workers.length, 2);
  assert.equal(all.data.hidden, undefined);
  const full = await h.call(MGR, 'list_workers', { detail: true });
  assert.ok(Array.isArray(full.data.workers) && typeof full.data.workers[0] === 'object', 'detail: the old full objects');
  assert.equal(typeof full.data.self, 'object');
  const snap = await h.call(MGR, 'wait_for_workers', {});
  assert.equal(typeof snap.data.workers[0], 'string', 'wait_for_workers: one line per worker');
  const snapFull = await h.call(MGR, 'wait_for_workers', { detail: true });
  assert.equal(typeof snapFull.data.workers[0], 'object');
  for (const s of h.r.sessions.values()) s.close();
});

test('list_workers stays under 3 KB for a team of 8 active and 30 finished workers', async () => {
  const h = setup({ limits: { maxWorkers: 8 } });
  await h.startManager();
  const team = h.team();
  const me = team.get(MGR);
  for (let i = 0; i < 38; i++) {
    const sid = `bbbbbb${String(i).padStart(2, '0')}-2222-4222-8222-222222222222`;
    team.nodes.set(sid, { ...me, sid, parent: MGR, role: 'worker', depth: 1, title: `Task number ${i} with a fairly long descriptive title`, state: i < 8 ? 'working' : 'done',
      model: 'sonnet', ctx: 60_000 + i * 1000, lastText: `I am working through step ${i} of the plan and found ${'something interesting '.repeat(10)}`, lastTextAt: Date.now() - 60_000,
      report: i < 8 ? null : { status: 'done', summary: 'x'.repeat(5000), files_changed: [], tests: 'ok', notes: null, at: Date.now() }, branch: `casa/b${i}`, merged: i % 2 === 0, usage: { units: 0 } });
  }
  const c = await h.call(MGR, 'list_workers');
  const full = await h.call(MGR, 'list_workers', { detail: true });
  const size = JSON.stringify(c.data, null, 1).length;
  assert.equal(c.data.workers.length, 8);
  assert.ok(size < 3000, `compact list_workers is ${size} chars`);
  assert.ok(JSON.stringify(full.data, null, 1).length > 4 * size);
  for (const s of h.r.sessions.values()) s.close();
});

const nodeOf = (h, id) => [...h.team().nodes.values()].find((x) => x.sid.startsWith(id));

test('start_worker: a refused call is kept; {"again":true} retries it once the cause is fixed, with given fields replacing its own', async () => {
  const h = setup({ limits: { maxWorkers: 1, selfMax: 1 } });
  await h.startManager();
  const first = await h.call(MGR, 'start_worker', { task: 'hang', scope: { paths: ['one'] } });
  assert.equal(first.error, null);
  const refused = await h.call(MGR, 'start_worker', { task: 'write two.txt T', title: 'second', scope: { paths: ['two.txt'] } });
  assert.match(refused.error, /\(cap 1\)/);
  assert.match(refused.error, new RegExp(`${first.data.id.slice(0, 8)}`), 'the cap message names the active workers');
  assert.match(refused.error, /casa kept this call: .*start_worker \{"again":true\}/);
  assert.equal((await h.call(MGR, 'stop_worker', { id: first.data.id })).error, null);
  const again = await h.call(MGR, 'start_worker', { again: true, title: 'second, retried' });
  assert.equal(again.error, null, again.error);
  assert.equal(nodeOf(h, again.data.id).title, 'second, retried');
  assert.equal(nodeOf(h, again.data.id).task ?? 'write two.txt T', 'write two.txt T');
  assert.match((await h.call(MGR, 'start_worker', { again: true })).error, /nothing kept to start again/);
  for (const s of h.r.sessions.values()) s.close();
});

test('start_worker scope: missing or empty paths mean the whole tree, absolute paths inside the project and globs are taken with a warning', async () => {
  const h = setup({ limits: { maxWorkers: 8 } });
  await h.startManager();
  const none = await h.call(MGR, 'start_worker', { task: 'hang' });
  assert.equal(none.error, null, none.error);
  assert.deepEqual(nodeOf(h, none.data.id).scope, ['']);
  assert.ok(none.data.warnings.some((w) => /no scope\.paths given: using \(whole tree\)/.test(w)));
  const abs = await h.call(MGR, 'start_worker', { task: 'hang', scope: { paths: [join(h.repo, 'src/x'), 'docs/**', 'lib/*.mjs'] } });
  assert.equal(abs.error, null, abs.error);
  assert.deepEqual(nodeOf(h, abs.data.id).scope, ['src/x', 'docs', 'lib']);
  assert.ok(abs.data.warnings.some((w) => /taken as src\/x/.test(w)));
  assert.ok(abs.data.warnings.some((w) => /lib\/\*\.mjs is a glob: using its directory lib/.test(w)));
  const out = await h.call(MGR, 'start_worker', { task: 'hang', scope: { paths: ['/etc/passwd'] } });
  assert.match(out.error, /is not inside the project .*give paths relative to it/);
  for (const s of h.r.sessions.values()) s.close();
});

test('normScope: the strict form (no notes) still refuses what start_worker now accepts', () => {
  assert.throws(() => normScope([]), /at least one path/);
  assert.throws(() => normScope(['/abs/x'], { root: '/abs' }), /not inside the project/);
  assert.throws(() => normScope(['src/*.js']), /not glob patterns/);
  const notes = [];
  assert.deepEqual(normScope([], { notes, dflt: ['sub'] }), ['sub']);
  assert.deepEqual(normScope('src', { notes }), ['src']);
  assert.deepEqual(normScope(['C:\\work\\proj\\src'], { notes, root: 'C:/work/proj' }), ['src']);
  assert.throws(() => normScope(['../x'], { notes }), /climbs out of the project/);
});

// ------------------------------------------------- tiered worker cap ---

test('tiered cap: a manager may run 10 unasked, sub-workers counted, the 11th is refused with how to ask Devon', async () => {
  const h = setup();
  await h.startManager();
  const prompt = h.optsOf(MGR).systemPrompt.append;
  assert.match(prompt, /at most 10 active at once in this team\. Use up to that on your own judgement .*no need to ask\./);
  assert.match(prompt, /More than 10 is for heavy use only and needs Devon's approval: call request_more_workers \{want: 15 or 20, why\}/);
  assert.match(prompt, /how long it lasts \(4 or 24 hours\) for this project, then it reverts by itself/);
  const sub = await h.call(MGR, 'start_worker', { task: 'lead part two', role: 'manager', scope: { paths: ['two'] } });
  assert.equal(sub.error, null, sub.error);
  assert.equal((await h.call(sub.data.sid, 'start_worker', { task: 'hang', scope: { paths: ['two/a'] } })).error, null);
  for (let i = 3; i <= 10; i++) {
    const w = await h.call(MGR, 'start_worker', { task: 'hang', scope: { paths: [`w${i}`] } });
    assert.equal(w.error, null, w.error);
    assert.ok(!w.data.warnings.some((x) => /above the normal/.test(x)), `worker ${i}: 10 is the normal size`);
  }
  const over = await h.call(MGR, 'start_worker', { task: 'hang', scope: { paths: ['w11'] } });
  assert.match(over.error, /concurrency cap: 10 workers are already active in this team \(cap 10\)/);
  assert.match(over.error, /ask Devon for 15 or 20 with request_more_workers/);
  const caps = (await h.call(MGR, 'list_workers', { detail: true })).data.caps;
  assert.deepEqual(caps, { max_active: 10, soft: 10, self_max: 10, active: 10, max_depth: 2 });
  for (const s of h.r.sessions.values()) s.close();
});

test('tiered cap: only the top manager has request_more_workers; a sub-manager is told to ask its manager', async () => {
  const h = setup({ limits: { maxWorkers: 1, selfMax: 2 } });
  await h.startManager();
  assert.ok(h.optsOf(MGR).allowedTools.includes('mcp__casa__request_more_workers'));
  const sub = await h.call(MGR, 'start_worker', { task: 'lead part two', role: 'manager', scope: { paths: ['two'] } });
  assert.equal(sub.error, null, sub.error);
  const so = h.optsOf(sub.data.sid);
  assert.ok(!so.allowedTools.includes('mcp__casa__request_more_workers'), 'a sub-manager cannot ask (or approve) for itself');
  assert.match(so.systemPrompt.append, /More than 2 needs Devon's approval, which only the top manager can ask for: ask your manager/);
  assert.equal((await h.call(sub.data.sid, 'start_worker', { task: 'hang', scope: { paths: ['two/a'] } })).error, null);
  const refused = await h.call(sub.data.sid, 'start_worker', { task: 'hang', scope: { paths: ['two/b'] } });
  assert.match(refused.error, /\(cap 2\).*Only the top manager can ask Devon for more \(request_more_workers\)/);
  // The method itself refuses a non-top caller too.
  await assert.rejects(h.team().requestMoreWorkers(h.team().get(sub.data.sid), 15, 'x'), /only the top manager/);
  // A worker's own tools never include it.
  const wk = h.team().subtree(MGR).find((n) => n.role === 'worker');
  assert.ok(!h.optsOf(wk.sid).allowedTools?.includes('mcp__casa__request_more_workers'));
  for (const s of h.r.sessions.values()) s.close();
});

test('request_more_workers: Devon\'s approval sets the ceiling for the time he picks (4 or 24 h) in the live limits file and tells casa; it lapses by itself; Deny changes nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'casa-limits-'));
  const file = join(dir, 'project-limits.json');
  const h = setup({ limits: { maxWorkers: 1, selfMax: 10 }, extraConfig: { projectLimitsFile: file }, features: ['scan1', 'team1', 'limits1'] });
  await h.startManager();
  // Asking with nothing to approve, or a bad number, never reaches Devon.
  for (const want of [10, 12, 16, 30]) assert.match((await h.call(MGR, 'request_more_workers', { want, why: 'x' })).error, /want must be 15 or 20/);
  assert.match((await h.call(MGR, 'request_more_workers', { want: 15, why: ' ' })).error, /why is required/);
  assert.equal(h.events(MGR, 'ask').length, 0);

  // Deny: told so, nothing stored.
  let p = h.call(MGR, 'request_more_workers', { want: 15, why: 'ten independent ports' });
  await until(() => h.events(MGR, 'ask').length === 1, 4000, 'the Needs-you card');
  let ask = h.events(MGR, 'ask')[0];
  assert.equal(ask.tool, 'AskUserQuestion');
  const q = ask.input.questions[0];
  assert.match(q.question, /^proj: let this manager run up to 15 workers at once for a while\? \(normally 1, 10 without asking\) Why: ten independent ports$/);
  assert.deepEqual(q.options.map((o) => o.label), ['Approve 15 for 4 h', 'Approve 15 for 24 h', 'Approve 20 for 4 h', 'Approve 20 for 24 h', 'Deny']);
  await h.req('answer', { sid: MGR, rid: ask.rid, answer: { behavior: 'allow', answers: { [q.question]: 'Deny' } } });
  let res = await p;
  assert.equal(res.error, null, res.error);
  assert.equal(res.data.approved, false);
  assert.match(res.data.note, /Devon did not approve more workers\. Stay within 10/);
  assert.equal(existsSync(file), false, 'a denial writes nothing');

  // Approve 20 for 24 h (Devon may give more than asked).
  const t0 = Date.now();
  p = h.call(MGR, 'request_more_workers', { want: 15, why: 'ten independent ports' });
  await until(() => h.events(MGR, 'ask').length === 2, 4000, 'the second card');
  ask = h.events(MGR, 'ask')[1];
  await h.req('answer', { sid: MGR, rid: ask.rid, answer: { behavior: 'allow', answers: { [ask.input.questions[0].question]: 'Approve 20 for 24 h' } } });
  res = await p;
  assert.equal(res.data.approved, true);
  assert.equal(res.data.cap, 20);
  assert.match(res.data.note, /Devon approved up to 20 active workers for proj until \d{4}-\d\d-\d\d \d\d:\d\d UTC; it reverts to 10 by itself/);
  const stored = JSON.parse(readFileSync(file, 'utf8')).proj.approved;
  assert.equal(stored.ceiling, 20);
  assert.ok(stored.until >= t0 + 24 * 3_600_000 && stored.until <= Date.now() + 24 * 3_600_000);
  assert.equal(stored.why, 'ten independent ports');
  assert.throws(() => h.r.setApproval('proj', 20, 'x', 48), /hours must be one of 4, 24/);
  assert.throws(() => h.r.setApproval('proj', 30, 'x', 4), /ceiling must be one of 15, 20/);
  const frame = [...h.link.sent].reverse().find((f) => f.type === 'project_limits');
  assert.equal(frame.project_limits[0].approved.ceiling, 20);
  assert.equal(h.r.hello().project_limits[0].approved.until, stored.until);
  const caps = (await h.call(MGR, 'list_workers', { detail: true })).data.caps;
  assert.equal(caps.max_active, 20);
  assert.equal(caps.approved.ceiling, 20);
  assert.match((await h.call(MGR, 'list_workers')).data.caps, /0 of 20 active \(normal 1, yours to use 10, Devon approved 20 until \d{4}-\d\d-\d\d \d\d:\d\d UTC\)/);

  // Kept across a restart.
  const h2 = setup({ limits: { maxWorkers: 1, selfMax: 10 }, extraConfig: { projectLimitsFile: file } });
  assert.equal(h2.r.projectLimitsList()[0].approved.ceiling, 20);
  assert.deepEqual(h2.r.projectLimitsList()[0].live, {}, 'the approval is not a number limit');

  // It lapses by itself: back to 10, and the refusal says when it ended.
  h.r.liveLimits.proj.approved.until = Date.now() - 1000;
  assert.equal(h.r.projectLimitsList()[0].approved, null);
  h.team().activeInTree = () => Array.from({ length: 10 }, (_, i) => ({ sid: `x${i}0000000`, title: 'busy', state: 'working' }));
  const after = await h.call(MGR, 'start_worker', { task: 'hang', scope: { paths: ['z'] } });
  assert.match(after.error, /\(cap 10\).*Devon's approval for 20 ended at \d{4}-\d\d-\d\d \d\d:\d\d UTC/);

  // The shorter choice is 4 h.
  p = h.call(MGR, 'request_more_workers', { want: 15, why: 'again' });
  await until(() => h.events(MGR, 'ask').length === 3, 4000, 'the third card');
  ask = h.events(MGR, 'ask')[2];
  const t1 = Date.now();
  await h.req('answer', { sid: MGR, rid: ask.rid, answer: { behavior: 'allow', answers: { [ask.input.questions[0].question]: 'Approve 15 for 4 h' } } });
  assert.equal((await p).data.cap, 15);
  const short = JSON.parse(readFileSync(file, 'utf8')).proj.approved;
  assert.ok(short.ceiling === 15 && short.until >= t1 + 4 * 3_600_000 && short.until <= Date.now() + 4 * 3_600_000);
  for (const s of h.r.sessions.values()) s.close();
});

test('request_more_workers: an approved ceiling lets start_worker past 10 up to it, never further', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'casa-limits-'));
  const file = join(dir, 'project-limits.json');
  writeFileSync(file, JSON.stringify({ proj: { approved: { ceiling: 15, until: Date.now() + 3_600_000 } } }));
  const h = setup({ extraConfig: { projectLimitsFile: file } });
  await h.startManager();
  assert.match(h.optsOf(MGR).systemPrompt.append, /Devon has approved up to 15 until \d{4}-\d\d-\d\d \d\d:\d\d UTC\./);
  for (let i = 1; i <= 15; i++) assert.equal((await h.call(MGR, 'start_worker', { task: 'hang', scope: { paths: [`w${i}`] } })).error, null, `worker ${i}`);
  assert.match((await h.call(MGR, 'start_worker', { task: 'hang', scope: { paths: ['w16'] } })).error, /\(cap 15\)/);
  for (const s of h.r.sessions.values()) s.close();
});

test('live limits: an approval is never SET by a limits change (only by Devon\'s answer); dropping it is fine; selfMax is a live limit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'casa-limits-'));
  const file = join(dir, 'project-limits.json');
  writeFileSync(file, JSON.stringify({ proj: { maxWorkers: 6, approved: { ceiling: 12, until: Date.now() + 3_600_000 } } }));
  const h = setup({ extraConfig: { projectLimitsFile: file } });
  const r = await h.req('project_limits', { name: 'proj', limits: { approved: { ceiling: 12, until: Date.now() + 9e9 } } });
  assert.match(r.error, /approved is set only by Devon approving a manager's request_more_workers/);
  const s = await h.req('project_limits', { name: 'proj', limits: { selfMax: 4 } });
  assert.equal(s.ok, true, s.error);
  assert.deepEqual(s.data.limits.live, { maxWorkers: 6, selfMax: 4 });
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).proj.approved.ceiling, 12, 'a limits change keeps the approval');
  const d = await h.req('project_limits', { name: 'proj', limits: { approved: null } });
  assert.equal(d.data.limits.approved, null);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).proj.approved, undefined);
  // One stored before 2026-12-22 (10 or 12, lapsed or not) still loads: the project's other limits must not be lost.
  writeFileSync(file, JSON.stringify({ proj: { selfMax: 4, approved: { ceiling: 12, until: 1 } } }));
  assert.equal(loadLimits(file).proj.selfMax, 4);
  // A stored approval with a ceiling Devon was never offered is a broken file.
  writeFileSync(file, JSON.stringify({ proj: { approved: { ceiling: 30, until: 1 } } }));
  assert.throws(() => loadLimits(file), /project proj: approved\.ceiling must be one of 10, 12, 15, 20; fix or delete it/);
});

test('mergeLimits: an explicit selfMax holds against a larger default maxWorkers; an explicit maxWorkers still wins', async () => {
  const base = { maxWorkers: 10, selfMax: 10, maxDepth: 2 };
  assert.equal(workerCaps(mergeLimits(base, { selfMax: 8 }), 0).cap, 8);
  assert.equal(workerCaps(mergeLimits(base, { selfMax: 8, maxWorkers: 12 }), 0).cap, 12);
  assert.equal(workerCaps(mergeLimits(base, { maxWorkers: 6 }), 0).cap, 10, 'maxWorkers alone is only the soft cap');
  assert.deepEqual(mergeLimits(base, { selfMax: 14 }), { ...base, selfMax: 14 });
  assert.deepEqual(mergeLimits(base, null), base);
  // Through start_worker and the list casa shows.
  const h = setup({ projectLimits: { selfMax: 2 } });
  await h.startManager();
  assert.deepEqual([h.r.projectLimitsList()[0].effective.maxWorkers, h.r.projectLimitsList()[0].effective.selfMax], [2, 2]);
  for (const x of ['a', 'b']) assert.equal((await h.call(MGR, 'start_worker', { task: 'hang', scope: { paths: [x] } })).error, null);
  assert.match((await h.call(MGR, 'start_worker', { task: 'hang', scope: { paths: ['c'] } })).error, /\(cap 2\)/);
  for (const s of h.r.sessions.values()) s.close();
});

test('workerCaps: soft, free (larger of selfMax and an older maxWorkers), approval only while unexpired', () => {
  assert.deepEqual(workerCaps({ maxWorkers: 6, selfMax: 8 }, 0), { soft: 6, free: 8, cap: 8, approval: null, expired: null });
  assert.equal(workerCaps({ maxWorkers: 10, selfMax: 8 }, 0).cap, 10, 'an older live maxWorkers of 10 still allows 10');
  assert.equal(workerCaps({ maxWorkers: 3, selfMax: 3 }, 0).cap, 3, 'selfMax lowers the hard cap');
  const a = { ceiling: 12, until: 100 };
  assert.equal(workerCaps({ maxWorkers: 6, selfMax: 8, approved: a }, 99).cap, 12);
  assert.equal(workerCaps({ maxWorkers: 6, selfMax: 8, approved: a }, 100).cap, 8);
  assert.equal(workerCaps({ maxWorkers: 6, selfMax: 8, approved: a }, 100).expired, a);
});
