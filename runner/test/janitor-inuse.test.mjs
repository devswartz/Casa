/*
 * The janitor and a worktree someone else uses (homepc 2026-12-27: it killed a
 * live worker's test run in a finished worker's folder): `git worktree lock`,
 * and processes the folder's own worker did not start.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { Janitor, releaseWorktree } from '../src/hygiene.mjs';
import { listProcesses, pickVictims } from '../src/procguard.mjs';
import { worktreeLock } from '../src/repofiles.mjs';
import { Runner } from '../src/runner.mjs';
import { git, makeRepo } from './git-repo.mjs';

const linux = process.platform === 'linux';
const OLD = Date.now() - 3 * 24 * 3_600_000;

/** A worktree that is clean and merged (so the janitor would remove it), idle for days, with an ignored build output. */
async function fixture() {
  const f = makeRepo();
  writeFileSync(join(f.repo, '.gitignore'), 'target/\n');
  git(f.repo, 'add', '.gitignore'); git(f.repo, 'commit', '-q', '-m', 'ignore');
  const w = await f.wt.create({ top: f.repo, project: 'proj', id: 'w0000001', task: 'work', fromBranch: 'main' });
  mkdirSync(join(w.path, 'target'));
  writeFileSync(join(w.path, 'target', 'big.bin'), 'x'.repeat(1000));
  const gd = git(w.path, 'rev-parse', '--absolute-git-dir');
  for (const p of [join(gd, 'HEAD'), join(gd, 'logs', 'HEAD')]) utimesSync(p, OLD / 1000, OLD / 1000);
  const node = { sid: 'w0000001-x', parent: 'm', state: 'done', worktree: w.path, branch: w.branch, target: 'main', repo: f.repo, updated: OLD, lastTs: OLD, ended: OLD };
  return { ...f, w, node };
}
function janitor(f, nodes, reap) {
  const logs = [];
  const j = new Janitor({ root: dirname(dirname(f.w.path)), wt: f.wt, mode: () => 'on', nodes: () => nodes, isLive: () => false, liveDirs: () => [], reap, log: (m) => logs.push(m) });
  return { j, logs };
}
/** The runner's own reap methods on a given process list; `kills` gets what would be reaped. */
function runner(procs, o = {}) {
  const kills = [];
  const r = Object.assign(Object.create(Runner.prototype), {
    o: { platform: 'win32', listProcesses: async () => procs, reap: async (x) => { kills.push(...pickVictims(procs, { ...x, others: x.others(procs), protect: [], platform: 'win32' })); return { killed: [], errors: [] }; } },
    c: { projects: [] }, workerPids: new Map(), workerTimes: new Map(), sessions: new Map(), live: () => null, log: () => {}, ...o,
  });
  return { r, kills };
}

test('a locked worktree is left completely alone, finished worker or orphan, low disk or not, and named with its reason', async () => {
  const f = await fixture();
  assert.equal(worktreeLock(f.w.path), null);
  assert.equal(worktreeLock(f.repo), null);
  git(f.repo, 'worktree', 'lock', '--reason', 'night batch, Game Design', f.w.path);
  assert.equal(worktreeLock(f.w.path), 'night batch, Game Design');
  for (const nodes of [[f.node], []]) {
    for (const aggressive of [false, true]) {
      let reaps = 0;
      const { j, logs } = janitor(f, nodes, async () => { reaps++; });
      const s = await j.run({ aggressive });
      assert.equal(reaps, 0);
      assert.deepEqual([s.items[0].action, s.items[0].why], ['skipped', 'locked: night batch, Game Design']);
      assert.ok(existsSync(join(f.w.path, 'target', 'big.bin')));
      assert.match(logs.at(-1), /1 locked: .*w0000001: night batch, Game Design/);
      assert.equal(j.view().last.locked[0].why, 'night batch, Game Design');
    }
  }
  // Unlocked, without a reason given before: it goes as always.
  git(f.repo, 'worktree', 'unlock', f.w.path);
  git(f.repo, 'worktree', 'lock', f.w.path);
  assert.equal(worktreeLock(f.w.path), 'no reason given');
  git(f.repo, 'worktree', 'unlock', f.w.path);
  assert.equal((await janitor(f, [f.node]).j.run()).removed, 1);
});

