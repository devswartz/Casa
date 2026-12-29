/*
 * Disk hygiene (src/hygiene.mjs) against REAL git in throwaway repositories:
 * release only what is pushed/merged and clean, otherwise keep the worktree
 * and delete only ignored build outputs; the janitor's skips; the disk guard.
 * Synthetic content only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, symlinkSync, writeFileSync, readFileSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CLEANUP_DIR, DiskGuard, GB, Janitor, buildOutputs, dirSize, fmtGB, hygieneTiming, janitorMode, measureFree, releaseWorktree, sweepTmp,
  inspect,
} from '../src/hygiene.mjs';
import { tmpDir } from '../../test/tmp.mjs';
import { samePath, WorktreeLocks } from '../src/worktree.mjs';
import { git, makeRepo } from './git-repo.mjs';

const put = (dir, rel, text = 'x') => { mkdirSync(join(dir, rel, '..'), { recursive: true }); writeFileSync(join(dir, rel), text); };
const commitIn = (dir, file, text, msg) => { put(dir, file, text); git(dir, 'add', file); git(dir, 'commit', '-q', '-m', msg); };

/** A repo whose .gitignore names build outputs (and an ignored non-build file), a bare origin, and one worker worktree. */
async function fixture(id = 'w0000001') {
  const f = makeRepo();
  commitIn(f.repo, '.gitignore', 'target/\nnode_modules/\nbin/\nobj/\n.env\n*.log\n', 'ignore');
  const remote = join(f.base, 'origin.git');
  git(f.base, 'init', '-q', '--bare', remote);
  git(f.repo, 'remote', 'add', 'origin', remote);
  git(f.repo, 'push', '-q', 'origin', 'main');
  const w = await f.wt.create({ top: f.repo, project: 'proj', id, task: 'work', fromBranch: 'main' });
  commitIn(w.path, 'src/a.rs', 'fn main() {}\n', 'work');
  // Build outputs git ignores.
  put(w.path, 'target/debug/big.bin', 'B'.repeat(50_000));
  put(w.path, 'web/package.json', '{}');
  git(w.path, 'add', 'web/package.json'); git(w.path, 'commit', '-q', '-m', 'web');
  put(w.path, 'web/node_modules/pkg/index.js', 'N'.repeat(20_000));
  put(w.path, 'app/app.csproj', '<Project/>');
  git(w.path, 'add', 'app/app.csproj'); git(w.path, 'commit', '-q', '-m', 'csproj');
  put(w.path, 'app/bin/Debug/app.dll', 'D'.repeat(10_000));
  put(w.path, 'app/obj/x.json', '{}');
  // Ignored, but not build output: never touched.
  put(w.path, 'tools/bin/run.sh', 'echo hi');
  put(w.path, '.env', 'SECRET=synthetic');
  put(w.path, 'debug.log', 'log');
  return { ...f, remote, w };
}

test('samePath: git\'s forward slashes and Windows case match node\'s backslashes', () => {
  assert.ok(samePath('C:/Users/Dev/.config/wt/proj/abc', 'C:\\Users\\dev\\.config\\wt\\proj\\abc\\', 'win32'));
  assert.ok(samePath('/a/b', '/a/b/', 'linux'));
  assert.ok(!samePath('/a/B', '/a/b', 'linux'));
  assert.ok(!samePath(null, '/a'));
});

test('buildOutputs: only ignored build-output dirs; bin/obj only beside a .NET project', async () => {
  const { w, wt } = await fixture();
  const list = (await buildOutputs(wt, w.path)).sort();
  assert.deepEqual(list, ['app/bin/', 'app/obj/', 'target/', 'web/node_modules/']);
});

test('pushed + clean: the worktree is removed (ignored files too), the branch kept by the existing rule, bytes reported', async () => {
  const { repo, w, wt } = await fixture();
  git(repo, 'push', '-q', 'origin', w.branch);
  const r = await releaseWorktree(wt, { dir: w.path, branch: w.branch, targets: ['main'], top: repo });
  assert.equal(r.action, 'removed', r.text);
  assert.equal(existsSync(w.path), false);
  assert.ok(r.freed > 80_000, `freed ${r.freed}`);
  assert.match(r.text, /^worktree released: freed [\d.]+ [MG]B/);
  // Pushed but not merged into main: the branch keeps its commits.
  assert.notEqual(git(repo, 'branch', '--list', w.branch), '');
  assert.match(r.text, /branch .* kept: \d commit\(s\) not in main/);
});

test('merged into main + clean: removed and its branch deleted', async () => {
  const { repo, w, wt } = await fixture();
  git(repo, 'merge', '-q', '--ff-only', w.branch);
  const r = await releaseWorktree(wt, { dir: w.path, branch: w.branch, targets: ['main'], top: repo });
  assert.equal(r.action, 'removed', r.text);
  assert.equal(existsSync(w.path), false);
  assert.equal(git(repo, 'branch', '--list', w.branch), '');
});

test('unpushed: worktree KEPT, only ignored build outputs deleted; source, .env, logs and a non-.NET bin/ stay', async () => {
  const { repo, w, wt } = await fixture();
  const r = await releaseWorktree(wt, { dir: w.path, branch: w.branch, targets: ['main'], top: repo });
  assert.equal(r.action, 'cleaned', r.text);
  assert.match(r.text, /^worktree kept because unpushed.*; build outputs cleaned: [\d.]+ [MG]B$/);
  assert.ok(r.freed >= 80_000);
  for (const gone of ['target', 'web/node_modules', 'app/bin', 'app/obj']) assert.equal(existsSync(join(w.path, gone)), false, gone);
  for (const kept of ['src/a.rs', 'app/app.csproj', 'tools/bin/run.sh', '.env', 'debug.log']) assert.ok(existsSync(join(w.path, kept)), kept);
  assert.equal(readFileSync(join(w.path, '.env'), 'utf8'), 'SECRET=synthetic');
  assert.notEqual(git(repo, 'branch', '--list', w.branch), '');
  // The main checkout is untouched.
  assert.deepEqual(git(repo, 'status', '--porcelain'), '');
});

