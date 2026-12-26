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
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { Runner } from '../src/runner.mjs';
import { parseConfig } from '../src/config.mjs';
import { EXIT_UPDATED, SMOKE, Updater, UpdateRefused, fit, makeRun, updateEnv } from '../src/update.mjs';
import { DEPS, Deps, DepsLocked, LEGACY, MARKER, RESOLVE, lockHash } from '../src/deps.mjs';
import { gitEnv } from '../src/runner.mjs';
import { TOKEN, fakeSdk, fakeZ } from './fake-sdk.mjs';
import { GIT_ENV, git } from './git-repo.mjs';

const OLD = 'a'.repeat(40);
const NEW = 'b'.repeat(40);
const until = async (p, ms = 3000) => { const t = Date.now(); while (!p()) { if (Date.now() - t > ms) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 5)); } };

const LOCK_OLD = '{"lockfileVersion":3,"name":"casa-runner","packages":{"node_modules/ws":{"version":"8.18.0"}}}\n';
const LOCK_NEW = '{"lockfileVersion":3,"name":"casa-runner","packages":{"node_modules/ws":{"version":"8.19.0"}}}\n';
const NPM_NOISE = Array.from({ length: 50 }, (_, i) => `npm error line ${i + 1}`).join('\n');

/** Writes a stand-in install of every dependency under `dir`/node_modules. */
function fakeInstall(dir, deps = DEPS) {
  for (const d of deps) { mkdirSync(join(dir, 'node_modules', d), { recursive: true }); writeFileSync(join(dir, 'node_modules', d, 'package.json'), '{}\n'); }
}

/**
 * npm and node for any test: `npm ci` writes a stand-in install into its cwd
 * (or fails with 50 lines of npm output), node answers the import check
 * (RESOLVE) from the files actually there, and the smoke check.
 */
function fakeTools(st, { fail = null } = {}) {
  return async (cmd, args, o = {}) => {
    const boom = (m, output) => { const e = new Error(`${cmd} ${args[0]}: ${m}`); if (output) e.output = output; e.exitCode = 1; throw e; };
    if (cmd === 'npm') {
      st.npm += 1; st.npmCwd.push(o.cwd);
      if (fail === 'npm' || (fail === 'npm-once' && st.npm === 1)) boom('npm error code EPERM', `${NPM_NOISE}\nnpm error code EPERM\nnpm error syscall unlink`);
      fakeInstall(o.cwd);
      return { stdout: '', stderr: '' };
    }
    if (cmd === process.execPath) {
      if (args[0] === '--check') return { stdout: '', stderr: '' };
      if (args[2] === RESOLVE) {
        const missing = DEPS.filter((d) => !existsSync(join(o.cwd, 'node_modules', d, 'package.json'))).map((d) => `${d} (ERR_MODULE_NOT_FOUND)`);
        return { stdout: `CASA_DEPS ${JSON.stringify(missing)}\n`, stderr: '' };
      }
      if (args[0] === '--input-type=module') return fail === 'smoke' ? boom('SyntaxError: Unexpected token') : { stdout: 'smoke ok\n', stderr: '' };
    }
    return boom('unscripted command');
  };
}

/** A runner/ directory in the old layout: package files and a real node_modules directory. */
function runnerDir({ deps = DEPS } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'casa-upd-dir-'));
  writeFileSync(join(dir, 'package.json'), '{"name":"casa-runner"}\n');
  writeFileSync(join(dir, 'package-lock.json'), LOCK_OLD);
  fakeInstall(dir, deps);
  return dir;
}

/**
 * A scripted git + npm + node over a real runner/ directory. `fail` names a
 * step that fails: 'npm', 'smoke', 'fetch'. `lock`: origin/main's lockfile.
 */
