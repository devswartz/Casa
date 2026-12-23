/*
 * start_worker {machine} (team.mjs "workers elsewhere"): a manager on one
 * runner starts a worker on another. Two real Runners (the manager's "ct105"
 * and the worker's "homepc"), the scripted SDK (spends nothing), real git,
 * and a fake casa that relays the frames the way src/claude.ts does
 * (remote_worker -> op start_remote_worker, remote_worker_op -> op
 * remote_worker_op, remote_team -> the manager's runner).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Runner } from '../src/runner.mjs';
import { parseConfig } from '../src/config.mjs';
import { remoteBrief } from '../src/team.mjs';
import { GIT_ENV, makeRepo } from './git-repo.mjs';
import { TOKEN, fakeSdk, fakeZ } from './fake-sdk.mjs';

const until = async (p, ms = 4000, what = 'condition') => { const t = Date.now(); while (!p()) { if (Date.now() - t > ms) throw new Error(`timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 5)); } };
const MGR = 'bbbbbbbb-2222-4222-8222-222222222222';
const textOf = (msg) => (typeof msg.message.content === 'string' ? msg.message.content : msg.message.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n'));
const toolIn = (options, name) => options.mcpServers.casa.tools.find((t) => t.name === name)?.handler;
const isWorker = (options) => /You are a WORKER/.test(options.systemPrompt?.append ?? '');

let gate;
async function* script(msg, options) {
  const full = textOf(msg);
  if (!isWorker(options)) {
    yield { type: 'assistant', parent_tool_use_id: null, message: { id: `m-${Math.random()}`, content: [{ type: 'text', text: 'ok' }] } };
    yield { type: 'result', subtype: 'success', num_turns: 1 };
    return;
  }
  options.seen = [...(options.seen ?? []), full];
  if (/^\[team\] From your manager/.test(full)) {
    await toolIn(options, 'report')({ status: 'done', summary: `follow-up: ${full.slice(30, 70)}` });
    yield { type: 'result', subtype: 'success', num_turns: 1 };
    return;
  }
  const task = full.split('\n\n---\n\n').at(-1);
  const w = /^write (\S+) (.+)$/s.exec(task);
  if (w) {
    writeFileSync(join(options.cwd, w[1]), `${w[2]}\n`);
    execFileSync('git', ['add', w[1]], { cwd: options.cwd, env: GIT_ENV });
    execFileSync('git', ['commit', '-q', '-m', `edit ${w[1]}`], { cwd: options.cwd, env: GIT_ENV });
    await toolIn(options, 'report')({ status: 'done', summary: `wrote ${w[1]}`, files_changed: [w[1]], tests: 'none' });
  } else if (task === 'askm') {
    const res = await toolIn(options, 'ask_manager')({ question: 'May I render at 4K?' }, {});
    await toolIn(options, 'report')({ status: 'done', summary: `told: ${res.content[0].text}` });
  } else if (task === 'wait') {
    await gate.promise;
  }
  yield { type: 'result', subtype: 'success', num_turns: 1 };
}

function fakeLink() {
  const l = new EventEmitter();
  l.durable = []; l.sent = [];
  l.sendDurable = (f) => { l.durable.push(f); l.emit('durable', f); };
  l.send = (f) => l.sent.push(f);
  return l;
}

function runner(id, machine, features) {
  const { base, repo } = makeRepo();
  const config = parseConfig(JSON.stringify({
    runner: id, account: 'personal', machine, casa: 'wss://example.invalid/api/v1/claude/runner',
    secretFile: '/dev/null', tokenFile: '/dev/null', configDir: join(base, 'cfg'),
    projects: [{ name: 'proj', path: repo }], worktreeRoot: join(base, 'worktrees'), idleMinutes: 20,
  }));
  const sdk = fakeSdk({ script });
  const link = fakeLink();
  const r = new Runner({ config, sdk, z: fakeZ, link, readToken: () => TOKEN, log: () => {}, wakeDebounceMs: 5, gateSettleMs: 50, parentEnv: { PATH: process.env.PATH, HOME: tmpdir() } });
  link.emit('ready', { type: 'welcome', features });
  const req = async (op, args) => {
    const rid = Math.random().toString(36).slice(2);
    link.emit('frame', { type: 'req', rid, op, args });
    await until(() => link.sent.find((f) => f.rid === rid), 4000, `reply to ${op}`);
    return link.sent.find((f) => f.rid === rid);
  };
  const optsOf = (sid) => [...sdk.calls.queries].reverse().find((q) => (q.options.sessionId ?? q.options.resume) === sid)?.options;
  const call = async (sid, name, args = {}) => {
    const res = await toolIn(optsOf(sid), name)(args);
    const t = res.content[0].text;
    let data; try { data = JSON.parse(t); } catch { data = t; }
    return { error: res.isError ? t : null, data };
  };
  return { r, link, req, call, optsOf, repo, sdk };
}

/** ct105 (manager) and homepc (workers), joined by a fake casa. `refuse`: casa's error for a start. */
function pair({ features = ['scan1', 'team1', 'rworker1'], refuse = null, homepcDown = false } = {}) {
  const a = runner('ct105', 'CT105', features);
  const b = runner('homepc', 'Home PC', features);
  const casa = { starts: [], ops: [], forwarded: [] };
  const answer = (f, p) => p.then((rep) => a.link.emit('frame', { type: 'remote_worker_result', id: f.id, ok: rep.ok, ...(rep.ok ? { data: rep.data } : { error: rep.error }) }));
  a.link.on('durable', (f) => {
    if (f.type === 'remote_worker') {
      casa.starts.push(f);
      if (refuse) return answer(f, Promise.resolve({ ok: false, error: refuse }));
      if (homepcDown) return; // casa is still waking it: no answer yet
      const m = a.r.team.get(f.sid);
      answer(f, b.req('start_remote_worker', { project: 'proj', manager: { runner: 'ct105', machine: 'CT105', sid: f.sid, root: m.root, depth: m.depth, branch: m.branch, scope: m.scope }, args: f.args }));
    }
    if (f.type === 'remote_worker_op') {
      casa.ops.push(f);
      answer(f, b.req('remote_worker_op', { manager: f.sid, worker: f.worker, op: f.op, args: f.args }));
    }
  });
  b.link.on('durable', (f) => {
    if (f.type === 'remote_team') { casa.forwarded.push(f); a.link.emit('frame', { type: 'remote_team', to_sid: f.to_sid, items: f.items }); }
  });
  return { a, b, casa };
}