test('release on finish/stop: a locked worktree is neither removed nor cleaned, and nothing is killed for being in it', async () => {
  const f = await fixture();
  git(f.repo, 'worktree', 'lock', '--reason', 'in use', f.w.path);
  let cleanups = 0;
  const r = await releaseWorktree(f.wt, { dir: f.w.path, branch: f.w.branch, targets: ['main'], top: f.repo, cleanup: async () => { cleanups++; } });
  assert.deepEqual([r.action, r.why, cleanups], ['skipped', 'locked: in use', 0]);
  assert.ok(existsSync(join(f.w.path, 'target', 'big.bin')));
  const procs = [{ pid: 900, ppid: 1, started: OLD - 5, cmd: `node ${f.w.path}/x.js` }, { pid: 77, ppid: 1, started: OLD - 9, cmd: 'claude.exe' }, { pid: 78, ppid: 77, started: OLD - 8, cmd: 'node own' }];
  const { r: run, kills } = runner(procs);
  run.workerPids.set(f.node.sid, 77);
  await run.reapNode(f.node);
  assert.deepEqual(kills.sort(), [77, 78], 'only the stopped worker\'s own process tree');
});

test('Windows: a test run another live worker started in a finished worker\'s folder, its Git Bash parent gone, is not killed and keeps the folder', async () => {
  const f = await fixture();
  const own = { pid: 900, ppid: 899, started: OLD - 1000, cmd: `node ${f.w.path}\\server.js` };
  const theirs = { pid: 950, ppid: 949, started: Date.now() - 60_000, cmd: `python ${f.w.path}\\tests\\run.py` };
  const live = { pid: 960, ppid: process.pid, started: OLD - 2000, cmd: `git -C ${f.w.path} log` };
  for (const [nodes, procs] of [[[f.node], [own, theirs]], [[f.node], [{ ...theirs, started: null }]], [[], [theirs]], [[], [own]], [[f.node], [live]]]) {
    const { r, kills } = runner(procs);
    const { j, logs } = janitor(f, nodes, (d, n, p) => r.janitorReap(d, n, p));
    const s = await j.run({ aggressive: true });
    assert.deepEqual(kills, []);
    assert.equal(s.items[0].action, 'skipped');
    assert.match(s.items[0].why, /^in use by a process its worker did not start: 9[056]0 /);
    assert.ok(logs.some((l) => /left alone: in use by/.test(l)));
    assert.ok(existsSync(join(f.w.path, 'target', 'big.bin')));
  }
  // The worker's own leftover alone: killed, and the worktree goes.
  const { r, kills } = runner([own]);
  const s = await janitor(f, [f.node], (d, n, p) => r.janitorReap(d, n, p)).j.run();
  assert.deepEqual([kills, s.removed], [[900], 1]);
});

test('an unreadable process list decides nothing: the worktree stays', async () => {
  const f = await fixture();
  const s = await janitor(f, [f.node], async () => { throw new Error('process list failed'); }).j.run();
  assert.equal(s.items[0].action, 'skipped');
  assert.match(s.errors[0], /process list failed/);
  assert.ok(existsSync(f.w.path));
});

test('Linux process list: start times on this clock', { skip: !linux }, async () => {
  const t = Date.now();
  const c = spawn('sleep', ['30'], { stdio: 'ignore' });
  try {
    const p = (await listProcesses()).find((x) => x.pid === c.pid);
    assert.ok(Math.abs(p.started - t) < 1500, `${p.started - t} ms off`);
  } finally { c.kill('SIGKILL'); }
});