function fakeRun({ dirty = [], branch = 'main', origin = NEW, fail = null, lock = LOCK_NEW, deps } = {}) {
  const st = { head: OLD, calls: [], npm: 0, npmCwd: [] };
  const dir = runnerDir({ deps });
  const tools = fakeTools(st, { fail });
  const run = async (cmd, args, o) => {
    const line = `${cmd === process.execPath ? 'node' : cmd} ${args[2] === RESOLVE ? '<import check>' : args.join(' ')}`;
    st.calls.push(line);
    const out = (stdout = '') => ({ stdout, stderr: '' });
    const boom = (m) => { throw new Error(`${line.slice(0, 60)}: ${m}`); };
    if (cmd === 'git') {
      const [a, b] = args;
      if (a === 'rev-parse' && b === '--show-toplevel') return out('/srv/casa-runner\n');
      if (a === 'rev-parse' && b === '--show-prefix') return out('runner/\n');
      if (a === 'rev-parse' && b === 'HEAD') return out(`${st.head}\n`);
      if (a === 'rev-parse' && b === '--abbrev-ref') return out(`${branch}\n`);
      if (a === 'rev-parse' && b === 'refs/remotes/origin/main') return out(`${origin}\n`);
      if (a === 'log') return out(st.head === OLD ? '1700000000\n' : '1800000000\n');
      if (a === 'status') return out(dirty.map((f) => ` M ${f}`).join('\n'));
      if (a === 'fetch') return fail === 'fetch' ? boom('could not resolve host') : out();
      if (a === 'merge-base') return args[2] === OLD ? out() : boom('not ancestor');
      if (a === 'rev-list') return out('3\n');
      if (a === 'show') return out(b.endsWith('package-lock.json') ? lock : '{"name":"casa-runner"}\n');
      if (a === 'merge') { st.head = args.at(-1); return out(); }
      if (a === 'reset') { st.head = args.at(-1); return out(); }
      return boom('unscripted git');
    }
    return tools(cmd, args, o);
  };
  return { st, run, dir };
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
  const updater = new Updater({ run: fr.run, runnerDir: fr.dir, configPath: '/cfg/config.jsonc', node: process.execPath, fs: fr.fs, renameRetryMs: 1 });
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

test('self_update success: fetch, npm ci into a NEW install dir, node_modules relinked, ff-only merge, smoke; old → new; exits 42', async () => {
  const fr = fakeRun();
  const { r, req, exits, frames } = await makeRunner(fr);
  const res = await req('self_update', {});
  assert.equal(res.ok, true, res.error);
  assert.equal(res.data.started, true);
  assert.equal(res.data.from, OLD);
  await until(() => exits.length);
  assert.deepEqual(exits, [EXIT_UPDATED]);
  assert.equal(EXIT_UPDATED, 42);
  const seq = fr.st.calls.filter((c) => !/rev-parse|status|^git log|merge-base|rev-list|import check/.test(c));
  assert.deepEqual(seq, [
    'git fetch --quiet origin main',
    `git show ${NEW}:runner/package.json`,
    `git show ${NEW}:runner/package-lock.json`,
    'npm ci --omit=dev --no-audit --no-fund',
    `git merge --ff-only --quiet ${NEW}`,
    'node --check src/main.mjs',
    `node --input-type=module -e ${SMOKE} /cfg/config.jsonc`,
  ]);
  // npm ran in its own new directory, never in runner/, and node_modules now links to it.
  const inst = fr.st.npmCwd[0];
  assert.equal(dirname(inst), join(fr.dir, '.deps'));
  assert.match(basename(inst), new RegExp(`^${lockHash(LOCK_NEW)}-`));
  assert.equal(readFileSync(join(inst, 'package-lock.json'), 'utf8'), LOCK_NEW);
  assert.equal(JSON.parse(readFileSync(join(inst, MARKER), 'utf8')).hash, lockHash(LOCK_NEW));
  assert.ok(lstatSync(join(fr.dir, 'node_modules')).isSymbolicLink());
  assert.equal(resolve(fr.dir, readlinkSync(join(fr.dir, 'node_modules'))), join(inst, 'node_modules'));
  // The old plain directory was moved aside whole, not deleted.
  const aside = readdirSync(fr.dir).filter((n) => n.startsWith(LEGACY));
  assert.equal(aside.length, 1);
  assert.ok(existsSync(join(fr.dir, aside[0], 'ws', 'package.json')));
  const f = frames();
  assert.deepEqual(f.map((x) => x.step), ['fetch', 'npm', 'merge', 'smoke', 'done', 'restart']);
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
  const { r, req, both, exits, sdk } = await makeRunner({ ...fr, run: slow });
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

test('HELD: while updating, a manager start (a team wake from a timer) is held on disk, not thrown; delivered when the update ends; a worker start is held by its team', async () => {
  const fr = fakeRun();
  const { r } = await makeRunner(fr);
  const M = '99999999-9999-4999-8999-999999999999';
  const heldBelow = [];
  let released = 0;
  const node = { sid: M, cwd: proj, role: 'manager', parent: null, title: 'Mgr', state: 'idle' };
  r.team = { get: (sid) => (sid === M ? node : null), extrasFor: () => null, sessionEnded: () => {}, replied: () => {}, isWorker: () => false, hold: (...a) => heldBelow.push(a), deliverHeld: () => { released += 1; } };
  r.heldPath = join(mkdtempSync(join(tmpdir(), 'casa-held-')), 'team-state-held.json');
  r.updating = 'u1';
  assert.equal(r.launch(node, [{ type: 'text', text: '[team] worker done' }], true), null);
  assert.ok(!r.live(M));
  assert.equal(r.readHeld().length, 1, 'on disk, so a restart delivers it');
  const w = { sid: SID2, cwd: proj, role: 'worker', parent: M };
  assert.equal(r.launch(w, 'x', false), null);
  assert.deepEqual(heldBelow, [[w, 'x', false]]);
  r.endUpdate();
  assert.equal(released, 1, 'the team starts what it held');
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

test('self_update: npm ci fails → nothing changed (no merge, live node_modules untouched), npm\'s last lines in the error and runner.log, stays up', async () => {
  const fr = fakeRun({ fail: 'npm' });
  const logFile = join(mkdtempSync(join(tmpdir(), 'casa-upd-log-')), 'runner.log');
  const { r, req, exits, frames } = await makeRunner(fr, { updateLogFile: logFile });
  assert.equal((await req('self_update')).data.started, true);
  await until(() => frames().some((f) => f.state === 'failed'));
  assert.ok(!fr.st.calls.some((c) => /merge --ff-only|reset/.test(c)), 'the checkout never moved');
  assert.equal(fr.st.head, OLD);
  assert.ok(lstatSync(join(fr.dir, 'node_modules')).isDirectory() && !lstatSync(join(fr.dir, 'node_modules')).isSymbolicLink(), 'node_modules is the same plain directory');
  for (const d of DEPS) assert.ok(existsSync(join(fr.dir, 'node_modules', d, 'package.json')), d);
  assert.deepEqual(readdirSync(join(fr.dir, '.deps')), [], 'the half-built install was removed');
  const f = frames().at(-1);
  assert.equal(f.state, 'failed');
  assert.match(f.error, /^npm ci failed in \.deps.* the live node_modules was not touched\n/);
  assert.match(f.error, /npm error syscall unlink$/, 'npm\'s own last line is in the error');
  assert.ok(f.error.length <= 1500);
  assert.equal(f.rolled_back, true, 'casa must not say "Rollback failed": nothing was left changed');
  assert.equal(f.rollback_error, null);
  assert.equal(f.to, OLD);
  assert.match(frames().find((x) => x.step === 'failed').text, /^Nothing changed; still on aaaaaaa; node_modules checked: @anthropic-ai\/claude-agent-sdk, ws, zod import/);
  assert.deepEqual(exits, [], 'no restart: still on the old code');
  assert.equal(r.updating, null);
  assert.equal(r.hello().code.commit, OLD);
  // runner.log: the summary and npm's last 40 lines, not only a log file path.
  const log = readFileSync(logFile, 'utf8');
  assert.match(log, /\[runner\] update FAILED \(nothing left changed: old commit and node_modules checked\): npm ci failed/);
  assert.match(log, /\[npm\] npm error syscall unlink/);
  assert.match(log, /\[npm\] npm error line 13\n/);
  assert.ok(!/npm error line 12\n/.test(log), 'the last 40 lines, not all of them');
});

test('self_update: the smoke check fails → node_modules points back at the old install, reset --hard, checked; no restart', async () => {
  const fr = fakeRun({ fail: 'smoke' });
  const { req, exits, frames } = await makeRunner(fr);
  await req('self_update');
  await until(() => frames().some((f) => f.state === 'failed'));
  assert.ok(fr.st.calls.includes(`git reset --hard --quiet ${OLD}`));
  assert.equal(fr.st.calls.filter((c) => c.startsWith('npm ci')).length, 1, 'the rollback needs no npm');
  assert.equal(fr.st.head, OLD);
  const nm = lstatSync(join(fr.dir, 'node_modules'));
  assert.ok(nm.isDirectory() && !nm.isSymbolicLink(), 'the legacy directory is back in place');
  assert.ok(existsSync(join(fr.dir, 'node_modules', 'ws', 'package.json')));
  assert.equal(readdirSync(fr.dir).filter((n) => n.startsWith(LEGACY)).length, 0);
  assert.match(frames().at(-1).error, /SyntaxError/);
  assert.equal(frames().at(-1).rolled_back, true);
  assert.match(frames().find((x) => x.step === 'failed').text, /^Rolled back; still on aaaaaaa; node_modules checked/);
  assert.deepEqual(exits, []);
});

test('self_update: already in the link layout: the old install is never touched; a failure points the link back to it', async () => {
  const fr = fakeRun({ fail: 'smoke' });
  // Convert the fixture to the new layout first (what a previous update leaves).
  const d = new Deps({ dir: fr.dir, run: fr.run });
  await d.ensure();
  const before = readlinkSync(join(fr.dir, 'node_modules'));
  const { req, frames } = await makeRunner(fr);
  await req('self_update');
  await until(() => frames().some((f) => f.state === 'failed'));
  assert.equal(readlinkSync(join(fr.dir, 'node_modules')), before, 'pointed back at the old install');
  assert.ok(existsSync(join(fr.dir, before, 'ws', 'package.json')));
  assert.equal(frames().at(-1).rolled_back, true);
});

test('self_update: an unchanged lockfile reuses its install: no npm at all', async () => {
  const fr = fakeRun({ lock: LOCK_OLD });
  await new Deps({ dir: fr.dir, run: fr.run }).ensure();
  const link = readlinkSync(join(fr.dir, 'node_modules'));
  fr.st.npm = 0;
  const { req, exits, frames } = await makeRunner(fr);
  await req('self_update');
  await until(() => exits.length);
  assert.equal(fr.st.npm, 0);
  assert.match(frames().find((x) => x.step === 'npm').text, /^Dependencies unchanged; reusing \.deps/);
  assert.equal(readlinkSync(join(fr.dir, 'node_modules')), link);
});

test('self_update: a legacy node_modules that cannot be moved aside (a running claude.exe) aborts BEFORE any change, saying so', async () => {
  const fr = fakeRun();
  fr.fs = { ...fsp, rename: async (a, b) => { if (a === join(fr.dir, 'node_modules')) { const e = new Error('EPERM: operation not permitted, rename'); e.code = 'EPERM'; throw e; } return fsp.rename(a, b); } };
  const { req, frames, exits } = await makeRunner(fr);
  await req('self_update');
  await until(() => frames().some((f) => f.state === 'failed'));
  assert.ok(!fr.st.calls.some((c) => /merge --ff-only|reset/.test(c)));
  assert.ok(lstatSync(join(fr.dir, 'node_modules')).isDirectory() && !lstatSync(join(fr.dir, 'node_modules')).isSymbolicLink());
  const f = frames().at(-1);
  assert.match(f.error, /plain directory \(the old layout\) and could not be moved aside \(EPERM\).*Nothing was changed/);
  assert.match(f.error, /repair-node-modules\.ps1/);
  assert.equal(f.rolled_back, true);
  assert.deepEqual(exits, []);
});

test('self_update: a broken node_modules is named in the "needs a hand" message; a failed fetch changes nothing', async () => {
  // The Work PC after 2026-12-09: a plain node_modules with ws gone.
  const fr = fakeRun({ fail: 'npm', deps: ['@anthropic-ai/claude-agent-sdk', 'zod'] });
  const { req, frames, exits } = await makeRunner(fr);
  await req('self_update');
  await until(() => frames().some((f) => f.state === 'failed'));
  const f = frames().at(-1);
  assert.equal(f.rolled_back, false);
  assert.match(f.rollback_error, /runner\/node_modules is missing ws \(ERR_MODULE_NOT_FOUND\)/);
  const text = frames().find((x) => x.step === 'failed').text;
  assert.match(text, /^ROLLBACK FAILED: runner\/node_modules is missing ws \(ERR_MODULE_NOT_FOUND\)\. The runner is still running aaaaaaa from memory, but needs a hand before its next restart: run `node src\/deps\.mjs repair`/);
  assert.deepEqual(exits, []);

  const nf = fakeRun({ fail: 'fetch' });
  const h = await makeRunner(nf);
  await h.req('self_update');
  await until(() => h.frames().some((x) => x.state === 'failed'));
  assert.ok(!nf.st.calls.some((c) => /merge --ff-only|reset|npm/.test(c)));
  assert.match(h.frames().at(-1).error, /could not resolve host/);
  assert.equal(h.frames().at(-1).rolled_back, true, 'a failed fetch is not a failed rollback');
});

test('self_update: a second request while one runs is refused', async () => {
  const fr = fakeRun();
  let release;
  const gate = new Promise((r) => { release = r; });
  const slow = async (cmd, args, o) => { if (cmd === 'npm') await gate; return fr.run(cmd, args, o); };
  const { req, exits } = await makeRunner({ ...fr, run: slow });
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
  writeFileSync(join(seed, 'runner', 'package-lock.json'), LOCK_OLD);
  git(seed, 'add', '.'); git(seed, 'commit', '-q', '-m', 'one');
  git(seed, 'remote', 'add', 'origin', origin); git(seed, 'push', '-q', 'origin', 'main');
  const box = join(base, 'box');
  execFileSync('git', ['clone', '-q', origin, box], { env: GIT_ENV });
  const old = git(box, 'rev-parse', 'HEAD');
  writeFileSync(join(seed, 'runner', 'new.txt'), 'x\n');
  writeFileSync(join(seed, 'runner', 'package-lock.json'), LOCK_NEW);
  git(seed, 'add', '.'); git(seed, 'commit', '-q', '-m', 'two'); git(seed, 'push', '-q', 'origin', 'main');
  const head = git(seed, 'rev-parse', 'HEAD');

  const real = makeRun({ env: GIT_ENV });
  const calls = [];
  const tools = fakeTools({ npm: 0, npmCwd: [] });
  const run = (cmd, args, o) => { calls.push(cmd); return cmd === 'git' ? real(cmd, args, o) : tools(cmd, args, o); };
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
  // The lockfile npm installed from is origin/main's, read out of git before the merge.
  const inst = resolve(join(box, 'runner'), readlinkSync(join(box, 'runner', 'node_modules')), '..');
  assert.equal(readFileSync(join(inst, 'package-lock.json'), 'utf8'), LOCK_NEW);
  // The link and the install dir are untracked: the checkout is still clean.
  assert.equal((await u.check()).dirty, false);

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

// ------------------------------------------------------- op pause (pause1) ---
const SID4 = '88888888-8888-4888-8888-888888888888';
const queued = (r, sid) => (r.live(sid)?.queue ?? []).map((m) => (typeof m.message.content === 'string' ? m.message.content : m.message.content.map((b) => b.text ?? '').join('')));
const textsTo = (sdk, sid) => sdk.calls.prompts.filter((p) => p.session_id === sid).map((p) => (typeof p.message.content === 'string' ? p.message.content : p.message.content.map((b) => b.text ?? '').join('')));

/** A turn that starts a tool call and holds it until released (or the session is interrupted). */
function toolTurn() {
  const t = { release: null, started: 0, texts: [] };
  t.script = async function* (msg) {
    const text = typeof msg.message.content === 'string' ? msg.message.content : msg.message.content.map((b) => b.text ?? '').join('');
    t.texts.push(text);
    if (text === 'say hi' || text.startsWith('[runner update]')) {
      yield { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'ok' }] } };
      yield { type: 'result', subtype: 'success', num_turns: 1 };
      return;
    }
    t.started += 1;
    const id = `tu-${t.started}`;
    yield { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'make' } }] } };
    await new Promise((r) => { t.release = r; });
    yield { type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'done' }] } };
    yield { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text: `Reply to: ${text}` }] } };
    yield { type: 'result', subtype: 'success', num_turns: 1 };
  };
  return t;
}

