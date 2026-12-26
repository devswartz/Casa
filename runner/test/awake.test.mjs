/*
 * Keep-awake (src/awake.mjs). The state machine runs here with a fake
 * inhibitor and fake timers; the PowerShell helper cannot run on this box,
 * so only its script and the child's handling are checked.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pickVictims } from '../src/procguard.mjs';
import { GRACE_MS, HELPER_PS, JobWatch, KeepAwake, LINGER_MS, encodePs, holdCli, keepAwakeFor, sessionWork, windowsInhibitor } from '../src/awake.mjs';
import { Runner } from '../src/runner.mjs';
import { parseConfig } from '../src/config.mjs';
import { TOKEN, fakeSdk, fakeZ } from './fake-sdk.mjs';

function rig(graceMs = 1000) {
  const calls = [];
  const logs = [];
  const timers = new Map();
  let n = 0;
  const inhibitor = { acquire: () => calls.push('acquire'), release: () => calls.push('release'), handOver: () => calls.push('handOver') };
  const k = new KeepAwake({
    inhibitor, graceMs, log: (m) => logs.push(m),
    timers: { set: (f, ms) => { const id = ++n; timers.set(id, { f, ms }); return id; }, clear: (id) => timers.delete(id) },
  });
  const fire = () => { const all = [...timers.values()]; timers.clear(); for (const t of all) t.f(); };
  return { k, calls, logs, timers, fire };
}

test('awake: idle -> busy acquires once; repeated busy is a no-op', () => {
  const { k, calls, logs } = rig();
  k.update(false);
  assert.deepEqual(calls, [], 'idle and not busy: nothing');
  k.update(true); k.update(true); k.update(true);
  assert.equal(k.state, 'busy');
  assert.deepEqual(calls, ['acquire']);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /holding the PC awake/);
});

test('awake: busy -> grace keeps holding; the grace timer releases; one log line per transition', () => {
  const { k, calls, logs, timers, fire } = rig(120_000);
  k.update(true);
  k.update(false);
  assert.equal(k.state, 'grace');
  assert.deepEqual(calls, ['acquire'], 'still held during the grace period');
  assert.equal([...timers.values()][0].ms, 120_000);
  k.update(false);
  assert.equal(timers.size, 1, 'a second idle does not restart the grace');
  fire();
  assert.equal(k.state, 'idle');
  assert.deepEqual(calls, ['acquire', 'release']);
  assert.equal(logs.length, 3);
  assert.match(logs[1], /normal sleep resumes in 120 s/);
  assert.match(logs[2], /released/);
});

test('awake: work again during grace cancels the release without re-acquiring', () => {
  const { k, calls, timers, fire, logs } = rig();
  k.update(true); k.update(false); k.update(true);
  assert.equal(k.state, 'busy');
  assert.equal(timers.size, 0);
  fire();
  assert.deepEqual(calls, ['acquire']);
  assert.match(logs.at(-1), /working again/);
  k.update(false); fire();
  k.update(true);
  assert.deepEqual(calls, ['acquire', 'release', 'acquire'], 'after a real release, new work acquires again');
});

test('awake: stop hands the hold over from busy or grace, never releases it; from idle it does nothing', () => {
  for (const seq of [[true], [true, false]]) {
    const { k, calls, timers } = rig();
    for (const b of seq) k.update(b);
    k.stop();
    assert.deepEqual(calls, ['acquire', 'handOver']);
    k.update(true);
    assert.deepEqual(calls, ['acquire', 'handOver'], 'a session still closing starts nothing');
    assert.equal(timers.size, 0);
    assert.equal(k.state, 'idle');
  }
  const { k, calls } = rig();
  k.stop();
  assert.deepEqual(calls, []);
});

test('awake: an inhibitor that throws is logged, not fatal', () => {
  const logs = [];
  const k = new KeepAwake({ inhibitor: { acquire: () => { throw new Error('no powershell'); }, release: () => {} }, log: (m) => logs.push(m) });
  k.update(true);
  assert.ok(logs.some((m) => /FAILED to hold the PC awake: no powershell/.test(m)));
  k.stop();
});

test('awake: only Windows gets a keeper; the default grace is about two minutes', () => {
  assert.equal(keepAwakeFor('linux'), null);
  assert.equal(keepAwakeFor('darwin'), null);
  assert.ok(keepAwakeFor('win32', { log: () => {} }) instanceof KeepAwake);
  assert.equal(GRACE_MS, 120_000);
});

test('awake: the helper asks for system-required only (never the display), and outlives the runner by a bounded time', () => {
  assert.match(HELPER_PS, /SetThreadExecutionState\(\[uint32\]2147483649\)/, 'ES_CONTINUOUS | ES_SYSTEM_REQUIRED');
  assert.equal(0x80000000 + 0x1, 2147483649);
  // ES_DISPLAY_REQUIRED is 0x2: no value with it set appears.
  assert.doesNotMatch(HELPER_PS, /2147483650|2147483651|0x80000002|0x80000003/);
  assert.match(HELPER_PS, /WaitForExit\(\)[\s\S]*Start-Sleep -Seconds \{LINGER\}\s+exit 0/);
  assert.ok(LINGER_MS >= 3 * 60_000 && LINGER_MS <= 10 * 60_000);
  assert.ok(![...HELPER_PS].some((c) => c.charCodeAt(0) > 127), 'ASCII only');
  assert.equal(Buffer.from(encodePs('ab'), 'base64').toString('utf16le'), 'ab');
});

test('awake: the Windows inhibitor spawns one hidden helper, ends it by killing it, and logs an unexpected exit', () => {
  const spawned = [];
  const killed = [];
  const logs = [];
  const sp = (cmd, args, opts) => {
    const c = new EventEmitter();
    c.pid = 4242 + spawned.length;
    c.stdout = new EventEmitter(); c.stderr = new EventEmitter();
    spawned.push({ cmd, args, opts, c });
    return c;
  };
  const inh = windowsInhibitor({ spawn: sp, log: (m) => logs.push(m), pid: 777, kill: (p) => killed.push(p) });
  inh.acquire(); inh.acquire();
  assert.equal(spawned.length, 1);
  const { cmd, args, opts, c } = spawned[0];
  assert.equal(cmd, 'cmd.exe');
  assert.deepEqual(args.slice(0, 5), ['/d', '/c', 'start', '/b', 'powershell.exe'], 'a grandchild: Node\'s job object kills its own children with the runner');
  assert.ok(args.join(' ').length < 8000, 'cmd takes 8191 characters');
  assert.equal(opts.windowsHide, true);
  assert.ok(args.includes('-NoProfile') && args.includes('-EncodedCommand'));
  const script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
  assert.match(script, /GetProcessById\(777\)/);
  assert.match(script, /Start-Sleep -Seconds 300\b/);
  assert.ok(!opts.detached, 'Windows PowerShell runs nothing without a console');
  assert.equal(opts.stdio[0], 'ignore');
  c.stdout.emit('data', 'held 5151\r\n');
  c.emit('exit', 0);   // cmd is done; the helper lives on
  assert.ok(logs.some((m) => /accepted the request \(helper pid 5151\)/.test(m)));
  inh.handOver();
  assert.equal(spawned.length, 1, 'handing over starts nothing');
  assert.ok(!killed.length && inh.held);
  inh.release();
  assert.deepEqual(killed, [5151]);
  assert.equal(inh.held, false);
  c.emit('close', 0);
  assert.equal(logs.filter((m) => /unexpectedly/.test(m)).length, 0, 'a requested exit is not news');
  inh.acquire();
  const c2 = spawned[1].c;
  c2.stdout.emit('data', 'refused\r\n');
  c2.emit('close', 0);
  assert.ok(logs.some((m) => /helper ended unexpectedly \(Windows refused the request\)/.test(m)));
  assert.equal(inh.held, false);
  inh.handOver();
  assert.equal(spawned.length, 3, 'a helper that had died is replaced before the runner goes');
  inh.release();
  spawned[2].c.stdout.emit('data', 'held 6161\r\n');
  assert.deepEqual(killed, [5151, 6161], 'released while still starting: ended as soon as its pid is known');
});

test('awake: the helper is nothing the startup cleanup, the worker reaper or a session would take for a leftover', () => {
  let cmd;
  windowsInhibitor({ pid: 777, log: () => {}, spawn: (c, a) => { cmd = [c, ...a].join(' '); return Object.assign(new EventEmitter(), { pid: 50 }); } }).acquire();
  // casa-runner.ps1 Stop-OldRunners: node.exe with main.mjs on its command line.
  const ps1 = readFileSync(new URL('../windows/casa-runner.ps1', import.meta.url), 'utf8');
  assert.match(ps1, /Win32_Process -Filter "Name = 'node\.exe'"[\s\S]{0,120}main\\\.mjs/);
  assert.doesNotMatch(cmd, /node\.exe|main\.mjs|casa-runner|worktrees/);
  // The old runner (777) is gone; the new one (900) reaps its worker 901 by tree and by worktree.
  const procs = [{ pid: 900, ppid: 800, started: 2000, cmd: 'node main.mjs' }, { pid: 901, ppid: 900, started: 3000, cmd: 'claude.exe' }, { pid: 902, ppid: 901, started: 4000, cmd: 'vite' }, { pid: 50, ppid: 777, started: 1000, cmd }];
  assert.deepEqual([...pickVictims(procs, { pid: 901, self: true, dir: 'C:\\Users\\d\\worktrees\\proj\\abc', protect: [900, 800], platform: 'win32' })].sort(), [901, 902]);
});

test('awake: a hold by hand says when Windows accepted it, and fails visibly', async () => {
  const start = (args, act) => {
    const c = Object.assign(new EventEmitter(), { pid: 9, stdout: new EventEmitter(), stderr: new EventEmitter() });
    const said = []; let script;
    const p = holdCli(args, { platform: 'win32', pid: 5, out: (m) => said.push(m), spawn: (_c, a) => { script = Buffer.from(a.at(-1), 'base64').toString('utf16le'); return c; } });
    act?.(c);
    return p.then((code) => ({ code, said: said.join(' '), script }));
  };
  const ok = await start(['hold', '20'], (c) => c.stdout.emit('data', 'held 77\r\n'));
  assert.equal(ok.code, 0);
  assert.match(ok.said, /20 min \(helper pid 77/);
  assert.match(ok.script, /Start-Sleep -Seconds 1200\b/);
  const no = await start(['hold'], (c) => { c.stdout.emit('data', 'refused\r\n'); c.emit('close', 0); });
  assert.equal(no.code, 1);
  assert.match(no.said, /NOT held.*refused/);
  for (const bad of ['0', '121', 'x']) assert.equal((await start(['hold', bad])).code, 64);
  assert.equal(await holdCli(['hold'], { platform: 'linux', out: () => {} }), 1);
});

test('awake: an update under way holds the PC though its sessions are already closed', () => {
  const { r, seen } = awakeRig({ keepAwakeManagers: false });
  r.updating = 'u1';
  r.noteBusy();
  assert.equal(seen.at(-1)[0], true);
  assert.match(seen.at(-1)[2], /a runner update/);
  r.updating = null;
  r.noteBusy();
  assert.equal(seen.at(-1)[0], false);
});

test('awake: the runner reports busy while a session is mid-turn and idle once its turn ends', async () => {
  const root = mkdtempSync(join(tmpdir(), 'casa-awake-'));
  const proj = join(root, 'proj');
  mkdirSync(proj);
  const config = parseConfig(JSON.stringify({
    runner: 'homepc', account: 'personal', machine: 'TEST', casa: 'wss://example.invalid/x',
    secretFile: '/dev/null', tokenFile: '/dev/null', configDir: join(root, 'cfg'), projects: [{ name: 'proj', path: proj }],
  }));
  const link = Object.assign(new EventEmitter(), { durable: [], sent: [] });
  link.sendDurable = (f) => link.durable.push(f);
  link.send = (f) => link.sent.push(f);
  const seen = [];
  const r = new Runner({ config, sdk: fakeSdk(), z: fakeZ, link, readToken: () => TOKEN, parentEnv: { PATH: '/bin', HOME: root }, log: () => {}, awake: { update: (b) => seen.push(b) } });
  const SID = '44444444-4444-4444-8444-444444444444';
  link.emit('frame', { type: 'req', rid: 'a', op: 'start', args: { sid: SID, project: 'proj', mode: 'default', content: [{ type: 'text', text: 'hi' }], title: 't' } });
  const t0 = Date.now();
  while (!link.durable.some((f) => f.e?.k === 'status' && f.e.status === 'idle')) { if (Date.now() - t0 > 2000) throw new Error('timeout'); await new Promise((x) => setTimeout(x, 5)); }
  assert.ok(seen.includes(true), 'busy as soon as the session exists (starting)');
  assert.equal(seen.at(-1), false, 'idle once the turn ended');
  r.sessions.get(SID)?.close();
});

test('awake: a manager open holds the PC with nothing running; releasing needs the grace; stop hands over', () => {
  const calls = [];
  const timers = { set: (f) => { calls.push('timer'); return { f }; }, clear: () => calls.push('clear') };
  const inhibitor = { acquire: () => calls.push('acquire'), release: () => calls.push('release'), handOver: () => calls.push('handOver') };
  const k = new KeepAwake({ inhibitor, log: () => {}, timers });
  k.update(false, true);
  assert.deepEqual(calls, ['acquire']);
  k.update(false, true);
  assert.deepEqual(calls, ['acquire'], 'steady hold is a no-op');
  k.update(true, true); k.update(false, true);
  assert.equal(k.state, 'hold');
  assert.equal(calls.filter((c) => c === 'acquire').length, 1, 'one hold throughout');
  k.update(false, false);
  assert.equal(k.state, 'grace');
  k.update(false, true);
  assert.equal(k.state, 'hold', 'a manager reopening cancels the grace');
  k.stop();
  assert.equal(calls.at(-1), 'handOver');
  assert.equal(k.state, 'idle');
});

test('awake: the runner holds for an open manager only when keepAwakeManagers is on', () => {
  const mk = (extra) => {
    const root = mkdtempSync(join(tmpdir(), 'casa-awake-'));
    const proj = join(root, 'proj');
    mkdirSync(proj);
    const config = parseConfig(JSON.stringify({
      runner: 'homepc', account: 'personal', machine: 'TEST', casa: 'wss://example.invalid/x',
      secretFile: '/dev/null', tokenFile: '/dev/null', configDir: join(root, 'cfg'), projects: [{ name: 'proj', path: proj }], ...extra,
    }));
    const link = Object.assign(new EventEmitter(), { durable: [], sent: [] });
    link.sendDurable = () => {}; link.send = () => {};
    const seen = [];
    const r = new Runner({ config, sdk: fakeSdk(), z: fakeZ, link, readToken: () => TOKEN, parentEnv: { PATH: '/bin', HOME: root }, log: () => {}, awake: { update: (b, h) => seen.push([b, h]) } });
    return { r, seen };
  };
  for (const [extra, want] of [[{}, true], [{ keepAwakeManagers: false }, false]]) {
    const { r, seen } = mk(extra);
    r.team.nodes.set('m1', { sid: 'm1', role: 'manager', parent: null, state: 'working' });
    r.noteBusy();
    assert.deepEqual(seen.at(-1), [false, want]);
    r.team.nodes.get('m1').retired = true;
    r.noteBusy();
    assert.deepEqual(seen.at(-1), [false, false], 'archived manager: no hold');
    r.team.nodes.set('w1', { sid: 'w1', role: 'worker', parent: 'm1', state: 'working' });
    r.noteBusy();
    assert.deepEqual(seen.at(-1), [false, false], 'a worker alone never holds');
  }
});

// ------------------------------------------------ 2026-12-18: real work ---
// homepc slept 16:38-17:38 under a worker whose turn had ended (idle) while
// its Godot suite ran as a background task: only mid-turn counted.

const sess = (o) => ({ status: 'idle', closed: false, asks: new Map(), tools: new Set(), bg: new Set(), lastActivityAt: 0, ...o });

test('awake: sessionWork counts background tasks after the turn ended (the homepc 16:38 sleep)', () => {
  const s = sess({ status: 'idle', bg: new Set(['b0g27s6hz', 'bu397p4mi']), lastActivityAt: 0 });
  const w = sessionWork(s, { now: 5 * 3600_000 });
  assert.equal(w?.kind, 'background', 'idle with 2 background tasks is working, with no time limit');
  assert.match(w.what, /2 background tasks/);
  assert.equal(sessionWork(sess({ status: 'idle' })), null, 'idle with nothing running is not work');
  assert.equal(sessionWork({ ...s, closed: true }), null, 'a closed session holds nothing');
  assert.equal(sessionWork(s, { finished: true }), null, 'a worker put away (reported/stopped/archived) does not hold for leftovers');
  for (const status of ['done', 'error', 'fault']) assert.equal(sessionWork(sess({ status })), null, status);
});

test('awake: a long tool call with no output holds with no time limit; only a clearly dead turn is let go', () => {
  const H = 3600_000;
  const long = sess({ status: 'running', tools: new Set(['toolu_1']), lastActivityAt: 0 });
  assert.equal(sessionWork(long, { now: 10 * H })?.kind, 'tool', '10 h in one tool call with no output: still working');
  assert.equal(sessionWork(sess({ status: 'running', bg: new Set(['b']), lastActivityAt: 0 }), { now: 10 * H })?.kind, 'background');
  assert.equal(sessionWork(sess({ status: 'waiting', lastActivityAt: 0 }), { now: 10 * H })?.kind, 'waiting', 'a question waits as long as it takes');
  assert.equal(sessionWork(sess({ status: 'running', lastActivityAt: 0 }), { now: 29 * 60_000 })?.kind, 'turn');
  const dead = sessionWork(sess({ status: 'running', lastActivityAt: 0 }), { now: 31 * 60_000 });
  assert.equal(dead?.kind, 'stalled', 'running, no tool, no background task, nothing for 31 min: dead');
  assert.equal(Math.round(dead.quietMs / 60_000), 31);
  assert.equal(sessionWork(sess({ status: 'starting', lastActivityAt: 0 }), { now: 31 * 60_000 })?.kind, 'stalled');
  assert.equal(sessionWork(sess({ status: 'running', lastActivityAt: 0 }), { now: 10 * H, stallMs: 0 })?.kind, 'turn', 'stallMinutes 0: never');
});

test('awake: KeepAwake logs what holds it, and repeats a long hold hourly without re-acquiring', () => {
  let now = 0;
  const calls = []; const logs = [];
  const k = new KeepAwake({ inhibitor: { acquire: () => calls.push('acquire'), release: () => calls.push('release') }, log: (m) => logs.push(m), now: () => now, timers: { set: () => 1, clear: () => {} } });
  k.update(true, false, 'worker 0c75ca26: 2 background tasks still running');
  assert.match(logs[0], /working \(worker 0c75ca26: 2 background tasks still running\); holding/);
  now = 30 * 60_000; k.update(true, false, 'x');
  assert.equal(logs.length, 1, 'no repeat inside the hour');
  now = 61 * 60_000; k.update(true, false, 'harness job hj_1 running');
  assert.match(logs[1], /still holding the PC awake \(1 h\): harness job hj_1 running/);
  now = 90 * 60_000; k.update(true, false, 'y');
  assert.equal(logs.length, 2);
  assert.deepEqual(calls, ['acquire'], 'one hold throughout');
});

function jw(answers) {
  const logs = [];
  const asked = [];
  const reply = (k) => async (a) => { asked.push(`${k} ${a.path}`); const v = answers[k](a.path); if (v instanceof Error) throw v; return v; };
  const w = new JobWatch({ harness: reply('harness'), comfy: reply('comfy'), log: (m) => logs.push(m) });
  return { w, logs, asked };
}
const ok = (json) => ({ status: 200, json });
const idleH = (p) => ok(p === '/v1/lock' ? { holder: null, holders: [], waiting: [] } : []);
const idleC = () => ok({ queue_running: [], queue_pending: [] });

test('awake: JobWatch asks the local harness and ComfyUI, and sees running, queued and leased work', async () => {
  const { w, asked } = jw({ harness: idleH, comfy: idleC });
  assert.equal(await w.poll(), null);
  assert.deepEqual(asked.sort(), ['comfy /queue', 'harness /v1/jobs?limit=100', 'harness /v1/lock']);
  for (const state of ['running', 'queued', 'waiting_gpu']) {
    const { w: w2 } = jw({ harness: (p) => ok(p === '/v1/lock' ? { holders: [], waiting: [] } : [{ id: 'hj_20261218_163000_a3f9c1', state, title: 'oak leaf' }, { id: 'hj_old', state: 'done' }]), comfy: idleC });
    assert.match(await w2.poll(), new RegExp(`harness job hj_20261218_163000_a3f9c1 ${state} \\(oak leaf\\)`));
  }
  for (const state of ['done', 'failed', 'cancelled', 'interrupted', 'idle']) {
    const { w: w3 } = jw({ harness: (p) => ok(p === '/v1/lock' ? { holders: [], waiting: [] } : [{ id: 'hj_x', state }]), comfy: idleC });
    assert.equal(await w3.poll(), null, `${state} is not work`);
  }
  const { w: w4 } = jw({ harness: (p) => ok(p === '/v1/lock' ? { holders: [{ holder: 'imagegen:3f00', class: 'gpu', label: 'imagegen job 3f00' }], waiting: [] } : []), comfy: idleC });
  assert.match(await w4.poll(), /GPU lock: imagegen job 3f00/, 'a casa imagegen lease holds');
  const { w: w5 } = jw({ harness: idleH, comfy: () => ok({ queue_running: [[1, 'p']], queue_pending: [[2, 'q'], [3, 'r']] }) });
  assert.equal(await w5.poll(), 'ComfyUI 1 running, 2 queued');
});

test('awake: JobWatch: a service that is not there holds nothing; any other failure keeps the last answer (never act on bad data)', async () => {
  let h = (p) => ok(p === '/v1/lock' ? { holders: [], waiting: [] } : [{ id: 'hj_1', state: 'running' }]);
  let c = idleC;
  const changes = [];
  const { w, logs } = jw({ harness: (p) => h(p), comfy: (p) => c(p) });
  w.onChange = (what) => changes.push(what);
  assert.match(await w.poll(), /hj_1 running/);
  h = () => new Error('harness: harnessd did not answer within 10 s');
  assert.match(await w.poll(), /hj_1 running/, 'a timeout is not "idle"');
  assert.equal(logs.filter((m) => /did not answer/.test(m)).length, 1);
  await w.poll();
  assert.equal(logs.filter((m) => /did not answer/.test(m)).length, 1, 'the same error is logged once');
  h = () => ({ status: 500, json: { error: 'internal' } });
  assert.match(await w.poll(), /hj_1 running/, 'an HTTP error keeps the last answer too');
  h = () => new Error('harnessd is not running on this machine (127.0.0.1:8189 refused: ECONNREFUSED); task casa-harness restarts it within 5 minutes');
  assert.equal(await w.poll(), null, 'a daemon that is down runs nothing (its jobs die with it)');
  c = () => new Error('ComfyUI is not running on this machine (nothing answering at 127.0.0.1:8188: ECONNREFUSED)');
  assert.equal(await w.poll(), null);
  assert.ok(logs.some((m) => /nothing of it can be running/.test(m)));
  h = () => new Error('harnessd is not installed or has never started on this machine (no token at C:\\harness\\state\\daemon.token); see scripts/harness/README.md');
  assert.equal(await w.poll(), null);
  assert.equal(changes.length, 2, 'onChange only when the answer changes');
  assert.match(changes[0], /hj_1 running/);
  assert.equal(changes[1], null);
});

function awakeRig(extra = {}, o = {}) {
  const root = mkdtempSync(join(tmpdir(), 'casa-awake-'));
  const proj = join(root, 'proj');
  mkdirSync(proj);
  const config = parseConfig(JSON.stringify({
    runner: 'homepc', account: 'personal', machine: 'Home PC', casa: 'wss://example.invalid/x',
    secretFile: '/dev/null', tokenFile: '/dev/null', configDir: join(root, 'cfg'), projects: [{ name: 'proj', path: proj }], ...extra,
  }));
  const link = Object.assign(new EventEmitter(), { durable: [], sent: [] });
  link.sendDurable = (f) => link.durable.push(f); link.send = (f) => link.sent.push(f);
  const seen = [];
  const logs = [];
  const r = new Runner({ config, sdk: fakeSdk(), z: fakeZ, link, readToken: () => TOKEN, parentEnv: { PATH: '/bin', HOME: root }, log: (m) => logs.push(m), awake: { update: (b, h, why) => seen.push([b, h, why]) }, ...o });
  return { r, seen, link, logs };
}

test('awake: the runner holds for an idle session with background tasks, and lets go when they end', () => {
  const { r, seen } = awakeRig({ keepAwakeManagers: false });
  const s = sess({ status: 'idle', bg: new Set(['b0g27s6hz']), lastActivityAt: Date.now() });
  r.sessions.set('0c75ca26-40be-431a-a0a4-73983c87c215', s);
  r.team.nodes.set('0c75ca26-40be-431a-a0a4-73983c87c215', { sid: '0c75ca26-40be-431a-a0a4-73983c87c215', role: 'worker', parent: 'm', state: 'working' });
  r.noteBusy();
  assert.equal(seen.at(-1)[0], true);
  assert.match(seen.at(-1)[2], /worker 0c75ca26: 1 background task still running/);
  s.bg.clear();
  r.noteBusy();
  assert.equal(seen.at(-1)[0], false);
  s.bg.add('again');
  r.team.nodes.get('0c75ca26-40be-431a-a0a4-73983c87c215').state = 'done';
  r.noteBusy();
  assert.equal(seen.at(-1)[0], false, 'a worker that reported does not hold for a leftover background task');
});

test('awake: a stuck turn stops holding and says so once in the session; a long hold is noted in the session', () => {
  const { r, seen, link, logs } = awakeRig({ keepAwakeManagers: false });
  const SID = '55555555-5555-4555-8555-555555555555';
  const s = sess({ status: 'running', lastActivityAt: Date.now() - 45 * 60_000 });
  r.sessions.set(SID, s);
  r.noteBusy(); r.noteBusy();
  assert.equal(seen.at(-1)[0], false, 'clearly dead: not holding');
  const notes = link.durable.filter((f) => f.sid === SID && f.e?.k === 'note');
  assert.equal(notes.length, 1, 'said once');
  assert.match(notes[0].e.text, /looks stuck: nothing from Claude Code for 45 min .* no longer keeps Home PC awake/);
  assert.ok(logs.some((m) => /WARNING keep-awake: session 55555555 looks stuck/.test(m)));
  s.lastActivityAt = Date.now();
  r.noteBusy();
  assert.equal(seen.at(-1)[0], true, 'it came back to life: holding again');
  // A long tool call: 4 h held -> one note in the session, then the next one at 8 h.
  s.tools.add('toolu_godot');
  r.awakeBook.get(SID).since = Date.now() - (4 * 3600_000 + 60_000);
  r.noteBusy(); r.noteBusy();
  const long = link.durable.filter((f) => f.sid === SID && f.e?.k === 'note' && /Still keeping/.test(f.e.text));
  assert.equal(long.length, 1);
  assert.match(long[0].e.text, /Still keeping Home PC awake after 4 h \(a turn with 1 tool call in progress\)/);
  assert.equal(seen.at(-1)[0], true, 'a long hold is noted, never dropped by time alone');
  r.awakeBook.get(SID).since = Date.now() - (8 * 3600_000 + 60_000);
  r.noteBusy();
  assert.equal(link.durable.filter((f) => f.sid === SID && /Still keeping/.test(f.e?.text ?? '')).length, 2);
});

test('awake: the runner holds while a harness/ComfyUI job runs (keepAwakeJobs) and starts the watch', () => {
  const mkWatch = () => ({ what: null, started: 0, onChange: null, start() { this.started += 1; } });
  const watch = mkWatch();
  const { r, seen } = awakeRig({ keepAwakeManagers: false }, { jobWatch: watch });
  assert.equal(watch.started, 1);
  assert.equal(seen.at(-1)[0], false);
  watch.what = 'harness job hj_20261218_163000_a3f9c1 running';
  watch.onChange(watch.what);
  assert.deepEqual(seen.at(-1).slice(0, 1), [true]);
  assert.match(seen.at(-1)[2], /hj_20261218_163000_a3f9c1 running/);
  watch.what = null; watch.onChange(null);
  assert.equal(seen.at(-1)[0], false);
  assert.equal(r.jobWatch, watch);
  const off = mkWatch();
  const { r: r2 } = awakeRig({ keepAwakeJobs: false }, { jobWatch: off });
  assert.equal(off.started, 0, 'keepAwakeJobs false: no polling');
  assert.equal(r2.jobWatch, null);
});

test('awake: a session reports background-task changes to the runner at once', async () => {
  const { RunnerSession } = await import('../src/session.mjs');
  let n = 0;
  const s = new RunnerSession({ sid: 's', mode: 'default', emit: () => {}, delta: () => {}, upload: () => {}, workChanged: () => { n += 1; }, sdk: fakeSdk(), z: fakeZ, log: () => {} });
  const before = s.lastActivityAt;
  await new Promise((x) => setTimeout(x, 5));
  await s.handle({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'b1' }, { task_id: 'w', ambient: true }] });
  assert.equal(n, 1);
  assert.deepEqual([...s.bg], ['b1'], 'ambient watchers are not work');
  assert.ok(s.lastActivityAt > before, 'any message from Claude Code is a sign of life');
  clearTimeout(s.idleTimer);
});
