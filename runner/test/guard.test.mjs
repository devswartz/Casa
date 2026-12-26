import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEPS, MARKER, lockHash } from '../src/deps.mjs';
import { BLIP_MS, Guard, POLL_MS, RETURN_MS, STABLE_MS, UNDECIDED_MS, cli, findRunner, headOf, parseLog, portOf, putDepsBack } from '../src/guard.mjs';

const MIN = 60_000;
const PREV = 'a'.repeat(40);
const NEXT = 'b'.repeat(40);
const DIR = 'C:\\casa-runner\\runner';
const URL_ = 'wss://home.example.com/api/v1/claude/link';
const src = (f) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');

/** A PC: a clock, a log, a checkout, one supervisor (pid 50) and its runner. */
function world({ windowMs = 10 * MIN, expireMs = 60 * MIN } = {}) {
  const w = {
    t: Date.parse('2026-12-26T10:00:00Z'), lines: [], said: [], head: PREV, armed: true, reach: true, conns: [], procsFail: false, logFail: false, beat: true,
    runner: null, killed: [], resets: 0, gitFail: 0, ancestor: true, diff: '', depsRuns: 0, onKill: null, supStart: 1,
  };
  w.write = (m) => w.lines.push(`${new Date(w.t).toISOString()} ${m}`);
  w.startRunner = (pid, { connect = true } = {}) => {
    w.write('supervisor: starting the runner');
    w.write(`[runner] pid ${pid}, node v24; code x on main`);
    w.runner = { pid, start: w.t };
    if (connect) { w.write(`[runner] connected to casa at ${URL_} as workpc (work on workpc)`); w.conns = [pid]; }
  };
  w.exit = (code) => { w.runner = null; w.conns = []; w.write(`supervisor: the runner exited ${code} after 1s; starting it again in 5s`); };
  w.procs = () => [
    { pid: 50, ppid: 4, name: 'powershell.exe', cmd: `powershell.exe -File "${DIR}\\windows\\casa-runner.ps1"`, start: w.supStart },
    { pid: 99, ppid: 60, name: 'node.exe', cmd: `node "C:\\other\\main.mjs" --config x`, start: 1 },
    ...(w.runner ? [{ pid: w.runner.pid, ppid: 50, name: 'node.exe', cmd: `"node.exe" "${DIR}\\src\\main.mjs" --config "c.jsonc"`, start: w.runner.start }] : []),
  ];
  const io = {
    now: () => w.t, log: (m) => w.said.push(m), armed: () => w.armed, head: () => { if (w.headFail) throw new Error('cannot read the git checkout'); return w.head; },
    readLog: async () => { if (w.logFail) throw new Error('EBUSY'); return w.lines.join('\n'); },
    procs: async () => { if (w.procsFail) throw new Error('CIM broken'); return { procs: w.procs(), conns: w.conns }; },
    reach: async () => w.reach, alive: (pid) => w.runner?.pid === pid,
    kill: (pid) => { w.killed.push(pid); w.exit(1); w.onKill?.(); },
    git: async (a) => {
      if (a[0] === 'merge-base') { if (!w.ancestor) throw Object.assign(new Error('no'), { exitCode: 1 }); return { stdout: '' }; }
      if (a[0] === 'diff') return { stdout: w.diff };
      if (w.gitFail-- > 0) throw new Error('index.lock exists');
      assert.deepEqual(a, ['reset', '--hard', '--quiet', PREV]);
      w.resets++; w.head = PREV; if (w.resetLate) throw new Error('timed out'); return { stdout: '' };
    },
    saveDiff: (d) => { w.saved = d; }, deps: async () => { w.depsRuns++; return 'relinked'; },
  };
  w.startRunner(100); w.t += 1000;   // armed on a runner that is already up
  w.g = new Guard({ dir: DIR, prev: PREV, pid: 100, url: URL_, windowMs, expireMs }, io);
  /** Run for `ms`; `each` may change the world. Returns the closing line or null. */
  w.go = async (ms, each = () => {}) => {
    for (const end = w.t + ms; w.t < end;) {
      w.t += POLL_MS; if (w.beat) w.write('supervisor: heartbeat (pid 50)');
      each(); const r = await w.g.tick(); if (r) return r;
    }
    return null;
  };
  w.update = (opts) => { w.head = NEXT; w.write('supervisor: the runner updated itself (exit 42); starting the new code'); w.startRunner(200, opts); };
  w.untouched = () => { assert.equal(w.resets, 0); assert.deepEqual(w.killed, []); };
  return w;
}

