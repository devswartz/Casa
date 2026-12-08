/*
 * Remote self-update (src/update.mjs, op self_update, feature update1).
 *
 * A FAKE git and npm script every path: success, the refusals (dirty, not on
 * main, live sessions), and rollback when npm or the smoke check fails. One
 * test runs the REAL git against a local bare "origin" (npm and node still
 * faked), so the git commands themselves are proven, not just their order.
 * Nothing here touches the network or this checkout.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Runner } from '../src/runner.mjs';
import { parseConfig } from '../src/config.mjs';
import { EXIT_UPDATED, SMOKE, Updater, UpdateRefused, makeRun, updateEnv } from '../src/update.mjs';
import { gitEnv } from '../src/runner.mjs';
import { TOKEN, fakeSdk, fakeZ } from './fake-sdk.mjs';
import { GIT_ENV, git } from './git-repo.mjs';

const OLD = 'a'.repeat(40);
const NEW = 'b'.repeat(40);
const until = async (p, ms = 3000) => { const t = Date.now(); while (!p()) { if (Date.now() - t > ms) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 5)); } };

/**
 * A scripted git + npm + node. `fail` names a step that fails: 'npm' (the
 * first npm ci only), 'npm-always', 'smoke', 'check', 'fetch'.
 */
function fakeRun({ dirty = [], branch = 'main', origin = NEW, fail = null } = {}) {
  const st = { head: OLD, calls: [], npm: 0 };
  const run = async (cmd, args) => {
    const line = `${cmd === process.execPath ? 'node' : cmd} ${args.join(' ')}`;
    st.calls.push(line);
    const out = (stdout = '') => ({ stdout, stderr: '' });
    const boom = (m) => { throw new Error(`${line.slice(0, 60)}: ${m}`); };
    if (cmd === 'git') {
      const [a, b] = args;
      if (a === 'rev-parse' && b === '--show-toplevel') return out('/srv/casa-runner\n');
      if (a === 'rev-parse' && b === 'HEAD') return out(`${st.head}\n`);
      if (a === 'rev-parse' && b === '--abbrev-ref') return out(`${branch}\n`);
      if (a === 'rev-parse' && b === 'refs/remotes/origin/main') return out(`${origin}\n`);
      if (a === 'log') return out(st.head === OLD ? '1700000000\n' : '1800000000\n');
      if (a === 'status') return out(dirty.map((f) => ` M ${f}`).join('\n'));
      if (a === 'fetch') return fail === 'fetch' ? boom('could not resolve host') : out();
      if (a === 'merge-base') return args[2] === OLD ? out() : boom('not ancestor');
      if (a === 'rev-list') return out('3\n');
      if (a === 'merge') { st.head = args.at(-1); return out(); }
      if (a === 'reset') { st.head = args.at(-1); return out(); }
      return boom('unscripted git');
    }
    if (cmd === 'npm') {
      st.npm += 1;
      if (fail === 'npm-always' || (fail === 'npm' && st.npm === 1)) return boom('npm ERR! code EBUSY');
      return out();
    }
    if (cmd === process.execPath) {
      if (args[0] === '--check') return out();
      if (args[0] === '--input-type=module') return fail === 'smoke' ? boom('SyntaxError: Unexpected token') : out('smoke ok\n');
    }
    return boom('unscripted command');
  };
  return { st, run };
}

function fakeLink() {
  const l = new EventEmitter();
  l.durable = []; l.sent = [];
  l.sendDurable = (f) => l.durable.push(f);
  l.send = (f) => l.sent.push(f);
  return l;
}

const root = mkdtempSync(join(tmpdir(), 'casa-update-'));
const proj = join(root, 'proj');
mkdirSync(proj);
const config = parseConfig(JSON.stringify({
  runner: 'ct105', account: 'personal', machine: 'TEST', casa: 'wss://example.invalid/api/v1/claude/runner',
  secretFile: '/dev/null', tokenFile: '/dev/null', configDir: join(root, 'cfg'), teams: false,
  projects: [{ name: 'proj', path: proj }],
}));

async function makeRunner(fr, { sdk = fakeSdk(), link = fakeLink(), flushMs, ...extra } = {}) {
  const exits = [];
  const updater = new Updater({ run: fr.run, runnerDir: '/srv/casa-runner/runner', configPath: '/cfg/config.jsonc', node: process.execPath });
  const code = await updater.version();
  const r = new Runner({ config, sdk, z: fakeZ, link, readToken: () => TOKEN, parentEnv: { PATH: '/bin', HOME: root }, log: () => {}, updater, code, exit: (c) => exits.push(c), exitDelayMs: 5, flushMs, ...extra });
  const req = async (op, args = {}) => {
    const rid = Math.random().toString(36).slice(2);
    link.emit('frame', { type: 'req', rid, op, args });
    await until(() => link.sent.find((f) => f.rid === rid));
    return link.sent.find((f) => f.rid === rid);
  };
  const frames = () => link.sent.filter((f) => f.type === 'update');
  // Two requests in the same tick, the way a message and an update can cross.
  const both = async (a, b) => {
    const ids = [a, b].map(() => Math.random().toString(36).slice(2));
    link.emit('frame', { type: 'req', rid: ids[0], op: a[0], args: a[1] });
    link.emit('frame', { type: 'req', rid: ids[1], op: b[0], args: b[1] });
    await until(() => ids.every((id) => link.sent.find((f) => f.rid === id)));
    return ids.map((id) => link.sent.find((f) => f.rid === id));
  };
  return { r, link, req, exits, frames, both, sdk };
}

