/*
 * Worker processes (src/procguard.mjs): priority, the SDK spawner, and the
 * reaper against REAL child processes (sleeper trees): what belongs to a
 * worker dies, everything else survives. Windows paths are checked
 * statically (fake list/exec): they need a real-PC check.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { constants, getPriority, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  descendants, inside, listProcesses, makeSpawner, mentions, parseTabbed, pickVictims, priorityValue, reapWorker, workerPriority,
} from '../src/procguard.mjs';
import { ancestorPids } from '../src/killguard.mjs';

const posix = process.platform !== 'win32';
const linux = process.platform === 'linux';
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(pred, ms = 5000, what = 'condition') {
  const t0 = Date.now();
  while (!(await pred())) { if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`); await sleep(25); }
}
const kids = (pid) => listProcesses().then((ps) => [...descendants(ps, [pid])]);
const cleanup = [];
process.on('exit', () => { for (const p of cleanup) { try { process.kill(p, 'SIGKILL'); } catch { /* gone */ } } });

test('workerPriority: env wins, then config, default belownormal; unknown warns', () => {
  assert.equal(workerPriority({}, {}), 'belownormal');
  assert.equal(workerPriority({ CASA_RUNNER_WORKER_PRIORITY: 'LOW' }, { workerPriority: 'normal' }), 'low');
  assert.equal(workerPriority({}, { workerPriority: 'normal' }), 'normal');
  assert.equal(workerPriority({}, { workerPriority: 'below_normal' }), 'belownormal');
  const w = [];
  assert.equal(workerPriority({ CASA_RUNNER_WORKER_PRIORITY: 'turbo' }, {}, (m) => w.push(m)), 'belownormal');
  assert.match(w[0], /turbo is not normal\|belownormal\|low/);
  assert.equal(priorityValue('belownormal'), constants.priority.PRIORITY_BELOW_NORMAL);
  assert.equal(priorityValue('low'), constants.priority.PRIORITY_LOW);
  assert.equal(priorityValue('normal'), null);
});

test('the spawner: a real worker process runs at nice 10 (belownormal) / 19 (low), its own group, children inherit', { skip: !posix }, async () => {
  for (const [level, nice] of [['belownormal', 10], ['low', 19], ['normal', getPriority()]]) {
    const seen = [];
    const sp = makeSpawner({ level, onSpawn: (pid) => seen.push(pid) });
    const child = sp({ command: 'sh', args: ['-c', 'sleep 30 & wait'], cwd: tmpdir(), env: process.env, signal: new AbortController().signal });
    cleanup.push(child.pid);
    assert.deepEqual(seen, [child.pid]);
    await until(async () => (await kids(child.pid)).length > 0, 5000, 'the sleeper');
    // `nice -n N` is an INCREMENT on the parent's own niceness (clamped at 19): a test
    // run from a niced shell (npm under a low-priority session) starts from that base.
    const want = level === 'normal' ? getPriority() : Math.min(19, getPriority() + nice);
    assert.equal(getPriority(child.pid), want, level);
    const [k] = await kids(child.pid);
    assert.equal(getPriority(k), want, `${level}: inherited by the child`);
    if (linux) {
      const stat = readFileSync(`/proc/${child.pid}/stat`, 'utf8');
      assert.equal(Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[2]), child.pid, 'a process group leader');
    }
    process.kill(-child.pid, 'SIGKILL');
  }
});

test('the spawner on POSIX goes through nice -n (same pid after exec); without nice it sets the priority after the start', () => {
  const calls = [];
  const fake = { pid: 7, stderr: { on: () => {} }, once: () => {} };
  makeSpawner({ level: 'low', platform: 'linux', nice: '/usr/bin/nice', spawnFn: (c, a, o) => { calls.push([c, a, o.detached]); return fake; }, setPriority: () => calls.push('set') })({ command: '/x/claude', args: ['--a'], env: {} });
  assert.deepEqual(calls, [['/usr/bin/nice', ['-n', '19', '/x/claude', '--a'], true]]);
  calls.length = 0;
  makeSpawner({ level: 'belownormal', platform: 'darwin', nice: null, spawnFn: (c, a, o) => { calls.push([c, a, o.detached]); return fake; }, setPriority: (pid, v) => calls.push([pid, v]) })({ command: '/x/claude', args: [], env: {} });
  assert.deepEqual(calls, [['/x/claude', [], true], [7, constants.priority.PRIORITY_BELOW_NORMAL]]);
  calls.length = 0;
  makeSpawner({ level: 'normal', platform: 'linux', nice: '/usr/bin/nice', spawnFn: (c, a) => { calls.push([c, a]); return fake; }, setPriority: () => calls.push('set') })({ command: '/x/claude', args: [], env: {} });
  assert.deepEqual(calls, [['/x/claude', []]], 'normal: plain spawn, nothing set');
});

