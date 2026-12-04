/*
 * The runner host's request surface, its config, and the read-only view of
 * sessions it did not start.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Runner, safeName } from '../src/runner.mjs';
import { parseConfig, stripComments, withinProjects } from '../src/config.mjs';
import { LIVE_MS, classify, liveRegistry } from '../src/external.mjs';
import { TOKEN, askScript, fakeSdk, fakeZ } from './fake-sdk.mjs';

const root = mkdtempSync(join(tmpdir(), 'casa-runner-'));
const proj = join(root, 'proj');
mkdirSync(proj);
const config = parseConfig(JSON.stringify({
  runner: 'ct105', account: 'personal', machine: 'TEST', casa: 'wss://example.invalid/api/v1/claude/runner',
  secretFile: '/dev/null', tokenFile: '/dev/null', configDir: join(root, 'cfg'),
  projects: [{ name: 'proj', path: proj }],
}));

function fakeLink() {
  const l = new EventEmitter();
  l.durable = []; l.sent = [];
  l.sendDurable = (f) => l.durable.push(f);
  l.send = (f) => l.sent.push(f);
  return l;
}

function makeRunner(sdk = fakeSdk()) {
  const link = fakeLink();
  const r = new Runner({ config, sdk, z: fakeZ, link, readToken: () => TOKEN, parentEnv: { PATH: '/bin', HOME: root }, log: () => {} });
  const req = async (op, args) => {
    const rid = Math.random().toString(36).slice(2);
    link.emit('frame', { type: 'req', rid, op, args });
    const t0 = Date.now();
    while (!link.sent.find((f) => f.rid === rid)) { if (Date.now() - t0 > 2000) throw new Error('no reply'); await new Promise((x) => setTimeout(x, 5)); }
    return link.sent.find((f) => f.rid === rid);
  };
  return { r, link, sdk, req };
}

const until = async (p, ms = 2000) => { const t = Date.now(); while (!p()) { if (Date.now() - t > ms) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 5)); } };
const SID = '33333333-3333-4333-8333-333333333333';
const content = [{ type: 'text', text: 'say hi' }];

test('config: JSONC comments, required fields, absolute project paths', () => {
  assert.equal(stripComments('// hi\n{"a":1}'), '{"a":1}');
  assert.throws(() => parseConfig('{}'), /"runner" is required/);
  const base = { runner: 'r', account: 'a', machine: 'm', casa: 'wss://x', secretFile: 's', tokenFile: 't' };
  assert.throws(() => parseConfig(JSON.stringify({ ...base, projects: [] })), /at least one project/);
  assert.throws(() => parseConfig(JSON.stringify({ ...base, projects: [{ name: 'p', path: 'rel' }] })), /absolute/);
  assert.throws(() => parseConfig(JSON.stringify({ ...base, casa: 'https://x', projects: [{ name: 'p', path: '/p' }] })), /ws/);
  assert.equal(parseConfig(JSON.stringify({ ...base, projects: [{ name: 'p', path: '/p' }] })).idleMinutes, 20);
});

test('config: an optional per-machine defaultMode, validated, sent in the hello', () => {
  const base = { runner: 'r', account: 'a', machine: 'm', casa: 'wss://x', secretFile: 's', tokenFile: 't', projects: [{ name: 'p', path: '/p' }] };
  assert.equal(parseConfig(JSON.stringify(base)).defaultMode, null, 'unset = casa decides');
  assert.equal(parseConfig(JSON.stringify({ ...base, defaultMode: 'default' })).defaultMode, 'default');
  assert.throws(() => parseConfig(JSON.stringify({ ...base, defaultMode: 'yolo' })), /defaultMode/);
  const { r } = makeRunner();
  assert.equal(r.hello().defaultMode, null);
  r.c = { ...r.c, defaultMode: 'plan' };
  assert.equal(r.hello().defaultMode, 'plan');
  assert.equal(r.fallbackMode(), 'plan');
  r.c = { ...r.c, defaultMode: null };
  assert.equal(r.fallbackMode(), 'bypassPermissions', 'with no valid mode from casa, never fall back to prompting');
});

test('the committed example config parses', () => {
  const ex = readFileSync(new URL('../runner.config.example.jsonc', import.meta.url), 'utf8');
  const c = parseConfig(ex);
  assert.ok(c.projects.length >= 1);
  assert.match(c.casa, /^wss:\/\//);
});

test('withinProjects: inside yes, sibling and traversal no', () => {
  const ps = [{ name: 'p', path: '/home/agent/thymble' }];
  assert.ok(withinProjects('/home/agent/thymble', ps));
  assert.ok(withinProjects('/home/agent/thymble/ios', ps));
  assert.ok(!withinProjects('/home/agent/thymble2', ps));
  assert.ok(!withinProjects('/home/agent/thymble/../casa', ps));
  assert.ok(!withinProjects('/etc', ps));
});

test('safeName cannot climb out or hide', () => {
  assert.equal(safeName('../../etc/passwd'), 'passwd');
  assert.equal(safeName('..hidden'), 'hidden');
  assert.equal(safeName('a b(1).pdf'), 'a b(1).pdf');
  assert.equal(safeName(''), 'upload');
  assert.equal(safeName('x/y\\z;rm -rf.txt').includes('/'), false);
});

test('start: an unknown project or mode is refused; a good one runs and emits durable events', async () => {
  const { req, link, r } = makeRunner();
  assert.match((await req('start', { sid: SID, project: 'nope', mode: 'default', content })).error, /unknown project/);
  assert.match((await req('start', { sid: SID, project: 'proj', mode: 'yolo', content })).error, /unknown mode/);
  const ok = await req('start', { sid: SID, project: 'proj', mode: 'default', content, title: 'say hi' });
  assert.equal(ok.ok, true);
  assert.equal(ok.data.cwd, proj);
  await until(() => link.durable.some((f) => f.e?.k === 'turn'));
  assert.ok(link.durable.every((f) => f.type === 'ev' && f.sid === SID && f.id));
  assert.ok(link.sent.some((f) => f.type === 'delta'));
  assert.equal(r.hello().live.length, 1);
  r.sessions.get(SID).close();
});

test('a preflight fault refuses every start, visibly', async () => {
  const { r, req } = makeRunner(fakeSdk({ accountOverride: { tokenSource: undefined, apiKeySource: 'ANTHROPIC_API_KEY' } }));
  const f = await r.probe();
  assert.equal(f.code, 'api_key_in_use');
  assert.equal(r.hello().fault.code, 'api_key_in_use');
  assert.match((await req('start', { sid: SID, project: 'proj', mode: 'default', content })).error, /preflight fault/);
});

test('the preflight names a real account: a strict readToken (as main.mjs has, no default) gives no fault', async () => {
  // homepc on 204ae3e: probe() called makeEnv() bare -> "unknown account undefined".
  const multi = parseConfig(JSON.stringify({
    runner: 'homepc', machine: 'TEST', casa: 'wss://example.invalid/api/v1/claude/runner', secretFile: '/dev/null', configDir: join(root, 'cfg'),
    accounts: [{ name: 'personal', tokenFile: '/nope/personal' }, { name: 'work', tokenFile: '/nope/work' }],
    projects: [{ name: 'proj', path: proj }],
  }));
  const legacy = parseConfig(JSON.stringify({
    runner: 'homepc', account: 'personal', machine: 'TEST', casa: 'wss://example.invalid/api/v1/claude/runner',
    secretFile: '/dev/null', tokenFile: '/nope/personal', configDir: join(root, 'cfg'), projects: [{ name: 'proj', path: proj }],
  }));
  const strict = (have) => (name) => {
    if (!have.includes(name)) throw Object.assign(new Error(have.length && name !== undefined ? `ENOENT ${name}` : `unknown account ${name}`), { code: name === undefined ? undefined : 'ENOENT' });
    return TOKEN;
  };
  for (const [c, have] of [[multi, ['personal', 'work']], [multi, ['work']], [legacy, ['personal']]]) {
    const r = new Runner({ config: c, sdk: fakeSdk(), z: fakeZ, link: fakeLink(), readToken: strict(have), parentEnv: { PATH: '/bin', HOME: root }, log: () => {} });
    assert.equal(await r.probe(), null, `accounts ${c.accounts.map((a) => a.name)} with tokens for ${have}`);
    assert.equal(r.hello().fault, null);
    assert.ok(r.models.length > 0);
  }
  const none = new Runner({ config: multi, sdk: fakeSdk(), z: fakeZ, link: fakeLink(), readToken: strict([]), parentEnv: { PATH: '/bin', HOME: root }, log: () => {} });
  const f = await none.probe();
  assert.equal(f.code, 'preflight_failed');
  assert.match(f.detail, /no usable Claude token/);
});

test('a clean probe collects models and commands', async () => {
  const { r } = makeRunner();
  assert.equal(await r.probe(), null);
  assert.deepEqual(r.models.map((m) => m.value), ['default', 'haiku']);
  assert.equal(r.commands[0].name, 'review');
});

test('answer and interrupt route to the live session; hello re-announces pending asks', async () => {
  const { req, link, r } = makeRunner(fakeSdk({ script: askScript() }));
  await req('start', { sid: SID, project: 'proj', mode: 'default', content });
  await until(() => link.durable.some((f) => f.e?.k === 'ask'));
  const ask = link.durable.find((f) => f.e?.k === 'ask').e;
  assert.equal(r.hello().live[0].asks[0].rid, ask.rid, 'a reconnecting casa learns what is still waiting');
  assert.match((await req('answer', { sid: SID, rid: 'nope', answer: { behavior: 'allow' } })).error, /no longer waiting/);
  assert.equal((await req('answer', { sid: SID, rid: ask.rid, answer: { behavior: 'allow' } })).ok, true);
  await until(() => link.durable.some((f) => f.e?.k === 'turn'));
  assert.equal((await req('interrupt', { sid: SID })).data.live, true);
  r.sessions.get(SID).close();
});

test('send to a session that is not live resumes it, inside a project only', async () => {
  const { req, sdk } = makeRunner();
  assert.match((await req('send', { sid: SID, cwd: '/etc', content })).error, /not one of this runner's projects/);
  const ok = await req('send', { sid: SID, cwd: proj, mode: 'default', content });
  assert.equal(ok.data.resumed, true);
  await until(() => sdk.calls.queries.length === 1);
  assert.equal(sdk.calls.queries[0].options.resume, SID);
});

test('upload writes under the upload dir with a stamped, safe name', async () => {
  const { req } = makeRunner();
  const res = await req('upload', { cwd: proj, name: '../evil.txt', data: Buffer.from('hello').toString('base64') });
  assert.equal(res.ok, true);
  assert.match(res.data.path, /^\.casa-uploads\/\d{8}T\d{6}-evil\.txt$/);
  assert.equal(readFileSync(join(proj, res.data.path), 'utf8'), 'hello');
  assert.match((await req('upload', { cwd: '/tmp', name: 'x', data: '' })).error, /not one of/);
});

test('external sessions: live by registry pid OR recent mtime; owned ones hidden', async () => {
  const now = 1_000_000_000;
  const infos = [
    { sessionId: 'a', summary: 'quiet but running', lastModified: now - 3600_000 },
    { sessionId: 'b', summary: 'just written', lastModified: now - 30_000 },
    { sessionId: 'c', summary: 'old and dead', lastModified: now - 3600_000 },
    { sessionId: 'd', summary: 'ours', lastModified: now },
  ];
  const reg = new Map([['a', { pid: 4242, tmux: 'agent-1:@1.%1' }]]);
  const out = classify(infos, reg, new Set(['d']), now);
  assert.deepEqual(out.map((s) => [s.id, s.live]), [['b', true], ['a', true], ['c', false]]);
  assert.match(out.find((s) => s.id === 'a').why, /pid 4242 in tmux agent-1/);
  assert.equal(LIVE_MS, 120_000);
});

test('the live registry reads Claude Code\'s pid files and checks the pid', async () => {
  const cfg = join(root, 'cfg');
  mkdirSync(join(cfg, 'sessions'), { recursive: true });
  writeFileSync(join(cfg, 'sessions', '1.json'), JSON.stringify({ pid: 1, sessionId: 'alive' }));
  writeFileSync(join(cfg, 'sessions', '2.json'), JSON.stringify({ pid: 2, sessionId: 'dead' }));
  writeFileSync(join(cfg, 'sessions', '3.json'), '{half');
  const reg = await liveRegistry(cfg, (pid) => pid === 1);
  assert.deepEqual([...reg.keys()], ['alive']);
  assert.equal((await liveRegistry(join(root, 'none'))).size, 0);
});

test('take-over is refused for a session the registry says is running', async () => {
  const { req } = makeRunner();
  writeFileSync(join(root, 'cfg', 'sessions', 'me.json'), JSON.stringify({ pid: process.pid, sessionId: 'running-elsewhere' }));
  assert.match((await req('takeover_check', { id: 'running-elsewhere' })).error, /may still be live/);
  // Unknown mtime fails closed too.
  assert.match((await req('takeover_check', { id: 'never-heard-of-it' })).error, /may still be live/);
  const sdk = fakeSdk();
  sdk.getSessionInfo = async () => ({ lastModified: Date.now() - 3600_000 });
  const { req: req2 } = makeRunner(sdk);
  assert.equal((await req2('takeover_check', { id: 'quiet-and-dead' })).ok, true);
});

test('reading an external session reports live from the transcript\'s mtime, which casa does not know', async () => {
  const fresh = fakeSdk();
  fresh.getSessionMessages = async () => [{ type: 'user', message: { content: 'hello' } }];
  const asked = [];
  fresh.getSessionInfo = async (id, o) => { asked.push(o?.dir); return { lastModified: Date.now() - 20_000 }; };
  const a = (await makeRunner(fresh).req('external_read', { id: 'written-just-now', cwd: '/home/x' })).data;
  assert.equal(a.live, true, 'written 20 s ago: watch only');
  assert.match(a.why, /last 2 minutes/);
  assert.deepEqual(asked, ['/home/x'], 'looked up in the session\'s own directory');
  assert.deepEqual(a.events.map((e) => e.k), ['user']);

  const quiet = fakeSdk();
  quiet.getSessionInfo = async () => ({ lastModified: Date.now() - 3600_000 });
  assert.equal((await makeRunner(quiet).req('external_read', { id: 'quiet' })).data.live, false, 'an hour quiet, no pid: resumable');
  // Unknown mtime fails closed, exactly like a take-over.
  assert.equal((await makeRunner(fakeSdk()).req('external_read', { id: 'unknown' })).data.live, true);
});

// ------------------------------------------- the account a session runs on ---
test('the account event names the account a session ACTUALLY runs on, at start and at every resume (default changed in between)', async () => {
  const mk = (def) => {
    const c = parseConfig(JSON.stringify({
      runner: 'ct105', account: def, machine: 'TEST', casa: 'wss://example.invalid/api/v1/claude/runner',
      secretFile: '/dev/null', configDir: join(root, 'cfg'), projects: [{ name: 'proj', path: proj }],
      accounts: [{ name: 'personal', tokenFile: '/p' }, { name: 'work', tokenFile: '/w' }],
    }));
    const link = fakeLink();
    const sdk = fakeSdk();
    const r = new Runner({ config: c, sdk, z: fakeZ, link, readToken: () => TOKEN, parentEnv: { PATH: '/bin', HOME: root }, log: () => {} });
    const req = async (op, args) => {
      const rid = Math.random().toString(36).slice(2);
      link.emit('frame', { type: 'req', rid, op, args });
      await until(() => link.sent.find((f) => f.rid === rid));
      return link.sent.find((f) => f.rid === rid);
    };
    return { r, link, req };
  };
  const accountEvs = (link) => link.durable.filter((f) => f.type === 'ev' && f.sid === SID && f.e.k === 'account').map((f) => f.e);
  // Started while this machine's default was personal.
  const a = mk('personal');
  assert.equal((await a.req('start', { sid: SID, project: 'proj', mode: 'default', content })).ok, true);
  await until(() => a.r.live(SID)?.status === 'idle');
  assert.equal(accountEvs(a.link)[0].name, 'personal');
  a.r.live(SID).close();
  // The default changed to work (runner restarted with a new config); the resume runs on work, and says so.
  const b = mk('work');
  const res = await b.req('send', { sid: SID, cwd: proj, mode: 'default', content });
  assert.equal(res.data.resumed, true);
  await until(() => accountEvs(b.link).length === 1);
  assert.equal(accountEvs(b.link)[0].name, 'work', 'the resume reports work, not the personal the row was created with');
  await until(() => b.r.live(SID)?.status === 'idle');
  b.r.live(SID).close();
});