test('dirty (pushed, but an untracked file): kept, the untracked file and edits survive, build outputs cleaned', async () => {
  const { repo, w, wt } = await fixture();
  git(repo, 'push', '-q', 'origin', w.branch);
  put(w.path, 'notes.md', 'unsaved work');
  put(w.path, 'src/a.rs', 'fn main() { edited }\n');
  const r = await releaseWorktree(wt, { dir: w.path, branch: w.branch, targets: ['main'], top: repo });
  assert.equal(r.action, 'cleaned');
  assert.match(r.text, /kept because dirty: 2 uncommitted\/untracked file/);
  assert.equal(readFileSync(join(w.path, 'notes.md'), 'utf8'), 'unsaved work');
  assert.equal(readFileSync(join(w.path, 'src/a.rs'), 'utf8'), 'fn main() { edited }\n');
  assert.equal(existsSync(join(w.path, 'target')), false);
});

test('a rebase in progress is not clean: kept', async () => {
  const { repo, w, wt } = await fixture();
  git(repo, 'push', '-q', 'origin', w.branch);
  const gd = git(w.path, 'rev-parse', '--absolute-git-dir');
  mkdirSync(join(gd, 'rebase-merge'));
  const r = await releaseWorktree(wt, { dir: w.path, branch: w.branch, targets: ['main'], top: repo });
  assert.notEqual(r.action, 'removed');
  assert.match(r.why, /rebase-merge is in progress/);
  assert.ok(existsSync(join(w.path, 'src/a.rs')));
});

test('dry run: nothing deleted, what would go is measured', async () => {
  const { repo, w, wt } = await fixture();
  const r = await releaseWorktree(wt, { dir: w.path, branch: w.branch, targets: ['main'], top: repo, dry: true });
  assert.ok(r.would >= 80_000);
  assert.equal(r.freed, 0);
  assert.match(r.text, /^dry run: worktree kept because unpushed/);
  assert.ok(existsSync(join(w.path, 'target/debug/big.bin')));
  git(repo, 'push', '-q', 'origin', w.branch);
  const r2 = await releaseWorktree(wt, { dir: w.path, branch: w.branch, targets: ['main'], top: repo, dry: true });
  assert.match(r2.text, /^dry run: worktree would be released/);
  assert.ok(existsSync(w.path));
});

test('the main checkout is never touched', async () => {
  const { repo, wt } = await fixture();
  put(repo, 'target/x', 'build');
  const r = await releaseWorktree(wt, { dir: repo, branch: 'main', targets: ['main'] });
  assert.equal(r.action, 'skipped');
  assert.ok(existsSync(join(repo, 'target/x')));
});

test('the main checkout is never touched, also when the worktree list spells its path another way (Windows: mapped drive, 8.3 name)', async () => {
  const { repo, w, wt } = await fixture();
  put(repo, 'target/x', 'build');
  const list = wt.list.bind(wt);
  wt.list = async (d) => (await list(d)).map((x, i) => (i ? x : { ...x, path: 'X:/REPO~1' }));
  const r = await releaseWorktree(wt, { dir: repo, branch: 'main', targets: ['main'] });
  assert.equal(r.why, 'the main checkout');
  assert.ok(existsSync(join(repo, 'target/x')));
  assert.equal((await inspect(wt, w.path)).isMain, false);
});

// ---------------------------------------------------------------- janitor ---

const OLD = Date.now() - 3 * 24 * 3_600_000;
function janitor(f, nodes, { live = [], liveDirs = [], mode = 'on', locks } = {}) {
  const released = [];
  const j = new Janitor({
    root: join(f.base, 'worktrees'), wt: f.wt, mode: () => mode, locks,
    nodes: () => nodes, isLive: (sid) => live.includes(sid), liveDirs: () => liveDirs,
    onReleased: (n) => released.push(n.sid), projects: () => [{ name: 'Proj' }], slug: (n) => n.toLowerCase(),
  });
  return { j, released };
}
const setAge = (dir, ms) => {
  const gd = git(dir, 'rev-parse', '--absolute-git-dir');
  for (const p of [dir, join(gd, 'index'), join(gd, 'HEAD'), join(gd, 'logs', 'HEAD')]) { try { utimesSync(p, ms / 1000, ms / 1000); } catch { /* absent */ } }
};
const age = (dir) => {
  const gd = git(dir, 'rev-parse', '--absolute-git-dir');
  for (const p of [dir, join(gd, 'index'), join(gd, 'HEAD'), join(gd, 'logs', 'HEAD')]) { try { utimesSync(p, OLD / 1000, OLD / 1000); } catch { /* absent */ } }
};

test('janitor: finished+pushed released, live session skipped, recent skipped unless aggressive, orphan unpushed left; per-project sizes', async () => {
  const f = await fixture('done0001');
  const { repo, wt } = f;
  git(repo, 'push', '-q', 'origin', f.w.branch);
  const live = await wt.create({ top: repo, project: 'proj', id: 'live0001', task: 'live', fromBranch: 'main' });
  const recent = await wt.create({ top: repo, project: 'proj', id: 'rcnt0001', task: 'recent', fromBranch: 'main' });
  commitIn(recent.path, 'r.txt', 'r', 'recent work');
  put(recent.path, 'target/x', 'R'.repeat(5000));
  const orphan = await wt.create({ top: repo, project: 'proj', id: 'orph0001', task: 'orphan', fromBranch: 'main' });
  commitIn(orphan.path, 'o.txt', 'o', 'orphan work');
  put(orphan.path, 'node_modules/x', 'O'.repeat(5000));
  for (const d of [f.w.path, live.path, orphan.path]) age(d);
  const nodes = [
    { sid: 'done0001-x', state: 'done', worktree: f.w.path, branch: f.w.branch, target: 'main', repo, updated: OLD, lastTs: OLD },
    { sid: 'live0001-x', state: 'done', worktree: live.path, branch: live.branch, target: 'main', repo, updated: OLD, lastTs: OLD },
    { sid: 'rcnt0001-x', state: 'done', worktree: recent.path, branch: recent.branch, target: 'main', repo, updated: Date.now(), lastTs: Date.now() },
  ];
  const { j, released } = janitor(f, nodes, { live: ['live0001-x'] });
  const s = await j.run({ reason: 'test' });
  const by = Object.fromEntries(s.items.map((i) => [i.dir.split(/[\\/]/).at(-1), i]));
  assert.equal(by.done0001.action, 'removed');
  assert.equal(existsSync(f.w.path), false);
  assert.deepEqual(released, ['done0001-x']);
  assert.equal(by.live0001.action, 'skipped');
  assert.match(by.live0001.why, /session open/);
  assert.equal(by.rcnt0001.action, 'skipped');
  assert.match(by.rcnt0001.why, /touched in the last 30 min/);
  assert.ok(existsSync(join(recent.path, 'target/x')));
  assert.equal(by.orph0001.action, 'skipped');
  assert.match(by.orph0001.why, /orphan/);
  assert.ok(existsSync(join(orphan.path, 'node_modules/x')));
  const v = j.view();
  assert.equal(v.projects[0].project, 'Proj', 'folder slug mapped back to the project name');
  assert.equal(v.projects[0].worktrees, 3);
  assert.ok(v.bytes > 10_000);
  assert.equal(v.last.removed, 1);

  // Disk low: aggressive. The recent unpushed one loses only its build outputs; the live one is still skipped.
  const s2 = await j.run({ reason: 'disk low', aggressive: true });
  const by2 = Object.fromEntries(s2.items.map((i) => [i.dir.split(/[\\/]/).at(-1), i]));
  assert.equal(by2.rcnt0001.action, 'cleaned');
  assert.equal(existsSync(join(recent.path, 'target')), false);
  assert.ok(existsSync(join(recent.path, 'r.txt')));
  assert.equal(by2.orph0001.action, 'cleaned');
  assert.equal(by2.live0001.action, 'skipped');
  assert.ok(existsSync(live.path));
});

