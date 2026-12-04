/* Auto initial commit for a repo with zero commits, against REAL git in temp dirs. Synthetic content only. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worktrees, denylisted, INITIAL_COMMIT_MESSAGE } from '../src/worktree.mjs';
import { GIT_ENV, git } from './git-repo.mjs';

function fresh(branch = 'master') {
  const base = mkdtempSync(join(tmpdir(), 'casa-ic-'));
  const repo = join(base, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', branch);
  return { base, repo, wt: new Worktrees({ root: join(base, 'wts'), env: GIT_ENV }) };
}
const put = (repo, f, t = 'x\n') => { mkdirSync(join(repo, f, '..'), { recursive: true }); writeFileSync(join(repo, f), t); };
const files = (repo) => git(repo, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n').filter(Boolean).sort();

test('denylisted: secrets and build output, not ordinary files', () => {
  for (const p of ['.env', 'a/.env.local', 'k.pem', 'x/id_rsa.pub', 'id_ed25519', 'credentials.json', 'secrets/a', 'src/.ssh/x', 'node_modules/a/b.js', 'dist/x.js', 'a/__pycache__/m.pyc', 'my.kdbx', 'api-token.txt', 'AuthKey.p8']) assert.ok(denylisted(p), p);
  for (const p of ['src/index.js', 'README.md', 'distance.txt', 'token_bucket.js'.replace('token_', 'tokenize_'), 'environment.md']) assert.equal(denylisted(p), null, p);
});

test('zero commits: create() commits safe files, leaves secrets/big/build out, worker starts', async () => {
  const { repo, wt } = fresh();
  put(repo, 'src/a.js'); put(repo, 'README.md');
  put(repo, '.env', 'S=1'); put(repo, 'cert.pem'); put(repo, 'node_modules/x/i.js'); put(repo, 'dist/o.js');
  writeFileSync(join(repo, 'big.bin'), Buffer.alloc(5 * 1024 * 1024 + 1));
  const w = await wt.create({ top: repo, project: 'p', id: 'abcd1234', task: 't', fromBranch: 'master' });
  assert.deepEqual(files(repo), ['README.md', 'src/a.js']);
  assert.equal(w.initial.files, 2);
  const why = Object.fromEntries(w.initial.skipped.map((s) => [s.path, s.why]));
  for (const k of ['.env', 'cert.pem', 'node_modules/x/i.js', 'dist/o.js', 'big.bin']) assert.ok(why[k], k);
  assert.match(why['big.bin'], /5 MB/);
  assert.equal(git(repo, 'log', '-1', '--format=%s'), INITIAL_COMMIT_MESSAGE);
  assert.equal(w.base, git(repo, 'rev-parse', 'HEAD'));
  assert.equal(git(repo, 'status', '--porcelain', '--untracked-files=no'), '');
});

test('unset identity: falls back without touching repo config', async () => {
  const { repo, wt } = fresh('main');
  put(repo, 'a.txt');
  const r = await wt.ensureInitialCommit(repo);
  assert.equal(r.files, 1);
  assert.equal(git(repo, 'log', '-1', '--format=%an <%ae>'), 'casa <casa@localhost>');
  assert.throws(() => git(repo, 'config', '--local', 'user.name'));
});

test('a set identity is used', async () => {
  const { repo, wt } = fresh();
  git(repo, 'config', 'user.name', 'Pat'); git(repo, 'config', 'user.email', 'pat@example.invalid');
  put(repo, 'a.txt');
  await wt.ensureInitialCommit(repo);
  assert.equal(git(repo, 'log', '-1', '--format=%an'), 'Pat');
});

test('empty directory: an empty initial commit', async () => {
  const { repo, wt } = fresh();
  const r = await wt.ensureInitialCommit(repo);
  assert.deepEqual(r, { files: 0, skipped: [] });
  assert.equal(git(repo, 'rev-list', '--count', 'HEAD'), '1');
});

test('already has HEAD: nothing is committed', async () => {
  const { repo, wt } = fresh();
  git(repo, 'config', 'user.name', 'T'); git(repo, 'config', 'user.email', 't@example.invalid');
  put(repo, 'a.txt'); git(repo, 'add', '.'); git(repo, 'commit', '-q', '-m', 'mine');
  put(repo, 'new.txt');
  assert.equal(await wt.ensureInitialCommit(repo), null);
  assert.equal(git(repo, 'rev-list', '--count', 'HEAD'), '1');
  assert.ok(git(repo, 'status', '--porcelain').includes('new.txt'));
});

test('.gitignore ignoring everything: only an (empty) commit, ignored files stay out', async () => {
  const { repo, wt } = fresh();
  put(repo, '.gitignore', '*\n'); put(repo, 'a.txt');
  const r = await wt.ensureInitialCommit(repo);
  assert.equal(r.files, 0);
  assert.deepEqual(files(repo), []);
});

test('.gitignore is respected; a previously staged secret aborts visibly and is unstaged', async () => {
  const { repo, wt } = fresh();
  put(repo, '.gitignore', 'ignored.txt\n'); put(repo, 'ignored.txt'); put(repo, 'ok.txt');
  put(repo, '.env', 'S=1'); git(repo, 'add', '.env');
  await assert.rejects(() => wt.ensureInitialCommit(repo), /no commits.*denylisted files were staged \(\.env\)/);
  assert.equal(git(repo, 'diff', '--cached', '--name-only'), '');
  assert.equal(await wt.hasHead(repo), false);
});

test('nested git repo is skipped and listed; spaces in names are fine', async () => {
  const { repo, wt } = fresh();
  put(repo, 'my file.txt');
  mkdirSync(join(repo, 'sub')); git(join(repo, 'sub'), 'init', '-q');
  put(repo, 'sub/x.txt');
  const r = await wt.ensureInitialCommit(repo);
  assert.deepEqual(files(repo), ['my file.txt']);
  assert.ok(r.skipped.some((s) => s.path === 'sub/'));
});

test('a commit that cannot be made is a clear error, not a rev-parse message', async () => {
  const { repo } = fresh();
  put(repo, 'a.txt');
  const real = new Worktrees({ root: '/tmp/x', env: GIT_ENV });
  const wt = new Worktrees({ root: '/tmp/x', env: GIT_ENV, git: (args, o) => args.includes('commit') ? Promise.resolve({ code: 128, stdout: '', stderr: 'fatal: Unable to create index.lock: Permission denied' }) : real.git(args, o) });
  await assert.rejects(() => wt.create({ top: repo, project: 'p', id: 'abcd1234', task: 't', fromBranch: 'master' }), /no commits.*Permission denied/);
});