test('pause1: advertised; every mid-turn session gets the notice as a queued message; nothing refused (a new session starts and is told it is young); hello and frames carry the deadline', async () => {
  const fr = fakeRun();
  const turn = slowTurn();
  const { r, req, link, sdk } = await makeRunner(fr, { sdk: fakeSdk({ script: turn.script }), drainPollMs: 10 });
  link.emit('ready', { type: 'welcome', features: ['pause1'] });
  assert.ok(r.hello().features.includes('pause1'));
  assert.equal(r.hello().pause, null);
  assert.equal((await req('start', { sid: SID2, project: 'proj', mode: 'default', content: 'long job' })).ok, true);
  await until(() => turn.started === 1);
  const on = await req('pause', { on: true, update: true, minutes: 10, by: 'devon' });
  assert.equal(on.ok, true, on.error);
  const v = on.data.pause;
  assert.equal(v.on, true);
  assert.equal(v.minutes, 10);
  assert.equal(v.deadline - v.since, 10 * 60_000);
  assert.equal(v.waiting, 1);
  assert.equal(v.by, 'devon');
  // The notice: on its stream and queued into the session (not an interrupt).
  await until(() => queued(r, SID2).some((t) => t.startsWith('[runner update] The runner updates in ~10 min. Commit and push your work-in-progress')));
  assert.ok(link.durable.some((f) => f.sid === SID2 && f.e?.k === 'user' && f.e.by === 'runner' && /end your turn when you reach a safe point/.test(f.e.text)));
  assert.equal(sdk.calls.interrupts, 0);
  // Nothing refused: a NEW session starts, and is told it is young.
  const st = await req('start', { sid: SID3, project: 'proj', mode: 'default', content: 'another job' });
  assert.equal(st.ok, true, st.error);
  await until(() => queued(r, SID3).some((t) => /Start your task as usual and commit as you go/.test(t)));
  await until(() => link.sent.some((f) => f.type === 'pause' && f.pause?.waiting === 2));
  assert.equal(r.hello().pause.waiting, 2);
  assert.equal(r.updating, null);
  const off = await req('pause', { on: false });
  assert.equal(off.data.cancelled, true);
  assert.equal(r.pauseState, null);
  turn.release(); turn.release();
  for (const s of r.sessions.values()) s.close();
});