test('janitor: an orphan whose branch is pushed is released; a worktree a live session runs in is not; off does nothing', async () => {
  const f = await fixture('orph0002');
  git(f.repo, 'push', '-q', 'origin', f.w.branch);
  age(f.w.path);
  const off = janitor(f, [], { mode: 'off' });
  assert.equal((await off.j.run()).off, true);
  assert.ok(existsSync(f.w.path));
  const busy = janitor(f, [], { liveDirs: [join(f.w.path, 'src')] });
  assert.equal((await busy.j.run()).items[0].action, 'skipped');
  const dry = janitor(f, [], { mode: 'dry' });
  const d = await dry.j.run();
  assert.equal(d.items[0].action, 'removed', JSON.stringify(d.items[0]));
  assert.equal(d.items[0].action, 'removed');
  assert.ok(d.would > 0 && existsSync(f.w.path), 'dry run keeps it');
  const { j } = janitor(f, []);
  const s = await j.run();
  assert.equal(s.items[0].action, 'removed');
  assert.equal(existsSync(f.w.path), false);
});

// ------------------------------------------------------------- disk guard ---

test('disk guard: refuses below the floor with the manager-readable words; ok above; env override; critical', async () => {
  let free = 50 * GB;
  const g = new DiskGuard({ paths: ['/x/wt'], measure: async () => ({ free, total: 500 * GB }), platform: 'win32', env: {} });
  let v = await g.check();
  assert.equal(v.state, 'ok');
  assert.equal(v.volumes[0].need, 40 * GB, 'max(20 GB, 8% of 500 GB)');
  assert.equal(g.refusal(), null);
  free = 12 * GB;
  v = await g.check();
  assert.equal(v.state, 'low');
  assert.match(g.refusal(), /^disk low: 12\.0 GB free on [A-Z]?:?.*, need 40\.0 GB; clean worktrees/);
  free = 3 * GB;
  assert.equal((await g.check()).state, 'critical');
  const e = new DiskGuard({ paths: ['/x'], measure: async () => ({ free: 12 * GB, total: 100 * GB }), env: { CASA_RUNNER_MIN_FREE_GB: '10' } });
  assert.equal((await e.check()).state, 'ok');
  assert.equal((await new DiskGuard({ paths: ['/x'], measure: async () => ({ free: 12 * GB, total: 100 * GB }), env: {} }).check()).volumes[0].need, 20 * GB);
});

test('disk guard: a failed measurement is a visible warning, never a refusal and never silent', async () => {
  const logs = [];
  const g = new DiskGuard({ paths: ['/x'], measure: async () => { throw new Error('statfs: EPERM; df: not found'); }, log: (m) => logs.push(m) });
  const v = await g.check();
  assert.equal(v.state, 'unknown');
  assert.match(v.warning, /disk free space NOT measured .*EPERM/);
  assert.equal(g.refusal(), null);
  assert.ok(logs.some((m) => /^WARNING disk free space NOT measured/.test(m)));
});

test('measureFree: statfs, then the platform fallback, then a thrown reason', async () => {
  const real = await measureFree(process.cwd());
  assert.ok(real.total > 0 && real.free >= 0);
  const df = await measureFree('/tmp', { statfsFn: async () => { throw Object.assign(new Error('x'), { code: 'ENOSYS' }); }, platform: 'linux', exec: async () => ({ code: 0, stdout: 'Filesystem 1024-blocks Used Available Capacity Mounted\n/dev/x 1000 400 600 40% /\n', stderr: '' }) });
  assert.deepEqual(df, { free: 600 * 1024, total: 1000 * 1024, reserved: 0, how: 'df' });
  const ps = await measureFree('C:\\x', { statfsFn: async () => { throw new Error('nope'); }, platform: 'win32', exec: async () => ({ code: 0, stdout: '123 456\r\n', stderr: '' }) });
  assert.deepEqual(ps, { free: 123, total: 456, reserved: 0, how: 'powershell' });
  await assert.rejects(measureFree('/tmp', { statfsFn: async () => { throw Object.assign(new Error('x'), { code: 'EIO' }); }, platform: 'linux', exec: async () => ({ code: 127, stdout: '', stderr: 'df: not found' }) }), /could not measure free space .*statfs: EIO; df: df: not found/);
});

