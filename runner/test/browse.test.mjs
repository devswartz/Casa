/*
 * Browsing folders for New project (src/browse.mjs, op list_dirs, feature browse1).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listDirs, BROWSE_MAX } from '../src/browse.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'casa-browse-'));

function setup() {
  const base = tmp();
  const home = join(base, 'home');
  const outside = join(base, 'outside');
  for (const d of ['Zed', 'alpha', 'beta/inner', '.hidden']) mkdirSync(join(home, d), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(home, 'file.txt'), 'secret');
  symlinkSync(outside, join(home, 'escape'));
  symlinkSync(join(home, 'alpha'), join(home, 'inlink'));
  return { base, home, outside };
}

test('starts at home: folders only, sorted ignoring case, no files, no dot-folders, no symlinks', () => {
  const { home } = setup();
  const r = listDirs('', { roots: [home] });
  assert.equal(r.path, home);
  assert.deepEqual(r.dirs, ['alpha', 'beta', 'Zed']);
  assert.equal(r.parent, null, 'no Up from the root');
  assert.deepEqual(r.roots, [home]);
  assert.ok(!JSON.stringify(r).includes('file.txt'));
  assert.equal(listDirs(undefined, { roots: [home] }).path, home);
});

test('a sub-folder offers Up; Up from a first-level folder is home; trailing slash tolerated', () => {
  const { home } = setup();
  const r = listDirs(join(home, 'beta') + '/', { roots: [home] });
  assert.deepEqual(r.dirs, ['inner']);
  assert.equal(r.parent, home);
  assert.equal(listDirs(join(home, 'beta', 'inner'), { roots: [home] }).parent, join(home, 'beta'));
});

test('outside the roots, relative, missing, a file, and a symlink out are all refused', () => {
  const { home, outside, base } = setup();
  const o = { roots: [home] };
  assert.throws(() => listDirs(base, o), /outside the folders/);
  assert.throws(() => listDirs(outside, o), /outside the folders/);
  assert.throws(() => listDirs(join(home, '..', 'outside'), o), /outside the folders/);
  assert.throws(() => listDirs(join(home, 'escape'), o), /outside the folders/, 'a link out of home does not count');
  assert.throws(() => listDirs('rel/dir', o), /not an absolute path/);
  assert.throws(() => listDirs(join(home, 'nope'), o), /does not exist/);
  assert.throws(() => listDirs(join(home, 'file.txt'), o), /not a folder/);
  assert.throws(() => listDirs('', { roots: [] }), /no folder to browse/);
  // A sibling that merely shares the prefix is not inside home.
  mkdirSync(join(base, 'home-evil'));
  assert.throws(() => listDirs(join(base, 'home-evil'), o), /outside the folders/);
});

test('extra roots (projectRoots) are browsable, each with no Up above it', () => {
  const { home, outside } = setup();
  mkdirSync(join(outside, 'proj'));
  const r = listDirs(outside, { roots: [home, outside] });
  assert.deepEqual(r.dirs, ['proj']);
  assert.equal(r.parent, null);
  assert.deepEqual(r.roots, [home, outside]);
  assert.equal(listDirs(join(outside, 'proj'), { roots: [home, outside] }).parent, outside);
});

test('a very long list is cut and says so', () => {
  const { home } = setup();
  const big = join(home, 'big');
  for (let i = 0; i < BROWSE_MAX + 5; i++) mkdirSync(join(big, `d${String(i).padStart(4, '0')}`), { recursive: true });
  const r = listDirs(big, { roots: [home] });
  assert.equal(r.dirs.length, BROWSE_MAX);
  assert.equal(r.truncated, true);
});