/** A turn that writes its reply only when released: a manager mid-reply. */
function slowTurn() {
  const t = { release: null, started: 0 };
  t.script = async function* (msg, _o, isInterrupted) {
    const text = typeof msg.message.content === 'string' ? msg.message.content : msg.message.content.map((b) => b.text).join('');
    if (text === 'say hi') {
      yield { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'Hi' }] } };
      yield { type: 'result', subtype: 'success', num_turns: 1 };
      return;
    }
    t.started += 1;
    await new Promise((r) => { t.release = r; });
    t.interruptedAtEnd = isInterrupted();
    yield { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text: `Reply to: ${text}` }] } };
    yield { type: 'result', subtype: 'success', num_turns: 1 };
  };
  return t;
}
const SID2 = '66666666-6666-4666-8666-666666666666';

test('hello: the checkout\'s commit (full and short), branch and dirtiness, and update1', async () => {
  const { r } = await makeRunner(fakeRun({ dirty: ['runner/src/x.mjs'] }));
  const h = r.hello();
  assert.ok(h.features.includes('update1'));
  assert.equal(h.code.commit, OLD);
  assert.equal(h.code.short, OLD.slice(0, 7));
  assert.equal(h.code.branch, 'main');
  assert.equal(h.code.dirty, true);
  assert.deepEqual(h.code.dirtyFiles, ['runner/src/x.mjs']);
  assert.equal(h.code.date, 1700000000);
  assert.equal(h.updating, null);
  // No updater wired in: no update1, and the op says so.
  const plain = new Runner({ config, sdk: fakeSdk(), z: fakeZ, link: fakeLink(), readToken: () => TOKEN, parentEnv: { PATH: '/bin', HOME: root }, log: () => {} });
  assert.ok(!plain.hello().features.includes('update1'));
  assert.equal(plain.hello().code, null);
});

test('version(): not a checkout is reported, not thrown', async () => {
  const u = new Updater({ run: async () => { throw new Error('fatal: not a git repository'); }, runnerDir: '/x' });
  const v = await u.version();
  assert.equal(v.commit, null);
  assert.match(v.error, /not a git repository/);
  await assert.rejects(u.check(), UpdateRefused);
});

test('self_update success: fetch, ff-only merge to origin/main, npm ci, smoke; old → new; exits 42', async () => {
  const fr = fakeRun();
  const { r, req, exits, frames } = await makeRunner(fr);
  const res = await req('self_update', {});
  assert.equal(res.ok, true, res.error);
  assert.equal(res.data.started, true);
  assert.equal(res.data.from, OLD);
  await until(() => exits.length);
  assert.deepEqual(exits, [EXIT_UPDATED]);
  assert.equal(EXIT_UPDATED, 42);
  const seq = fr.st.calls.filter((c) => !/rev-parse|status|^git log|merge-base|rev-list/.test(c));
  assert.deepEqual(seq, [
    'git fetch --quiet origin main',
    `git merge --ff-only --quiet ${NEW}`,
    'npm ci --omit=dev --no-audit --no-fund',
    'node --check src/main.mjs',
    `node --input-type=module -e ${SMOKE} /cfg/config.jsonc`,
  ]);
  const f = frames();
  assert.deepEqual(f.map((x) => x.step), ['fetch', 'merge', 'npm', 'smoke', 'done', 'restart']);
  assert.ok(f.every((x) => x.id === res.data.id));
  const last = f.at(-1);
  assert.equal(last.state, 'done');
  assert.equal(last.from, OLD);
  assert.equal(last.to, NEW);
  assert.equal(last.commits, 3);
  assert.match(f.find((x) => x.step === 'merge').text, /aaaaaaa → bbbbbbb \(3 commits\)/);
  // While it ran, nothing new could start, and a reconnect's hello says it is still at it.
  assert.ok(r.updating);
  assert.equal(r.hello().updating, res.data.id);
  const blocked = await req('start', { sid: '44444444-4444-4444-8444-444444444444', project: 'proj', mode: 'default', content: 'hi' });
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /updating/);
});

test('self_update: already on origin/main is a no-op, no restart', async () => {
  const fr = fakeRun({ origin: OLD });
  const { r, req, exits, frames } = await makeRunner(fr);
  assert.equal((await req('self_update')).data.started, true);
  await until(() => frames().some((f) => f.state === 'done'));
  await new Promise((res) => setTimeout(res, 30));
  assert.deepEqual(exits, []);
  assert.equal(r.updating, null);
  assert.ok(!fr.st.calls.some((c) => c.startsWith('npm') || c.includes('merge --ff-only')));
  assert.equal(frames().at(-1).step, 'current');
});

test('self_update refuses a dirty checkout, naming the files; nothing runs', async () => {
  const fr = fakeRun({ dirty: ['runner/src/runner.mjs', 'README.md'] });
  const { r, req, exits } = await makeRunner(fr);
  const res = await req('self_update', { force: true });
  assert.equal(res.ok, false);
  assert.match(res.error, /uncommitted changes \(runner\/src\/runner\.mjs, README\.md\)/);
  assert.ok(!fr.st.calls.some((c) => /fetch|merge|npm/.test(c)));
  assert.equal(r.updating, null, 'a refusal leaves the runner usable');
  assert.deepEqual(exits, []);
});

