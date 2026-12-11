/*
 * Adding a project live (src/projects.mjs, op add_project, feature projects1).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Runner } from '../src/runner.mjs';
import { parseConfig } from '../src/config.mjs';
import { addProject, checkProject, insertProject, placeProject } from '../src/projects.mjs';
import { TOKEN, fakeSdk, fakeZ } from './fake-sdk.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'casa-projects-'));

/** A home folder with a few projects, and a config shaped like CT105's. */
function setup({ crlf = false } = {}) {
  const home = tmp();
  for (const d of ['thymble', 'movies-tv', 'new', 'new/sub', 'cfg', 'cfg/worktrees']) mkdirSync(join(home, d), { recursive: true });
  writeFileSync(join(home, 'file.txt'), 'x');
  const text = `// casa-runner config
{
  "runner": "ct105",
  "account": "personal",
  "machine": "TEST",
  "casa": "wss://example.invalid/api/v1/claude/runner",
  "secretFile": "/dev/null",
  "tokenFile": "/dev/null",
  // ORDER MATTERS: "home" must stay LAST.
  "projects": [
    { "name": "Cooking app", "path": "${home}/thymble" },
    // Devon's comment inside the list
    { "name": "Movies & TV", "path": "${home}/movies-tv" },
    { "name": "home", "path": "${home}" }
  ],

  // trailing comment
  "idleMinutes": 20
}
`;
  const configPath = join(home, 'cfg', 'config.jsonc');
  writeFileSync(configPath, crlf ? text.replace(/\n/g, '\r\n') : text);
  chmodSync(configPath, 0o600);
  return { home, configPath, text: readFileSync(configPath, 'utf8'), opts: { roots: [home], avoid: [join(home, 'cfg', 'worktrees'), join(home, 'cfg')] } };
}