test('the spawner on Windows (static): no detached, hidden window, BELOW_NORMAL set on the pid, stderr drained', () => {
  const calls = [];
  const fakeChild = { pid: 4242, stderr: { on: () => {} }, once: () => {} };
  const sp = makeSpawner({
    level: 'belownormal', platform: 'win32',
    spawnFn: (cmd, args, opts) => { calls.push({ cmd, args, opts }); return fakeChild; },
    setPriority: (pid, v) => calls.push({ pid, v }),
  });
  const sig = new AbortController().signal;
  assert.equal(sp({ command: 'C:\\x\\claude.exe', args: ['--a'], cwd: 'C:\\w', env: { A: '1' }, signal: sig }), fakeChild);
  assert.equal(calls[0].opts.detached, undefined);
  assert.equal(calls[0].opts.windowsHide, true);
  assert.equal(calls[0].opts.signal, sig);
  assert.deepEqual(calls[0].opts.stdio, ['pipe', 'pipe', 'pipe']);
  assert.deepEqual(calls[1], { pid: 4242, v: constants.priority.PRIORITY_BELOW_NORMAL });
  // A priority failure is a warning, never a failed spawn.
  const logs = [];
  const sp2 = makeSpawner({ platform: 'win32', spawnFn: () => fakeChild, setPriority: () => { throw new Error('EPERM'); }, log: (m) => logs.push(m) });
  assert.equal(sp2({ command: 'c', args: [], env: {} }), fakeChild);
  assert.match(logs[0], /could not lower the priority of worker process 4242/);
});

test('reap by pid: a worker\'s real process tree dies (and its orphans, by process group); an unrelated sleeper survives', { skip: !posix }, async () => {
  const other = spawn('sleep', ['60'], { stdio: 'ignore' });
  cleanup.push(other.pid);
  // The worker: a group leader with a child and a grandchild.
  const w = spawn('sh', ['-c', 'sh -c "sleep 60 & wait" & sleep 60 & wait'], { stdio: 'ignore', detached: true });
  cleanup.push(w.pid);
  await until(async () => (await kids(w.pid)).length >= 3, 5000, 'the worker tree');
  const tree = await kids(w.pid);
  // An orphan in its group (its parent exited): no longer a descendant, still the worker's.
  const o = spawn('sh', ['-c', 'sleep 60 & echo $!'], { stdio: ['ignore', 'pipe', 'ignore'], detached: true });
  const orphan = Number((await new Promise((r) => o.stdout.once('data', r))).toString().trim());
  cleanup.push(orphan);
  await until(() => !alive(o.pid) || true);
  const r = await reapWorker({ pid: w.pid, self: true, protect: await ancestorPids(), graceMs: 300 });
  assert.equal(r.errors.length, 0, r.errors.join());
  await until(() => !alive(w.pid) && tree.every((p) => !alive(p)), 5000, 'the tree to die');
  assert.ok(alive(other.pid), 'unrelated sleeper survives');
  assert.ok(alive(orphan), 'another group\'s orphan survives');
  // The orphan's own group, reaped by its (exited) leader's pid.
  await until(() => { try { process.kill(o.pid, 0); return false; } catch { return true; } }, 3000, 'the orphan\'s parent to exit');
  await reapWorker({ pid: o.pid, self: true, graceMs: 200 });
  await until(() => !alive(orphan), 5000, 'the group orphan to die');
  assert.ok(alive(other.pid));
  other.kill('SIGKILL');
});

test('reap by worktree: a process whose cwd is inside it dies; others (another dir, a protected tree) survive', { skip: !linux }, async () => {
  const base = mkdtempSync(join(tmpdir(), 'casa-reap-'));
  const wt = join(base, 'wt-1234abcd');
  const sub = join(wt, 'packages', 'web');
  mkdirSync(sub, { recursive: true });
  const elsewhere = join(base, 'wt-1234abcd-other');
  mkdirSync(elsewhere);
  const inWt = spawn('sleep', ['60'], { cwd: sub, stdio: 'ignore' });
  const notWt = spawn('sleep', ['60'], { cwd: elsewhere, stdio: 'ignore' });
  const prot = spawn('sh', ['-c', 'sleep 60 & wait'], { cwd: wt, stdio: 'ignore' });
  cleanup.push(inWt.pid, notWt.pid, prot.pid);
  await until(async () => (await kids(prot.pid)).length > 0, 5000, 'the protected tree');
  const protKid = (await kids(prot.pid))[0];
  const r = await reapWorker({ dir: wt, protect: await ancestorPids(), others: [prot.pid], graceMs: 200 });
  assert.deepEqual(r.errors, []);
  await until(() => !alive(inWt.pid) || inWt.exitCode != null || inWt.signalCode != null, 5000, 'the dev server in the worktree');
  assert.equal(inWt.signalCode ?? 'SIGTERM', 'SIGTERM');
  assert.ok(alive(notWt.pid), 'a sibling dir with the same prefix is not inside');
  assert.ok(alive(prot.pid) && alive(protKid), 'another session\'s tree survives');
  assert.ok(alive(process.pid));
  notWt.kill('SIGKILL'); prot.kill('SIGKILL'); try { process.kill(protKid, 'SIGKILL'); } catch { /* gone */ }
});