test('self_update refuses a checkout that is not on main', async () => {
  const { req } = await makeRunner(fakeRun({ branch: 'runner-update' }));
  const res = await req('self_update');
  assert.equal(res.ok, false);
  assert.match(res.error, /on branch runner-update, not main/);
  const det = await (await makeRunner(fakeRun({ branch: 'HEAD' }))).req('self_update');
  assert.match(det.error, /detached HEAD/);
});

test('self_update refuses while sessions are live and names them; force ends them and goes ahead', async () => {
  const fr = fakeRun();
  const { r, req, exits, frames } = await makeRunner(fr);
  const SID = '55555555-5555-4555-8555-555555555555';
  const st = await req('start', { sid: SID, project: 'proj', mode: 'default', content: 'say hi' });
  assert.equal(st.ok, true, st.error);
  await until(() => r.live(SID)?.status === 'idle');
  const res = await req('self_update', {});
  assert.equal(res.ok, true);
  assert.deepEqual(res.data, { started: false, refused: 'live', live: [{ sid: SID, status: 'idle', role: 'session' }] });
  assert.ok(!fr.st.calls.some((c) => /fetch/.test(c)), 'nothing ran');
  assert.equal(r.updating, null);

  const forced = await req('self_update', { force: true });
  assert.equal(forced.data.started, true);
  assert.equal(forced.data.ended, 1);
  await until(() => exits.length);
  assert.ok(!r.live(SID), 'the idle session was ended before the tree changed');
  const steps = frames().map((f) => f.step);
  // Closed at the request itself, atomically with the mid-turn check (MID-TURN tests below).
  assert.ok(steps.includes('stop') && steps.indexOf('stop') < steps.indexOf('fetch') && steps.indexOf('stop') < steps.indexOf('merge'), steps.join(','));
});

test('DRAIN: Update anyway while a turn runs → draining; sends refused runner_updating; the turn ends untouched; the session closes; the update proceeds', async () => {
  const fr = fakeRun();
  const turn = slowTurn();
  const { r, req, link, sdk, exits, frames } = await makeRunner(fr, { sdk: fakeSdk({ script: turn.script }), drainPollMs: 10 });
  assert.equal((await req('start', { sid: SID2, project: 'proj', mode: 'default', content: 'say hi' })).ok, true);
  await until(() => r.live(SID2)?.status === 'idle');
  assert.equal((await req('send', { sid: SID2, cwd: proj, mode: 'default', content: 'Plugged in' })).ok, true);
  await until(() => turn.started === 1);
  const res = await req('self_update', { force: true });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.data.started, true);
  assert.equal(res.data.ended, 0, 'nothing was closed: the only session is mid-turn');
  assert.deepEqual(res.data.draining.map((w) => [w.sid, w.status]), [[SID2, 'running']]);
  assert.ok(r.draining && r.updating);
  // The status names what it waits for.
  await until(() => frames().some((f) => f.step === 'drain'));
  const d = frames().find((f) => f.step === 'drain');
  assert.deepEqual(d.waiting.map((w) => w.sid), [SID2]);
  assert.equal(d.overdue, false);
  assert.match(d.text, /^Draining: waiting for 66666666 to finish its turn/);
  // Nothing new starts meanwhile, not even into the live session; casa holds these.
  assert.match((await req('send', { sid: SID2, cwd: proj, mode: 'default', content: 'again' })).error, /^runner_updating: /);
  assert.match((await req('start', { sid: '77777777-7777-4777-8777-777777777777', project: 'proj', mode: 'default', content: 'x' })).error, /^runner_updating: /);
  await new Promise((res) => setTimeout(res, 50));
  assert.ok(!fr.st.calls.some((c) => /fetch/.test(c)), 'nothing changes while the turn runs');
  assert.ok(r.live(SID2), 'the session is still open mid-turn');
  assert.equal(sdk.calls.interrupts, 0);
  turn.release();
  await until(() => exits.length);
  assert.equal(turn.interruptedAtEnd, false, 'the turn ran to its end');
  const evs = link.durable.filter((f) => f.sid === SID2).map((f) => f.e);
  const reply = evs.findIndex((e) => e.k === 'text' && e.text === 'Reply to: Plugged in');
  const idle = evs.findIndex((e, i) => i > reply && e.k === 'status' && e.status === 'idle');
  const closed = evs.findIndex((e) => e.k === 'note' && e.text === 'Closed');
  assert.ok(reply >= 0 && idle > reply && closed > idle, 'reply, then turn end, then close');
  assert.ok(!sdk.calls.prompts.some((p) => p.message.content === 'again'), 'the refused send never reached the model');
  const steps = frames().map((f) => f.step);
  assert.ok(steps.indexOf('drain') < steps.indexOf('drained') && steps.indexOf('drained') < steps.indexOf('fetch') && steps.indexOf('fetch') < steps.indexOf('merge'), steps.join(','));
  assert.equal(exits[0], EXIT_UPDATED);
});