test('helpers: janitorMode, fmtGB, dirSize', async () => {
  const warn = [];
  assert.equal(janitorMode({ CASA_RUNNER_JANITOR: 'DRY' }, { janitor: 'off' }), 'dry');
  assert.equal(janitorMode({}, { janitor: 'off' }), 'off');
  assert.equal(janitorMode({}, {}), 'on');
  assert.equal(janitorMode({ CASA_RUNNER_JANITOR: 'maybe' }, {}, (m) => warn.push(m)), 'on');
  assert.equal(warn.length, 1);
  assert.equal(fmtGB(1.25 * GB), '1.3 GB');
  assert.equal(fmtGB(250 * GB), '250 GB');
  assert.equal(fmtGB(5 * 1024 ** 2), '5 MB');
  const f = makeRepo();
  put(f.base, 'sz/a', 'x'.repeat(1000));
  put(f.base, 'sz/d/b', 'y'.repeat(500));
  assert.equal(await dirSize(join(f.base, 'sz')), 1500);
  assert.equal(await dirSize(join(f.base, 'nope')), 0);
});

test('janitor grace (Work PC 2026-12-09): never, aggressive or not, a worktree a session is starting in or whose worker was messaged in the last 10 min; under the shared lock', async () => {
  const f = await fixture('grce0001');
  git(f.repo, 'push', '-q', 'origin', f.w.branch);
  age(f.w.path);
  const node = { sid: 'grce0001-x', state: 'done', worktree: f.w.path, branch: f.w.branch, target: 'main', repo: f.repo, updated: OLD, lastTs: OLD, touchedAt: Date.now() - 60_000 };
  const locks = new WorktreeLocks();
  const { j, released } = janitor(f, [node], { locks });
  const s1 = await j.run({ reason: 'disk low', aggressive: true });
  assert.equal(s1.items[0].action, 'skipped');
  assert.match(s1.items[0].why, /messaged or resumed in the last 10 min/);
  node.touchedAt = Date.now() - 11 * 60_000;
  // A launch pending in that worktree (the team's intent): skipped too.
  const key = WorktreeLocks.key(f.w.path);
  const drop = locks.intend(key, { touch: false });
  const s2 = await j.run({ reason: 'disk low', aggressive: true });
  assert.match(s2.items[0].why, /a session is starting in it/);
  drop();
  // A launch holding the lock: the pass waits for it, then decides on what is true THEN (the worker is working again).
  let open;
  const held = locks.run(key, () => new Promise((r) => { open = r; }));
  const pass = j.run({ reason: 'disk low', aggressive: true });
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(existsSync(f.w.path), 'nothing removed while the launch holds the lock');
  node.state = 'working';
  open();
  await held;
  const s3 = await pass;
  assert.match(s3.items[0].why, /its worker is working/);
  assert.ok(existsSync(f.w.path));
  // Finished, past the grace, nothing pending: released as before.
  node.state = 'done';
  const s4 = await j.run({ reason: 'disk low', aggressive: true });
  assert.equal(s4.items[0].action, 'removed', JSON.stringify(s4.items));
  assert.deepEqual(released, ['grce0001-x']);
});

// ------------------------------------------- disk gate: cleanup and alerts ---

