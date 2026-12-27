/*
 * Fewer process starts (README "Process spawn load"): the counter, worktrees
 * read from git's files, one process list for the ancestors, the janitor's one
 * list per pass, and transcript calls that start no git.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SpawnCounter, spawnName } from '../src/spawns.mjs';
import { findRepo, gitDirOf, worktreesFromFiles } from '../src/repofiles.mjs';
import { Worktrees } from '../src/worktree.mjs';
import { ancestorsIn, reapWorker } from '../src/procguard.mjs';
import { ownAncestors, resetOwnAncestors, makeKillGuard } from '../src/killguard.mjs';
import { listProjectSessions, lookupOptions, transcriptFolders } from '../src/external.mjs';
import { COUNT_IDLE_WIN_MS, COUNT_MS, LoadMonitor } from '../src/load.mjs';
import { Runner } from '../src/runner.mjs';

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'casa-spawns-')));
const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
function repo() {
  const base = tmp();
  const top = join(base, 'repo');
  mkdirSync(join(top, 'sub'), { recursive: true });
  git(top, 'init', '-q', '-b', 'main');
  git(top, 'commit', '-q', '--allow-empty', '-m', 'one');
  return { base, top };
}
/** What git itself says, parsed as Worktrees.list did it. */
function gitSays(dir) {
  const items = [];
  for (const l of git(dir, 'worktree', 'list', '--porcelain').split('\n')) {
    if (l.startsWith('worktree ')) items.push({ path: l.slice(9), branch: null });
    else if (l.startsWith('branch ')) items.at(-1).branch = l.slice(7).replace('refs/heads/', '');
  }
  return items;
}
const sorted = (l) => [l[0], ...l.slice(1).sort((a, b) => a.path.localeCompare(b.path))];

test('spawnName: the command and git\'s subcommand, never a path or value', () => {
  assert.equal(spawnName('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=', 'worktree', 'list', '--porcelain']), 'git worktree list');
  assert.equal(spawnName('/usr/bin/git', ['status', '--porcelain']), 'git status');
  assert.equal(spawnName('C:\\Windows\\System32\\PowerShell.exe', ['-Command', 'secret']), 'powershell');
  assert.equal(spawnName('git', ['--literal-pathspecs', 'add', '/home/x']), 'git add');
  assert.equal(spawnName('git', ['/home/x']), 'git');
});

test('SpawnCounter: counts what this process really starts, not a command that does not exist; old minutes drop out', async () => {
  let t = 100 * 60_000;
  const c = new SpawnCounter({ now: () => t }).start();
  try {
    await new Promise((r) => execFile('git', ['--version'], r));
    await new Promise((r) => execFile('git', ['status', '--short'], { cwd: tmpdir() }, r));
    await new Promise((r) => spawn(process.execPath, ['-e', '0']).on('close', r));
    await new Promise((r) => execFile('casa-no-such-command', [], r));
    const v = c.view();
    assert.equal(v.since, t);
    assert.deepEqual(v.last10, { minutes: 10, total: 3, by: { git: 1, 'git status': 1, node: 1 } });
    assert.match(c.line(), /^process starts in the last 10 min: 3 \(git 1, git status 1, node 1\)$/);
    t += 11 * 60_000;
    assert.equal(c.view().last10.total, 0);
    assert.equal(c.line(), null);
    assert.equal(c.view().last60.total, 3);
    t += 60 * 60_000; c.add('x');
    assert.deepEqual(c.view().last60.by, { x: 1 });
    assert.equal(c.buckets.size, 1, 'old minutes are dropped');
  } finally { c.stop(); }
});