test('pickVictims: never the runner, its ancestors, pid 0/1/4, or another session\'s tree; a reused pid is not ours', () => {
  const procs = [
    { pid: 1, ppid: 0, cmd: 'init' },
    { pid: 100, ppid: 1, cmd: 'node runner' },
    { pid: 200, ppid: 100, cmd: '/x/claude --output-format stream-json', pgid: 200 },
    { pid: 201, ppid: 200, cmd: 'bash -c npm run dev', pgid: 200 },
    { pid: 202, ppid: 201, cmd: 'node vite', pgid: 200 },
    { pid: 300, ppid: 100, cmd: '/x/claude manager', pgid: 300 },
    { pid: 301, ppid: 300, cmd: 'git -C /w/proj/wt-aaaa1111 log', pgid: 300 },
    { pid: 400, ppid: 1, cmd: 'node /w/proj/wt-aaaa1111/node_modules/.bin/vite', pgid: 200 },
    { pid: 500, ppid: 1, cmd: 'node /w/proj/wt-aaaa1111b/vite', pgid: 500 },
  ];
  const v = pickVictims(procs, { pid: 200, self: true, dir: '/w/proj/wt-aaaa1111', protect: [100, 1], others: [300], platform: 'linux' });
  assert.deepEqual([...v].sort(), [200, 201, 202, 400]);
  // self false: the worker's own process stays.
  assert.deepEqual([...pickVictims(procs, { pid: 200, protect: [100], platform: 'linux' })].sort(), [201, 202, 400]);
  // others as a function of the list (the runner's other children).
  assert.ok(!pickVictims(procs, { dir: '/w/proj/wt-aaaa1111', others: (ps) => ps.filter((p) => p.ppid === 100 && p.pid !== 200).map((p) => p.pid), platform: 'linux' }).has(301));
  // The pid was reused by something else: neither it nor its children are ours.
  const reused = [{ pid: 200, ppid: 1, cmd: 'postgres' }, { pid: 201, ppid: 200, cmd: 'postgres worker' }];
  assert.equal(pickVictims(reused, { pid: 200, self: true, pidMatch: /claude/i, platform: 'linux' }).size, 0);
  // Never a root-ish path.
  assert.equal(mentions('node C:\\x\\y', 'C:\\', true), false);
});

test('Windows (static): commandline match any case/slash; taskkill by single pid, parents first, never /T or an image name', async () => {
  assert.ok(inside('c:\\Users\\d\\WT\\a\\b', 'C:\\Users\\d\\wt\\a', true));
  assert.ok(!inside('C:\\Users\\d\\wt\\ab', 'C:\\Users\\d\\wt\\a', true));
  assert.ok(mentions('"C:\\Program Files\\nodejs\\node.exe" c:/users/d/wt/proj/abc12345/node_modules/vite/bin/vite.js', 'C:\\Users\\d\\wt\\proj\\abc12345', true));
  const listed = parseTabbed('4\t0\t\tSystem\r\n100\t50\t1000\tnode runner\r\n200\t100\t2000\tclaude.exe --x\r\n201\t200\t2001\tcmd /c npm run dev\r\n202\t201\t2002\tnode C:\\wt\\proj\\abc12345\\node_modules\\vite\\bin\\vite.js\r\n600\t9999\t3000\tnode C:\\wt\\proj\\abc12345\\server.js\r\n601\t600\t3001\tchrome.exe --headless\r\n700\t1\t3002\tnode C:\\other\\x.js\r\n');
  assert.equal(listed.length, 8);
  const execs = [];
  const r = await reapWorker({
    pid: 200, self: true, dir: 'C:\\wt\\proj\\abc12345', platform: 'win32', protect: [100, 50],
    list: async () => listed, exec: async (cmd, args) => { execs.push([cmd, ...args]); return { code: 0, stdout: 'SUCCESS', stderr: '' }; },
  });
  assert.deepEqual(execs.map((e) => e.join(' ')), [200, 201, 202, 600, 601].map((p) => `taskkill /F /PID ${p}`));
  assert.equal(r.killed.length, 5);
});

