/* Windows: the runner's own git without Git for Windows' wrapper; sessions keep their PATH (src/gitexe.mjs). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { pickGit, realGitPath, sessionParent, SHELL_PROBE } from '../src/gitexe.mjs';
import { gitEnv } from '../src/runner.mjs';
import { buildSdkEnv } from '../src/safety.mjs';

const G = 'C:\\Program Files\\Git';
const PATH = `C:\\Windows\\system32;${G}\\cmd;C:\\node`;
const FRONT = `${G}\\mingw64\\bin;${G}\\usr\\bin;${PATH}`;
const BACK = `${G}\\mingw64\\bin;${PATH};${G}\\usr\\bin`;
const files = (...l) => { const s = new Set(l.map((f) => f.toLowerCase())); return (p) => s.has(p.toLowerCase()); };
const FULL = files(`${G}\\cmd\\git.exe`, `${G}\\bin\\git.exe`, `${G}\\mingw64\\bin\\git.exe`, `${G}\\usr\\bin\\sh.exe`);

test('realGitPath: the real git first, with usr\\bin; cmd or bin, quoted or with a trailing backslash', () => {
  assert.deepEqual(realGitPath(PATH, FULL), { wrapper: `${G}\\cmd\\git.exe`, git: `${G}\\mingw64\\bin\\git.exe`, paths: [FRONT, BACK] });
  for (const d of [`${G}\\cmd\\`, `"${G}\\cmd"`, `${G}\\bin`, 'c:\\program files\\git\\CMD']) {
    assert.match(realGitPath(`C:\\Windows;${d}`, FULL).git, /\\mingw64\\bin\\git\.exe$/, d);
  }
});

test('realGitPath: anything it does not know is left alone, with the reason', () => {
  assert.match(realGitPath('C:\\Windows', FULL).why, /no git\.exe on PATH/);
  assert.match(realGitPath(undefined, FULL).why, /no git\.exe on PATH/);
  assert.match(realGitPath('C:\\shims', files('C:\\shims\\git.exe')).why, /not Git for Windows' wrapper/);
  assert.match(realGitPath(`${G}\\cmd`, files(`${G}\\cmd\\git.exe`)).why, /no real git\.exe/);
  assert.match(realGitPath(`${G}\\cmd`, files(`${G}\\cmd\\git.exe`, `${G}\\mingw64\\bin\\git.exe`)).why, /no sh\.exe/);
  // Already the real one: nothing to gain.
  assert.ok(realGitPath(`${G}\\mingw64\\bin;${G}\\cmd`, FULL).why);
});

const pick = (exec, o = {}) => pickGit({ platform: 'win32', path: PATH, envFor: (p) => ({ PATH: p }), cwd: 'C:\\', exists: FULL, exec, ...o });
const isReal = (f) => f.includes('mingw64');
const isShell = (a) => a.includes('casaprobe');
const TOOLS = '/usr/bin/sh\ncasa ok\n';

test('pickGit: switches only to a PATH with which the real git finds the wrapper\'s tools and configuration', async () => {
  const good = async (f, a) => (isShell(a) ? TOOLS : 'user.name=x\n');
  const r = await pick(good);
  assert.equal(r.path, FRONT);
  assert.match(r.note, /directly/);
  // This PC's shell only agrees with usr\bin last.
  const back = await pick(async (f, a, o) => (isShell(a) && o.env.PATH === FRONT ? '/other/sh\ncasa ok\n' : good(f, a)));
  assert.equal(back.path, BACK);
});

test('pickGit: any failed check keeps the wrapper, never throws, and never logs a configuration', async () => {
  const cases = {
    'wrapper has no shell': async (f, a) => (isShell(a) ? null : 'x=1\n'),
    'real has no shell': async (f, a) => (isShell(a) ? (isReal(f) ? null : TOOLS) : 'x=1\n'),
    'other tools': async (f, a) => (isShell(a) ? (isReal(f) ? '/c/x/sh\ncasa ok\n' : TOOLS) : 'x=1\n'),
    'other config': async (f, a) => (isShell(a) ? TOOLS : isReal(f) ? 'token=SECRET\n' : 'x=1\n'),
    'config fails in both': async (f, a) => (isShell(a) ? TOOLS : null),
    'exec throws': async () => { throw new Error('EACCES'); },
  };
  for (const [name, exec] of Object.entries(cases)) {
    const r = await pick(exec);
    assert.equal(r.path, null, name);
    assert.ok(r.note, name);
    assert.doesNotMatch(r.note, /SECRET/);
  }
  assert.deepEqual(await pick(() => assert.fail('nothing starts off Windows'), { platform: 'linux' }), { path: null, note: null });
});

test('the shell probe is a command git really runs through its shell', () => {
  const out = execFileSync('git', SHELL_PROBE, { encoding: 'utf8' });
  assert.match(out, /\/sh\n/);
  assert.match(out, /casa ok\n$/);
});

test('sessions keep the PATH the runner was started with; the runner\'s git gets the new one', () => {
  const token = `sk-ant-oat01-${'a'.repeat(60)}`;
  const was = process.env.PATH;
  const parent = sessionParent(process.env, was);
  try {
    process.env.PATH = `/real-git:${was}`;
    const env = buildSdkEnv({ parent, token, platform: 'win32' });
    assert.equal(env.PATH, was);
    assert.equal(env.HOME, process.env.HOME, 'the rest is the live environment');
    assert.equal(gitEnv(process.env).PATH, `/real-git:${was}`);
  } finally { process.env.PATH = was; }
});