test('DRAIN: each session closes as ITS turn ends, not when all are idle together; the status lists only those still running', async () => {
  const fr = fakeRun();
  const turns = new Map();
  const script = async function* (msg, _o, isInt) {
    const text = typeof msg.message.content === 'string' ? msg.message.content : msg.message.content.map((b) => b.text).join('');
    await new Promise((res) => turns.set(text, res));
    yield { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text: `done ${text}${isInt() ? ' (interrupted)' : ''}` }] } };
    yield { type: 'result', subtype: 'success', num_turns: 1 };
  };
  const A = '88888888-8888-4888-8888-888888888888';
  const { r, req, link, sdk, exits, frames } = await makeRunner(fr, { sdk: fakeSdk({ script }), drainPollMs: 10 });
  assert.equal((await req('start', { sid: A, project: 'proj', mode: 'default', content: 'a' })).ok, true);
  assert.equal((await req('start', { sid: SID2, project: 'proj', mode: 'default', content: 'b' })).ok, true);
  await until(() => turns.has('a') && turns.has('b'));
  assert.equal((await req('self_update', { force: true })).data.draining.length, 2);
  turns.get('a')();
  await until(() => !r.live(A));
  assert.ok(r.live(SID2), 'B is still mid-turn and open');
  await until(() => frames().some((f) => f.step === 'drain' && f.waiting.length === 1));
  assert.deepEqual(frames().filter((f) => f.step === 'drain').at(-1).waiting.map((w) => w.sid), [SID2]);
  assert.ok(!fr.st.calls.some((c) => /fetch/.test(c)));
  turns.get('b')();
  await until(() => exits.length);
  for (const t of ['done a', 'done b']) assert.ok(link.durable.some((f) => f.e?.k === 'text' && f.e.text === t), `${t} arrived whole, not interrupted`);
});

test('DRAIN: a turn past the cap is named as overdue, never interrupted, and still waited for', async () => {
  const fr = fakeRun();
  const turn = slowTurn();
  const { r, req, sdk, exits, frames } = await makeRunner(fr, { sdk: fakeSdk({ script: turn.script }), drainPollMs: 5, drainWarnMs: 40, drainTickMs: 20 });
  assert.equal((await req('start', { sid: SID2, project: 'proj', mode: 'default', content: 'watch CI', title: 'Notivelo CI' })).ok, true);
  await until(() => turn.started === 1);
  assert.equal((await req('self_update', { force: true })).ok, true);
  await until(() => frames().some((f) => f.step === 'drain' && f.overdue));
  const o = frames().filter((f) => f.step === 'drain' && f.overdue).at(-1);
  assert.match(o.text, /^Draining: still waiting for Notivelo CI after \d+ min; not interrupting/);
  assert.deepEqual(o.waiting.map((w) => [w.sid, w.title]), [[SID2, 'Notivelo CI']]);
  // Heartbeats keep casa from reading the wait as a silent, failed update.
  await until(() => frames().filter((f) => f.step === 'drain').length >= 3);
  assert.equal(sdk.calls.interrupts, 0);
  assert.ok(r.live(SID2));
  assert.ok(!fr.st.calls.some((c) => /fetch/.test(c)));
  turn.release();
  await until(() => exits.length);
  assert.equal(turn.interruptedAtEnd, false);
});

test('DRAIN: a message and Update anyway crossing in the same tick: the message wins, its turn runs whole, then the update goes in', async () => {
  const fr = fakeRun();
  const turn = slowTurn();
  const { r, both, link, exits } = await makeRunner(fr, { sdk: fakeSdk({ script: turn.script }), drainPollMs: 10 });
  const st = await both(['start', { sid: SID2, project: 'proj', mode: 'default', content: 'say hi' }], ['noop', {}]);
  assert.equal(st[0].ok, true);
  await until(() => r.live(SID2)?.status === 'idle');
  const [sent, upd] = await both(['send', { sid: SID2, cwd: proj, mode: 'default', content: 'Plugged in' }], ['self_update', { force: true }]);
  assert.equal(sent.ok, true, sent.error);
  assert.equal(upd.ok, true, upd.error);
  assert.equal(upd.data.ended, 0, 'the session was mid-turn, so not closed');
  assert.equal(upd.data.draining.length, 1);
  await until(() => turn.started === 1);
  turn.release();
  await until(() => exits.length);
  assert.equal(turn.interruptedAtEnd, false);
  assert.ok(link.durable.some((f) => f.sid === SID2 && f.e?.k === 'text' && /Plugged in/.test(f.e.text)));
});

test('MID-TURN: Update anyway first, message second (same tick): the idle session is closed, the message is refused as retryable runner_updating', async () => {
  const fr = fakeRun();
  let release;
  const gate = new Promise((res) => { release = res; });
  const slow = async (cmd, args, o) => { if (cmd === 'npm') await gate; return fr.run(cmd, args, o); };
  const { r, req, both, exits, sdk } = await makeRunner({ run: slow });
  assert.equal((await req('start', { sid: SID2, project: 'proj', mode: 'default', content: 'say hi' })).ok, true);
  await until(() => r.live(SID2)?.status === 'idle');
  const [upd, sent] = await both(['self_update', { force: true }], ['send', { sid: SID2, cwd: proj, mode: 'default', content: 'Plugged in' }]);
  assert.equal(upd.ok, true, upd.error);
  assert.equal(upd.data.ended, 1);
  assert.equal(sent.ok, false);
  assert.match(sent.error, /^runner_updating: /);
  assert.ok(!sdk.calls.prompts.some((p) => p.message.content === 'Plugged in'), 'never reached the model');
  // While the update runs: no start, no resume, no send.
  const st = await req('start', { sid: '77777777-7777-4777-8777-777777777777', project: 'proj', mode: 'default', content: 'x' });
  assert.match(st.error, /^runner_updating: /);
  const rs = await req('send', { sid: SID2, cwd: proj, mode: 'default', content: 'again' });
  assert.match(rs.error, /^runner_updating: /);
  release();
  await until(() => exits.length);
});

