/*
 * Keep-awake (src/awake.mjs). The state machine runs here with a fake
 * inhibitor and fake timers; the PowerShell helper cannot run on this box,
 * so only its script and the child's handling are checked.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GRACE_MS, HELPER_PS, KeepAwake, encodePs, keepAwakeFor, windowsInhibitor } from '../src/awake.mjs';
import { Runner } from '../src/runner.mjs';
import { parseConfig } from '../src/config.mjs';
import { TOKEN, fakeSdk, fakeZ } from './fake-sdk.mjs';

function rig(graceMs = 1000) {
  const calls = [];
  const logs = [];
  const timers = new Map();
  let n = 0;
  const inhibitor = { acquire: () => calls.push('acquire'), release: () => calls.push('release') };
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

test('awake: stop releases at once from busy or grace; from idle it does nothing', () => {
  for (const seq of [[true], [true, false]]) {
    const { k, calls, timers } = rig();
    for (const b of seq) k.update(b);
    k.stop();
    assert.deepEqual(calls, ['acquire', 'release']);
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

test('awake: the helper asks for system-required only (never the display), and exits on EOF or parent death', () => {
  assert.match(HELPER_PS, /SetThreadExecutionState\(\[uint32\]2147483649\)/, 'ES_CONTINUOUS | ES_SYSTEM_REQUIRED');
  assert.equal(0x80000000 + 0x1, 2147483649);
  // ES_DISPLAY_REQUIRED is 0x2: no value with it set appears.
  assert.doesNotMatch(HELPER_PS, /2147483650|2147483651|0x80000002|0x80000003/);
  assert.match(HELPER_PS, /ReadLineAsync/);
  assert.match(HELPER_PS, /\$parent\.HasExited/);
  assert.ok(![...HELPER_PS].some((c) => c.charCodeAt(0) > 127), 'ASCII only');
  assert.equal(Buffer.from(encodePs('ab'), 'base64').toString('utf16le'), 'ab');
});

test('awake: the Windows inhibitor spawns one hidden helper, ends it by closing stdin, and logs an unexpected exit', () => {
  const spawned = [];
  const logs = [];
  const sp = (cmd, args, opts) => {
    const c = new EventEmitter();
    c.pid = 4242 + spawned.length;
    c.stdout = new EventEmitter(); c.stderr = new EventEmitter();
    c.stdin = Object.assign(new EventEmitter(), { ended: false, end() { this.ended = true; } });
    c.kill = () => { c.killed = true; };
    spawned.push({ cmd, args, opts, c });
    return c;
  };
  const inh = windowsInhibitor({ spawn: sp, log: (m) => logs.push(m), pid: 777 });
  inh.acquire(); inh.acquire();
  assert.equal(spawned.length, 1);
  const { cmd, args, opts, c } = spawned[0];
  assert.equal(cmd, 'powershell.exe');
  assert.equal(opts.windowsHide, true);
  assert.ok(args.includes('-NoProfile') && args.includes('-EncodedCommand'));
  const script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
  assert.match(script, /GetProcessById\(777\)/);
  c.stdout.emit('data', 'held\r\n');
  assert.ok(logs.some((m) => /accepted the request \(helper pid 4242\)/.test(m)));
  inh.release();
  assert.equal(c.stdin.ended, true);
  assert.equal(inh.held, false);
  c.emit('exit', 0);
  assert.equal(logs.filter((m) => /unexpectedly/.test(m)).length, 0, 'a requested exit is not news');
  inh.acquire();
  const c2 = spawned[1].c;
  c2.stdout.emit('data', 'refused\r\n');
  c2.emit('exit', 3);
  assert.ok(logs.some((m) => /helper ended unexpectedly \(exit 3, Windows refused the request\)/.test(m)));
  assert.equal(inh.held, false);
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

test('awake: a manager open holds the PC with nothing running; releasing needs the grace; stop releases', () => {
  const calls = [];
  const timers = { set: (f) => { calls.push('timer'); return { f }; }, clear: () => calls.push('clear') };
  const inhibitor = { acquire: () => calls.push('acquire'), release: () => calls.push('release') };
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
  assert.equal(calls.at(-1), 'release');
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
