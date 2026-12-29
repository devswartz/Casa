/*
 * Worktrees and merges against REAL git, in throwaway repositories under the
 * OS temp dir. Synthetic content only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync, mkdirSync, chmodSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { leftoverOf, slug, WorktreeLocks, Worktrees, runGit, gitTimeoutMs, gitTimeouts, DEFAULT_GIT_TIMEOUT_MS } from '../src/worktree.mjs';

import { GIT_ENV, git, makeRepo } from './git-repo.mjs';

const commitIn = (dir, file, text, msg) => { writeFileSync(join(dir, file), text); git(dir, 'add', file); git(dir, 'commit', '-q', '-m', msg); };

test('slug: short, branch-safe', () => {
  assert.equal(slug('Fix the LOGIN page!! now'), 'fix-the-login-page-now');
  assert.equal(slug(''), 'task');
  assert.equal(slug('x'.repeat(80)).length, 32);
});

test('repoOf / branchOf, and a non-git directory is null', async () => {
  const { repo, wt, base } = makeRepo();
  mkdirSync(join(repo, 'sub'));
  assert.deepEqual(await wt.repoOf(join(repo, 'sub')), { top: repo, sub: 'sub' });
  assert.equal(await wt.branchOf(repo), 'main');
  const plain = join(base, 'plain');
  mkdirSync(plain);
  assert.equal(await wt.repoOf(plain), null);
});

test('create: a worktree on its own branch, outside the project, from the branch tip', async () => {
  const { repo, wt, base } = makeRepo();
  const w = await wt.create({ top: repo, project: 'proj', id: 'abcd1234', task: 'Edit a', fromBranch: 'main' });
  assert.equal(w.branch, 'casa/abcd1234-edit-a');
  assert.equal(w.path, join(base, 'worktrees', 'proj', 'abcd1234'));
  assert.ok(!w.path.startsWith(repo), 'never inside the project');
  assert.equal(await wt.branchOf(w.path), w.branch);
  assert.equal(w.base, git(repo, 'rev-parse', 'HEAD'));
  assert.ok((await wt.list(repo)).some((x) => x.path === w.path && x.branch === w.branch));
});

test('merge: fast-forward when possible, then cleanup removes worktree and branch', async () => {
  const { repo, wt } = makeRepo();
  const w = await wt.create({ top: repo, project: 'p', id: 'ff000001', task: 'ff', fromBranch: 'main' });
  commitIn(w.path, 'a.txt', 'ONE\ntwo\nthree\n', 'cap one');
  assert.deepEqual((await wt.ahead(repo, 'main', w.branch)).length, 1);
  assert.deepEqual(await wt.changed(repo, w.base, w.branch), ['a.txt']);
  const r = await wt.merge({ checkout: repo, target: 'main', branch: w.branch });
  assert.equal(r.ok, true);
  assert.equal(r.how, 'fast-forward');
  assert.equal(readFileSync(join(repo, 'a.txt'), 'utf8'), 'ONE\ntwo\nthree\n');
  const c = await wt.cleanup({ top: repo, path: w.path, branch: w.branch, keepIfAhead: 'main' });
  assert.deepEqual(c, { removed: true, kept: [], branchDeleted: true });
  assert.equal(existsSync(w.path), false);
  assert.match(git(repo, 'branch', '--list', w.branch), /^$/);
});

test('merge: two workers on different files both land (second is a real merge)', async () => {
  const { repo, wt } = makeRepo();
  const w1 = await wt.create({ top: repo, project: 'p', id: 'aaaa0001', task: 'a', fromBranch: 'main' });
  const w2 = await wt.create({ top: repo, project: 'p', id: 'bbbb0002', task: 'b', fromBranch: 'main' });
  commitIn(w1.path, 'a.txt', 'A\n', 'a');
  commitIn(w2.path, 'b.txt', 'B\n', 'b');
  assert.equal((await wt.merge({ checkout: repo, target: 'main', branch: w1.branch })).how, 'fast-forward');
  const r2 = await wt.merge({ checkout: repo, target: 'main', branch: w2.branch, message: 'Merge b' });
  assert.equal(r2.ok, true);
  assert.equal(r2.how, 'merge');
  assert.equal(readFileSync(join(repo, 'a.txt'), 'utf8'), 'A\n');
  assert.equal(readFileSync(join(repo, 'b.txt'), 'utf8'), 'B\n');
});

test('merge REFUSES on conflict, lists the file, and leaves the checkout untouched', async () => {
  const { repo, wt } = makeRepo();
  const w1 = await wt.create({ top: repo, project: 'p', id: 'cccc0001', task: 'x', fromBranch: 'main' });
  const w2 = await wt.create({ top: repo, project: 'p', id: 'cccc0002', task: 'y', fromBranch: 'main' });
  commitIn(w1.path, 'a.txt', 'one\nTWO-from-1\nthree\n', 'x');
  commitIn(w2.path, 'a.txt', 'one\nTWO-from-2\nthree\n', 'y');
  assert.equal((await wt.merge({ checkout: repo, target: 'main', branch: w1.branch })).ok, true);
  const head = git(repo, 'rev-parse', 'HEAD');
  const r = await wt.merge({ checkout: repo, target: 'main', branch: w2.branch });
  assert.equal(r.ok, false);
  assert.match(r.reason, /conflicts/);
  assert.deepEqual(r.conflicts, ['a.txt']);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), head, 'nothing moved');
  assert.equal(git(repo, 'status', '--porcelain'), '', 'no half-merge left behind');
  assert.equal(existsSync(join(repo, '.git', 'MERGE_HEAD')), false);
});

test('merge refuses over uncommitted tracked changes, or a checkout on another branch', async () => {
  const { repo, wt } = makeRepo();
  const w = await wt.create({ top: repo, project: 'p', id: 'dddd0001', task: 'd', fromBranch: 'main' });
  commitIn(w.path, 'b.txt', 'BEE\n', 'd');
  writeFileSync(join(repo, 'a.txt'), 'someone is editing\n');
  const r = await wt.merge({ checkout: repo, target: 'main', branch: w.branch });
  assert.equal(r.ok, false);
  assert.match(r.reason, /uncommitted changes.*a\.txt/);
  git(repo, 'checkout', '-q', '--', 'a.txt');
  git(repo, 'checkout', '-q', '-b', 'elsewhere');
  assert.match((await wt.merge({ checkout: repo, target: 'main', branch: w.branch })).reason, /on elsewhere, not main/);
});

test('cleanup never loses work: dirty worktree kept, unmerged branch kept, discard removes both', async () => {
  const { repo, wt } = makeRepo();
  const w = await wt.create({ top: repo, project: 'p', id: 'eeee0001', task: 'e', fromBranch: 'main' });
  commitIn(w.path, 'a.txt', 'committed\n', 'work');
  writeFileSync(join(w.path, 'new.txt'), 'uncommitted\n');
  const c1 = await wt.cleanup({ top: repo, path: w.path, branch: w.branch, keepIfAhead: 'main' });
  assert.equal(c1.removed, false);
  assert.match(c1.kept.join(' '), /uncommitted/);
  assert.match(c1.kept.join(' '), /checked out at/);
  assert.ok(existsSync(join(w.path, 'new.txt')));

  git(w.path, 'clean', '-fdq');
  const c2 = await wt.cleanup({ top: repo, path: w.path, branch: w.branch, keepIfAhead: 'main' });
  assert.equal(c2.removed, true);
  assert.equal(c2.branchDeleted, false);
  assert.match(c2.kept.join(' '), /1 commit\(s\) not in main/);
  assert.match(git(repo, 'branch', '--list', w.branch), /eeee0001/);

  const c3 = await wt.cleanup({ top: repo, path: w.path, branch: w.branch, keepIfAhead: 'main', discard: true });
  assert.equal(c3.branchDeleted, true);
});

test('a branch with no new commits is deleted on cleanup', async () => {
  const { repo, wt } = makeRepo();
  const w = await wt.create({ top: repo, project: 'p', id: 'ffff0001', task: 'f', fromBranch: 'main' });
  const c = await wt.cleanup({ top: repo, path: w.path, branch: w.branch, keepIfAhead: 'main' });
  assert.deepEqual(c, { removed: true, kept: [], branchDeleted: true });
});

test('restore: its branch, else origin/<branch>, else fresh from a fallback; nothing at all is an error with every reason', async () => {
  const { base, repo, wt } = makeRepo();
  const origin = join(base, 'origin.git');
  git(base, 'init', '-q', '--bare', origin);
  git(repo, 'remote', 'add', 'origin', origin);
  const w = await wt.create({ top: repo, project: 'p', id: 'rst00001', task: 'restore me', fromBranch: 'main' });
  writeFileSync(join(w.path, 'n.txt'), 'n\n');
  git(w.path, 'add', 'n.txt'); git(w.path, 'commit', '-q', '-m', 'n');
  const tip = git(w.path, 'rev-parse', 'HEAD');
  git(repo, 'push', '-q', 'origin', w.branch);
  git(repo, 'worktree', 'remove', w.path);
  let r = await wt.restore({ top: repo, path: w.path, branch: w.branch, fallback: ['main'] });
  assert.equal(r.how, 'branch');
  git(repo, 'worktree', 'remove', w.path);
  git(repo, 'branch', '-D', w.branch);
  git(repo, 'update-ref', '-d', `refs/remotes/origin/${w.branch}`);
  r = await wt.restore({ top: repo, path: w.path, branch: w.branch, fallback: ['main'] });
  assert.equal(r.how, 'origin', 'fetched from origin: not known locally');
  assert.equal(git(w.path, 'rev-parse', 'HEAD'), tip);
  git(repo, 'worktree', 'remove', w.path);
  git(repo, 'branch', '-D', w.branch);
  git(origin, 'branch', '-D', w.branch);
  git(repo, 'update-ref', '-d', `refs/remotes/origin/${w.branch}`);
  r = await wt.restore({ top: repo, path: w.path, branch: w.branch, fallback: [null, 'nope', 'main'] });
  assert.equal(r.how, 'fresh');
  assert.equal(r.from, 'main');
  assert.equal(git(w.path, 'rev-parse', 'HEAD'), git(repo, 'rev-parse', 'main'));
  git(repo, 'worktree', 'remove', w.path);
  git(repo, 'branch', '-D', w.branch);
  await assert.rejects(wt.restore({ top: repo, path: w.path, branch: w.branch, fallback: ['nope'] }), /no local branch casa\/rst00001-restore-me; origin has no .*; none of nope exists to start a fresh worktree from/);
  assert.equal(existsSync(w.path), false);
});

test('WorktreeLocks: one at a time per key, other keys free; intents and settle', async () => {
  const L = new WorktreeLocks();
  const order = [];
  let open;
  const a = L.run('k', () => new Promise((r) => { open = r; })).then(() => order.push('release'));
  const b = L.run('k', () => { order.push('launch'); });
  await L.run('other', () => order.push('other'));
  assert.deepEqual(order, ['other']);
  assert.ok(L.busy('k'));
  const drop = L.intend('k');
  assert.equal(L.pending('k'), 1);
  assert.ok(L.touchedAt('k') > 0);
  open();
  await Promise.all([a, b]);
  assert.deepEqual(order, ['other', 'release', 'launch']);
  await L.settle('k');
  assert.equal(L.busy('k'), false);
  drop(); drop();
  assert.equal(L.pending('k'), 0);
  // A throwing holder does not jam the chain.
  await assert.rejects(L.run('k', () => { throw new Error('x'); }), /x/);
  assert.equal(await L.run('k', () => 7), 7);
  assert.equal(WorktreeLocks.key('C:\\Users\\X\\wt\\'), 'c:/users/x/wt');
});

test('gitTimeoutMs: CASA_GIT_TIMEOUT_MS when it is a usable number, else 10 minutes', () => {
  assert.equal(DEFAULT_GIT_TIMEOUT_MS, 600_000);
  assert.equal(gitTimeoutMs({ CASA_GIT_TIMEOUT_MS: '900000' }), 900_000);
  for (const v of [undefined, '', 'soon', '0', '-5', '1.5', 'Infinity', '3000000000']) {
    assert.equal(gitTimeoutMs({ CASA_GIT_TIMEOUT_MS: v }), DEFAULT_GIT_TIMEOUT_MS, String(v));
  }
});

test('create: a timed-out checkout is killed with its children and leaves no worktree or branch', { skip: process.platform === 'win32' && 'needs a POSIX hook' }, async () => {
  const { base, repo } = makeRepo();
  const late = join(base, 'late');
  // A post-checkout hook stands in for the slow child of a big checkout.
  const hook = join(repo, '.git', 'hooks', 'post-checkout');
  writeFileSync(hook, `#!/bin/sh\nsleep 3\ntouch '${late}'\n`);
  chmodSync(hook, 0o755);
  const wt = new Worktrees({ root: join(base, 'worktrees'), env: GIT_ENV, git: (args, o) => runGit(args, { ...o, timeoutMs: 1000 }) });
  await assert.rejects(wt.create({ top: repo, project: 'p', id: 'slow0001', task: 'slow', fromBranch: 'main' }), /git worktree add failed: timed out after 1 s/);
  assert.equal(existsSync(join(base, 'worktrees', 'p', 'slow0001')), false);
  assert.equal((await wt.list(repo)).length, 1);
  assert.equal(git(repo, 'branch', '--list', 'casa/*'), '');
  await new Promise((r) => setTimeout(r, 2500));
  assert.equal(existsSync(late), false, 'the child did not outlive the timeout');
});

test('gitTimeouts: worktree add gets 30 minutes; env wins over config, config over the default', () => {
  assert.deepEqual(gitTimeouts({}, {}), { git: 600_000, worktreeAdd: 1_800_000 });
  const config = { gitTimeoutSeconds: 700, worktreeAddTimeoutSeconds: 2400 };
  assert.deepEqual(gitTimeouts({}, config), { git: 700_000, worktreeAdd: 2_400_000 });
  assert.deepEqual(gitTimeouts({ CASA_GIT_TIMEOUT_MS: '5000', CASA_GIT_WORKTREE_TIMEOUT_MS: '9000' }, config), { git: 5000, worktreeAdd: 9000 });
  assert.deepEqual(gitTimeouts({ CASA_GIT_WORKTREE_TIMEOUT_MS: 'soon' }, config), { git: 700_000, worktreeAdd: 2_400_000 });
  // A raised general limit also raises the add's default.
  assert.equal(gitTimeouts({ CASA_GIT_TIMEOUT_MS: '3600000' }).worktreeAdd, 3_600_000);
});

test('worktree add runs with its own limit, asked at each call, and fsmonitor off', async () => {
  const { base, repo } = makeRepo();
  const calls = [];
  const limits = { git: 111_000, worktreeAdd: 222_000 };
  const wt = new Worktrees({ root: join(base, 'worktrees'), env: GIT_ENV, timeouts: () => limits, git: (args, o) => { calls.push({ args, o }); return runGit(args, o); } });
  const adds = () => calls.filter((c) => c.args.includes('add') && c.args.includes('worktree'));
  await wt.create({ top: repo, project: 'p', id: 'lim00001', task: 'one', fromBranch: 'main' });
  limits.worktreeAdd = 333_000;
  await wt.create({ top: repo, project: 'p', id: 'lim00002', task: 'two', fromBranch: 'main' });
  assert.deepEqual(adds().map((c) => c.o.timeoutMs), [222_000, 333_000]);
  assert.deepEqual(adds()[0].args.slice(0, 4), ['-c', 'core.fsmonitor=false', 'worktree', 'add']);
  assert.ok(calls.filter((c) => !adds().includes(c)).every((c) => c.o.timeoutMs === 111_000));
});

test('a timed-out add that leaves a locked half-made checkout is cleared; a retry starts clean', async () => {
  const { base, repo } = makeRepo();
  const root = join(base, 'worktrees');
  let fail = true;
  // What a force-killed add leaves (Windows taskkill: git cleans nothing up): locked, with its branch.
  const fake = async (args, o) => {
    const r = await runGit(args, o);
    if (!fail || !args.includes('add')) return r;
    const [path] = args.slice(-2);
    await runGit(['worktree', 'lock', path], o);
    rmSync(join(path, '.git'));
    return { code: 1, stdout: '', stderr: `timed out after 1800 s (${o.limit})\nUpdating files:  40%`, timedOut: true };
  };
  const wt = new Worktrees({ root, env: GIT_ENV, git: fake });
  await assert.rejects(
    wt.create({ top: repo, project: 'p', id: 'half0001', task: 'half', fromBranch: 'main' }),
    /timed out after 1800 s \(runner config worktreeAddTimeoutSeconds, or env CASA_GIT_WORKTREE_TIMEOUT_MS\)\nthe half-made worktree was removed, so a retry starts clean/,
  );
  assert.equal(existsSync(join(root, 'p', 'half0001')), false);
  assert.equal((await wt.list(repo)).length, 1);
  assert.equal(git(repo, 'branch', '--list', 'casa/*'), '');
  fail = false;
  const w = await wt.create({ top: repo, project: 'p', id: 'half0001', task: 'half', fromBranch: 'main' });
  assert.ok(existsSync(w.path));
});

test('restore: a timed-out checkout of origin\'s branch does not fall back to a fresh one', async () => {
  const { base, repo } = makeRepo();
  const root = join(base, 'worktrees');
  git(repo, 'update-ref', 'refs/remotes/origin/casa/gone', 'main');
  let adds = 0;
  const wt = new Worktrees({ root, env: GIT_ENV, git: (args, o) => (args.includes('add') ? (adds++, { code: 1, stdout: '', stderr: 'timed out after 1800 s', timedOut: true }) : runGit(args, o)) });
  await assert.rejects(wt.restore({ top: repo, path: join(root, 'p', 'gone'), branch: 'casa/gone', fallback: ['main'] }), /from origin\/casa\/gone failed: timed out/);
  assert.equal(adds, 1);
});

test('lfs skip: only `worktree add` gets GIT_LFS_SKIP_SMUDGE, and pointer files are announced', async () => {
  const { base, repo } = makeRepo();
  const calls = [];
  let skip = false;
  const wt = new Worktrees({ root: join(base, 'worktrees'), env: GIT_ENV, skipLfs: () => skip, git: (args, o) => { calls.push({ args, env: o.env }); return runGit(args, o); } });
  const make = (id) => wt.create({ top: repo, project: 'p', id, task: 't', fromBranch: 'main' });
  const added = () => calls.filter((c) => c.args.includes('add') && c.args.includes('worktree'));

  // no LFS rules: skipping says nothing
  skip = true;
  assert.equal((await make('aaaaaaa1')).lfs, undefined);
  assert.equal(added().at(-1).env.GIT_LFS_SKIP_SMUDGE, '1');
  assert.ok(calls.filter((c) => !added().includes(c)).every((c) => !c.env?.GIT_LFS_SKIP_SMUDGE));

  mkdirSync(join(repo, 'art'));
  writeFileSync(join(repo, 'art', '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
  git(repo, 'add', 'art/.gitattributes');
  git(repo, 'commit', '-q', '-m', 'lfs rules');
  const w = await make('aaaaaaa2');
  assert.match(w.lfs, /skips git LFS downloads.*git lfs pull/);

  git(repo, 'worktree', 'remove', '--force', w.path);
  assert.match((await wt.restore({ top: repo, path: w.path, branch: w.branch })).lfs, /git lfs pull/);

  // the default is the full checkout
  skip = false;
  assert.equal((await make('aaaaaaa3')).lfs, undefined);
  assert.equal(added().at(-1).env.GIT_LFS_SKIP_SMUDGE, undefined);
});

// ------------------------------------------------ partly removed worktrees ---
// homepc, 2026-12-29: `git worktree remove` dropped the registration but could
// not delete every file; the folder stayed in the worktree's place and its
// worker could not be resumed. A read-only folder stands in for a file in use.

/** A worktree with an ignored file git cannot delete; `free()` lets it go again. */
async function stuck(id) {
  const f = makeRepo();
  writeFileSync(join(f.repo, '.gitignore'), 'node_modules/\n');
  git(f.repo, 'add', '.'); git(f.repo, 'commit', '-q', '-m', 'ignore');
  const w = await f.wt.create({ top: f.repo, project: 'p', id, task: 'stuck', fromBranch: 'main' });
  writeFileSync(join(w.path, 'mine.txt'), 'mine\n');
  git(w.path, 'add', '.'); git(w.path, 'commit', '-q', '-m', 'mine');
  mkdirSync(join(w.path, 'node_modules'));
  writeFileSync(join(w.path, 'node_modules', 'held.node'), 'x');
  chmodSync(join(w.path, 'node_modules'), 0o555);
  const free = (dir) => chmodSync(join(dir, 'node_modules'), 0o755);
  return { ...f, w, tip: git(w.path, 'rev-parse', 'HEAD'), free };
}
const args = (f, o = {}) => ({ top: f.repo, path: f.w.path, branch: f.w.branch, keepIfAhead: 'main', ...o });