test('MID-TURN: without force, any open session (mid-turn or idle) is refused as live and listed, so casa offers Update anyway', async () => {
  const fr = fakeRun();
  const { r, req } = await makeRunner(fr);
  assert.equal((await req('start', { sid: SID2, project: 'proj', mode: 'default', content: 'say hi' })).ok, true);
  await until(() => r.live(SID2)?.status === 'idle');
  assert.equal((await req('self_update', {})).data.refused, 'live');
  r.live(SID2).setStatus('waiting');
  const res = await req('self_update', {});
  assert.deepEqual(res.data, { started: false, refused: 'live', live: [{ sid: SID2, status: 'waiting', role: 'session' }] });
  assert.equal(r.updating, null);
  for (const s of r.sessions.values()) s.close();
});

test('HELD: while updating, a manager start (a team wake from a timer) is held on disk, not thrown; delivered when the update ends; a worker start refuses', async () => {
  const fr = fakeRun();
  const { r } = await makeRunner(fr);
  const M = '99999999-9999-4999-8999-999999999999';
  const node = { sid: M, cwd: proj, role: 'manager', parent: null, title: 'Mgr', state: 'idle' };
  r.team = { get: (sid) => (sid === M ? node : null), extrasFor: () => null, sessionEnded: () => {}, replied: () => {}, isWorker: () => false };
  r.heldPath = join(mkdtempSync(join(tmpdir(), 'casa-held-')), 'team-state-held.json');
  r.updating = 'u1';
  assert.equal(r.launch(node, [{ type: 'text', text: '[team] worker done' }], true), null);
  assert.ok(!r.live(M));
  assert.equal(r.readHeld().length, 1, 'on disk, so a restart delivers it');
  assert.throws(() => r.launch({ sid: SID2, cwd: proj, role: 'worker', parent: M }, 'x', false), /^Error: runner_updating: /);
  r.endUpdate();
  await until(() => r.live(M));
  assert.equal(r.readHeld().length, 0);
  assert.equal(r.deliverHeld(), 0, 'delivered once');
  for (const s of r.sessions.values()) s.close();
});

test('FLUSH: the update waits for casa to ack every queued event before the tree changes and before it exits', async () => {
  const fr = fakeRun();
  const link = fakeLink();
  link.outbox = new Map();
  link.sendDurable = (f) => { link.durable.push(f); link.outbox.set(f.id, f); };
  const { r, req, exits } = await makeRunner(fr, { link, flushMs: 5000 });
  assert.equal((await req('start', { sid: SID2, project: 'proj', mode: 'default', content: 'say hi' })).ok, true);
  await until(() => r.live(SID2)?.status === 'idle');
  assert.ok(link.outbox.size > 0, 'events not yet acked by casa');
  assert.equal((await req('self_update', { force: true })).ok, true);
  await new Promise((res) => setTimeout(res, 150));
  assert.ok(!fr.st.calls.some((c) => /^git merge --ff-only/.test(c)), 'the tree has not changed while events are unacked');
  assert.equal(exits.length, 0);
  link.outbox.clear();
  await until(() => exits.length);
  assert.ok(link.durable.some((f) => f.sid === SID2 && f.e?.k === 'text' && f.e.text === 'Hi there'), 'the reply was queued before the close');
});

test('self_update: npm ci fails → reset --hard to the old commit, npm ci again, stays up, reports', async () => {
  const fr = fakeRun({ fail: 'npm' });
  const { r, req, exits, frames } = await makeRunner(fr);
  assert.equal((await req('self_update')).data.started, true);
  await until(() => frames().some((f) => f.state === 'failed'));
  const tail = fr.st.calls.slice(fr.st.calls.indexOf('npm ci --omit=dev --no-audit --no-fund'));
  assert.deepEqual(tail.slice(0, 3), ['npm ci --omit=dev --no-audit --no-fund', `git reset --hard --quiet ${OLD}`, 'npm ci --omit=dev --no-audit --no-fund']);
  assert.equal(fr.st.head, OLD);
  const f = frames().at(-1);
  assert.equal(f.state, 'failed');
  assert.match(f.error, /EBUSY/);
  assert.equal(f.rolled_back, true);
  assert.equal(f.to, OLD);
  assert.deepEqual(exits, [], 'no restart: still on the old code');
  assert.equal(r.updating, null);
  assert.equal(r.hello().code.commit, OLD);
  assert.ok(frames().some((x) => x.step === 'rollback'));
});

test('self_update: the smoke check fails → rolled back, no restart', async () => {
  const fr = fakeRun({ fail: 'smoke' });
  const { req, exits, frames } = await makeRunner(fr);
  await req('self_update');
  await until(() => frames().some((f) => f.state === 'failed'));
  assert.ok(fr.st.calls.includes(`git reset --hard --quiet ${OLD}`));
  assert.equal(fr.st.calls.filter((c) => c.startsWith('npm ci')).length, 2);
  assert.equal(fr.st.head, OLD);
  assert.match(frames().at(-1).error, /SyntaxError/);
  assert.equal(frames().at(-1).rolled_back, true);
  assert.deepEqual(exits, []);
});