test('pause update early: the FIRST moment no session is mid-turn the update runs (well before the deadline); exits 42', async () => {
  const fr = fakeRun();
  const turn = slowTurn();
  const { r, req, exits, frames } = await makeRunner(fr, { sdk: fakeSdk({ script: turn.script }), drainPollMs: 10 });
  assert.equal((await req('start', { sid: SID2, project: 'proj', mode: 'default', content: 'job' })).ok, true);
  await until(() => turn.started === 1);
  assert.equal((await req('pause', { on: true, update: true, by: 'devon' })).ok, true);
  await new Promise((res) => setTimeout(res, 40));
  assert.equal(r.updating, null, 'not while a turn runs');
  turn.release();
  // The notice queued behind the turn runs as its own short turn; then nothing is mid-turn.
  await until(() => turn.started === 2);
  turn.release();
  await until(() => exits.length);
  assert.equal(exits[0], EXIT_UPDATED);
  assert.match(frames()[0].text, /^Pause: no session was mid-turn after \d+ min; updating now \(asked by devon\)/);
  assert.equal(r.pauseState, null);
});

test('pause when already idle: the update starts in the same request; nobody is messaged', async () => {
  const fr = fakeRun();
  const { r, req, exits, sdk } = await makeRunner(fr);
  assert.equal((await req('start', { sid: SID2, project: 'proj', mode: 'default', content: 'say hi' })).ok, true);
  await until(() => r.live(SID2)?.status === 'idle');
  const on = await req('pause', { on: true, update: true });
  assert.equal(on.ok, true, on.error);
  assert.equal(on.data.pause, null);
  assert.equal(on.data.update.started, true);
  assert.ok(!textsTo(sdk, SID2).some((t) => t.startsWith('[runner update]')));
  await until(() => exits.length);
});

