/*
 * Memory caps (src/memcap.mjs) with fakes only: no real scope, no real OOM.
 * Config defaults and per-runner values, the probe, session and job wrappers,
 * kill detection (memory.events), the stall watch, the kill report and the
 * third-run deny, pressure, the sweep by unit name, learning a media script,
 * and the spawner's wrap.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GiB, MemCaps, MemGuard, commandKey, fmtSize, memcapConfig, parseSize, probeScopes } from '../src/memcap.mjs';
import { makeSpawner } from '../src/procguard.mjs';
import { RunnerSession } from '../src/session.mjs';

const G = GiB;
const tmp = () => mkdtempSync(join(tmpdir(), 'casa-memcap-'));
const bash = (command, id = 'tu-1') => ({ tool_name: 'Bash', tool_input: { command }, tool_use_id: id, hook_event_name: 'PreToolUse' });
const postOf = (id = 'tu-1') => ({ tool_name: 'Bash', tool_use_id: id, hook_event_name: 'PostToolUse' });
const SID = 'abcdef12-3456-7890-abcd-ef1234567890';

/** A fake cgroup/proc tree: files[path] = text. */
function fakeFs(files) {
  return { files, read: (p) => { if (!(p in files)) throw Object.assign(new Error(`ENOENT ${p}`), { code: 'ENOENT' }); return files[p]; } };
}

function caps({ config = {}, files = {}, execOut = () => ({ code: 0, stdout: '', stderr: '' }), clock = { t: 1_000_000 }, pressure, platform = 'linux', capped = true } = {}) {
  const f = fakeFs(files);
  const calls = [];
  const logs = [];
  const notes = [];
  let changes = 0;
  const stateDir = tmp();
  const c = new MemCaps({
    config: memcapConfig({}, { memoryCaps: config }, { totalmem: 24 * G }), stateDir,
    log: (m) => logs.push(m), emit: (sid, e) => notes.push({ sid, e }), onChange: () => { changes++; },
    exec: async (cmd, args) => { calls.push([cmd, ...args]); return execOut(cmd, args); },
    read: f.read, readDir: () => [], kill: (pid, sig) => calls.push(['kill', pid, sig]), now: () => clock.t, platform,
    env: {}, probe: async () => (capped ? { ok: true, runtimeDir: '/run/user/1000', slice: '/user.slice/u/app.slice' } : { ok: false, why: 'Windows has no systemd scopes' }),
    cgroupRoot: '/cg', pressure: pressure ?? (() => ({ availPct: 50, psiFull: 0 })),
  });
  return { c, f, calls, logs, notes, clock, stateDir, changes: () => changes };
}

test('sizes: GB numbers, suffixes, percent of RAM; formatting', () => {
  assert.equal(parseSize(8), 8 * G);
  assert.equal(parseSize('6G'), 6 * G);
  assert.equal(parseSize('6GB'), 6 * G);
  assert.equal(parseSize('6144M'), 6 * G);
  assert.equal(parseSize('512MiB'), 512 * 1024 ** 2);
  assert.equal(parseSize('40%', 10 * G), 4 * G);
  assert.equal(parseSize('off'), null);
  assert.equal(parseSize('lots'), undefined);
  assert.equal(parseSize('150%'), undefined);
  assert.equal(fmtSize(8 * G), '8 GB');
  assert.equal(fmtSize(7.6 * G), '7.6 GB');
  assert.equal(fmtSize(512 * 1024 ** 2), '512 MB');
});