test('self_update: a failed rollback is said loudly; a failed fetch changes nothing', async () => {
  const fr = fakeRun({ fail: 'npm-always' });
  const { req, frames, exits } = await makeRunner(fr);
  await req('self_update');
  await until(() => frames().some((f) => f.state === 'failed'));
  const f = frames().at(-1);
  assert.equal(f.rolled_back, false);
  assert.match(f.rollback_error, /EBUSY/);
  assert.ok(frames().some((x) => /ROLLBACK FAILED/.test(x.text)));
  assert.deepEqual(exits, []);

  const nf = fakeRun({ fail: 'fetch' });
  const h = await makeRunner(nf);
  await h.req('self_update');
  await until(() => h.frames().some((x) => x.state === 'failed'));
  assert.ok(!nf.st.calls.some((c) => /merge --ff-only|reset|npm/.test(c)));
  assert.match(h.frames().at(-1).error, /could not resolve host/);
});

test('self_update: a second request while one runs is refused', async () => {
  const fr = fakeRun();
  let release;
  const gate = new Promise((r) => { release = r; });
  const slow = async (cmd, args, o) => { if (cmd === 'npm') await gate; return fr.run(cmd, args, o); };
  const { req, exits } = await makeRunner({ run: slow });
  assert.equal((await req('self_update')).data.started, true);
  const again = await req('self_update');
  assert.equal(again.ok, false);
  assert.match(again.error, /already running/);
  release();
  await until(() => exits.length);
});

test('real git: fast-forwards a checkout to its origin\'s main; refuses a diverged one', async () => {
  const base = mkdtempSync(join(tmpdir(), 'casa-upd-git-'));
  const origin = join(base, 'origin.git');
  const seed = join(base, 'seed');
  git(base, 'init', '-q', '--bare', '-b', 'main', origin);
  mkdirSync(seed);
  git(seed, 'init', '-q', '-b', 'main');
  git(seed, 'config', 'user.name', 'Test'); git(seed, 'config', 'user.email', 'test@example.invalid');
  mkdirSync(join(seed, 'runner'));
  writeFileSync(join(seed, 'runner', 'package.json'), '{}\n');
  git(seed, 'add', '.'); git(seed, 'commit', '-q', '-m', 'one');
  git(seed, 'remote', 'add', 'origin', origin); git(seed, 'push', '-q', 'origin', 'main');
  const box = join(base, 'box');
  execFileSync('git', ['clone', '-q', origin, box], { env: GIT_ENV });
  const old = git(box, 'rev-parse', 'HEAD');
  writeFileSync(join(seed, 'runner', 'new.txt'), 'x\n');
  git(seed, 'add', '.'); git(seed, 'commit', '-q', '-m', 'two'); git(seed, 'push', '-q', 'origin', 'main');
  const head = git(seed, 'rev-parse', 'HEAD');

  const real = makeRun({ env: GIT_ENV });
  const calls = [];
  const run = (cmd, args, o) => { calls.push(cmd); return cmd === 'git' ? real(cmd, args, o) : Promise.resolve({ stdout: '', stderr: '' }); };
  const u = new Updater({ run, runnerDir: join(box, 'runner') });
  const v = await u.check();
  assert.equal(v.commit, old);
  const res = await u.apply({ from: v.commit });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.changed, true);
  assert.equal(res.to, head);
  assert.equal(res.commits, 1);
  assert.equal(git(box, 'rev-parse', 'HEAD'), head);
  assert.ok(calls.includes('npm'));

  // A tracked edit: refused by the real `git status`.
  writeFileSync(join(box, 'runner', 'package.json'), '{"x":1}\n');
  await assert.rejects(u.check(), /uncommitted changes \(runner\/package\.json\)/);
  git(box, 'checkout', '--', '.');
  // An untracked file does not count as dirty.
  writeFileSync(join(box, 'runner', 'runner.log'), 'log\n');
  assert.equal((await u.check()).dirty, false);

  // A local commit the origin does not have, and an origin that moved on: not a fast-forward.
  git(box, 'config', 'user.name', 'Test'); git(box, 'config', 'user.email', 'test@example.invalid');
  writeFileSync(join(box, 'runner', 'local.txt'), 'l\n');
  git(box, 'add', 'runner/local.txt'); git(box, 'commit', '-q', '-m', 'local');
  writeFileSync(join(seed, 'runner', 'three.txt'), '3\n');
  git(seed, 'add', '.'); git(seed, 'commit', '-q', '-m', 'three'); git(seed, 'push', '-q', 'origin', 'main');
  const mine = git(box, 'rev-parse', 'HEAD');
  const div = await u.apply({ from: mine });
  assert.equal(div.ok, false);
  assert.equal(div.changed, false);
  assert.match(div.error, /not a fast-forward/);
  assert.equal(git(box, 'rev-parse', 'HEAD'), mine, 'nothing moved');
});