test('pause deadline: a session still mid-turn is stopped at a safe point (its tool call gets the grace, then the SDK interrupt), the update proceeds, and the next process resumes it told why', async () => {
  const fr = fakeRun();
  const turn = toolTurn();
  const dir = mkdtempSync(join(tmpdir(), 'casa-pause-'));
  const cfg = { ...config, resumeStateFile: join(dir, 'resume-state.json') };
  const { r, req, link, exits, frames, sdk } = await makeRunner(fr, { sdk: fakeSdk({ script: turn.script }), drainPollMs: 10, pauseMinuteMs: 60, pauseGraceMs: 80, config: cfg });
  assert.equal(r.pausedPath, join(dir, 'resume-state-paused.json'));
  assert.equal((await req('start', { sid: SID2, project: 'proj', mode: 'default', content: 'long build' })).ok, true);
  await until(() => turn.started === 1 && r.live(SID2)?.tools.size === 1);
  const t0 = Date.now();
  assert.equal((await req('pause', { on: true, update: true, minutes: 1, by: 'devon' })).ok, true);
  await until(() => exits.length, 4000);
  assert.ok(Date.now() - t0 >= 60 + 80 - 15, 'the deadline, then the tool call\'s grace');
  assert.equal(sdk.calls.interrupts >= 1, true, 'stopped through the SDK interrupt');
  assert.ok(link.durable.some((f) => f.sid === SID2 && f.e?.k === 'note' && /Stopped for the runner update \(paused for runner update\)/.test(f.e.text)));
  assert.match(frames()[0].text, /^Pause: the 1-min deadline passed with 1 session mid-turn; stopping it at a safe point and updating now \(asked by devon\)/);
  const saved = JSON.parse(readFileSync(r.pausedPath, 'utf8'));
  assert.deepEqual(saved.entries.map((e) => [e.sid, e.kind, e.cwd]), [[SID2, 'session', proj]]);
  turn.release();

  // The next process resumes it once, in its own session, saying why.
  const sdk2 = fakeSdk();
  const link2 = fakeLink();
  const r2 = new Runner({ config: cfg, sdk: sdk2, z: fakeZ, link: link2, readToken: () => TOKEN, parentEnv: { PATH: '/bin', HOME: root }, log: () => {} });
  assert.equal(r2.pausedPath, r.pausedPath);
  await r2.resumeLostWorkers();
  assert.deepEqual(r2.pausedResumed, [{ sid: SID2, resumed: true }]);
  const q = sdk2.calls.queries.find((x) => x.options.resume === SID2);
  assert.ok(q, 'resumed from its transcript');
  await until(() => textsTo(sdk2, SID2).some((t) => /^\[runner update\] The casa runner on this machine updated .*your turn was stopped at a safe point for it \(paused for runner update\)/.test(t)));
  assert.ok(!existsSync(r.pausedPath), 'resumed once: the record is gone');
  for (const s of r2.sessions.values()) s.close();
  const r3 = new Runner({ config: cfg, sdk: fakeSdk(), z: fakeZ, link: fakeLink(), readToken: () => TOKEN, parentEnv: { PATH: '/bin', HOME: root }, log: () => {} });
  await r3.resumeLostWorkers();
  assert.deepEqual(r3.pausedResumed, []);
});