test('config: defaults from RAM (40 %, High 2 GB below; job 30 %, no High), per-runner values win, bad values warn', () => {
  const d = memcapConfig({}, {}, { totalmem: 24 * G });
  assert.equal(d.enabled, true);
  assert.ok(Math.abs(d.worker.max - 9.6 * G) < 0.06 * G, fmtSize(d.worker.max));
  assert.ok(Math.abs(d.worker.high - 7.6 * G) < 0.06 * G, fmtSize(d.worker.high));
  assert.deepEqual(d.manager, d.worker);
  assert.ok(Math.abs(d.job.max - 7.2 * G) < 0.06 * G);
  assert.equal(d.job.high, null);
  assert.deepEqual([...d.jobKinds], ['media']);
  // A small machine: High 0.8 x Max.
  const s = memcapConfig({}, {}, { totalmem: 4 * G });
  assert.ok(Math.abs(s.worker.max - 1.6 * G) < 0.06 * G && Math.abs(s.worker.high - 1.3 * G) < 0.06 * G);
  // CT105's numbers (Homelab).
  const ct = memcapConfig({}, { memoryCaps: { worker: { high: '6G', max: '8G' }, manager: { high: '4G', max: '6G' }, job: { max: '6G' } } }, { totalmem: 24 * G });
  assert.deepEqual([ct.worker.high, ct.worker.max, ct.manager.high, ct.manager.max, ct.job.max], [6 * G, 8 * G, 4 * G, 6 * G, 6 * G]);
  // Only a max: High 2 GB below it.
  assert.equal(memcapConfig({}, { memoryCaps: { worker: { max: '8G' } } }, { totalmem: 24 * G }).worker.high, 6 * G);
  const warns = [];
  const bad = memcapConfig({ CASA_RUNNER_MEMCAP: 'maybe' }, { memoryCaps: { worker: { high: '9G', max: '8G' }, job: { max: 'lots' }, stallPct: 500 } }, { totalmem: 24 * G, warn: (m) => warns.push(m) });
  assert.equal(bad.worker.high, null);
  assert.equal(bad.stallPct, 50);
  assert.ok(Math.abs(bad.job.max - 7.2 * G) < 0.06 * G);
  assert.equal(warns.length, 4, warns.join('\n'));
  assert.equal(memcapConfig({ CASA_RUNNER_MEMCAP: 'off' }, {}, { totalmem: 24 * G }).enabled, false);
  assert.equal(memcapConfig({ CASA_RUNNER_MEMCAP: 'on' }, { memoryCaps: { enabled: false } }, { totalmem: 24 * G }).enabled, true);
});

test('probe: Linux with a user bus and an enforced memory.max only; every other case says why', async () => {
  assert.match((await probeScopes({ platform: 'win32' })).why, /Windows/);
  assert.match((await probeScopes({ platform: 'darwin' })).why, /macOS/);
  assert.match((await probeScopes({ platform: 'linux', env: {}, uid: 1000, exists: () => false })).why, /bus missing/);
  const ok = await probeScopes({ platform: 'linux', env: {}, uid: 1000, exists: () => true, exec: async () => ({ code: 0, stdout: '/user.slice/x/app.slice/casa-probe.scope\n268435456\n0\n' }) });
  assert.deepEqual(ok, { ok: true, why: null, runtimeDir: '/run/user/1000', slice: '/user.slice/x/app.slice' });
  const notDelegated = await probeScopes({ platform: 'linux', env: {}, uid: 1000, exists: () => true, exec: async () => ({ code: 0, stdout: '/x/app.slice/p.scope\nmax\n0\n' }) });
  assert.match(notDelegated.why, /not delegated/);
  const fails = await probeScopes({ platform: 'linux', env: {}, uid: 1000, exists: () => true, exec: async () => ({ code: 1, stdout: '', stderr: 'Failed to connect to bus' }) });
  assert.match(fails.why, /Failed to connect to bus/);
});