test('updateEnv: proxies, CAs and npm settings pass; secrets and everything else do not', () => {
  const parent = {
    PATH: '/bin', HOME: '/h', HTTPS_PROXY: 'http://proxy:8080', no_proxy: 'localhost', NODE_EXTRA_CA_CERTS: '/ca.pem', npm_config_registry: 'https://r.example',
    ProgramFiles: 'C:\\Program Files', ANTHROPIC_API_KEY: 'sk-ant-api-x', CLAUDE_CODE_OAUTH_TOKEN: 'tok', AWS_SECRET_ACCESS_KEY: 'k', RANDOM: '1',
  };
  const env = updateEnv(gitEnv(parent), parent);
  for (const k of ['PATH', 'HOME', 'HTTPS_PROXY', 'no_proxy', 'NODE_EXTRA_CA_CERTS', 'npm_config_registry', 'ProgramFiles']) assert.equal(env[k], parent[k], k);
  for (const k of ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'RANDOM']) assert.equal(env[k], undefined, k);
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');
});

// ------------------------------------------------------------ op drain (drain1) ---
const SID3 = '77777777-7777-4777-8777-777777777777';

test('drain1: advertised; drain on refuses a NEW session (runner_draining) but lets sends into an existing session through; hello and frames carry it', async () => {
  const fr = fakeRun();
  const turn = slowTurn();
  const { r, req, link } = await makeRunner(fr, { sdk: fakeSdk({ script: turn.script }) });
  link.emit('ready', { type: 'welcome', features: ['drain1'] });
  assert.ok(r.hello().features.includes('drain1'));
  assert.equal(r.hello().drain, null);
  assert.equal((await req('start', { sid: SID2, project: 'proj', mode: 'default', content: 'say hi' })).ok, true);
  await until(() => r.live(SID2)?.status === 'idle');
  const on = await req('drain', { on: true });
  assert.equal(on.ok, true, on.error);
  assert.deepEqual({ ...on.data.drain, since: 0 }, { on: true, update: false, since: 0, by: null, waiting: 0, sessions: [] });
  // A new session: refused, with words a manager or casa can read.
  const st = await req('start', { sid: SID3, project: 'proj', mode: 'default', content: 'x' });
  assert.match(st.error, /^runner_draining: /);
  assert.ok(!r.live(SID3));
  // An existing session: its message goes in and the turn runs.
  const sent = await req('send', { sid: SID2, cwd: proj, mode: 'default', content: 'carry on' });
  assert.equal(sent.ok, true, sent.error);
  await until(() => turn.started === 1);
  await until(() => link.sent.some((f) => f.type === 'drain' && f.drain?.waiting === 1));
  assert.equal(r.hello().drain.waiting, 1);
  assert.deepEqual(r.hello().drain.sessions.map((s) => s.sid), [SID2]);
  turn.release();
  await until(() => r.live(SID2)?.status === 'idle');
  // Without update, the idle moment changes nothing: no update, the session stays open.
  await new Promise((res) => setTimeout(res, 30));
  assert.equal(r.updating, null);
  assert.ok(r.live(SID2));
  assert.ok(!fr.st.calls.some((c) => /fetch/.test(c)));
  // Cancel: new sessions start again.
  const off = await req('drain', { on: false });
  assert.deepEqual(off.data, { cancelled: true, drain: null });
  assert.equal(r.drainState, null);
  assert.equal((await req('start', { sid: SID3, project: 'proj', mode: 'default', content: 'say hi' })).ok, true);
  for (const s of r.sessions.values()) s.close();
});

test('drain update: waits through a running turn (sends still go in), updates at the FIRST moment nothing is mid-turn, idle sessions closed; exits 42', async () => {
  const fr = fakeRun();
  const turn = slowTurn();
  const { r, req, link, exits, frames } = await makeRunner(fr, { sdk: fakeSdk({ script: turn.script }), drainPollMs: 10 });
  link.emit('ready', { type: 'welcome', features: ['drain1'] });
  assert.equal((await req('start', { sid: SID2, project: 'proj', mode: 'default', content: 'say hi' })).ok, true);
  assert.equal((await req('start', { sid: SID3, project: 'proj', mode: 'default', content: 'say hi' })).ok, true);
  await until(() => r.live(SID2)?.status === 'idle' && r.live(SID3)?.status === 'idle');
  assert.equal((await req('send', { sid: SID2, cwd: proj, mode: 'default', content: 'long job' })).ok, true);
  await until(() => turn.started === 1);
  const on = await req('drain', { on: true, update: true, by: 'devon' });
  assert.equal(on.ok, true, on.error);
  assert.equal(on.data.drain.waiting, 1);
  assert.equal(on.data.drain.update, true);
  await new Promise((res) => setTimeout(res, 50));
  assert.equal(r.updating, null, 'not while a turn runs');
  assert.ok(!fr.st.calls.some((c) => /fetch/.test(c)));
  assert.ok(r.live(SID3), 'the idle session is left alone while waiting');
  // A message into the busy session goes in too (the turn reads it at its next step).
  assert.equal((await req('send', { sid: SID2, cwd: proj, mode: 'default', content: 'also this' })).ok, true);
  turn.release();
  // Its follow-up runs a second turn: still not idle.
  await until(() => turn.started === 2);
  assert.equal(r.updating, null);
  turn.release();
  await until(() => exits.length);
  assert.equal(exits[0], EXIT_UPDATED);
  // (Closing the two idle sessions ends their processes; no TURN was interrupted.)
  assert.equal(turn.interruptedAtEnd, false);
  assert.ok(!r.live(SID2) && !r.live(SID3), 'idle sessions closed (resumable)');
  assert.equal(r.drainState, null);
  const steps = frames().map((f) => f.step);
  assert.equal(steps[0], 'start');
  assert.match(frames()[0].text, /^Drain: no session was mid-turn after \d+ min; updating now \(asked by devon\)/);
  assert.ok(steps.indexOf('fetch') > 0 && steps.includes('restart'), steps.join(','));
});