test('the runner starts nothing synchronously: the counter cannot see that', () => {
  const src = new URL('../src/', import.meta.url);
  const files = readdirSync(src).filter((f) => f.endsWith('.mjs'));
  assert.ok(files.length > 20);
  for (const f of files) assert.doesNotMatch(readFileSync(new URL(f, src), 'utf8'), /\b(execFileSync|execSync|spawnSync)\s*\(/, f);
});

test('worktreesFromFiles says what `git worktree list` says: linked, detached, deleted, locked, from a subfolder', () => {
  const { base, top } = repo();
  git(top, 'worktree', 'add', '-q', '-b', 'casa/one-two', join(base, 'one'));
  git(top, 'worktree', 'add', '-q', '--detach', join(base, 'two words'));
  git(top, 'worktree', 'add', '-q', join(base, 'gone'));
  git(top, 'worktree', 'lock', join(base, 'gone'));
  rmSync(join(base, 'gone'), { recursive: true });
  for (const d of [top, join(top, 'sub'), join(base, 'one')]) assert.deepEqual(sorted(worktreesFromFiles(d)), sorted(gitSays(d)), d);
  assert.equal(worktreesFromFiles(top).length, 4);
  // Read fresh: an add and a branch switch show at once.
  git(join(base, 'one'), 'switch', '-q', '-c', 'other');
  git(top, 'worktree', 'add', '-q', join(base, 'late'));
  assert.deepEqual(sorted(worktreesFromFiles(top)), sorted(gitSays(top)));
  assert.equal(gitDirOf(join(base, 'one')), git(join(base, 'one'), 'rev-parse', '--absolute-git-dir').trim());
});

test('unusual repositories are left to git: bare, core.worktree, submodule, broken files, none', () => {
  const { base, top } = repo();
  const bare = join(base, 'b.git');
  git(base, 'clone', '-q', '--bare', top, bare);
  git(bare, 'worktree', 'add', '-q', join(base, 'of-bare'), 'main');
  assert.equal(findRepo(bare), null);
  assert.equal(worktreesFromFiles(join(base, 'of-bare')), null);
  const sup = join(base, 'super');
  mkdirSync(sup); git(sup, 'init', '-q');
  git(sup, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', top, 'mod');
  assert.equal(worktreesFromFiles(join(sup, 'mod')), null);
  assert.ok(worktreesFromFiles(sup));
  git(top, 'worktree', 'add', '-q', join(base, 'w'));
  writeFileSync(join(top, '.git', 'worktrees', 'w', 'HEAD'), 'garbage\n');
  assert.equal(worktreesFromFiles(top), null);
  git(sup, 'config', 'core.worktree', sup);
  assert.equal(worktreesFromFiles(sup), null);
  assert.equal(worktreesFromFiles(base), null);
});

test('Worktrees.list: no git for a normal repository, git (and its error) otherwise', async () => {
  const { base, top } = repo();
  const calls = [];
  const wt = new Worktrees({ root: base, git: async (args) => { calls.push(args); return { code: 128, stdout: '', stderr: 'fatal: not a git repository' }; } });
  assert.deepEqual(await wt.list(top), [{ path: top, branch: 'main' }]);
  assert.equal(calls.length, 0);
  await assert.rejects(wt.list(base), /not a git repository/);
  assert.equal(calls.length, 1);
});

test('ancestorsIn: the whole chain from one list; a list without this runner is refused', () => {
  const procs = [{ pid: 50, ppid: 40 }, { pid: 40, ppid: 30 }, { pid: 30, ppid: 7 }, { pid: 99, ppid: 50 }];
  assert.deepEqual(ancestorsIn(procs, 50, 40), [50, 40, 30, 7], 'an exited parent ends the chain');
  assert.deepEqual(ancestorsIn([{ pid: 1, ppid: 2 }, { pid: 2, ppid: 1 }], 1, 2), [1, 2]);
  assert.throws(() => ancestorsIn([], 50, 40), /does not hold this runner \(pid 50\)/);
});

test('reapWorker: a list without this runner kills nothing and says so', async () => {
  const log = []; const ran = [];
  const r = await reapWorker({ pid: 70, self: true, protect: (p) => ancestorsIn(p), platform: 'win32', list: async () => [{ pid: 70, ppid: 1, cmd: 'claude' }], exec: async (...a) => { ran.push(a); return { code: 0, stdout: '', stderr: '' }; }, log: (m) => log.push(m) });
  assert.deepEqual([r.killed, ran.length], [[], 0]);
  assert.match(r.errors[0], /does not hold this runner/);
  assert.match(log[0], /nothing killed/);
});

test('kill guard ancestry: one lookup for good; a failed one is logged, guards pid and parent, and is retried', async () => {
  resetOwnAncestors();
  let t = 0; let n = 0; let fail = true;
  const log = [];
  const o = { log: (m) => log.push(m), now: () => t, lookup: async () => { n++; if (fail) throw new Error('powershell broke'); return [process.pid, process.ppid, 4321]; } };
  const [a, b] = await Promise.all([ownAncestors(o), ownAncestors(o)]);
  assert.deepEqual(a, [process.pid, process.ppid]);
  assert.deepEqual(b, a);
  assert.equal(n, 1, 'one lookup for calls at the same time');
  assert.match(log[0], /WARNING killguard.*powershell broke/);
  await ownAncestors(o);
  assert.equal(n, 1, 'not again within the minute');
  fail = false; t += 61_000;
  assert.ok((await ownAncestors(o)).includes(4321));
  t += 1e9; await ownAncestors(o);
  assert.equal(n, 2);
  const r = await makeKillGuard({})({ tool_name: 'Bash', tool_input: { command: 'kill 4321' } });
  assert.equal(r.hookSpecificOutput.permissionDecision, 'deny');
  resetOwnAncestors();
});

test('listProjectSessions: asks the SDK per worktree without its own git; unusual repositories the old way', async () => {
  const { base, top } = repo();
  git(top, 'worktree', 'add', '-q', join(base, 'one'));
  const asked = [];
  const by = { [top]: [{ sessionId: 'a', lastModified: 1 }], [join(base, 'one')]: [{ sessionId: 'a', lastModified: 5 }, { sessionId: 'b', lastModified: 2 }] };
  const sdk = { listSessions: async (o) => { asked.push(o); return by[o.dir] ?? []; } };
  const seen = new Set();
  const got = await listProjectSessions(sdk, top, seen);
  assert.deepEqual(got.map((s) => [s.sessionId, s.lastModified]), [['a', 5], ['b', 2]]);
  assert.deepEqual(asked, [{ dir: top, includeWorktrees: false }, { dir: join(base, 'one'), includeWorktrees: false }]);
  await listProjectSessions(sdk, join(top, 'sub'), seen);
  assert.deepEqual(asked.slice(2), [{ dir: join(top, 'sub'), includeWorktrees: false }], 'a second project of the repository adds only its own folder');
  git(top, 'config', 'core.worktree', top);
  asked.length = 0;
  await listProjectSessions(sdk, top);
  assert.deepEqual(asked, [{ dir: top }]);
});

test('one transcript: its folder is named only when several folders hold the id, or they cannot be read', async () => {
  const cfg = tmp();
  for (const [d, id] of [['p1', 'x'], ['p2', 'x'], ['p2', 'y']]) { mkdirSync(join(cfg, 'projects', d), { recursive: true }); writeFileSync(join(cfg, 'projects', d, `${id}.jsonl`), ''); }
  const f = await transcriptFolders(cfg, ['x', 'y', 'z']);
  assert.deepEqual([...f].sort(), [['x', 2], ['y', 1]]);
  assert.deepEqual(lookupOptions('x', '/p', f), { dir: '/p' });
  assert.equal(lookupOptions('y', '/p', f), undefined);
  assert.equal(lookupOptions('z', '/p', f), undefined);
  assert.equal(lookupOptions('x', null, f), undefined);
  assert.equal(await transcriptFolders(join(cfg, 'nope'), ['x']), null);
  assert.deepEqual(lookupOptions('y', '/p', null), { dir: '/p' });
});

test('LoadMonitor on Windows: counts node every 10 min when nothing changes, after 2 min when a session came or went or it failed', async () => {
  let t = 1e9; let n = 0; let fail = false;
  const cpu = [{ times: { user: 0, nice: 0, sys: 0, irq: 0, idle: 1 } }];
  const m = new LoadMonitor({ cpus: () => cpu, platform: 'win32', now: () => t, count: async () => { n++; if (fail) throw new Error('x'); return 3; } });
  const run = async (ms) => { const n0 = n; for (let i = 0; i < ms / 30_000; i++) { t += 30_000; await m.sample(); } return n - n0; };
  await m.sample();
  assert.equal(n, 1);
  assert.equal(m.view().nodeProcsAt, t);
  assert.equal(await run(COUNT_IDLE_WIN_MS), 1);
  m.touch();
  assert.equal(await run(COUNT_MS), 1);
  assert.equal(await run(COUNT_MS), 0);
  fail = true; m.touch(); await run(COUNT_MS);
  assert.equal(m.view().nodeProcs, null);
  fail = false;
  assert.equal(await run(COUNT_MS), 1, 'a failed count is tried again soon');
  assert.equal(m.view().nodeProcs, 3);
});

test('janitorReap: one process list for a pass; a finished worker\'s leftovers are reaped, a process nobody can place means the worktree is in use', async () => {
  let lists = 0; const reaped = [];
  const at = 1_000_000;
  const procs = [{ pid: process.pid, ppid: 1, started: 1, cmd: 'node' }, { pid: 900, ppid: 1, started: at - 5, cmd: 'node /srv/worktrees/casa/busy/dev.js' }];
  const r = Object.assign(Object.create(Runner.prototype), { o: { platform: 'linux' }, workerPids: new Map([['s2', 77]]), workerTimes: new Map(), live: () => null, processList: async () => { lists++; return procs; }, reapNode: async (n) => { reaped.push(n.worktree); return null; } });
  const pass = {};
  const done = (sid, ended = at) => ({ sid, state: 'done', ended });
  for (const d of ['a-idle', 'b-idle']) assert.equal(await r.janitorReap(`/srv/worktrees/casa/${d}`, null, pass), null);
  assert.match((await r.janitorReap('/srv/worktrees/casa/busy', null, pass)).inUse, /900 node/, 'an orphan has no worker whose leftover it could be');
  assert.match((await r.janitorReap('/srv/worktrees/casa/busy', done('s1', at - 10), pass)).inUse, /900 node/, 'started after its worker ended');
  assert.deepEqual(reaped, []);
  assert.equal(await r.janitorReap('/srv/worktrees/casa/busy', done('s1'), pass), null);
  await r.janitorReap('/srv/worktrees/casa/known', done('s2'), pass);
  assert.equal(lists, 1);
  assert.deepEqual(reaped, ['/srv/worktrees/casa/busy', '/srv/worktrees/casa/known'], 'a worker whose pid is still noted is always reaped');
  await assert.rejects(Object.assign(r, { processList: async () => { throw new Error('process list failed'); } }).janitorReap('/srv/worktrees/casa/a-idle', null, {}), /process list failed/);
});
