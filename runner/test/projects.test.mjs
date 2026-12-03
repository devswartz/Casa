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

test('a "projects" list the editor does not recognise is refused, never rewritten', () => {
  const { home, configPath, text, opts } = setup();
  const inline = text.replace(/"projects": \[[\s\S]*?\n {2}\],/, `"projects": [{ "name": "home", "path": "${home}" }],`);
  writeFileSync(configPath, inline);
  assert.throws(() => addProject(configPath, { name: 'n', path: `${home}/new` }, opts), /one project per line; add it by hand/);
  const split = text.replace(`{ "name": "home", "path": "${home}" }`, `{ "name": "home",\n      "path": "${home}" }`);
  writeFileSync(configPath, split);
  assert.throws(() => addProject(configPath, { name: 'n', path: `${home}/new` }, opts), /add it by hand/);
  writeFileSync(configPath, '{ broken');
  assert.throws(() => addProject(configPath, { name: 'n', path: `${home}/new` }, opts), /does not parse now/);
  assert.equal(readFileSync(configPath, 'utf8'), '{ broken');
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