test('pause cancel: no update; a session told to stop is told to carry on', async () => {
  const fr = fakeRun();
  const turn = slowTurn();
  const { r, req, exits, sdk, link } = await makeRunner(fr, { sdk: fakeSdk({ script: turn.script }), drainPollMs: 10, pauseMinuteMs: 50 });
  link.emit('ready', { type: 'welcome', features: ['pause1'] });
  assert.equal((await req('start', { sid: SID2, project: 'proj', mode: 'default', content: 'job' })).ok, true);
  await until(() => turn.started === 1);
  assert.equal((await req('pause', { on: true, update: true, minutes: 2 })).ok, true);
  const off = await req('pause', { on: false });
  assert.deepEqual(off.data, { cancelled: true, pause: null });
  assert.ok(link.sent.some((f) => f.type === 'pause' && f.pause === null));
  await until(() => queued(r, SID2).some((t) => /^\[runner update\] The runner update was cancelled\. Carry on/.test(t)));
  // Past the old deadline: nothing happens.
  await new Promise((res) => setTimeout(res, 150));
  assert.equal(r.updating, null);
  assert.equal(exits.length, 0);
  assert.equal(sdk.calls.interrupts, 0);
  assert.ok(!fr.st.calls.some((c) => /fetch/.test(c)));
  assert.deepEqual((await req('pause', { on: false })).data, { cancelled: false, pause: null });
  turn.release(); turn.release(); turn.release();
  for (const s of r.sessions.values()) s.close();
});

test('pause refusals: dirty checkout (nothing changes), not on main, a drain on (and pause blocks drain), bad minutes, update:false, no updater', async () => {
  const dirty = ['runner/src/x.mjs'];
  const fr = fakeRun({ dirty });
  const { r, req } = await makeRunner(fr);
  assert.equal((await req('start', { sid: SID2, project: 'proj', mode: 'default', content: 'say hi' })).ok, true);
  await until(() => r.live(SID2)?.status === 'idle');
  assert.match((await req('pause', { on: true, update: true })).error, /^pause not started: the update would be refused: .*x\.mjs/);
  assert.equal(r.pauseState, null);
  assert.ok(r.live(SID2), 'nothing was closed');
  dirty.length = 0;
  const fr2 = fakeRun({ branch: 'casa/x' });
  const b = await makeRunner(fr2);
  assert.match((await b.req('pause', { on: true })).error, /^pause not started: the update would be refused: .*main/);
  assert.equal((await req('drain', { on: true })).ok, true);
  assert.match((await req('pause', { on: true })).error, /a drain is on/);
  assert.equal((await req('drain', { on: false })).ok, true);
  assert.match((await req('pause', { on: true, minutes: 0 })).error, /minutes must be between 1 and 120/);
  assert.match((await req('pause', { on: true, minutes: 500 })).error, /minutes must be between 1 and 120/);
  assert.match((await req('pause', { on: true, update: false })).error, /only for an update/);
  const turn = slowTurn();
  const c = await makeRunner(fakeRun(), { sdk: fakeSdk({ script: turn.script }) });
  assert.equal((await c.req('start', { sid: SID4, project: 'proj', mode: 'default', content: 'job' })).ok, true);
  await until(() => turn.started === 1);
  assert.equal((await c.req('pause', { on: true })).ok, true);
  assert.match((await c.req('drain', { on: true })).error, /a pause for an update is on/);
  assert.equal((await c.req('pause', { on: true })).data.already, true);
  assert.equal((await c.req('pause', { on: false })).data.cancelled, true);
  turn.release(); turn.release();
  const plain = new Runner({ config, sdk: fakeSdk(), z: fakeZ, link: fakeLink(), readToken: () => TOKEN, parentEnv: { PATH: '/bin', HOME: root }, log: () => {} });
  assert.ok(!plain.hello().features.includes('pause1'));
  await assert.rejects(plain.handle('pause', { on: true }), /cannot update itself/);
  for (const x of [...r.sessions.values(), ...c.r.sessions.values()]) x.close();
});

test('pause: the update refused at the idle moment turns the pause off and says so', async () => {
  const dirty = [];
  const fr = fakeRun({ dirty });
  const turn = slowTurn();
  const { r, req, link, exits, frames } = await makeRunner(fr, { sdk: fakeSdk({ script: turn.script }), drainPollMs: 10 });
  link.emit('ready', { type: 'welcome', features: ['pause1'] });
  assert.equal((await req('start', { sid: SID2, project: 'proj', mode: 'default', content: 'job' })).ok, true);
  await until(() => turn.started === 1);
  assert.equal((await req('pause', { on: true })).ok, true);
  dirty.push('runner/src/y.mjs');
  turn.release();
  await until(() => turn.started === 2);
  turn.release();
  await until(() => frames().some((f) => f.state === 'failed'));
  assert.match(frames().find((f) => f.state === 'failed').text, /^Pause ended: the update was refused: .*y\.mjs/);
  assert.equal(r.pauseState, null);
  assert.equal(r.updating, null);
  assert.equal(r.hello().pause.on, false);
  assert.match(r.hello().pause.error, /y\.mjs/);
  assert.equal(exits.length, 0);
  for (const s of r.sessions.values()) s.close();
});