// 2026-12-26, homepc: World Simulation's waiting night run (44684, its real
// parent 47992 long gone) hung below worker ccf73e17 once Windows gave 47992
// to a console of that worker. Closing the worker would have killed the run.
const REUSED = [
  { pid: 100, ppid: 50, started: 1000, cmd: 'node runner' },
  { pid: 9600, ppid: 100, started: 5000, cmd: 'claude.exe' },
  { pid: 42584, ppid: 9600, started: 6000, cmd: 'bash.exe' },
  { pid: 47992, ppid: 42584, started: 6000, cmd: 'conhost.exe' },
  { pid: 44684, ppid: 47992, started: 3000, cmd: 'bash.exe night.sh' },
  { pid: 17200, ppid: 44684, started: 3001, cmd: 'bash.exe night.sh' },
];
test('Windows: a process older than its "parent" (a reused pid) is not its child and survives the reap', async () => {
  const killed = [];
  const reap = (list, o = {}) => reapWorker({ pid: 9600, self: true, platform: 'win32', protect: [100, 50], pidMatch: /claude/i, list: async () => list, exec: async (c, a) => { assert.ok(!a.includes('/T')); killed.push(+a.at(-1)); return { code: 0, stdout: '', stderr: '' }; }, ...o });
  await reap(REUSED);
  assert.deepEqual(killed, [9600, 42584, 47992]);
  // The same link below something found by its worktree.
  killed.length = 0;
  await reap(REUSED.map((p) => (p.pid === 42584 ? { ...p, ppid: 1, cmd: 'bash C:\\wt\\proj\\abc12345\\x.sh' } : p)), { pid: null, dir: 'C:\\wt\\proj\\abc12345' });
  assert.deepEqual(killed, [42584, 47992]);
  // The worker's own process has exited: its start and end say which children are its own.
  const gone = [REUSED[0], ...[[1, 4000], [2, 6000], [3, 9000], [4, null]].map(([pid, started]) => ({ pid: 700 + pid, ppid: 9600, started, cmd: 'x' }))];
  assert.deepEqual([...pickVictims(gone, { pid: 9600, self: true, since: 5000, until: 8000, platform: 'win32' })], [702]);
  assert.equal(pickVictims(gone, { pid: 9600, self: true, platform: 'win32' }).size, 0, 'start unknown: nothing by the pid');
  // The pid went to another claude after the worker's own had exited.
  assert.equal(pickVictims(REUSED, { pid: 9600, self: true, pidMatch: /claude/i, since: 100, until: 4000, platform: 'win32' }).size, 0);
  // What is spared goes by parent pid alone: better too many than one too few.
  assert.ok(!pickVictims(REUSED, { dir: 'night.sh-dir', others: [9600], platform: 'win32' }).has(44684));
  assert.ok(descendants(REUSED, [9600]).has(44684));
});

test('Windows: what a victim starts between the list and its end is found by the second look, a stranger is not', async () => {
  const killed = [];
  const lists = [REUSED, [REUSED[0], REUSED[4], REUSED[5], { pid: 800, ppid: 42584, started: 7000, cmd: 'node late' }, { pid: 801, ppid: 1, started: 7000, cmd: 'other' }]];
  const asked = [];
  await reapWorker({ pid: 9600, self: true, platform: 'win32', protect: [100], list: async (a) => { asked.push(!!a.fresh); return lists.shift(); }, exec: async (c, a) => { killed.push(+a.at(-1)); return { code: 0, stdout: '', stderr: '' }; } });
  assert.deepEqual(asked, [false, true]);
  assert.deepEqual(killed, [9600, 42584, 47992, 800]);
});

test('Windows: a process list without start times is an error, nothing is decided from it', async () => {
  const exec = async () => ({ code: 0, stdout: '4\t0\t\tSystem\r\n100\t50\t\tnode\r\n', stderr: '' });
  await assert.rejects(listProcesses({ platform: 'win32', exec }), /no start times/);
  const r = await reapWorker({ pid: 100, self: true, platform: 'win32', exec });
  assert.deepEqual([r.killed, r.errors.length], [[], 1]);
});

test('listProcesses on this box: sees itself with its parent and cwd', { skip: !linux }, async () => {
  const ps = await listProcesses();
  const me = ps.find((p) => p.pid === process.pid);
  assert.equal(me.ppid, process.ppid);
  assert.equal(me.cwd, process.cwd());
});
