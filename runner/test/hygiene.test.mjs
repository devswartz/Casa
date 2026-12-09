/*
 * Disk hygiene (src/hygiene.mjs) against REAL git in throwaway repositories:
 * release only what is pushed/merged and clean, otherwise keep the worktree
 * and delete only ignored build outputs; the janitor's skips; the disk guard.
 * Synthetic content only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync, readFileSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import {
  DiskGuard, GB, Janitor, buildOutputs, dirSize, fmtGB, janitorMode, measureFree, releaseWorktree,
} from '../src/hygiene.mjs';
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
  assert.match(by.rcnt0001.why, /last 24 h/);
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
  assert.deepEqual(df, { free: 600 * 1024, total: 1000 * 1024, how: 'df' });
  const ps = await measureFree('C:\\x', { statfsFn: async () => { throw new Error('nope'); }, platform: 'win32', exec: async () => ({ code: 0, stdout: '123 456\r\n', stderr: '' }) });
  assert.deepEqual(ps, { free: 123, total: 456, how: 'powershell' });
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