test('cleanup: a file that cannot be deleted never leaves a remnant in the worktree\'s place; it says so, and the worktree can be put back', async () => {
  const f = await stuck('part0001');
  const c = await f.wt.cleanup(args(f));
  assert.equal(c.removed, true);
  assert.equal(c.left, `${f.w.path}.leftover-${f.tip.slice(0, 12)}`);
  assert.deepEqual(leftoverOf(c.left), { path: f.w.path, commit: f.tip.slice(0, 12) });
  assert.match(c.kept[0], /removed, but not all of its files could be deleted; the rest is in .*leftover-/);
  assert.equal(existsSync(f.w.path), false, 'its place is free');
  assert.ok(existsSync(join(c.left, 'node_modules', 'held.node')));
  assert.equal(existsSync(join(c.left, '.git')), false, 'nothing points into the repository any more');
  const r = await f.wt.restore({ top: f.repo, path: f.w.path, branch: f.w.branch });
  assert.equal(r.how, 'branch');
  assert.equal(git(f.w.path, 'rev-parse', 'HEAD'), f.tip);
  f.free(c.left);
});

test('cleanup: a worktree that cannot be renamed (a file in use on Windows) or is locked stays whole and registered', async () => {
  const f = await stuck('part0002');
  f.free(f.w.path);
  const whole = (c, why) => {
    assert.equal(c.removed, false);
    assert.equal(c.left, undefined);
    assert.match(c.kept[0], why);
    assert.equal(git(f.w.path, 'status', '--porcelain'), '');
    assert.equal(git(f.w.path, 'symbolic-ref', '--short', 'HEAD'), f.w.branch);
    assert.ok(existsSync(join(f.w.path, 'node_modules', 'held.node')));
  };
  const real = f.wt.git;
  f.wt.git = (a, o) => (a.includes('move') ? { code: 128, stdout: '', stderr: 'fatal: failed to move: Permission denied' } : real(a, o));
  whole(await f.wt.cleanup(args(f)), /not removed: fatal: failed to move: Permission denied/);
  f.wt.git = real;
  git(f.repo, 'worktree', 'lock', f.w.path);
  whole(await f.wt.cleanup(args(f)), /not removed: fatal: cannot move a locked working tree/);
  git(f.repo, 'worktree', 'unlock', f.w.path);
  // Refused after the rename, before anything was deleted: moved back.
  f.wt.git = (a, o) => (a.includes('remove') ? { code: 128, stdout: '', stderr: 'fatal: contains modified files' } : real(a, o));
  whole(await f.wt.cleanup(args(f)), /not removed: fatal: contains modified files$/);
});