test('not capped (Windows/macOS/no systemd): said in the log, the view and once to a worker running a media command', async () => {
  const h = caps({ capped: false });
  await h.c.start();
  h.c.stop();
  assert.equal(h.c.active, false);
  assert.ok(h.logs.some((l) => /WARNING memory caps OFF: Windows/.test(l)));
  assert.equal(h.c.view().capped, false);
  assert.match(h.c.view().why, /Windows/);
  assert.equal(h.c.wrapSession(SID, 'worker', 'w'), null);
  const g = new MemGuard({ caps: h.c, sid: SID, owner: 'w' });
  const r = g.pre(bash('ffmpeg -i a.mp4 b.mp4'));
  assert.match(r.hookSpecificOutput.additionalContext, /NOT memory-capped on this machine \(Windows/);
  assert.equal(r.hookSpecificOutput.permissionDecision, undefined);
  assert.deepEqual(g.pre(bash('ffmpeg -i a.mp4 c.mp4', 'tu-2')), { continue: true });
  // The opt-in prefix still runs (unwrapped).
  assert.equal(g.pre(bash('casa-capped make all', 'tu-3')).hookSpecificOutput.updatedInput.command, 'make all');
});

test('session scope: systemd-run prefix with the role\'s caps and no swap; the spawner wraps it (same pid)', async () => {
  const h = caps({ config: { worker: { high: '6G', max: '8G' }, manager: { high: '4G', max: '6G' } } });
  await h.c.start();
  h.c.stop();
  const w = h.c.wrapSession(SID, 'worker', 'casa abcdef12');
  assert.match(w.unit, /^casa-sess-abcdef12-[0-9a-z]+\.scope$/);
  assert.deepEqual(w.prefix.slice(0, 4), ['systemd-run', '--user', '--scope', '--quiet']);
  assert.ok(w.prefix.includes(`MemoryMax=${8 * G}`) && w.prefix.includes(`MemoryHigh=${6 * G}`) && w.prefix.includes('MemorySwapMax=0') && w.prefix.includes('OOMPolicy=continue'));
  assert.equal(w.prefix.at(-1), '--');
  assert.equal(w.env.XDG_RUNTIME_DIR, '/run/user/1000');
  const m = h.c.wrapSession(SID, 'manager', 'mgr');
  assert.ok(m.prefix.includes(`MemoryMax=${6 * G}`));

  const spawned = [];
  const spawnFn = (cmd, args, opts) => { spawned.push({ cmd, args, opts }); const c = new EventEmitter(); c.pid = 4242; return c; };
  let got = null;
  const sp = makeSpawner({ level: 'normal', detach: false, platform: 'linux', spawnFn, wrap: () => w, onSpawn: (pid, ww) => { got = { pid, ww }; } });
  sp({ command: '/usr/bin/claude', args: ['--x'], cwd: '/w', env: { A: '1' } });
  assert.equal(spawned[0].cmd, 'systemd-run');
  assert.deepEqual(spawned[0].args.slice(-3), ['--', '/usr/bin/claude', '--x']);
  assert.equal(spawned[0].opts.env.XDG_RUNTIME_DIR, '/run/user/1000');
  assert.equal(spawned[0].opts.env.A, '1');
  assert.equal(spawned[0].opts.detached, undefined, 'a manager is not detached');
  assert.deepEqual(got, { pid: 4242, ww: w });
  // A worker: nice inside the scope.
  const sp2 = makeSpawner({ level: 'low', platform: 'linux', spawnFn, nice: '/usr/bin/nice', wrap: () => w });
  sp2({ command: 'claude', args: [], cwd: '/w', env: {} });
  assert.deepEqual([spawned[1].cmd, ...spawned[1].args.slice(0, 2)], ['/usr/bin/nice', '-n', spawned[1].args[1]]);
  assert.equal(spawned[1].args[2], 'systemd-run');
  assert.equal(spawned[1].opts.detached, true);
});

test('job scope: a worker\'s media command is rewritten into its own scope; ordinary commands are not', async () => {
  const h = caps({ config: { job: { max: '6G' } } });
  await h.c.start();
  h.c.stop();
  const g = new MemGuard({ caps: h.c, sid: SID, owner: 'casa abcdef12', cwd: '/nowhere' });
  assert.deepEqual(g.pre(bash('ls -la')), { continue: true });
  const r = g.pre(bash('python3 marketing/scripts/v1/assemble.py --out a.mp4', 'tu-2'));
  const out = r.hookSpecificOutput;
  assert.equal(out.permissionDecision, 'allow');
  const cmd = out.updatedInput.command;
  assert.match(cmd, /^XDG_RUNTIME_DIR='\/run\/user\/1000' systemd-run --user --scope --quiet --unit=casa-job-abcdef12-[0-9a-z]+\.scope /);
  assert.ok(cmd.includes(`'MemoryMax=${6 * G}'`) && cmd.includes("'MemorySwapMax=0'") && !cmd.includes('MemoryHigh'));
  const script = cmd.match(/-- bash '([^']+)'$/)[1];
  const body = readFileSync(script, 'utf8');
  assert.ok(body.includes('python3 marketing/scripts/v1/assemble.py --out a.mp4'));
  assert.match(body, /trap .*memory\.events.*EXIT/);
  // The opt-in prefix: any command.
  const o = g.pre(bash('casa-capped make video', 'tu-3')).hookSpecificOutput.updatedInput.command;
  assert.match(o, /systemd-run/);
  // A manager's guard never makes job scopes.
  const mg = new MemGuard({ caps: h.c, sid: SID, owner: 'mgr', worker: false });
  assert.deepEqual(mg.pre(bash('ffmpeg -i a b')), { continue: true });
  assert.equal(h.c.view().jobs.length, 2);
});