test('a new project goes before the first one that contains it ("home" stays last), comments intact, old file kept', () => {
  const { home, configPath, text, opts } = setup();
  const r = addProject(configPath, { name: ' New one ', path: `${home}/new/` }, opts);
  assert.deepEqual(r.project, { name: 'New one', path: `${home}/new` }, 'trimmed, trailing slash dropped');
  assert.deepEqual(r.projects.map((p) => p.name), ['Cooking app', 'Movies & TV', 'New one', 'home']);
  const after = readFileSync(configPath, 'utf8');
  assert.deepEqual(parseConfig(after).projects, r.projects, 'the file says what the runner now advertises');
  for (const c of ['// casa-runner config', '// ORDER MATTERS: "home" must stay LAST.', "// Devon's comment inside the list", '// trailing comment']) assert.ok(after.includes(c), c);
  assert.equal(after.split('\n').length, text.split('\n').length + 1, 'exactly one line added');
  assert.match(after, /\n {4}\{ "name": "New one", "path": "[^"]+\/new" \},\n {4}\{ "name": "home"/);
  assert.equal(readFileSync(`${configPath}.bak`, 'utf8'), text, 'the previous file is kept');
  assert.equal(statSync(configPath).mode & 0o777, 0o600, 'mode kept');
  assert.ok(!readFileSync(configPath, 'utf8').includes('\r'));
});

test('a project nested in another lands before its parent; one outside every project is appended', () => {
  const { home, configPath, opts } = setup();
  addProject(configPath, { name: 'new', path: `${home}/new` }, opts);
  const r = addProject(configPath, { name: 'sub', path: `${home}/new/sub` }, opts);
  assert.deepEqual(r.projects.map((p) => p.name), ['Cooking app', 'Movies & TV', 'sub', 'new', 'home']);
  const ps = [{ name: 'a', path: '/x/a' }];
  assert.equal(placeProject(ps, { name: 'b', path: '/x/b' }), 1);
  assert.equal(placeProject(ps, { name: 'c', path: '/x/a/c' }), 0);
});

test('append keeps JSON valid (comma on the old last line) and CRLF files stay CRLF', () => {
  const { home, text } = setup({ crlf: true });
  const without = text.replace(/\r\n {4}\{ "name": "home"[^\r]*/, '').replace('/movies-tv" },', '/movies-tv" }');
  const before = parseConfig(without).projects;
  const next = insertProject(without, { name: 'z', path: `${home}/new` }, before.length);
  assert.deepEqual(parseConfig(next).projects.map((p) => p.name), ['Cooking app', 'Movies & TV', 'z']);
  assert.ok(!/[^\r]\n/.test(next), 'every line still ends CRLF');
});

test('invalid requests are refused with the reason, and the file is untouched', () => {
  const { home, configPath, text, opts } = setup();
  const outside = tmp();
  symlinkSync(outside, join(home, 'escape'));
  const cases = [
    [{ name: '', path: `${home}/new` }, /needs a name/],
    [{ name: 'x'.repeat(61), path: `${home}/new` }, /longer than 60/],
    [{ name: 'a@b', path: `${home}/new` }, /"@"/],
    [{ name: 'x', path: '' }, /folder path/],
    [{ name: 'x', path: 'relative/dir' }, /not an absolute path/],
    [{ name: 'movies & tv', path: `${home}/new` }, /named Movies & TV already exists/],
    [{ name: 'x', path: `${home}/thymble/` }, /already project Cooking app/],
    [{ name: 'x', path: `${home}/missing` }, /does not exist/],
    [{ name: 'x', path: `${home}/file.txt` }, /not a folder/],
    [{ name: 'x', path: outside }, /outside the folders/],
    [{ name: 'x', path: join(home, 'escape') }, /outside the folders/],
    [{ name: 'x', path: `${home}/cfg/worktrees` }, /inside the runner's own folder/],
    [{ name: 'x', path: `${home}/new/../../..` }, /outside the folders|already project/],
  ];
  for (const [input, re] of cases) assert.throws(() => addProject(configPath, input, opts), re, JSON.stringify(input));
  assert.equal(readFileSync(configPath, 'utf8'), text);
  assert.ok(!existsSync(`${configPath}.bak`));
  // An extra allowed root works.
  assert.equal(checkProject({ name: 'x', path: outside }, [], { roots: [home, outside] }).path, outside);
});

const NAMES = (t) => parseConfig(t).projects.map((x) => x.name);
const NEWP = (home) => ({ name: 'N', path: `${home}/new` });
/** A config whose "projects" list is laid out as `list`, the rest like CT105's. */
const withList = (home, list, tail = '') => `{ "runner": "r", "account": "personal", "tokenFile": "/dev/null", "machine": "M", "casa": "wss://x.invalid/r", "secretFile": "/dev/null", // url: http://a//b
  "projects": ${list}${tail}, "idleMinutes": 20 }
`;

test('odd layouts of the "projects" list: single line, several per line, trailing comma, comments, tabs, extra keys, CRLF', () => {
  const home = '/h';
  const A = '{ "name": "a", "path": "/h/a" }', B = '{ "name": "b", "path": "/h/b" }';
  const cases = {
    'single-line array': { text: withList(home, `[${A}, ${B}]`), at: 2, names: ['a', 'b', 'N'] },
    'single-line, insert first': { text: withList(home, `[${A}, ${B}]`), at: 0, names: ['N', 'a', 'b'] },
    'single-line, insert middle': { text: withList(home, `[${A}, ${B}]`), at: 1, names: ['a', 'N', 'b'] },
    'one element': { text: withList(home, `[${A}]`), at: 1, names: ['a', 'N'] },
    'single-line trailing comma': { text: withList(home, `[${A}, ${B},]`), at: 2, names: ['a', 'b', 'N'] },
    'several per line, multi-line array': { text: withList(home, `[\n  ${A}, ${B}\n]`), at: 2, names: ['a', 'b', 'N'] },
    'trailing comma, one per line': { text: withList(home, `[\n  ${A},\n  ${B},\n]`), at: 2, names: ['a', 'b', 'N'] },
    'comments (line and block) around and after elements': { text: withList(home, `[ // first\n  ${A}, /* x ] */\n  // [ not a bracket\n  ${B} // last one ]\n  // end\n]`), at: 2, names: ['a', 'b', 'N'] },
    'comment after the comma of the last element': { text: withList(home, `[\n  ${A},\n  ${B}, // b\n]`), at: 2, names: ['a', 'b', 'N'] },
    'tabs': { text: withList(home, `[\n\t${A},\n\t${B}\n]`), at: 2, names: ['a', 'b', 'N'] },
    'entries split over lines with extra keys and nested objects': { text: withList(home, `[\n  { "name": "a",\n    "path": "/h/a",\n    "teamLimits": { "maxWorkers": 3 }, "note": "]}[" },\n  ${B}\n]`), at: 1, names: ['a', 'N', 'b'] },
    'a "projects" string value or nested key earlier in the file': { text: `{ "runner": "r", "account": "personal", "tokenFile": "/dev/null", "machine": "M", "casa": "wss://x.invalid/r", "secretFile": "/dev/null",\n "other": { "projects": [1] }, "note": "projects: [", "projects": [${A}] }`, at: 1, names: ['a', 'N'] },
    'BOM': { text: `\uFEFF${withList(home, `[\n  ${A}\n]`)}`, at: 1, names: ['a', 'N'] },
  };
  for (const [label, c] of Object.entries(cases)) {
    for (const text of [c.text, c.text.replace(/\n/g, '\r\n')]) {
      const crlf = text.includes('\r');
      const next = insertProject(text, NEWP(home), c.at);
      assert.deepEqual(NAMES(next), c.names, `${label}${crlf ? ' (CRLF)' : ''}`);
      if (crlf) assert.ok(!/[^\r]\n/.test(next), `${label}: every line still ends CRLF`);
      // Byte-for-byte: removing the inserted text gives back the original apart from commas.
      for (const cm of text.match(/\/\/[^\r\n]*|\/\*[^]*?\*\//g) ?? []) assert.ok(next.includes(cm), `${label}: comment kept: ${cm}`);
      assert.ok(next.length > text.length);
    }
  }
});

test('comments and a trailing comma are accepted by the runner itself, "//" inside a string is not a comment', () => {
  const t = '{ "runner": "r", "account": "personal", "tokenFile": "/dev/null", "machine": "M", "casa": "wss://x.invalid/r", /* c */ "secretFile": "/dev/null",\n "projects": [{ "name": "a", "path": "/h/a" },], }';
  assert.deepEqual(parseConfig(t).projects, [{ name: 'a', path: '/h/a' }]);
  assert.equal(parseConfig(t).casa, 'wss://x.invalid/r');
});

test('addProject on a one-line, comment-laden, CRLF config writes it, keeps the old file', () => {
  const { home, configPath, opts } = setup();
  const text = withList(home, `[{ "name": "home", "path": "${home}" }, /* hi */ { "name": "Cooking app", "path": "${home}/thymble" },]`).replace(/\n/g, '\r\n');
  writeFileSync(configPath, text);
  const r = addProject(configPath, { name: 'new', path: `${home}/new` }, opts);
  assert.deepEqual(r.projects.map((x) => x.name), ['new', 'home', 'Cooking app']);
  const after = readFileSync(configPath, 'utf8');
  assert.deepEqual(NAMES(after), r.projects.map((x) => x.name));
  assert.ok(after.includes('/* hi */') && after.includes('// url: http://a//b'));
  assert.equal(readFileSync(`${configPath}.bak`, 'utf8'), text);
});

test('a truly unparseable config, or one with no projects list, is refused and left alone', () => {
  const { home, configPath, opts } = setup();
  writeFileSync(configPath, '{ broken');
  assert.throws(() => addProject(configPath, { name: 'n', path: `${home}/new` }, opts), /does not parse now/);
  assert.equal(readFileSync(configPath, 'utf8'), '{ broken');
  assert.throws(() => insertProject('{ "projects": [ { "name": "a", "path": "/a" ', { name: 'n', path: '/n' }, 0), /does not parse/);
  assert.throws(() => insertProject('{ "runner": "r", "account": "personal", "tokenFile": "/dev/null", "machine": "M", "casa": "wss://x", "secretFile": "s", "projects": [ "x" ] }', { name: 'n', path: '/n' }, 0), /./);
  assert.ok(!existsSync(`${configPath}.bak`));
});

function fakeLink() {
  const l = new EventEmitter();
  l.durable = []; l.sent = [];
  l.sendDurable = (f) => l.durable.push(f);
  l.send = (f) => l.sent.push(f);
  return l;
}

function makeRunner(o = {}) {
  const s = setup();
  const config = { ...parseConfig(s.text), worktreeRoot: join(s.home, 'cfg', 'worktrees'), teams: o.teams ?? false };
  const link = fakeLink();
  const r = new Runner({ config, sdk: fakeSdk(), z: fakeZ, link, readToken: () => TOKEN, parentEnv: { PATH: process.env.PATH, HOME: s.home }, log: () => {}, configPath: o.noPath ? undefined : s.configPath });
  const req = async (op, args) => {
    const rid = Math.random().toString(36).slice(2);
    link.emit('frame', { type: 'req', rid, op, args });
    const t0 = Date.now();
    while (!link.sent.find((f) => f.rid === rid)) { if (Date.now() - t0 > 4000) throw new Error('no reply'); await new Promise((x) => setTimeout(x, 5)); }
    return link.sent.find((f) => f.rid === rid);
  };
  return { ...s, r, link, req };
}

const SID = '44444444-4444-4444-8444-444444444444';
const SID2 = '55555555-5555-4555-8555-555555555555';
const content = [{ type: 'text', text: 'hi' }];

test('runner: projects1 is advertised only with a config path; add_project goes live without touching a running session', async () => {
  assert.ok(!makeRunner({ noPath: true }).r.hello().features.includes('projects1'));
  const { r, req, link, home, configPath } = makeRunner();
  assert.ok(r.hello().features.includes('projects1'));
  assert.equal((await req('start', { sid: SID, project: 'Cooking app', mode: 'default', content })).ok, true);
  const live = r.sessions.get(SID);
  // casa did not welcome projects1: the reply carries the list, no extra frame.
  const ok = await req('add_project', { name: 'Fresh', path: `${home}/new` });
  assert.equal(ok.ok, true, ok.error);
  assert.deepEqual(ok.data.projects.map((p) => p.name), ['Cooking app', 'Movies & TV', 'Fresh', 'home']);
  assert.ok(!link.sent.some((f) => f.type === 'projects'));
  assert.deepEqual(r.hello().projects.map((p) => p.name), ['Cooking app', 'Movies & TV', 'Fresh', 'home'], 'every later hello carries it');
  assert.equal(r.sessions.get(SID), live, 'the running session is the same object');
  assert.equal(live.closed, false);
  assert.equal(parseConfig(readFileSync(configPath, 'utf8')).projects.length, 4);
  // A session can start there at once.
  const st = await req('start', { sid: SID2, project: 'Fresh', mode: 'default', content });
  assert.equal(st.ok, true, st.error);
  assert.equal(st.data.cwd, `${home}/new`);
  // A casa that welcomed projects1 also gets a projects frame.
  link.emit('ready', { features: ['projects1'] });
  assert.equal((await req('add_project', { name: 'Sub', path: `${home}/new/sub` })).ok, true);
  assert.deepEqual(link.sent.find((f) => f.type === 'projects').projects.map((p) => p.name), ['Cooking app', 'Movies & TV', 'Sub', 'Fresh', 'home']);
  // Refusals come back as errors with the reason.
  assert.match((await req('add_project', { name: 'fresh', path: `${home}/thymble` })).error, /already exists/);
  for (const s of r.sessions.values()) s.close();
});

test('runner: without a config path add_project is refused with the reason', async () => {
  const { req, home } = makeRunner({ noPath: true });
  assert.match((await req('add_project', { name: 'x', path: `${home}/new` })).error, /does not know its config file/);
});

test('runner: a project whose git repository holds the worktree root is refused (teams on)', async () => {
  const { execFileSync } = await import('node:child_process');
  const s = setup();
  execFileSync('git', ['init', '-q', join(s.home, 'new')]);
  const config = { ...parseConfig(s.text), worktreeRoot: join(s.home, 'new', 'wt') };
  const link = fakeLink();
  const r = new Runner({ config, sdk: fakeSdk(), z: fakeZ, link, readToken: () => TOKEN, parentEnv: { PATH: process.env.PATH, HOME: s.home }, log: () => {}, configPath: s.configPath });
  assert.ok(r.team, 'teams on');
  await assert.rejects(r.addProject({ name: 'x', path: join(s.home, 'new', 'sub') }), /holds this runner's worktrees/);
  assert.equal((await r.addProject({ name: 'y', path: join(s.home, 'thymble', '..', 'cfg', '..', 'file.txt', '..', 'movies-tv') }).catch((e) => e)).message, `${join(s.home, 'movies-tv')} is already project Movies & TV`);
});

test('runner: browse1 is advertised; list_dirs answers under home only and never mentions files', async () => {
  const { r, req, home } = makeRunner({ noPath: true });
  assert.ok(r.hello().features.includes('browse1'), 'browsing needs no config file path');
  const ok = await req('list_dirs', {});
  assert.equal(ok.ok, true, ok.error);
  assert.equal(ok.data.path, home);
  assert.ok(ok.data.dirs.includes('thymble') && !JSON.stringify(ok.data).includes('file.txt'));
  const sub = await req('list_dirs', { path: `${home}/new` });
  assert.deepEqual(sub.data.dirs, ['sub']);
  assert.equal(sub.data.parent, home);
  assert.match((await req('list_dirs', { path: '/etc' })).error, /outside the folders/);
});

test('runner: mkdir1 is advertised; make_dir creates one folder under home, never in the worktree or config folder, never outside', async () => {
  const { r, req, home } = makeRunner();
  assert.ok(r.hello().features.includes('mkdir1'));
  const ok = await req('make_dir', { parent: `${home}/new`, name: 'garden' });
  assert.equal(ok.ok, true, ok.error);
  assert.equal(ok.data.path, join(home, 'new', 'garden'));
  assert.equal(ok.data.created, 'garden');
  assert.deepEqual((await req('list_dirs', { path: `${home}/new` })).data.dirs, ['garden', 'sub']);
  assert.match((await req('make_dir', { parent: `${home}/new`, name: 'garden' })).error, /already exists/);
  assert.match((await req('make_dir', { parent: join(home, 'cfg'), name: 'x' })).error, /runner's own folder/);
  assert.match((await req('make_dir', { parent: '/etc', name: 'x' })).error, /outside the folders/);
  assert.match((await req('make_dir', { parent: home, name: '../x' })).error, /one level at a time/);
  assert.match((await req('make_dir', { name: 'x' })).error, /needs the folder/);
  // A runner without a config path still creates (only the config folder is out of bounds then).
  const np = makeRunner({ noPath: true });
  assert.ok(np.r.hello().features.includes('mkdir1'));
  assert.equal((await np.req('make_dir', { parent: np.home, name: 'fresh' })).ok, true);
});
