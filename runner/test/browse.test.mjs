/*
 * Browsing folders for New project (src/browse.mjs, op list_dirs, feature browse1).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkFolderName, listDirs, makeDir, BROWSE_MAX, FOLDER_NAME_MAX } from '../src/browse.mjs';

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

// --------------------------------------------------------------- make_dir ---

test('make_dir: one empty folder under the parent, answered with its own listing (Up = the parent)', () => {
  const { home } = setup();
  const r = makeDir(join(home, 'beta'), '  Garden planner  ', { roots: [home] });
  assert.equal(r.path, join(home, 'beta', 'Garden planner'), 'trimmed');
  assert.equal(r.created, 'Garden planner');
  assert.equal(r.parent, join(home, 'beta'));
  assert.deepEqual(r.dirs, []);
  assert.ok(lstatSync(r.path).isDirectory());
  assert.deepEqual(listDirs(join(home, 'beta'), { roots: [home] }).dirs, ['Garden planner', 'inner']);
  // Right at a root, and in an extra root.
  assert.equal(makeDir(home, 'top', { roots: [home] }).parent, home);
});

test('make_dir refuses a name that is taken (folder, file or link) and changes nothing', () => {
  const { home } = setup();
  const o = { roots: [home] };
  const before = readdirSync(home).sort();
  assert.throws(() => makeDir(home, 'alpha', o), /alpha already exists in /);
  assert.throws(() => makeDir(home, 'file.txt', o), /already exists/);
  assert.equal(readFileSync(join(home, 'file.txt'), 'utf8'), 'secret', 'the file is untouched');
  assert.throws(() => makeDir(home, 'escape', o), /already exists/, 'a symlink is not followed or replaced');
  assert.deepEqual(readdirSync(home).sort(), before);
});

test('make_dir: the parent must pass the browsing rule (outside, traversal, symlink out, relative, missing, a file)', () => {
  const { home, outside, base } = setup();
  const o = { roots: [home] };
  assert.throws(() => makeDir(outside, 'x', o), /outside the folders/);
  assert.throws(() => makeDir(base, 'x', o), /outside the folders/);
  assert.throws(() => makeDir(join(home, '..', 'outside'), 'x', o), /outside the folders/);
  assert.throws(() => makeDir(join(home, 'escape'), 'x', o), /outside the folders/, 'a link out of home does not count');
  assert.throws(() => makeDir('rel/dir', 'x', o), /not an absolute path/);
  assert.throws(() => makeDir(join(home, 'nope'), 'x', o), /does not exist/);
  assert.throws(() => makeDir(join(home, 'file.txt'), 'x', o), /not a folder/);
  assert.throws(() => makeDir('', 'x', o), /needs the folder/);
  assert.throws(() => makeDir(home, 'x', { roots: [] }), /no folder to browse/);
  assert.deepEqual(readdirSync(outside), [], 'nothing was created outside');
  assert.ok(!existsSync(join(base, 'x')) && !existsSync(join(home, 'nope')));
});

test('make_dir: names that would climb, nest, hide or break on Windows are refused before anything is made', () => {
  const { home } = setup();
  const o = { roots: [home] };
  const bad = {
    '': /needs a name/, '   ': /needs a name/, '.': /not a folder name/, '..': /not a folder name/,
    '../x': /may not contain \//, 'a/b': /one level at a time/, 'a\\b': /may not contain/, '..\\..\\x': /may not contain/,
    'a:b': /may not contain </, 'C:': /may not contain </, 'what?': /may not contain/, 'a*': /may not contain/, 'a|b': /may not contain/, '<x>': /may not contain/, 'say "hi"': /may not contain/,
    'tab\there': /control characters/, 'nul\u0000x': /control characters/,
    '.git': /start with "\."/, 'dots.': /end with "\."/,
    CON: /reserved name on Windows/, nul: /reserved/, 'Aux.txt': /reserved/, COM1: /reserved/, 'lpt9.log': /reserved/, prn: /reserved/,
    ['x'.repeat(FOLDER_NAME_MAX + 1)]: /at most 100 characters/,
  };
  for (const [name, why] of Object.entries(bad)) {
    assert.throws(() => makeDir(home, name, o), why, JSON.stringify(name));
  }
  assert.throws(() => makeDir(home, 42, o), /needs a name/);
  assert.deepEqual(listDirs(home, o).dirs, ['alpha', 'beta', 'Zed'], 'nothing was made');
  // Fine: spaces, unicode, dots inside, a name that merely starts like a device.
  for (const ok of ['My project', 'café', 'v1.2', 'console', 'com10', 'x'.repeat(FOLDER_NAME_MAX)]) assert.equal(checkFolderName(ok), ok);
});

test('make_dir never creates inside a runner-owned folder (worktrees, the config folder)', () => {
  const { home } = setup();
  const wt = join(home, 'alpha');
  assert.throws(() => makeDir(wt, 'x', { roots: [home], avoid: [wt] }), /inside the runner's own folder/);
  assert.ok(!existsSync(join(wt, 'x')));
  assert.equal(makeDir(join(home, 'beta'), 'x', { roots: [home], avoid: [wt] }).created, 'x');
});

test('make_dir in a projectRoot on another tree works, and its Up stops at that root', () => {
  const { home, outside } = setup();
  const r = makeDir(outside, 'proj', { roots: [home, outside] });
  assert.equal(r.parent, outside);
  assert.deepEqual(listDirs(outside, { roots: [home, outside] }).parent, null);
});