async function startManager(a) {
  const res = await a.req('start', { sid: MGR, project: 'proj', mode: 'default', content: [{ type: 'text', text: 'lead' }], title: 'lead', team: { role: 'manager', ask_deploy: false } });
  assert.equal(res.ok, true, res.error);
  await until(() => a.r.live(MGR)?.status === 'idle', 4000, 'manager idle');
}

test('the remote brief: where it runs, push the branch, catch up first, heavy jobs stay here', () => {
  const t = remoteBrief({ here: 'Home PC', from: 'CT105', target: 'main' });
  assert.match(t, /you run on Home PC for a manager on CT105/);
  assert.match(t, /git reset --hard origin\/main/);
  assert.match(t, /git push -u origin HEAD/);
  assert.match(t, /never use CT105's resources/);
  assert.doesNotMatch(remoteBrief({ here: 'x', from: 'y', target: null }), /reset --hard/);
});

test('start_worker {machine}: the worker runs on homepc, reports back to the manager on ct105', async () => {
  const { a, b, casa } = pair();
  await startManager(a);
  const r = await a.call(MGR, 'start_worker', { task: 'write r.txt rendered', title: 'render', machine: 'homepc', budget: { minutes: 30 } });
  assert.equal(r.error, null, r.error);
  assert.equal(r.data.machine, 'homepc');
  assert.match(r.data.note, /runs on homepc/);
  const wsid = r.data.sid;
  // casa was asked once, with the task and the manager's runner
  assert.equal(casa.starts.length, 1);
  assert.equal(casa.starts[0].machine, 'homepc');
  // On homepc: a real worker under a stand-in of the manager, in homepc's own worktree.
  const w = b.r.team.get(wsid);
  assert.ok(w && w.parent === MGR && !w.remoteOn);
  assert.equal(b.r.team.get(MGR).proxyOf, 'ct105');
  assert.equal(w.budget.minutes, 30);
  assert.match(b.optsOf(wsid).systemPrompt.append, /You are a WORKER/);
  // spawn frame from homepc names the real manager as parent (casa files it under it)
  const spawn = b.link.durable.find((f) => f.type === 'spawn' && f.sid === wsid);
  assert.equal(spawn.parent, MGR);
  // On ct105: a mirror, never launched here.
  const m = a.r.team.get(wsid);
  assert.equal(m.remoteOn, 'homepc');
  assert.equal(a.optsOf(wsid), undefined, 'nothing is launched on the manager\'s machine');
  // The report travels back and lands in the manager's [team] message.
  await until(() => a.r.team.get(wsid).state === 'done', 4000, 'mirror done');
  assert.equal(a.r.team.get(wsid).report.summary, 'wrote r.txt');
  await until(() => a.sdk.calls.prompts.some((p) => /\[team\] Updates from your workers/.test(JSON.stringify(p)) && /wrote r\.txt/.test(JSON.stringify(p))), 4000, 'team message on ct105');
  // The worker's brief told it where it runs and to push its branch.
  assert.match(b.optsOf(wsid).seen?.[0] ?? '', /you run on Home PC for a manager on CT105/);
  const list = await a.call(MGR, 'list_workers', { all: true });
  assert.match(JSON.stringify(list.data.workers), /on homepc/);
  // merge_worker explains how to merge a branch that lives on homepc
  const mg = await a.call(MGR, 'merge_worker', { id: wsid.slice(0, 8) });
  assert.match(mg.error, /ran on homepc: its branch is in that machine's clone/);
  assert.match(mg.error, /git fetch origin casa\//);
  assert.equal(readFileSync(join(a.repo, 'a.txt'), 'utf8').length > 0, true);
});

test('a remote worker\'s question is answered with message_worker, through casa', async () => {
  const { a, b, casa } = pair();
  await startManager(a);
  const r = await a.call(MGR, 'start_worker', { task: 'askm', machine: 'Home PC' });
  assert.equal(r.error, null, r.error);
  const wsid = r.data.sid;
  await until(() => [...(a.r.team.inbox.get(MGR) ?? [])].some((i) => i.kind === 'question') || a.sdk.calls.prompts.some((p) => /May I render at 4K/.test(JSON.stringify(p))), 4000, 'question on ct105');
  const ans = await a.call(MGR, 'message_worker', { id: wsid.slice(0, 8), text: 'yes, 4K' });
  assert.equal(ans.error, null, ans.error);
  assert.equal(ans.data.answered, 'May I render at 4K?');
  assert.equal(casa.ops.at(-1).op, 'message');
  await until(() => a.r.team.get(wsid).state === 'done', 4000, 'mirror done');
  assert.match(b.r.team.get(wsid).report.summary, /told: .*yes, 4K/);
});

test('stop_worker on a remote worker stops it on its own machine', async () => {
  gate = Promise.withResolvers();
  const { a, b } = pair();
  await startManager(a);
  const r = await a.call(MGR, 'start_worker', { task: 'wait', machine: 'homepc' });
  const wsid = r.data.sid;
  await until(() => b.r.live(wsid)?.status === 'running', 4000, 'worker running');
  const s = await a.call(MGR, 'stop_worker', { id: wsid.slice(0, 8) });
  assert.equal(s.error, null, s.error);
  assert.equal(s.data.machine, 'homepc');
  assert.equal(b.r.team.get(wsid).state, 'stopped');
  assert.equal(a.r.team.get(wsid).state, 'stopped');
  gate.resolve();
});

test('refusals are visible: casa\'s reason, an old casa, a role that cannot go remote; the default stays local', async () => {
  const { a } = pair({ refuse: 'homepc did not wake: nothing was sent; tried casa itself: off; ct105: offline' });
  await startManager(a);
  const r = await a.call(MGR, 'start_worker', { task: 'write x.txt y', machine: 'homepc' });
  assert.match(r.error, /homepc did not wake: nothing was sent; tried casa itself: off/);
  assert.match(r.error, /casa kept this call/);
  const role = await a.call(MGR, 'start_worker', { task: 'x', machine: 'homepc', role: 'manager' });
  assert.match(role.error, /only a plain worker can run on another machine/);
  // its own runner id or machine name means here
  const here = await a.call(MGR, 'start_worker', { task: 'write h.txt here', machine: 'ct105' });
  assert.equal(here.error, null, here.error);
  assert.ok(!a.r.team.get(here.data.sid).remoteOn);
  const old = pair({ features: ['scan1', 'team1'] });
  await startManager(old.a);
  const o = await old.a.call(MGR, 'start_worker', { task: 'x', machine: 'homepc' });
  assert.match(o.error, /feature rworker1/);
  assert.equal(old.casa.starts.length, 0);
});

test('casa still waking the machine: start_worker says pending; the late start still reaches the manager', async () => {
  const { a, b, casa } = pair({ homepcDown: true });
  await startManager(a);
  a.r.team.o.remoteStartMs = 30;
  const r = await a.call(MGR, 'start_worker', { task: 'write late.txt z', machine: 'homepc' });
  assert.equal(r.data.pending, true);
  assert.match(r.data.note, /do not call start_worker again/);
  // casa answers later (the machine woke)
  const f = casa.starts[0];
  const rep = await b.req('start_remote_worker', { project: 'proj', manager: { runner: 'ct105', sid: MGR, root: MGR, depth: 0, branch: 'main' }, args: f.args });
  a.link.emit('frame', { type: 'remote_worker_result', id: f.id, ok: true, data: rep.data });
  assert.equal(a.r.team.get(rep.data.sid).remoteOn, 'homepc');
  await until(() => a.sdk.calls.prompts.some((p) => /the worker on homepc started/.test(JSON.stringify(p))), 4000, 'late note');
});

test('a ct105 restart leaves a remote worker alone (not lost, never resumed here)', async () => {
  const { a } = pair();
  await startManager(a);
  gate = Promise.withResolvers();
  const r = await a.call(MGR, 'start_worker', { task: 'wait', machine: 'homepc' });
  const m = a.r.team.get(r.data.sid);
  a.r.team.markUpdateRestart('test');
  assert.equal(m.updateRestart, undefined);
  const lost = await a.r.team.resumeLost();
  assert.ok(!lost.some((x) => x.sid === m.sid));
  assert.equal(a.r.team.lostList().length, 0);
  gate.resolve();
});

test('rwonce1: asking the worker\'s runner again never starts a second worker', async () => {
  gate = Promise.withResolvers();
  const { b } = pair();
  assert.ok(b.r.hello().features.includes('rwonce1'));
  assert.equal(b.r.hello().worktree_add_ms, 1_800_000);
  const manager = { runner: 'ct105', sid: MGR, root: MGR, depth: 0, branch: 'main' };
  const start = (request, task = 'wait') => b.req('start_remote_worker', { project: 'proj', manager, args: { task }, request });
  const workers = () => b.link.durable.filter((f) => f.type === 'spawn').length;
  // two at once: the second joins the first
  const [one, two] = await Promise.all([start('r1'), start('r1')]);
  assert.equal(one.ok && two.ok, true, one.error ?? two.error);
  assert.equal(two.data.sid, one.data.sid);
  assert.equal(two.data.existing, true);
  // later: the same request, or the same task under a new one while it is active
  for (const request of ['r1', 'r2']) {
    const again = await start(request);
    assert.equal(again.data.sid, one.data.sid);
    assert.equal(again.data.existing, true);
    assert.equal(again.data.state, 'working');
  }
  assert.equal(workers(), 1);
  // another task is another worker
  const other = await start('r3', 'write o.txt o');
  assert.notEqual(other.data.sid, one.data.sid);
  assert.equal(workers(), 2);
  gate.resolve();
});

test('rwonce1: a worker that already finished is still the answer to its own request, with its report', async () => {
  const { a, b } = pair();
  await startManager(a);
  const m = a.r.team.get(MGR);
  const ask = () => b.req('start_remote_worker', { project: 'proj', manager: { runner: 'ct105', sid: MGR, root: MGR, depth: 0, branch: m.branch }, args: { task: 'write d.txt d' }, request: 'q1' });
  const one = await ask();
  await until(() => b.r.team.get(one.data.sid).state === 'done', 4000, 'done');
  const two = await ask();
  assert.equal(two.data.sid, one.data.sid);
  assert.equal(two.data.state, 'done');
  assert.equal(two.data.report.summary, 'wrote d.txt');
  const mirrored = a.r.team.addMirror({ caller: MGR, machine: 'homepc', a: { task: 'write d.txt d' } }, two.data);
  assert.match(mirrored.note, /already started for the same task/);
  assert.equal(a.r.team.get(one.data.sid).state, 'done');
});