test('disk gate: normal start blocked below need; cleanup allowed above the hard floor; refused below it; env floor', async () => {
  let free = 50 * GB;
  const g = new DiskGuard({ paths: ['/x'], measure: async () => ({ free, total: 200 * GB }), env: {} });
  await g.check();
  assert.equal(g.refusal(), null);
  assert.equal(g.refusal({ cleanup: true }), null);
  free = 10 * GB;
  await g.check();
  assert.match(g.refusal(), /^disk low: 10\.0 GB free on \/x, need 20\.0 GB; clean worktrees/);
  assert.match(g.refusal(), /A cleanup worker is still allowed: start_worker \{"purpose":"cleanup"/);
  assert.equal(g.refusal({ cleanup: true }), null, 'cleanup allowed above the floor');
  free = 2.5 * GB;
  await g.check();
  assert.equal(g.view.state, 'critical');
  assert.equal(g.refusal({ cleanup: true }), null, 'critical but above 2 GB: cleanup still allowed');
  free = 1.9 * GB;
  await g.check();
  assert.match(g.refusal({ cleanup: true }), /^disk too low even for a cleanup worker: 1\.9 GB free on \/x, hard floor 2\.0 GB/);
  assert.match(g.refusal(), /below the 2\.0 GB hard floor even a cleanup worker is refused/);
  const e = new DiskGuard({ paths: ['/x'], measure: async () => ({ free: 4 * GB, total: 200 * GB }), env: { CASA_RUNNER_CLEANUP_MIN_FREE_GB: '5' } });
  await e.check();
  assert.match(e.refusal({ cleanup: true }), /hard floor 5\.0 GB/);
});

test('disk alerts: early warning and gate each fire once per trip, re-arm only after recovering, survive a restart', async () => {
  let free = 50 * GB;
  const state = join(tmpDir('casa-diskalert-'), 'disk-alert.json');
  const mk = () => new DiskGuard({ paths: ['/x'], measure: async () => ({ free, total: 200 * GB }), env: {}, statePath: state });
  let g = mk();
  await g.check();
  assert.equal(g.alert(), null);
  assert.equal(g.view.volumes[0].soft, 30 * GB, 'soft = max(30 GB, 1.5 x 20 GB)');
  free = 28 * GB;
  await g.check();
  const w = g.alert();
  assert.equal(w.level, 'warn');
  assert.match(w.text, /^Disk filling: 28\.0 GB free on \/x\. Below 20\.0 GB new sessions and workers stop/);
  await g.check(); await g.check();
  assert.equal(g.alert().id, w.id, 'no new alert while the trip lasts');
  free = 19 * GB;
  await g.check();
  const gate = g.alert();
  assert.equal(gate.level, 'gate');
  assert.notEqual(gate.id, w.id);
  assert.match(gate.text, /a cleanup worker can still be started/);
  // A restart: the same open trips, no new ids (casa would not push again).
  g = mk();
  await g.check();
  assert.equal(g.alert().id, gate.id);
  // Hovering just above the gate does not re-arm it (1 GB hysteresis).
  free = 20.5 * GB;
  await g.check();
  assert.equal(g.alert().id, gate.id);
  free = 19 * GB;
  await g.check();
  assert.equal(g.alert().id, gate.id, 'no second push for a flap');
  // Recovered past the gate: the warning trip (still open) is what shows.
  free = 22 * GB;
  await g.check();
  assert.equal(g.alert().id, w.id);
  // Fully recovered: re-armed; a new trip is a new alert.
  free = 40 * GB;
  await g.check();
  assert.equal(g.alert(), null);
  free = 19 * GB;
  await g.check();
  assert.equal(g.alert().level, 'gate');
  assert.notEqual(g.alert().id, gate.id);
  // An unmeasured disk never re-arms (nor trips).
  const u = new DiskGuard({ paths: ['/x'], measure: async () => { throw new Error('EIO'); }, env: {}, statePath: state });
  await u.check();
  assert.equal(u.alert().level, 'gate');
});

test('disk measurement: free is what this user can write (df Avail, GiB); root-reserved space and the time are in the message', async () => {
  // CT105 2026-12-16: a worker read ~29 GB with another tool while the runner said 19.3 GB; statfs bavail vs bfree (5% reserved for root) and GiB vs GB.
  const statfsFn = async () => ({ bsize: 4096, blocks: 30_882_854, bfree: 6_956_408, bavail: 5_583_941 });
  const m = await measureFree('/', { statfsFn });
  assert.equal(m.how, 'statfs');
  assert.equal(m.free, 5_583_941 * 4096);
  assert.equal(m.reserved, (6_956_408 - 5_583_941) * 4096);
  assert.equal(fmtGB(m.free), '21.3 GB');
  const g = new DiskGuard({ paths: ['/'], measure: () => measureFree('/', { statfsFn }), env: { CASA_RUNNER_MIN_FREE_GB: '25' }, now: () => Date.UTC(2026, 11, 16, 12, 3) });
  await g.check();
  const r = g.refusal();
  assert.match(r, /^disk low: 21\.3 GB free on \/, need 25\.0 GB; clean worktrees \[free = available to this runner's user, as df -h "Avail" \(1 GB = 1024\^3 bytes\); 5\.2 GB more on \/ is reserved for root and not counted; measured 12:03Z\]/);
  // df -Pk: size - used - avail is the reserve.
  const df = await measureFree('/', { statfsFn: async () => { throw new Error('x'); }, platform: 'linux', exec: async () => ({ code: 0, stdout: 'F 1024-blocks Used Available Capacity Mounted\n/dev/x 1000 300 600 34% /\n', stderr: '' }) });
  assert.equal(df.reserved, 100 * 1024);
});

// --------------------------------------------- housekeeping: reaping rules ---

test('reaping: a finished worker merged into main and clean is released after 30 min (not 24 h); a recent one is not', async () => {
  const f = await fixture('mrgd0001');
  git(f.repo, 'merge', '-q', '--ff-only', f.w.branch);
  const node = { sid: 'mrgd0001-x', state: 'done', worktree: f.w.path, branch: f.w.branch, target: 'main', repo: f.repo, updated: Date.now() - 5 * 60_000, lastTs: Date.now() - 5 * 60_000 };
  const { j, released } = janitor(f, [node]);
  const s1 = await j.run();
  assert.equal(s1.items[0].action, 'skipped');
  assert.match(s1.items[0].why, /touched in the last 30 min/);
  node.updated = node.lastTs = Date.now() - 40 * 60_000;
  setAge(f.w.path, Date.now() - 40 * 60_000);
  const s2 = await j.run();
  assert.equal(s2.items[0].action, 'removed', JSON.stringify(s2.items));
  assert.equal(existsSync(f.w.path), false);
  assert.deepEqual(released, ['mrgd0001-x']);
});

test('reaping safety: a finished worker that is DIRTY or UNMERGED is never removed; its build outputs go only after 6 h', async () => {
  const f = await fixture('unmg0001');
  const dirty = await f.wt.create({ top: f.repo, project: 'proj', id: 'drty0001', task: 'dirty', fromBranch: 'main' });
  git(f.repo, 'push', '-q', 'origin', dirty.branch);
  put(dirty.path, 'notes.txt', 'uncommitted work');
  put(dirty.path, 'a.txt', 'edited\n');
  put(dirty.path, 'node_modules/x/i.js', 'N'.repeat(5000));
  const t1h = Date.now() - 3_600_000;
  const nodes = [
    { sid: 'unmg0001-x', state: 'done', worktree: f.w.path, branch: f.w.branch, target: 'main', repo: f.repo, updated: t1h, lastTs: t1h },
    { sid: 'drty0001-x', state: 'stopped', worktree: dirty.path, branch: dirty.branch, target: 'main', repo: f.repo, updated: t1h, lastTs: t1h },
  ];
  for (const d of [f.w.path, dirty.path]) setAge(d, t1h);
  const { j, released } = janitor(f, nodes);
  const s1 = await j.run();
  const by1 = Object.fromEntries(s1.items.map((i) => [i.dir.split(/[\\/]/).at(-1), i]));
  assert.equal(by1.unmg0001.action, 'kept');
  assert.match(by1.unmg0001.why, /unpushed/);
  assert.match(by1.unmg0001.text, /build outputs left for now/);
  assert.equal(by1.drty0001.action, 'kept');
  assert.match(by1.drty0001.why, /dirty/);
  assert.ok(existsSync(join(f.w.path, 'target/debug/big.bin')), 'build outputs kept before 6 h');
  assert.ok(existsSync(join(dirty.path, 'node_modules/x/i.js')));
  // 7 h later: build outputs go; source, edits, untracked files, commits and branches stay.
  const t7h = Date.now() - 7 * 3_600_000;
  for (const n of nodes) n.updated = n.lastTs = t7h;
  for (const d of [f.w.path, dirty.path]) setAge(d, t7h);
  const s2 = await j.run();
  const by2 = Object.fromEntries(s2.items.map((i) => [i.dir.split(/[\\/]/).at(-1), i]));
  assert.equal(by2.unmg0001.action, 'cleaned');
  assert.equal(by2.drty0001.action, 'cleaned');
  assert.equal(existsSync(join(f.w.path, 'target')), false);
  assert.equal(existsSync(join(dirty.path, 'node_modules')), false);
  assert.ok(existsSync(join(f.w.path, 'src/a.rs')));
  assert.ok(existsSync(join(f.w.path, '.env')), 'ignored non-build files stay');
  assert.equal(readFileSync(join(dirty.path, 'notes.txt'), 'utf8'), 'uncommitted work');
  assert.equal(readFileSync(join(dirty.path, 'a.txt'), 'utf8'), 'edited\n');
  assert.equal(git(f.repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${f.w.branch}`).length, 40, 'unmerged branch kept');
  // Even aggressive (disk low) never removes them.
  const s3 = await j.run({ aggressive: true, reason: 'disk low' });
  for (const i of s3.items) assert.notEqual(i.action, 'removed', JSON.stringify(i));
  assert.ok(existsSync(f.w.path) && existsSync(dirty.path));
  assert.deepEqual(released, []);
});

test('reaping safety: orphans (no worker owns them) are removed only clean AND merged/pushed; dirty or unmerged ones are reported, untouched', async () => {
  const f = await fixture('orun0001'); // unmerged orphan
  const merged = await f.wt.create({ top: f.repo, project: 'proj', id: 'ormg0001', task: 'm', fromBranch: 'main' });
  commitIn(merged.path, 'm.txt', 'm', 'merged work');
  git(f.repo, 'merge', '-q', '--ff-only', merged.branch);
  const dirty = await f.wt.create({ top: f.repo, project: 'proj', id: 'ordt0001', task: 'd', fromBranch: 'main' });
  put(dirty.path, 'wip.txt', 'wip');
  put(dirty.path, 'node_modules/x', 'X'.repeat(4000));
  for (const d of [f.w.path, merged.path, dirty.path]) age(d);
  const { j } = janitor(f, []);
  const s = await j.run();
  const by = Object.fromEntries(s.items.map((i) => [i.dir.split(/[\\/]/).at(-1), i]));
  assert.equal(by.ormg0001.action, 'removed');
  assert.equal(existsSync(merged.path), false);
  assert.equal(by.orun0001.action, 'skipped');
  assert.match(by.orun0001.why, /orphan, left alone: unmerged/);
  assert.equal(by.ordt0001.action, 'skipped');
  assert.match(by.ordt0001.why, /orphan, left alone: dirty/);
  assert.ok(existsSync(join(f.w.path, 'target/debug/big.bin')), 'an unmerged orphan is not even build-cleaned');
  assert.ok(existsSync(join(dirty.path, 'wip.txt')) && existsSync(join(dirty.path, 'node_modules/x')));
  const v = j.view();
  assert.deepEqual(v.last.orphans.map((o) => o.dir.split(/[\\/]/).at(-1)).sort(), ['ordt0001', 'orun0001']);
  assert.ok(v.top.length >= 2 && v.top[0].bytes >= v.top[1].bytes, 'biggest worktrees, largest first');
  assert.match(j.hint(), /Biggest worker worktrees[\s\S]*orun0001\s+\(orphan, stale\)[\s\S]*Orphans the janitor leaves alone/);
});

test('housekeeping: the runner sweeps only its own old temp entries; cleanup scratch dirs go when their worker is finished', async () => {
  const dir = tmpDir('casa-tmpsweep-');
  const old = Date.now() - 7 * 3_600_000;
  for (const n of ['casa-init-old', 'casa-init-new', 'casa-wt-other', 'someone-else']) { mkdirSync(join(dir, n)); writeFileSync(join(dir, n, 'f'), 'x'.repeat(1000)); }
  for (const n of ['casa-init-old', 'casa-wt-other', 'someone-else']) utimesSync(join(dir, n), old / 1000, old / 1000);
  const r = await sweepTmp({ dir, prefixes: hygieneTiming({}).tmpPrefixes, maxAgeMs: 6 * 3_600_000 });
  assert.equal(r.removed, 1);
  assert.equal(existsSync(join(dir, 'casa-init-old')), false);
  for (const n of ['casa-init-new', 'casa-wt-other', 'someone-else']) assert.ok(existsSync(join(dir, n)), n);
  // Extra prefixes only by env; paths and too-short prefixes are ignored.
  assert.deepEqual(hygieneTiming({ CASA_RUNNER_TMP_PREFIXES: 'casa-wt-, /etc, ab' }).tmpPrefixes, ['casa-init-', 'casa-wt-']);
  assert.equal(hygieneTiming({}).everyMs, 3_600_000);
  assert.equal(hygieneTiming({ CASA_RUNNER_BUILD_CLEAN_HOURS: '2', CASA_RUNNER_RELEASE_AFTER_MIN: '10' }).buildCleanAfterMs, 2 * 3_600_000);
  const warns = [];
  assert.equal(hygieneTiming({ CASA_RUNNER_JANITOR_EVERY_MIN: 'soon' }, (m) => warns.push(m)).everyMs, 3_600_000);
  assert.match(warns[0], /CASA_RUNNER_JANITOR_EVERY_MIN=soon is not/);
  // Scratch dirs under <root>/.cleanup: a finished worker's goes, a working one's stays; the scan never treats .cleanup as a project.
  const f = await fixture('scr00001');
  const root = join(f.base, 'worktrees');
  const done = join(root, CLEANUP_DIR, 'aaaa0001');
  const busy = join(root, CLEANUP_DIR, 'bbbb0001');
  for (const d of [done, busy]) { mkdirSync(d, { recursive: true }); utimesSync(d, old / 1000, old / 1000); }
  const nodes = [{ sid: 'aaaa0001-x', state: 'done', cwd: done, updated: old }, { sid: 'bbbb0001-x', state: 'working', cwd: busy, updated: old }];
  const { j } = janitor(f, nodes);
  const s = await j.run();
  assert.equal(existsSync(done), false);
  assert.ok(existsSync(busy));
  assert.ok(!s.items.some((i) => i.dir.includes(CLEANUP_DIR)));
});

/** Every git call a janitor makes from now on, as "status", "rev-list", ... */
function gitCalls(f) {
  const calls = [];
  const real = f.wt.git;
  f.wt.git = (args, o) => { calls.push(args.find((a, i) => !a.startsWith('-') && args[i - 1] !== '-c')); return real(args, o); };
  return calls;
}
const base = (i) => i.dir.split(/[\\/]/).at(-1);
const itemsOf = (s) => Object.fromEntries(s.items.map((i) => [base(i), i]));
const doneNode = (f, w) => ({ sid: base({ dir: w.path }), state: 'done', worktree: w.path, branch: w.branch, target: 'main', repo: f.repo, updated: OLD });

test('process starts: one git call per repository, not per worktree; left-over folders and unchanged dirty worktrees cost none', async () => {
  const f = makeRepo();
  const nodes = [];
  const make = async (id) => { const w = await f.wt.create({ top: f.repo, project: 'proj', id, task: 't', fromBranch: 'main' }); nodes.push(doneNode(f, w)); return w; };
  for (let i = 0; i < 6; i++) { const w = await make(`unmg000${i}`); commitIn(w.path, `f${i}`, 'x', 'work'); age(w.path); }
  git(f.repo, 'pack-refs', '--all');   // branches read from packed-refs too
  for (let i = 0; i < 3; i++) { const w = await make(`drty000${i}`); put(w.path, 'new file.txt', 'wip'); age(w.path); }
  const root = join(f.base, 'worktrees', 'proj');
  mkdirSync(join(root, 'nogit001', 'src'), { recursive: true });
  put(join(root, 'gone0001'), '.git', `gitdir: ${f.repo}/.git/worktrees/gone0001\n`);
  for (const d of ['nogit001', 'gone0001']) utimesSync(join(root, d), OLD / 1000, OLD / 1000);
  const { j } = janitor(f, nodes);
  const calls = gitCalls(f);
  const s1 = await j.run();
  assert.deepEqual([...calls].sort(), ['rev-list', 'status', 'status', 'status']);
  const by = itemsOf(s1);
  assert.match(by.unmg0000.why, /^unpushed/);
  assert.match(by.drty0000.why, /^dirty: 1 /);
  assert.match(by.nogit001.why, /not a git worktree: it has no \.git/);
  assert.match(by.gone0001.why, /not a git worktree: its git dir .* no longer exists/);
  assert.equal(s1.kept, 9);
  assert.equal(s1.broken, 2);
  calls.length = 0;
  const s2 = await j.run();
  assert.deepEqual(calls, ['rev-list']);
  assert.deepEqual(s2.items.map((i) => [i.action, i.why]), s1.items.map((i) => [i.action, i.why]));
  // Disk low: nothing remembered is used.
  calls.length = 0;
  await j.run({ aggressive: true });
  assert.equal(calls.filter((c) => c === 'status').length, 3);
  assert.ok(nodes.every((n) => existsSync(n.worktree)) && existsSync(join(root, 'nogit001', 'src')));
});

test('a remembered "dirty" ends when the worktree changes, and a removal always asks git afresh', async () => {
  const f = await fixture('chng0001');
  git(f.repo, 'merge', '-q', '--ff-only', f.w.branch);
  put(f.w.path, 'wip.txt', 'wip');
  put(f.w.path, 'src/a.rs', 'edited');
  age(f.w.path);
  const { j } = janitor(f, [doneNode(f, f.w)]);
  assert.match((await j.run()).items[0].why, /^dirty: 2 /);
  rmSync(join(f.w.path, 'wip.txt'));
  assert.match((await j.run()).items[0].why, /^dirty: 1 /);
  git(f.w.path, 'checkout', '--', 'src/a.rs');
  age(f.w.path);
  // Dirty again in the moment between the janitor's look and the removal: git's fresh answer keeps it.
  const real = f.wt.dirtyAll.bind(f.wt);
  let n = 0;
  f.wt.dirtyAll = (d) => { n += 1; if (n === 2) put(d, 'late.txt', 'late'); return real(d); };
  const s = await j.run();
  assert.equal(n, 2);
  assert.match(s.items[0].why, /^dirty: 1 /);
  assert.equal(readFileSync(join(f.w.path, 'late.txt'), 'utf8'), 'late');
  f.wt.dirtyAll = real;
  rmSync(join(f.w.path, 'late.txt'));
  const calls = gitCalls(f);
  assert.equal((await j.run()).items[0].action, 'removed');
  assert.ok(['rev-parse', 'status', 'merge-base', 'worktree'].every((c) => calls.includes(c)), calls.join());
});

test('unmerged: released in the pass after its merge or push; a target that is a symbolic ref counts; a failing rev-list falls back to asking per worktree', async () => {
  const f = await fixture('late0001');
  const b = await f.wt.create({ top: f.repo, project: 'proj', id: 'push0001', task: 'p', fromBranch: 'main' });
  commitIn(b.path, 'p.txt', 'p', 'p');
  const c = await f.wt.create({ top: f.repo, project: 'proj', id: 'syml0001', task: 's', fromBranch: 'main' });
  commitIn(c.path, 's.txt', 's', 's');
  git(f.repo, 'branch', 'rel', c.branch);
  for (const w of [f.w, b, c]) age(w.path);
  const nodes = [f.w, b, c].map((w) => doneNode(f, w));
  const { j } = janitor(f, nodes);
  assert.equal((await j.run()).removed, 0);
  git(f.repo, 'symbolic-ref', 'refs/heads/alias', 'refs/heads/rel');
  nodes[2].target = 'alias';
  git(f.repo, 'push', '-q', 'origin', b.branch);
  const by = itemsOf(await j.run());
  assert.equal(by.late0001.action, 'kept');
  assert.equal(by.push0001.action, 'removed', by.push0001.why);
  assert.equal(by.syml0001.action, 'removed', by.syml0001.why);
  const real = f.wt.git;
  f.wt.git = (args, o) => (args[0] === 'rev-list' ? { code: 128, stdout: '', stderr: 'synthetic' } : real(args, o));
  assert.match(itemsOf(await j.run()).late0001.why, /^unpushed/);
  git(f.repo, 'merge', '-q', '--ff-only', f.w.branch);
  assert.equal(itemsOf(await j.run()).late0001.action, 'removed');
});

test('build outputs: a tracked dist/ is asked about once; a new ignored folder is found and cleaned', async () => {
  const f = await fixture('bild0001');
  put(f.w.path, 'dist/app.js', 'x'); git(f.w.path, 'add', 'dist'); git(f.w.path, 'commit', '-q', '-m', 'dist');
  age(f.w.path);
  const { j } = janitor(f, [doneNode(f, f.w)]);
  assert.equal((await j.run()).cleaned, 1);
  await j.run();
  const calls = gitCalls(f);
  assert.equal((await j.run()).kept, 1);
  assert.deepEqual(calls, ['rev-list']);
  put(f.w.path, 'web/node_modules/p/i.js', 'x');
  assert.equal((await j.run()).cleaned, 1);
  assert.equal(existsSync(join(f.w.path, 'web/node_modules')), false);
  assert.ok(existsSync(join(f.w.path, 'dist/app.js')));
});

test("the runner's .deps store is a build output in a kept worktree; a .deps elsewhere or not ignored is not; dry run deletes nothing", async () => {
  const f = await fixture('deps0001');
  const { w, wt, repo } = f;
  put(w.path, '.gitignore', 'target/\nnode_modules/\n/node_modules\nbin/\nobj/\n.env\n*.log\n');
  // A runner (ignores its store), another project that ignores a .deps, and a runner that does not ignore it.
  put(w.path, 'runner/.gitignore', '/.deps/\n/node_modules\n');
  put(w.path, 'runner/src/deps.mjs', '// store owner\n');
  put(w.path, 'other/.gitignore', '.deps/\n');
  put(w.path, 'other/src/main.c', 'int main;\n');
  put(w.path, 'loose/src/deps.mjs', '// store owner\n');
  git(w.path, 'add', '.gitignore', 'runner', 'other', 'loose');
  git(w.path, 'commit', '-q', '-m', 'deps');
  put(w.path, 'runner/.deps/abc-1/node_modules/ws/index.js', 'D'.repeat(30_000));
  put(w.path, 'other/.deps/keep.txt', 'mine');
  put(w.path, 'loose/.deps/keep.txt', 'unsaved');
  symlinkSync(join('.deps', 'abc-1', 'node_modules'), join(w.path, 'runner/node_modules'), 'junction');

  const list = await buildOutputs(wt, w.path);
  assert.ok(list.includes('runner/.deps/'), list.join());
  assert.deepEqual(list.filter((p) => /^(other|loose)\//.test(p)), []);

  const d = await releaseWorktree(wt, { dir: w.path, branch: w.branch, targets: ['main'], top: repo, dry: true });
  assert.ok(d.paths.includes('runner/.deps/'));
  assert.ok(existsSync(join(w.path, 'runner/.deps/abc-1/node_modules/ws/index.js')));

  const r = await releaseWorktree(wt, { dir: w.path, branch: w.branch, targets: ['main'], top: repo });
  assert.equal(r.action, 'cleaned', r.text);
  assert.equal(existsSync(join(w.path, 'runner/.deps')), false);
  assert.equal(readFileSync(join(w.path, 'other/.deps/keep.txt'), 'utf8'), 'mine');
  assert.equal(readFileSync(join(w.path, 'loose/.deps/keep.txt'), 'utf8'), 'unsaved');
});

test('a removal that cannot delete every file says so (never "worktree kept"), and the janitor deletes the rest later', async () => {
  const f = await fixture('part0001');
  git(f.repo, 'push', '-q', 'origin', f.w.branch);
  const held = join(f.w.path, 'web/node_modules/pkg');
  chmodSync(held, 0o555);
  const node = doneNode(f, f.w);
  const r = await releaseWorktree(f.wt, { dir: f.w.path, branch: f.w.branch, targets: ['main'], top: f.repo });
  assert.equal(r.action, 'removed', r.text);
  assert.match(r.text, /^worktree released: freed .*not all of its files could be deleted, the rest is in .*part0001\.leftover-/);
  assert.doesNotMatch(r.text, /worktree kept/);
  assert.equal(existsSync(f.w.path), false);
  const { j } = janitor(f, [node]);
  assert.match((await j.run()).items[0].why, /touched in the last 30 min/);
  utimesSync(r.left, OLD / 1000, OLD / 1000);
  let s = await j.run();
  assert.equal(s.removed, 0);
  assert.match(s.errors[0], /EACCES/, 'still held: an error, tried again next time');
  chmodSync(join(r.left, 'web/node_modules/pkg'), 0o755);
  utimesSync(r.left, OLD / 1000, OLD / 1000);
  s = await j.run();
  assert.equal(s.removed, 1, JSON.stringify(s.items));
  assert.equal(existsSync(r.left), false);
});

test('janitor: a remnant of a known worker goes when it holds only committed or ignored files; anything else is kept and reported', async () => {
  const f = makeRepo();
  commitIn(f.repo, '.gitignore', 'target/\n', 'ignore');
  const nodes = [];
  for (const id of ['safe0001', 'work0001', 'aside001']) {
    const w = await f.wt.create({ top: f.repo, project: 'proj', id, task: 't', fromBranch: 'main' });
    commitIn(w.path, 'mine.txt', id, 'mine');
    put(w.path, 'target/x', 'build');
    nodes.push(doneNode(f, w));
  }
  const [safe, work, aside] = nodes.map((n) => n.worktree);
  for (const d of [safe, work]) { rmSync(join(d, '.git')); rmSync(join(d, 'a.txt')); }
  put(work, 'notes.txt', 'nobody has this');
  // Set aside by a resume; its worker has the worktree back and is working.
  const old = `${aside}.leftover-${git(aside, 'rev-parse', '--short=12', 'HEAD')}`;
  put(old, 'mine.txt', 'aside001');
  nodes[2].state = 'working';
  commitIn(aside, 'mine.txt', 'moved on', 'more');
  git(f.repo, 'worktree', 'prune');
  for (const d of [safe, work, old]) utimesSync(d, OLD / 1000, OLD / 1000);
  const dry = await janitor(f, nodes, { mode: 'dry' }).j.run();
  assert.equal(dry.removed, 2);
  assert.ok(existsSync(safe) && existsSync(old));
  const { j, released } = janitor(f, nodes);
  const s = await j.run();
  assert.equal(existsSync(safe), false);
  assert.equal(existsSync(old), false);
  assert.ok(existsSync(join(aside, 'mine.txt')));
  assert.deepEqual(released, [nodes[0].sid]);
  assert.equal(readFileSync(join(work, 'notes.txt'), 'utf8'), 'nobody has this');
  assert.ok(existsSync(join(work, 'target/x')));
  assert.match(s.orphans[0].why, /left-over folder: 1 file\(s\) in it are not in its commit \(notes\.txt\)/);
  const calls = gitCalls(f);
  await j.run();
  assert.ok(!calls.includes('read-tree'), 'the answer "keep" is remembered');
  assert.ok(existsSync(join(work, 'notes.txt')));
});