test('pause deadline with a team: a worker mid-tool is stopped at a safe point, marked, and after the restart resumed as "runner updated; resumed" with its manager told', async () => {
  const { makeRepo } = await import('./git-repo.mjs');
  const { base, repo } = makeRepo();
  const wt = join(base, 'wt-w1');
  git(repo, 'worktree', 'add', '-q', '-b', 'casa/w1', wt);
  const statePath = join(base, 'team-state.json');
  const M = 'aaaaaaaa-1111-4111-8111-111111111111';
  const W = 'bbbbbbbb-2222-4222-8222-222222222222';
  writeFileSync(statePath, JSON.stringify({ v: 1, nodes: [
    { sid: M, parent: null, root: M, depth: 0, role: 'manager', project: 'p', state: 'working', scope: [''], cwd: repo, repo: { top: repo } },
    { sid: W, parent: M, root: M, depth: 1, role: 'worker', title: 'build it', project: 'p', scope: [''], cwd: wt, worktree: wt, branch: 'casa/w1',
      budget: { minutes: 90, units: 4_000_000 }, usage: { units: 0 }, started: Date.now(), state: 'working', account: 'personal',
      restartResumes: [Date.now() - 1000, Date.now() - 2000, Date.now() - 3000] },
  ] }));
  const tcfg = parseConfig(JSON.stringify({
    runner: 'testrun', account: 'personal', machine: 'TEST', casa: 'wss://x.invalid/', secretFile: '/dev/null', tokenFile: '/dev/null',
    configDir: join(base, 'cfg'), projects: [{ name: 'p', path: repo }], worktreeRoot: join(base, 'worktrees'), teamStateFile: statePath,
  }));
  const fr = fakeRun();
  const turn = toolTurn();
  const { r, req, exits } = await makeRunner(fr, { sdk: fakeSdk({ script: turn.script }), config: tcfg, drainPollMs: 10, pauseMinuteMs: 40, pauseGraceMs: 40, wakeDebounceMs: 1 });
  // The seed file reads as a restart to this first process: the worker is running again here.
  Object.assign(r.team.get(W), { state: 'working', detail: null });
  delete r.team.get(W).restartLost;
  r.launch(r.team.get(W), [{ type: 'text', text: 'long build' }], true);
  await until(() => r.live(W)?.tools.size === 1);
  assert.equal((await req('pause', { on: true, update: true, minutes: 1 })).ok, true);
  // The worker was told, as a queued message.
  await until(() => queued(r, W).some((t) => t.startsWith('[runner update] The runner updates in ~')));
  await until(() => exits.length, 4000);
  const saved = JSON.parse(readFileSync(statePath, 'utf8')).nodes.find((n) => n.sid === W);
  assert.equal(saved.state, 'working');
  assert.equal(saved.updateRestart.reason, 'paused for runner update');
  turn.release();

  const sdk2 = fakeSdk();
  const r2 = new Runner({ config: tcfg, sdk: sdk2, z: fakeZ, link: fakeLink(), readToken: () => TOKEN, log: () => {}, parentEnv: { PATH: process.env.PATH, HOME: tmpdir() }, wakeDebounceMs: 1 });
  assert.match(r2.team.get(W).detail, /the runner updated while this was running \(paused for runner update\)/);
  // Three crash restarts today already: an update does not count against that cap.
  assert.deepEqual(await r2.resumeLostWorkers(), [{ sid: W, resumed: true }]);
  const wq = sdk2.calls.queries.find((q) => q.options.resume === W);
  assert.ok(wq);
  assert.equal(wq.options.cwd, wt);
  await until(() => sdk2.calls.prompts.some((p) => p.session_id === W && /^\[runner update\] The casa runner on this machine updated/.test(p.message.content[0].text)));
  await until(() => sdk2.calls.prompts.some((p) => p.session_id === M && /^\[team\] Updates from your workers:\n- bbbbbbbb \(build it\) runner updated; resumed \(paused for runner update\)/.test(p.message.content[0].text)));
  for (const x of r2.sessions.values()) x.close('closed');
  r.team.stopAll(); r2.team.stopAll();
});

// ---------------------------------------- woken while the runner updates ---
/** M (top manager) > S (sub-manager) > W (worker), none with an open session, and a runner over them whose npm step waits for `gate.open()`. */
async function teamOf3({ fail = null, script } = {}) {
  const { makeRepo } = await import('./git-repo.mjs');
  const { base, repo } = makeRepo();
  const ids = { M: 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa', S: 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb', W: 'cccccccc-1111-4111-8111-cccccccccccc' };
  const statePath = join(base, 'team-state.json');
  const node = (sid, parent, depth, role, title, state) => ({ sid, parent, root: ids.M, depth, role, title, project: 'p', scope: [''], cwd: repo, repo: { top: repo }, state,
    budget: { minutes: 90, units: 4_000_000 }, usage: { units: 0 }, started: Date.now(), account: 'personal' });
  writeFileSync(statePath, JSON.stringify({ v: 2, nodes: [
    node(ids.M, null, 0, 'manager', 'top', 'idle'), node(ids.S, ids.M, 1, 'manager', 'sub', 'done'), node(ids.W, ids.S, 2, 'worker', 'build it', 'done'),
  ] }));
  const cfg = parseConfig(JSON.stringify({
    runner: 'testrun', account: 'personal', machine: 'TEST', casa: 'wss://x.invalid/', secretFile: '/dev/null', tokenFile: '/dev/null',
    configDir: join(base, 'cfg'), projects: [{ name: 'p', path: repo }], worktreeRoot: join(base, 'worktrees'), teamStateFile: statePath,
  }));
  const fr = fakeRun({ fail });
  const inner = fr.run;
  const gate = { reached: false, open: null };
  const opened = new Promise((res) => { gate.open = res; });
  fr.run = async (cmd, args, o) => { if (cmd === 'npm') { gate.reached = true; await opened; } return inner(cmd, args, o); };
  const one = await makeRunner(fr, { sdk: fakeSdk({ script }), config: cfg, wakeDebounceMs: 1 });
  const next = () => {
    const sdk = fakeSdk();
    const r = new Runner({ config: cfg, sdk, z: fakeZ, link: fakeLink(), readToken: () => TOKEN, log: () => {}, parentEnv: { PATH: process.env.PATH, HOME: tmpdir() }, wakeDebounceMs: 1 });
    return { r, sdk };
  };
  const startUpdate = async () => {
    assert.equal((await one.req('self_update', {})).ok, true);
    await until(() => gate.reached);
    assert.ok(one.r.updating);
  };
  return { ...one, ...ids, statePath, gate, startUpdate, next, disk: () => JSON.parse(readFileSync(statePath, 'utf8')) };
}
const told = (sdk, sid) => sdk.calls.prompts.filter((p) => p.session_id === sid).map((p) => p.message.content.map((b) => b.text).join('\n'));
const pause = (ms) => new Promise((res) => setTimeout(res, ms));
const closeAll = (...rs) => { for (const r of rs) { for (const s of r.sessions.values()) s.close('closed'); r.team.stopAll(); } };