test('the log lines the guard judges by are the ones the runner and supervisor write', () => {
  const main = src('src/main.mjs'); const ps = src('windows/casa-runner.ps1'); const crash = src('src/crash.mjs');
  for (const s of ['`[runner] pid ${process.pid}, node ', '`[runner] connected to casa at ${link.url} as ', '`[runner] link down (', '`[runner] casa REFUSED', '`[runner] casa unreachable (', '`[runner] casa rejected the hello']) assert.ok(main.includes(s), s);
  for (const s of ["'supervisor: starting the runner'", 'supervisor: the runner updated itself (exit 42)', 'supervisor: the runner exited {0}', 'supervisor: heartbeat (pid']) assert.ok(ps.includes(s), s);
  assert.match(crash, /\[runner\] FATAL /);
  assert.match(crash, /\[runner\] process exit: code/);
  assert.match(src('src/awake.mjs'), /Windows accepted the request/);                // what `arm` waits for
  // connected = casa's welcome, not merely an open socket
  assert.match(src('src/link.mjs'), /welcome[\s\S]{0,900}emit\('ready'/);
});

test('parseLog: the latest run, its pid, whether it is connected and why not', () => {
  const L = (t, m) => `2026-12-26T10:00:0${t}.000-06:00 ${m}`;
  const up = [L(0, 'supervisor: starting the runner'), L(1, '[runner] pid 7, node v24; code x on main'), L(2, `[runner] connected to casa at ${URL_} as a (b)`)];
  assert.deepEqual([parseLog(`\uFEFF${up.join('\r\n')}`)].map((r) => [r.run.pid, r.run.up, r.url])[0], [7, true, URL_]);
  assert.equal(parseLog([...up, L(3, '[runner] link down (close 1006); reconnecting')].join('\n')).run.up, false);
  const dead = parseLog([...up, L(3, '[runner] FATAL uncaughtException: boom'), L(4, 'supervisor: the runner exited 1 after 3s; x')].join('\n')).run;
  assert.equal(dead.ended, true); assert.match(dead.why, /FATAL.*boom/);
  assert.equal(parseLog([...up, L(5, 'supervisor: starting the runner')].join('\n')).run.pid, null);
  assert.deepEqual(parseLog('garbage\n\0\0'), { run: null, lastAt: null, url: null });
  assert.equal(portOf(URL_), 443); assert.equal(portOf('ws://127.0.0.1:8123/x'), 8123);
});

test('findRunner: only main.mjs of that checkout, started by its casa-runner.ps1', () => {
  const w = world();
  assert.equal(findRunner(w.procs()).pid, 100);
  assert.equal(findRunner(w.procs(), 'c:/CASA-runner/runner').pid, 100);
  assert.equal(findRunner(w.procs(), 'C:\\elsewhere'), null);
  assert.equal(findRunner(w.procs().filter((p) => p.pid !== 50)), null);          // its parent is not the supervisor
  assert.throws(() => findRunner([...w.procs(), { ...w.procs()[2], pid: 101 }]), /more than one/);
});

test('healthy update: exits after a stable connection, nothing changed', async () => {
  const w = world();
  assert.equal(await w.go(5 * MIN), null);
  w.update();
  assert.match(await w.go(STABLE_MS + MIN), /^healthy: bbbbbbb \(pid 200\)/);
  w.untouched();
});

test('the old runner still connected after the checkout moved is not "healthy"; it never restarts: gives up', async () => {
  const w = world(); w.head = NEXT;
  assert.equal(await w.go(60 * MIN), null);
  assert.match(await w.go(UNDECIDED_MS), /^gave up: .*never restarted/);
  w.untouched();
});

test('crash at startup: rolled back with its node_modules; the supervisor starts the old code', async () => {
  const w = world(); w.update({ connect: false }); w.exit(1);
  assert.equal(await w.go(9 * MIN), null); assert.equal(w.resets, 0);             // not before the window is over
  assert.equal(await w.go(2 * MIN), null);
  assert.equal(w.resets, 1); assert.equal(w.depsRuns, 1); assert.deepEqual(w.killed, []);
  w.startRunner(300);
  assert.match(await w.go(MIN), /^ROLLED BACK: aaaaaaa \(pid 300\)/);
  assert.equal(w.resets, 1);
});

test('hangs without connecting: that pid, and only that, is ended', async () => {
  const w = world(); w.update({ connect: false });
  w.onKill = () => { w.t += 5000; w.startRunner(300); };
  assert.match(await w.go(12 * MIN), /^ROLLED BACK: aaaaaaa \(pid 300\)/);
  assert.deepEqual(w.killed, [200]);
});

test('connects, then crashes again and again: rolled back', async () => {
  const w = world(); w.update();
  await w.go(MIN); w.exit(1);
  await w.go(12 * MIN);
  assert.equal(w.resets, 1);
});

test('a short drop at the deadline is not a failure', async () => {
  const w = world({ windowMs: 3 * MIN }); w.update({ connect: false });
  await w.go(2 * MIN + 50_000);
  w.write(`[runner] connected to casa at ${URL_} as workpc (x)`);
  await w.go(20_000); w.write('[runner] link down (close 1006); reconnecting');
  await w.go(BLIP_MS - 20_000); w.write(`[runner] connected to casa at ${URL_} as workpc (x)`);
  assert.match(await w.go(3 * MIN), /^healthy/);
  w.untouched();
});

test('casa does not answer: no verdict; once it does, the runner gets time first', async () => {
  const w = world(); w.reach = false; w.update({ connect: false });
  assert.equal(await w.go(60 * MIN), null); w.untouched();
  w.reach = true;
  await w.go(MIN); w.untouched();
  await w.go(3 * MIN); assert.equal(w.resets, 1);
});

for (const [what, set] of [['unreadable', (w) => { w.logFail = true; }], ['silent', (w) => { w.beat = false; }]]) {
  test(`log ${what}, runner has its connection to casa: never rolled back`, async () => {
    const w = world(); w.update(); set(w);
    if (what === 'silent') w.lines.splice(w.lines.length - 3);
    assert.match(await w.go(4 * 60 * MIN), /^gave up/);
    w.untouched();
  });
  test(`log ${what} and the process list or the connections cannot be read: nothing is done`, async () => {
    const w = world(); w.update({ connect: false }); set(w); w.procsFail = true;
    await w.go(30 * MIN); w.untouched();
    w.procsFail = false; w.conns = null;
    await w.go(30 * MIN); w.untouched();
  });
  test(`log ${what} but no runner, or none with a connection: rolled back`, async () => {
    const w = world(); w.update({ connect: false }); set(w);
    await w.go(12 * MIN); assert.equal(w.resets, 1);
  });
}

test('the log speaks of a dead run but another runner is connected: left alone', async () => {
  const w = world(); w.update({ connect: false }); w.exit(1);
  w.runner = { pid: 201, start: w.t }; w.conns = [201];
  await w.go(30 * MIN); w.untouched();
});

test('the new runner cannot be identified: the checkout goes back, no process is ended until it can', async () => {
  const w = world(); w.update({ connect: false }); w.procsFail = true;
  await w.go(12 * MIN);
  assert.equal(w.resets, 1); assert.deepEqual(w.killed, []);
  w.procsFail = false;
  await w.go(MIN); assert.deepEqual(w.killed, [200]);
});

test('a runner that started after the checkout was back is never ended', async () => {
  const w = world(); w.update({ connect: false }); w.exit(1);
  w.procsFail = true; await w.go(11 * MIN); assert.equal(w.resets, 1);
  w.t += 1000; w.startRunner(300, { connect: false }); w.procsFail = false;
  assert.match(await w.go(RETURN_MS + MIN), /^ROLLED BACK .*not connected in 15 min either/);
  assert.deepEqual(w.killed, []); assert.equal(w.resets, 1);
});

test('git fails once: tried again; local edits are saved; a foreign commit is not touched', async () => {
  const w = world(); w.update({ connect: false }); w.gitFail = 1; w.diff = 'diff --git a b';
  await w.go(12 * MIN); assert.equal(w.resets, 1); assert.equal(w.saved, w.diff);
  const x = world(); x.update({ connect: false }); x.ancestor = false;
  assert.match(await x.go(12 * MIN), /^NOT rolled back/); x.untouched();
});

test('expiry, disarm, and an update the updater itself undid', async () => {
  const w = world({ expireMs: 30 * MIN });
  assert.match(await w.go(31 * MIN), /^expired/); w.untouched();
  const d = world(); d.update({ connect: false }); d.armed = false;
  assert.match(await d.go(MIN), /^disarmed/); d.untouched();
  const u = world(); u.head = NEXT; await u.go(5 * MIN); u.head = PREV;
  assert.equal(await u.go(20 * MIN), null);
  u.update({ connect: false }); await u.go(9 * MIN); u.untouched();               // a fresh window
});

test('the PC slept through the window: that time is not counted', async () => {
  const w = world(); w.update({ connect: false });
  await w.go(MIN); w.t += 3 * 60 * MIN;
  await w.go(5 * MIN); w.untouched();
  await w.go(5 * MIN); assert.equal(w.resets, 1);
});

test('the old code restarted (another pid) between arming and the update: its connection is not taken for the new code\'s', async () => {
  const w = world(); await w.go(MIN); w.exit(1); w.startRunner(150);
  await w.go(5 * MIN); w.head = NEXT;                                             // merged; the smoke check still runs
  assert.equal(await w.go(20_000), null);
  w.exit(42); w.startRunner(200, { connect: false });
  await w.go(12 * MIN); assert.equal(w.resets, 1); assert.deepEqual(w.killed, [200]);
});

test('the new runner got the old one\'s pid: healthy all the same', async () => {
  const w = world(); await w.go(MIN); w.exit(42); w.head = NEXT; w.startRunner(100);
  assert.match(await w.go(4 * MIN), /^healthy/); w.untouched();
});

test('casa was away for the whole window and is back just before the deadline: the runner still gets time', async () => {
  const w = world(); w.reach = false; w.update({ connect: false });
  await w.go(9 * MIN + 50_000); w.reach = true;
  await w.go(MIN); w.untouched();
  w.write(`[runner] connected to casa at ${URL_} as workpc (x)`);
  assert.match(await w.go(3 * MIN), /^healthy/); w.untouched();
});

test('log unreadable and the runner without a connection for a moment only: left alone', async () => {
  const w = world(); w.update(); w.logFail = true; w.conns = [];
  await w.go(10 * MIN + 20_000); w.conns = [200];
  await w.go(30 * MIN); w.untouched();
  const x = world(); x.update(); x.logFail = true; const r = x.runner; x.runner = null;   // between two starts
  await x.go(10 * MIN + 20_000); x.runner = r; x.conns = [200];
  await x.go(30 * MIN); x.untouched();
});

test('an unreadable checkout does not keep the guard (and the PC awake) for ever', async () => {
  const w = world(); w.headFail = true;
  assert.match(await w.go(6 * 60 * MIN), /^gave up: .*cannot read/); w.untouched();
});

test('the reset moved HEAD but reported an error: the rollback is still finished', async () => {
  const w = world(); w.update({ connect: false }); w.resetLate = true;
  w.onKill = () => { w.t += 5000; w.startRunner(300); };
  assert.match(await w.go(13 * MIN), /^ROLLED BACK/); assert.deepEqual(w.killed, [200]); assert.equal(w.depsRuns, 1);
});

test('a new runner that cannot be identified for long is still ended once it can, and said if never', async () => {
  const w = world(); w.update({ connect: false }); w.procsFail = true;
  assert.equal(await w.go(40 * MIN), null); w.procsFail = false;
  await w.go(MIN); assert.deepEqual(w.killed, [200]);
  const x = world(); x.update({ connect: false }); x.procsFail = true;
  assert.match(await x.go(4 * 60 * MIN), /^ROLLED BACK .*may still be running/);
});

test('reused pids (as in procguard.mjs): a node older than the supervisor is not its child; unknown start times end nothing', async () => {
  const w = world(); const [sup, , node] = w.procs();
  assert.equal(findRunner([{ ...sup, start: node.start + 1 }, node]), null);
  assert.equal(findRunner([{ ...sup, start: node.start }, node]).startedAt, node.start);
  assert.equal(findRunner([{ ...sup, start: null }, node]).startedAt, null);
  assert.equal(findRunner([sup, { ...node, start: null }]).startedAt, null);
  const x = world(); x.update({ connect: false }); x.supStart = null;
  await x.go(12 * MIN); assert.equal(x.resets, 1); assert.deepEqual(x.killed, []);
});

test('headOf reads the commit from git files, loose and packed', () => {
  const d = mkdtempSync(join(tmpdir(), 'guard-'));
  const g = (...a) => execFileSync('git', a, { cwd: d, encoding: 'utf8' }).trim();
  try {
    g('init', '-q', '-b', 'main'); writeFileSync(join(d, 'a'), '1'); g('add', '.');
    g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x');
    const h = g('rev-parse', 'HEAD');
    assert.equal(headOf(d), h); g('pack-refs', '--all'); assert.equal(headOf(d), h);
    g('checkout', '-q', '--detach'); assert.equal(headOf(d), h);
  } finally { rmSync(d, { recursive: true, force: true }); }
  assert.throws(() => headOf(tmpdir()), /cannot read/);
});

test('putDepsBack: the old install is gone (the new code deleted it): linked again from the copy, which stays', async () => {
  const d = mkdtempSync(join(tmpdir(), 'guard-'));
  try {
    const lock = '{"lock":"old"}'; const hash = lockHash(lock);
    const install = (at, h, v) => {
      for (const n of DEPS) { const p = join(at, 'node_modules', n); mkdirSync(p, { recursive: true }); writeFileSync(join(p, 'package.json'), JSON.stringify({ name: n, version: v, main: 'i.js' })); writeFileSync(join(p, 'i.js'), ''); }
      writeFileSync(join(at, MARKER), JSON.stringify({ hash: h }));
    };
    mkdirSync(join(d, 'src')); cpSync(fileURLToPath(new URL('../src/deps.mjs', import.meta.url)), join(d, 'src', 'deps.mjs'));
    writeFileSync(join(d, 'package.json'), '{"type":"module"}'); writeFileSync(join(d, 'package-lock.json'), lock);
    install(join(d, '.deps', 'new-1'), 'new', '2.0.0'); install(join(d, '.deps-guard', 'k'), hash, '1.0.0');
    symlinkSync(join('.deps', 'new-1', 'node_modules'), join(d, 'node_modules'));
    assert.match(await putDepsBack({ dir: d, hash, keep: join(d, '.deps-guard', 'k') }), /is current/);
    assert.ok(readlinkSync(join(d, 'node_modules')).includes(hash));
    assert.equal(JSON.parse(readFileSync(join(d, 'node_modules', 'ws', 'package.json'))).version, '1.0.0');
    assert.ok(existsSync(join(d, '.deps-guard', 'k', MARKER)));
    rmSync(join(d, '.deps'), { recursive: true });                                 // deleted under it: from the copy again
    assert.match(await putDepsBack({ dir: d, hash, keep: join(d, '.deps-guard', 'k') }), /is current/);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('cli: usage, and Windows only', async () => {
  const out = []; const p = (m) => out.push(m);
  assert.equal(await cli([], p), 64); assert.equal(await cli(['arm', '--minutes', 'x'], p), 64); assert.equal(await cli(['arm', '--nope'], p), 64);
  if (process.platform !== 'win32') { assert.equal(await cli(['arm'], p), 1); assert.match(out.at(-1), /Windows/); }
});