test('a job killed at its cap: "killed: memory cap N GB (peak P GB)" to the session, a note, an alert; a third run is denied', async () => {
  const h = caps({ config: { job: { max: '6G' } } });
  await h.c.start();
  h.c.stop();
  const g = new MemGuard({ caps: h.c, sid: SID, owner: 'casa abcdef12', cwd: '/nowhere' });
  const run = (id) => {
    const r = g.pre(bash('ffmpeg -i in.mp4 -filter_complex x out.mp4', id));
    if (r.hookSpecificOutput?.permissionDecision === 'deny') return r;
    const unit = r.hookSpecificOutput.updatedInput.command.match(/--unit=(\S+)/)[1];
    // The scope is gone; its wrapper recorded the kill on exit.
    h.f.files[join(h.stateDir, 'jobs', `${unit}.done`)] = ('low 0\nhigh 0\nmax 12\noom 1\noom_kill 1\npeak 6442450944\nrc 137\n');
    return g.post({ ...postOf(id), hook_event_name: 'PostToolUseFailure' }, id);
  };
  const first = run('a');
  assert.equal(first.hookSpecificOutput.hookEventName, 'PostToolUseFailure');
  assert.match(first.hookSpecificOutput.additionalContext, /killed: memory cap 6 GB \(peak 6 GB\) running ffmpeg/);
  assert.match(first.hookSpecificOutput.additionalContext, /Retrying it unchanged will be killed again/);
  assert.ok(h.notes.some((n) => n.sid === SID && n.e.k === 'note' && n.e.level === 'warn' && /killed: memory cap 6 GB/.test(n.e.text)));
  const alert = h.c.view().alert;
  assert.match(alert.id, /^mem-abcdef12-/);
  assert.match(alert.text, /casa abcdef12: killed: memory cap 6 GB/);
  assert.ok(h.changes() > 0, 'the load view is resent at once');
  const second = run('b');
  assert.match(second.hookSpecificOutput.additionalContext, /killed 2 times in this session: a further run of it will be refused/);
  const third = run('c');
  assert.equal(third.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(third.hookSpecificOutput.permissionDecisionReason, /killed for memory 2 times in this session \(killed: memory cap 6 GB \(peak 6 GB\)/);
  // Whitespace does not make it a different command; another command still runs.
  assert.equal(g.pre(bash('ffmpeg  -i in.mp4 -filter_complex x   out.mp4', 'd')).hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(g.pre(bash('ffmpeg -i in.mp4 -t 10 out.mp4', 'e')).hookSpecificOutput.permissionDecision, 'allow');
  assert.equal(h.c.view().kills.length, 2);
  assert.equal(commandKey('a  b'), commandKey(' a b '));
});

test('a kill inside a session scope (no job scope): read from memory.events, told to the next tool result, counted for the command that ran', async () => {
  const files = {};
  const h = caps({ files });
  await h.c.start();
  h.c.stop();
  const w = h.c.wrapSession(SID, 'worker', 'casa abcdef12');
  const dir = `/cg/user.slice/u/app.slice/${w.unit}`;
  files[`${dir}/memory.events`] = 'high 0\noom_kill 0\n';
  files[`${dir}/memory.current`] = String(2 * G);
  files[`${dir}/memory.peak`] = String(2 * G);
  h.c.tick();
  assert.equal(h.c.kills.length, 0);
  const g = new MemGuard({ caps: h.c, sid: SID, owner: 'casa abcdef12', cwd: '/nowhere' });
  g.pre(bash('node big.js'));
  files[`${dir}/memory.events`] = 'high 3\noom_kill 1\n';
  files[`${dir}/memory.peak`] = String(9.6 * G);
  const r = g.post(postOf());
  assert.match(r.hookSpecificOutput.additionalContext, /\[casa runner\] killed: memory cap 9\.6 GB \(peak 9\.6 GB\)/);
  assert.equal(g.counts.get(commandKey('node big.js')), 1);
  // Told once.
  assert.deepEqual(g.post(postOf('tu-x')), { continue: true });
});

test('stall watch: a job stuck at MemoryHigh with memory PSI full >= stallPct for stallSeconds is killed and reported', async () => {
  const files = {};
  const h = caps({ files, config: { job: { high: '4G', max: '6G' }, stallPct: 50, stallSeconds: 20 } });
  await h.c.start();
  h.c.stop();
  const g = new MemGuard({ caps: h.c, sid: SID, owner: 'w', cwd: '/nowhere' });
  const unit = g.pre(bash('ffmpeg -i a b')).hookSpecificOutput.updatedInput.command.match(/--unit=(\S+)/)[1];
  const dir = `/cg/user.slice/u/app.slice/${unit}`;
  Object.assign(files, { [`${dir}/memory.events`]: 'high 2773\noom_kill 0\n', [`${dir}/memory.current`]: String(3.95 * G), [`${dir}/memory.peak`]: String(4 * G), [`${dir}/memory.pressure`]: 'some avg10=90.00 avg60=1 avg300=1 total=1\nfull avg10=68.00 avg60=1 avg300=1 total=1\n' });
  h.c.tick();
  h.clock.t += 10_000; h.c.tick();
  assert.equal(h.c.kills.length, 0, 'not yet');
  h.clock.t += 11_000; h.c.tick();
  assert.equal(h.c.kills.length, 1);
  assert.ok(h.calls.some((c) => c[0] === 'systemctl' && c.includes('kill') && c.includes(unit)));
  const r = g.post(postOf());
  assert.match(r.hookSpecificOutput.additionalContext, /killed: memory cap 6 GB \(stalled at MemoryHigh 4 GB for 20 s, peak 4 GB\)/);
  // A pressure dip restarts the clock.
  const k = h.c.kills.length;
  files[`${dir}/memory.pressure`] = 'full avg10=10.00 avg60=1\n';
  h.c.tick();
  assert.equal(h.c.kills.length, k);
});

test('stall in a session scope: its biggest process goes, never the Claude Code process', async () => {
  const files = {};
  const h = caps({ files, config: { worker: { high: '6G', max: '8G' } } });
  await h.c.start();
  h.c.stop();
  const w = h.c.wrapSession(SID, 'worker', 'w');
  h.c.units.get(w.unit).pid = 100;
  const dir = `/cg/user.slice/u/app.slice/${w.unit}`;
  Object.assign(files, {
    [`${dir}/memory.events`]: 'oom_kill 0\n', [`${dir}/memory.current`]: String(5.9 * G), [`${dir}/memory.pressure`]: 'full avg10=80.00\n', [`${dir}/cgroup.procs`]: '100\n200\n300\n',
    '/proc/100/status': 'VmRSS:\t9000000 kB\n', '/proc/200/status': 'VmRSS:\t5000000 kB\n', '/proc/300/status': 'VmRSS:\t100 kB\n', '/proc/200/comm': 'ffmpeg\n', '/proc/300/comm': 'bash\n',
  });
  h.c.tick(); h.clock.t += 21_000; h.c.tick();
  assert.deepEqual(h.calls.filter((c) => c[0] === 'kill'), [['kill', 200, 'SIGKILL']]);
  assert.match(h.c.killText(h.c.kills[0]), /: ffmpeg 200$/);
});

test('learning: ffmpeg under a script in a session scope makes that script media for the heavy classifier', async () => {
  const files = {};
  const h = caps({ files });
  await h.c.start();
  h.c.stop();
  const w = h.c.wrapSession(SID, 'worker', 'w');
  h.c.units.get(w.unit).pid = 100;
  const dir = `/cg/user.slice/u/app.slice/${w.unit}`;
  Object.assign(files, {
    [`${dir}/memory.events`]: 'oom_kill 0\n', [`${dir}/cgroup.procs`]: '100\n150\n200\n',
    '/proc/200/comm': 'ffmpeg\n', '/proc/200/stat': '200 (ffmpeg) S 150 1 1', '/proc/150/stat': '150 (python3) S 100 1 1',
    '/proc/150/cmdline': 'python3\0-u\0tools/make_promo.py\0--fast\0', '/proc/150/comm': 'python3\n', '/proc/100/comm': 'claude\n',
  });
  h.c.tick();
  assert.deepEqual([...h.c.learned], ['make_promo.py']);
  const g = new MemGuard({ caps: h.c, sid: SID, owner: 'w', cwd: '/nowhere' });
  assert.match(g.pre(bash('python3 tools/make_promo.py')).hookSpecificOutput.updatedInput.command, /casa-job-/);
});

test('pressure: low MemAvailable or high PSI is "pressure" at once (load view resent); it clears after 3 calm samples', async () => {
  let p = { availPct: 50, psiFull: 0 };
  const h = caps({ pressure: () => p });
  await h.c.start();
  h.c.stop();
  assert.equal(h.c.view().pressure.state, 'ok');
  const before = h.changes();
  p = { availPct: 4, psiFull: 2 };
  h.c.tick();
  assert.equal(h.c.view().pressure.state, 'pressure');
  assert.equal(h.changes(), before + 1);
  assert.ok(h.logs.some((l) => /MEMORY PRESSURE: 4% available/.test(l)));
  p = { availPct: 40, psiFull: 35 };
  h.c.tick();
  assert.equal(h.c.view().pressure.state, 'pressure');
  p = { availPct: 40, psiFull: 1 };
  h.c.tick(); h.c.tick();
  assert.equal(h.c.view().pressure.state, 'pressure');
  h.c.tick();
  assert.equal(h.c.view().pressure.state, 'ok');
  assert.equal(h.c.view().pressure.since, null);
});

test('cleanup by unit name: start-up stops every leftover casa scope; the janitor only those of sessions not live; a session end stops its own', async () => {
  const listed = ['casa-sess-abcdef12-aa1.scope loaded active running casa', 'casa-job-11112222-bb2.scope loaded active running x', 'casa-sess-99998888-cc3.scope loaded active running y', 'other.scope loaded active running z'].join('\n');
  const h = caps({ execOut: (cmd, args) => (args.includes('list-units') ? { code: 0, stdout: listed, stderr: '' } : { code: 0, stdout: '', stderr: '' }) });
  await h.c.start();
  h.c.stop();
  const stop1 = h.calls.find((c) => c[0] === 'systemctl' && c.includes('stop'));
  assert.deepEqual(stop1.filter((a) => a.startsWith('casa-')), ['casa-sess-abcdef12-aa1.scope', 'casa-job-11112222-bb2.scope', 'casa-sess-99998888-cc3.scope']);
  assert.ok(h.calls.some((c) => c.includes('reset-failed')));
  // The janitor: a unit this process started for a live session stays.
  h.calls.length = 0;
  const w = h.c.wrapSession(SID, 'worker', 'w');
  const listed2 = `${w.unit} loaded active running a\ncasa-job-11112222-bb2.scope loaded active running x`;
  h.c.exec = async (cmd, args) => { h.calls.push([cmd, ...args]); return args.includes('list-units') ? { code: 0, stdout: listed2, stderr: '' } : { code: 0, stdout: '', stderr: '' }; };
  const stopped = await h.c.sweep('periodic', (sid8) => sid8 === 'abcdef12');
  assert.deepEqual(stopped, ['casa-job-11112222-bb2.scope']);
  // Not live any more: swept too.
  assert.deepEqual(await h.c.sweep('periodic', () => false), [w.unit, 'casa-job-11112222-bb2.scope']);
  // Session end: its scopes stopped.
  const w2 = h.c.wrapSession(SID, 'worker', 'w');
  h.calls.length = 0;
  await h.c.sessionEnded(SID);
  assert.equal(h.c.units.size, 0);
  assert.ok(h.calls.some((c) => c.includes('stop') && c.includes(w2.unit)));
});

test('session hooks: the memory guard\'s job-scope rewrite and the heavy guard in one PreToolUse group; heavy judges the command as written', async () => {
  const seen = [];
  const heavy = { waitMs: 1000, pre: async (input) => { seen.push(input.tool_input.command); return { continue: true }; }, post: () => ({ continue: true }), ended() {} };
  const mem = {
    pre: (input) => (input.tool_input.command === 'deny me' ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'no' } } : { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: { command: `wrapped ${input.tool_input.command}` } } }),
    post: () => ({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'killed: memory cap 6 GB' } }),
    ended() {},
  };
  const s = new RunnerSession({ sid: SID, cwd: '/w', mode: 'default', heavy, mem, emit: () => {}, log: () => {} });
  const hk = s.hooks(null);
  const g = hk.PreToolUse[1].hooks[0];
  assert.equal((await g(bash('ffmpeg -i a b'), 'tu-1', {})).hookSpecificOutput.updatedInput.command, 'wrapped ffmpeg -i a b');
  assert.deepEqual(seen, ['ffmpeg -i a b']);
  assert.equal((await g(bash('deny me'), 'tu-2', {})).hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(seen.length, 1, 'a memory deny never takes a heavy slot');
  assert.match((await hk.PostToolUse[0].hooks[0](postOf(), 'tu-1')).hookSpecificOutput.additionalContext, /killed/);
  // No mem, no heavy: only the kill guard.
  assert.equal(new RunnerSession({ sid: SID, cwd: '/w', mode: 'default', emit: () => {}, log: () => {} }).hooks(null).PostToolUse, undefined);
  assert.equal(existsSync('/nonexistent'), false);
});