test('WOKEN MID-UPDATE (homepc 2026-12-26): a worker\'s report wakes its SUB-manager while the update runs: no crash, the news is on disk, and the next process delivers it once', async () => {
  const t = await teamOf3();
  await t.startUpdate();
  // An uncaught throw in the wake timer fails this test, as it ended the runner.
  t.r.team.tell(t.r.team.get(t.W), { kind: 'report', text: 'reported done: built' });
  t.r.team.tell(t.r.team.get(t.S), { kind: 'report', text: 'reported done: sub finished' });
  assert.equal(t.disk().inbox[t.S].length, 1, 'on disk at once: an exit follows');
  await pause(40);
  assert.equal(t.sdk.calls.queries.length, 0, 'no session started');
  t.gate.open();
  await until(() => t.exits.length);
  assert.equal(t.disk().inbox[t.S].length, 1);
  assert.equal(t.disk().inbox[t.M].length, 1);

  const n = t.next();
  await n.r.resumeLostWorkers();
  await until(() => told(n.sdk, t.S).length && told(n.sdk, t.M).length);
  assert.match(told(n.sdk, t.S)[0], /^\[team\] Updates from your workers:\n- cccccccc \(build it\) reported done: built/);
  assert.match(told(n.sdk, t.M)[0], /- bbbbbbbb \(sub\) reported done: sub finished/);
  await n.r.resumeLostWorkers();
  await pause(40);
  assert.equal(told(n.sdk, t.S).filter((x) => /reported done: built/.test(x)).length, 1, 'once');
  await until(() => !t.disk().inbox[t.S]);
  closeAll(t.r, n.r);
});

test('MESSAGED OR STARTED MID-UPDATE: a message to a closed worker and a worker\'s first start are held on their nodes, said so to the caller, and delivered by the next process', async () => {
  const t = await teamOf3();
  await t.startUpdate();
  t.r.team.setState(t.r.team.get(t.S), 'working'); // its manager, at work
  const w = t.r.team.get(t.W);
  const res = await t.r.team.messageWorker(w, { text: 'also fix the docs' });
  assert.equal(res.delivered, false);
  assert.match(res.held, /do not send it again/);
  assert.equal((await t.r.team.messageWorker(w, { text: 'and the tests' })).delivered, false);
  // A second worker whose very first start falls into the update.
  const N = 'dddddddd-1111-4111-8111-dddddddddddd';
  const fresh = { ...structuredClone(w), sid: N, title: 'new one', state: 'working', held: undefined, resumeTry: undefined };
  t.r.team.nodes.set(N, fresh);
  assert.equal(t.r.launch(fresh, [{ type: 'text', text: 'your brief' }], false, 'personal'), null);
  assert.equal(t.disk().nodes.find((x) => x.sid === N).held.length, 1);
  t.gate.open();
  await until(() => t.exits.length);

  const n = t.next();
  const out = await n.r.resumeLostWorkers();
  assert.deepEqual(out.map((x) => [x.sid, x.resumed]).sort(), [[t.S, true], [t.W, true], [N, true]].sort());
  await until(() => told(n.sdk, t.W).length && told(n.sdk, N).length);
  const got = told(n.sdk, t.W)[0];
  assert.match(got, /also fix the docs[\s\S]*and the tests[\s\S]*\[runner update\]/);
  assert.equal(told(n.sdk, N)[0], 'your brief', 'its brief alone, as a first start');
  assert.ok(!told(n.sdk, N).some((x) => /\[runner update\]/.test(x)));
  assert.ok(n.sdk.calls.queries.some((q) => q.options.resume === t.W));
  assert.ok(n.sdk.calls.queries.some((q) => q.options.sessionId === N && !q.options.resume), 'started, not resumed');
  assert.ok(![...n.r.team.nodes.values()].some((x) => x.held));
  await until(() => told(n.sdk, t.S).some((x) => /new one\) the runner restarted before it could start/.test(x)));
  closeAll(t.r, n.r);
});

test('WOKEN MID-UPDATE, and the update fails: nothing restarts, so this process delivers all of it', async () => {
  const t = await teamOf3({ fail: 'npm' });
  await t.startUpdate();
  t.r.team.tell(t.r.team.get(t.W), { kind: 'report', text: 'reported done: built' });
  const w2 = t.r.team.get(t.W);
  await t.r.team.messageWorker(w2, { text: 'one more thing' });
  await pause(20);
  assert.equal(t.sdk.calls.queries.length, 0);
  t.gate.open();
  await until(() => told(t.sdk, t.S).length && told(t.sdk, t.W).length);
  assert.match(told(t.sdk, t.S)[0], /reported done: built/);
  assert.match(told(t.sdk, t.W)[0], /one more thing/);
  assert.equal(t.exits.length, 0);
  assert.equal(t.r.updating, null);
  closeAll(t.r);
});

test('A WAKE THAT CANNOT START ITS SESSION never throws out of its timer: the news is kept, said once, and delivered when a start works', async () => {
  const t = await teamOf3();
  const { team } = t.r;
  const launch = team.o.launch;
  let tries = 0;
  team.o.wakeRetryMs = 5;
  team.o.launch = (...a) => { tries += 1; if (tries < 4) throw new Error('no account has room'); return launch(...a); };
  team.notice(t.S, 'a notice.');
  team.tell(team.get(t.W), { kind: 'report', text: 'reported done: built' });
  await until(() => told(t.sdk, t.S).length);
  assert.equal(tries, 4);
  assert.equal(told(t.sdk, t.S).length, 1);
  assert.match(told(t.sdk, t.S)[0], /reported done: built\n\[team\] a notice\./);
  assert.equal(t.link.durable.filter((f) => f.sid === t.S && f.e?.k === 'note' && /could not be delivered/.test(f.e.text)).length, 1);
  closeAll(t.r);
});