test('drain update when already idle: the update starts in the same request; the reply carries it', async () => {
  const fr = fakeRun();
  const { r, req, exits } = await makeRunner(fr);
  assert.equal((await req('start', { sid: SID2, project: 'proj', mode: 'default', content: 'say hi' })).ok, true);
  await until(() => r.live(SID2)?.status === 'idle');
  const on = await req('drain', { on: true, update: true });
  assert.equal(on.ok, true, on.error);
  assert.equal(on.data.drain, null);
  assert.equal(on.data.update.started, true);
  assert.equal(on.data.update.ended, 1);
  assert.ok(!r.live(SID2));
  await until(() => exits.length);
});

test('drain update: the idle check and the update are one step — a message arriving in the same tick as the last turn end is refused retryable, never lost into a closing session', async () => {
  const fr = fakeRun();
  const turn = slowTurn();
  const { r, req, both, exits } = await makeRunner(fr, { sdk: fakeSdk({ script: turn.script }), drainPollMs: 10_000 });
  assert.equal((await req('start', { sid: SID2, project: 'proj', mode: 'default', content: 'work' })).ok, true);
  await until(() => turn.started === 1);
  assert.equal((await req('drain', { on: true, update: true })).ok, true);
  turn.release();
  // The status event that ended the turn fired the update synchronously.
  await until(() => r.updating);
  const [sent] = await both(['send', { sid: SID2, cwd: proj, mode: 'default', content: 'late' }], ['noop', {}]);
  assert.match(sent.error, /^runner_updating: /, 'casa holds it and delivers after the restart');
  await until(() => exits.length);
});

test('drain update refused (dirty checkout): drain turns OFF, the refusal is reported (update frame failed, hello drain.error), new sessions start again', async () => {
  const dirty = [];
  const fr = fakeRun({ dirty });
  const turn = slowTurn();
  const { r, req, link, exits, frames } = await makeRunner(fr, { sdk: fakeSdk({ script: turn.script }), drainPollMs: 10 });
  link.emit('ready', { type: 'welcome', features: ['drain1'] });
  assert.equal((await req('start', { sid: SID2, project: 'proj', mode: 'default', content: 'work' })).ok, true);
  await until(() => turn.started === 1);
  assert.equal((await req('drain', { on: true, update: true })).ok, true);
  // Someone edits the checkout while the drain waits.
  dirty.push('runner/src/x.mjs');
  turn.release();
  await until(() => frames().some((f) => f.state === 'failed'));
  const f = frames().find((x) => x.state === 'failed');
  assert.match(f.text, /^Drain ended: the update was refused: .*runner\/src\/x\.mjs/);
  assert.equal(r.drainState, null);
  assert.equal(r.updating, null);
  assert.equal(r.hello().drain.on, false);
  assert.match(r.hello().drain.error, /x\.mjs/);
  assert.ok(link.sent.some((x) => x.type === 'drain' && x.drain?.on === false));
  assert.equal(exits.length, 0);
  assert.equal((await req('start', { sid: SID3, project: 'proj', mode: 'default', content: 'say hi' })).ok, true);
  // Dirty when asked: refused at once, nothing changes, no drain.
  await until(() => r.live(SID3)?.status === 'idle');
  const again = await req('drain', { on: true, update: true });
  assert.match(again.error, /^drain not started: the update would be refused: .*x\.mjs/);
  assert.equal(r.drainState, null);
  assert.ok(r.live(SID3), 'nothing was closed');
  // A plain drain (no update) does not need a clean checkout.
  assert.equal((await req('drain', { on: true })).ok, true);
  for (const s of r.sessions.values()) s.close();
});

test('drain: cancel stops a pending update; drain on during an update is refused; update without an updater is refused', async () => {
  const fr = fakeRun();
  const turn = slowTurn();
  const { r, req, exits } = await makeRunner(fr, { sdk: fakeSdk({ script: turn.script }), drainPollMs: 10 });
  assert.equal((await req('start', { sid: SID2, project: 'proj', mode: 'default', content: 'work' })).ok, true);
  await until(() => turn.started === 1);
  assert.equal((await req('drain', { on: true, update: true })).ok, true);
  assert.equal((await req('drain', { on: false })).data.cancelled, true);
  turn.release();
  await until(() => r.live(SID2)?.status === 'idle');
  await new Promise((res) => setTimeout(res, 50));
  assert.equal(r.updating, null);
  assert.equal(exits.length, 0);
  assert.ok(!fr.st.calls.some((c) => /fetch/.test(c)));
  r.updating = 'u1';
  assert.match((await req('drain', { on: true })).error, /already running/);
  r.updating = null;
  const plain = new Runner({ config, sdk: fakeSdk(), z: fakeZ, link: fakeLink(), readToken: () => TOKEN, parentEnv: { PATH: '/bin', HOME: root }, log: () => {} });
  await assert.rejects(plain.handle('drain', { on: true, update: true }), /cannot update itself/);
  for (const s of r.sessions.values()) s.close();
});