test('restore: a removal cut short between its two steps does not hold the branch', async () => {
  const f = await stuck('part0003');
  f.free(f.w.path);
  const aside = `${f.w.path}.leftover-${f.tip.slice(0, 12)}`;
  git(f.repo, 'worktree', 'move', f.w.path, aside);
  rmSync(join(aside, 'a.txt'));
  const r = await f.wt.restore({ top: f.repo, path: f.w.path, branch: f.w.branch });
  assert.equal(r.how, 'branch');
  assert.equal(git(f.w.path, 'symbolic-ref', '--short', 'HEAD'), f.w.branch);
  assert.equal(existsSync(join(aside, 'a.txt')), false);
  assert.ok(existsSync(join(aside, 'mine.txt')));
});

test('setAside: never past a lock, also when the folder lost its .git', async () => {
  const f = await stuck('part0004');
  f.free(f.w.path);
  git(f.repo, 'worktree', 'lock', '--reason', 'gate run', f.w.path);
  rmSync(join(f.w.path, '.git'));
  await assert.rejects(f.wt.setAside({ top: f.repo, path: f.w.path, branch: f.w.branch }), /it is locked \(git worktree lock: gate run\)/);
  assert.ok(existsSync(join(f.w.path, 'mine.txt')));
});

test('notInCommit: only changed and new files count; missing and ignored ones do not, even with .gitignore gone', async () => {
  const f = await stuck('part0005');
  f.free(f.w.path);
  const head = git(f.repo, 'status', '--porcelain');
  for (const x of ['.git', '.gitignore', 'a.txt']) rmSync(join(f.w.path, x));
  assert.deepEqual(await f.wt.notInCommit(f.repo, f.tip, f.w.path), []);
  writeFileSync(join(f.w.path, 'mine.txt'), 'changed\n');
  writeFileSync(join(f.w.path, 'new.txt'), 'new\n');
  assert.deepEqual((await f.wt.notInCommit(f.repo, f.tip, f.w.path)).sort(), ['mine.txt', 'new.txt']);
  assert.equal(git(f.repo, 'status', '--porcelain'), head, 'the main checkout and its index are as they were');
  await assert.rejects(f.wt.notInCommit(f.repo, 'feedfacefeed', f.w.path), /git read-tree failed/);
});
