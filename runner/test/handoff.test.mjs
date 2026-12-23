/*
 * The runner's half of the Hand off procedure (feature handoff1): a manager's
 * team moving to a new session, rotate_self asking casa for the procedure,
 * git state for cross-machine moves, the transcript digest, the document
 * on disk and the tool-less writer session. Scripted SDK (spends nothing),
 * REAL git in throwaway repositories. Synthetic data only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Runner, WRITER_APPEND } from '../src/runner.mjs';
import { parseConfig } from '../src/config.mjs';
import { digest, docFileName, gitState, saveDoc } from '../src/handoff.mjs';
import { GIT_ENV, makeRepo } from './git-repo.mjs';
import { TOKEN, fakeSdk, fakeZ } from './fake-sdk.mjs';

const until = async (p, ms = 4000, what = 'condition') => { const t = Date.now(); while (!p()) { if (Date.now() - t > ms) throw new Error(`timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 5)); } };
const MGR = 'aaaaaaaa-1111-4111-8111-111111111111';
const NEW = 'bbbbbbbb-2222-4222-8222-222222222222';
const textOf = (msg) => (typeof msg.message.content === 'string' ? msg.message.content : msg.message.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n'));
const toolIn = (options, name) => options.mcpServers.casa.tools.find((t) => t.name === name)?.handler;
const isWorker = (o) => /You are a WORKER/.test(o.systemPrompt?.append ?? '');

async function* script(msg, options) {
  const text = textOf(msg);
  if (isWorker(options)) {
    if (text === 'hang') { await new Promise((r) => setTimeout(r, 2500)); return; }
    const w = /^write (\S+) (.+)$/s.exec(text);
    if (w) {
      writeFileSync(join(options.cwd, w[1]), `${w[2]}\n`);
      execFileSync('git', ['add', w[1]], { cwd: options.cwd, env: GIT_ENV });
      execFileSync('git', ['commit', '-q', '-m', `edit ${w[1]}`], { cwd: options.cwd, env: GIT_ENV });
      await toolIn(options, 'report')({ status: 'done', summary: `wrote ${w[1]}` });
    }
    yield { type: 'result', subtype: 'success', num_turns: 1 };
    return;
  }
  yield { type: 'assistant', parent_tool_use_id: null, message: { id: `m-${Math.random()}`, content: [{ type: 'text', text: `ok: ${text.slice(0, 60)}` }] } };
  yield { type: 'result', subtype: 'success', num_turns: 1 };
}

function fakeLink() {
  const l = new EventEmitter();
  l.durable = []; l.sent = [];
  l.sendDurable = (f) => l.durable.push(f);
  l.send = (f) => l.sent.push(f);
  return l;
}

function setup({ features = ['scan1', 'team1', 'handoff1'], sdkOpts = {} } = {}) {
  const { base, repo } = makeRepo();
  const config = parseConfig(JSON.stringify({
    runner: 'testrun', account: 'personal', machine: 'TEST', casa: 'wss://example.invalid/', secretFile: '/dev/null', tokenFile: '/dev/null',
    configDir: join(base, 'cfg'), projects: [{ name: 'proj', path: repo }], worktreeRoot: join(base, 'worktrees'), handoffDir: join(base, 'handoffs'),
  }));
  const sdk = fakeSdk({ script, ...sdkOpts });
  const link = fakeLink();
  const r = new Runner({ config, sdk, z: fakeZ, link, readToken: () => TOKEN, log: () => {}, wakeDebounceMs: 5, parentEnv: { PATH: process.env.PATH, HOME: tmpdir() } });
  link.emit('ready', { type: 'welcome', features });
  const req = async (op, args) => {
    const rid = Math.random().toString(36).slice(2);
    link.emit('frame', { type: 'req', rid, op, args });
    await until(() => link.sent.find((f) => f.rid === rid), 4000, `reply to ${op}`);
    return link.sent.find((f) => f.rid === rid);
  };
  const optsOf = (sid) => [...sdk.calls.queries].reverse().find((q) => (q.options.sessionId ?? q.options.resume) === sid)?.options;
  const call = async (sid, name, args = {}) => {
    const res = await toolIn(optsOf(sid), name)(args);
    const t = res.content[0].text;
    let data; try { data = JSON.parse(t); } catch { data = t; }
    return { error: res.isError ? t : null, data };
  };
  const startManager = async () => {
    const res = await req('start', { sid: MGR, project: 'proj', mode: 'default', content: [{ type: 'text', text: 'lead the team' }], title: 'lead', team: { role: 'manager', ask_deploy: false } });
    assert.equal(res.ok, true, res.error);
    await until(() => r.live(MGR)?.status === 'idle', 4000, 'manager idle');
  };
  return { base, repo, r, sdk, link, req, call, optsOf, startManager, team: () => r.team };
}

test('hello advertises handoff1 and accounts1 (and team1 while teams are on)', () => {
  const h = setup();
  assert.deepEqual(h.r.hello().features, ['team1', 'handoff1', 'accounts1', 'retire1', 'wake1', 'probe1', 'browse1', 'resume1', 'mkdir1', 'comfy1', 'harness1', 'drain1', 'disk1', 'lost1', 'rworker1', 'rwonce1']);
});

test('a manager handoff re-parents its workers: declared paths, questions and reports carry over, nothing is orphaned', async () => {
  const h = setup();
  await h.startManager();
  const busy = await h.call(MGR, 'start_worker', { task: 'hang', scope: { paths: ['r'] } });
  const done = await h.call(MGR, 'start_worker', { task: 'write a.txt hello', scope: { paths: ['a.txt'] } });
  await until(() => h.team().get(done.data.sid).state === 'done', 4000, 'worker done');
  assert.equal(h.team().get(busy.data.sid).state, 'working');

  // The old manager is quiet (casa quiesced it); casa already holds NEW's row.
  const res = await h.req('handoff_team', { sid: MGR, new_sid: NEW, content: [{ type: 'text', text: '[Hand off] continue: merge a.txt, watch r' }], team: { role: 'manager', ask_deploy: true } });
  assert.equal(res.ok, true, res.error);
  assert.deepEqual(res.data.workers.sort(), [busy.data.sid, done.data.sid].sort());
  const t = h.team();
  for (const w of [busy.data.sid, done.data.sid]) assert.deepEqual([t.get(w).parent, t.get(w).root], [NEW, NEW]);
  assert.equal(t.get(MGR).state, 'rotated');
  assert.equal(t.get(MGR).next, NEW);
  assert.equal(t.get(NEW).askDeploy, true, 'settings ride along');
  assert.equal(t.get(NEW).prev, MGR);
  assert.equal(h.r.live(MGR), null, 'the old manager is closed');
  await until(() => h.r.live(NEW), 4000, 'new manager');
  await until(() => h.sdk.calls.prompts.some((p) => /\[Hand off\] continue/.test(textOf(p))), 4000, 'first prompt');
  assert.equal(h.optsOf(NEW).sessionId, NEW);
  assert.match(h.optsOf(NEW).systemPrompt.append, /MANAGER for project "proj"/);

  // The new manager sees and drives the same team; the busy worker's paths still hint.
  const list = await h.call(NEW, 'list_workers', { detail: true });
  assert.deepEqual(list.data.workers.map((x) => x.id).sort(), [busy.data.id, done.data.id].sort());
  const clash = await h.call(NEW, 'start_worker', { task: 'x', scope: { paths: ['r/inner'] } });
  assert.match(clash.data.warnings[0], new RegExp(`r/inner overlaps r of ${busy.data.id}`));
  const merged = await h.call(NEW, 'merge_worker', { id: done.data.id });
  assert.equal(merged.data.merged, true, JSON.stringify(merged));
  assert.ok(existsSync(join(h.repo, 'a.txt')));
  // The old manager can no longer act on them.
  assert.match((await h.call(MGR, 'merge_worker', { id: busy.data.id })).error, /no worker/);
  // And it cannot be handed off twice.
  const again = await h.req('handoff_team', { sid: MGR, new_sid: 'cccccccc-3333-4333-8333-333333333333', content: 'x' });
  assert.match(again.error, /already rotated/);
  for (const s of h.r.sessions.values()) s.close();
});

test('a manager mid-turn is refused: its team moves only once it is quiet', async () => {
  const slow = async function* (msg, options) {
    if (/hold/.test(textOf(msg))) await new Promise((r) => setTimeout(r, 400));
    yield* script(msg, options);
  };
  const h = setup({ sdkOpts: { script: slow } });
  await h.startManager();
  h.r.live(MGR).push([{ type: 'text', text: 'hold on' }]);
  const res = await h.req('handoff_team', { sid: MGR, new_sid: NEW, content: 'x' });
  assert.match(res.error, /must be quiet/);
  assert.notEqual(h.team().get(MGR).state, 'rotated');
  for (const s of h.r.sessions.values()) s.close();
});

test('rotate_self asks casa for the Hand off procedure (handoff1); an older casa still gets the rotation', async () => {
  const h = setup();
  await h.startManager();
  const r = await h.call(MGR, 'rotate_self', {});
  assert.match(r.data, /Hand off requested/);
  const f = h.link.durable.find((x) => x.type === 'handoff_req');
  assert.equal(f.sid, MGR);
  assert.ok(!h.link.durable.some((x) => x.type === 'spawn'), 'no rotation of its own');
  h.r.live(MGR)?.close();

  const old = setup({ features: ['scan1', 'team1'] });
  await old.startManager();
  const r2 = await old.call(MGR, 'rotate_self', { handoff: 'Goal: x. Nothing running. Next: nothing at all, really.' });
  assert.match(r2.data, /Rotating/);
  assert.ok(old.link.durable.some((x) => x.type === 'spawn' && x.rotate_of === MGR));
  assert.ok(!old.link.durable.some((x) => x.type === 'handoff_req'));
  for (const s of old.r.sessions.values()) s.close();
});

test('git_state: branch, upstream, unpushed commits and dirty files (what a cross-machine move would leave behind)', async () => {
  const h = setup();
  const res = await h.req('git_state', { cwd: h.repo });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.data.branch, 'main');
  assert.equal(res.data.upstream, null, 'no remote: local only');
  writeFileSync(join(h.repo, 'new.txt'), 'x');
  assert.deepEqual((await gitState(h.repo, { env: GIT_ENV })).dirty, ['new.txt']);

  // With a remote: one commit not pushed.
  const bare = join(h.base, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', bare], { env: GIT_ENV });
  execFileSync('git', ['remote', 'add', 'origin', bare], { cwd: h.repo, env: GIT_ENV });
  execFileSync('git', ['push', '-q', '-u', 'origin', 'main'], { cwd: h.repo, env: GIT_ENV });
  execFileSync('git', ['add', 'new.txt'], { cwd: h.repo, env: GIT_ENV });
  execFileSync('git', ['commit', '-q', '-m', 'local only'], { cwd: h.repo, env: GIT_ENV });
  const s = await gitState(h.repo, { env: GIT_ENV });
  assert.deepEqual([s.upstream, s.ahead, s.dirty.length, s.remote], ['origin/main', 1, 0, bare]);
  assert.equal((await gitState(tmpdir(), { env: GIT_ENV })).repo, null, 'not a repository');
  assert.match((await h.req('git_state', { cwd: '/etc' })).error, /not one of this runner's projects/);
});

test('digest: prompts, replies and tool one-liners; a long transcript keeps its start and its end, and says what it left out', () => {
  const msgs = [
    { type: 'user', message: { content: 'GOAL: build the widget' } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'On it.' }, { type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', content: 'ok 3 tests', is_error: false }] } },
    { type: 'assistant', parent_tool_use_id: 'sub', message: { content: [{ type: 'text', text: 'INSIDE A SUBAGENT' }] } },
  ];
  const d = digest(msgs);
  assert.equal(d.text, 'USER: GOAL: build the widget\nASSISTANT: On it.\nTOOL Bash: npm test\nRESULT: ok 3 tests');
  assert.equal(d.omitted, 0);
  const many = [msgs[0], ...Array.from({ length: 400 }, (_, i) => ({ type: 'assistant', message: { content: [{ type: 'text', text: `step ${i} ${'x'.repeat(80)}` }] } })), { type: 'user', message: { content: 'LATEST: ship it' } }];
  const b = digest(many, 10_000);
  assert.ok(b.text.length <= 10_200);
  assert.match(b.text, /^USER: GOAL: build the widget/);
  assert.match(b.text, /USER: LATEST: ship it$/);
  assert.match(b.text, /\[… \d+ transcript lines omitted/);
  assert.ok(b.omitted > 0);
});

test('handoff_save writes under handoffDir and never overwrites', async () => {
  const h = setup();
  const a = await h.req('handoff_save', { name: 'Widget work-2026-12-01-abcd1234', text: '# one' });
  const b = await h.req('handoff_save', { name: 'Widget work-2026-12-01-abcd1234', text: '# two' });
  assert.equal(a.data.path, join(h.base, 'handoffs', 'Widget-work-2026-12-01-abcd1234.md'));
  assert.equal(b.data.path, join(h.base, 'handoffs', 'Widget-work-2026-12-01-abcd1234-2.md'));
  assert.equal(readFileSync(a.data.path, 'utf8'), '# one');
  assert.equal(docFileName('../../etc/passwd'), 'etc-passwd.md', 'no path escapes');
  assert.match((await h.req('handoff_save', { name: 'x', text: '  ' })).error, /1 to 200000/);
  const dir = mkdtempSync(join(tmpdir(), 'hsave-'));
  const p = await saveDoc(join(dir, 'nested', 'deeper'), 'n', 'x');
  assert.ok(statSync(p).isFile());
});

test('a bare (writer) session has no tools at all, at start and at resume, and still passes both billing gates', async () => {
  const h = setup();
  const W = 'dddddddd-4444-4444-8444-444444444444';
  const res = await h.req('start', { sid: W, project: 'proj', mode: 'default', content: [{ type: 'text', text: 'write it' }], model: 'haiku', bare: true });
  assert.equal(res.ok, true, res.error);
  await until(() => h.r.live(W)?.status === 'idle', 4000, 'writer idle');
  const o = h.optsOf(W);
  assert.deepEqual(o.tools, [], 'no built-in tools');
  assert.deepEqual(o.allowedTools, []);
  assert.deepEqual(o.mcpServers.casa.tools, [], 'no show_user');
  assert.equal(o.systemPrompt.append, WRITER_APPEND);
  assert.equal(o.model, 'haiku');
  assert.equal(o.env.CLAUDE_CODE_OAUTH_TOKEN, TOKEN, 'the same env builder');
  h.r.live(W).close();
  await until(() => !h.r.live(W));
  await h.req('send', { sid: W, cwd: h.repo, content: 'check it', bare: true });
  await until(() => h.optsOf(W)?.resume === W, 4000, 'resume');
  assert.deepEqual(h.optsOf(W).tools, []);
  h.r.live(W)?.close();
  assert.match((await h.req('start', { sid: NEW, project: 'proj', mode: 'default', content: 'x', bare: true, team: { role: 'manager' } })).error, /bare session cannot be a manager/);
});

test('transcript_digest refuses a live transcript and reads a quiet one', async () => {
  const h = setup();
  const T = 'eeeeeeee-5555-4555-8555-555555555555';
  h.sdk.getSessionMessages = async () => [{ type: 'user', message: { content: 'GOAL: synthetic' } }];
  h.sdk.getSessionInfo = async () => ({ lastModified: Date.now() });
  assert.match((await h.req('transcript_digest', { id: T, cwd: h.repo })).error, /may still be live/);
  h.sdk.getSessionInfo = async () => ({ lastModified: Date.now() - 3_600_000 });
  const ok = await h.req('transcript_digest', { id: T, cwd: h.repo });
  assert.equal(ok.ok, true, ok.error);
  assert.equal(ok.data.text, 'USER: GOAL: synthetic');
  // The transcript is only read.
  assert.deepEqual(readdirSync(h.base).filter((n) => n.endsWith('.jsonl')), []);
  h.sdk.getSessionMessages = async () => [];
  assert.match((await h.req('transcript_digest', { id: T, cwd: h.repo })).error, /no messages/);
  mkdirSync(join(h.base, 'unused'), { recursive: true });
});

// ------------------------------------------- terminal-session listing ---

test('liveness: a registered pid that is now some other program is NOT live (pid reuse); a real Claude process is', async () => {
  const { claudeAlive } = await import('../src/external.mjs');
  const stat = (start) => `144 (x) S 1 144 144 0 -1 4194560 1 0 0 0 0 0 0 0 20 0 1 0 ${start} 0 0`;
  const fs = (files) => async (p) => { if (!(p in files)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return files[p]; };
  const alive = () => true;
  // The 2026-12-01 case: pid 144 claims tmux main, but is `ollama serve` now.
  assert.equal(await claudeAlive(144, { procStart: '53193534' }, { platform: 'linux', alive, readFile: fs({ '/proc/144/stat': stat('6478'), '/proc/144/cmdline': '/usr/local/bin/ollama\0serve\0' }) }), false);
  // No procStart recorded, and not Claude: still not live.
  assert.equal(await claudeAlive(144, {}, { platform: 'linux', alive, readFile: fs({ '/proc/144/stat': stat('6478'), '/proc/144/cmdline': '/usr/local/bin/ollama\0serve\0' }) }), false);
  // The real thing: the start time matches and it is claude.
  assert.equal(await claudeAlive(137, { procStart: '6475' }, { platform: 'linux', alive, readFile: fs({ '/proc/137/stat': stat('6475'), '/proc/137/cmdline': '/usr/bin/claude\0--continue\0' }) }), true);
  // A reused pid that happens to be another claude: the start time says no.
  assert.equal(await claudeAlive(137, { procStart: '6475' }, { platform: 'linux', alive, readFile: fs({ '/proc/137/stat': stat('999'), '/proc/137/cmdline': 'claude\0' }) }), false);
  // A dead pid is dead. No /proc to read, or another OS: a live pid fails CLOSED (live).
  assert.equal(await claudeAlive(5, {}, { platform: 'linux', alive: () => false }), false);
  assert.equal(await claudeAlive(5, {}, { platform: 'linux', alive, readFile: fs({}) }), true);
  assert.equal(await claudeAlive(5, {}, { platform: 'win32', alive }), true);
  // Positive control through the real /proc: this node test process is not Claude Code.
  if (process.platform === 'linux') assert.equal(await claudeAlive(process.pid, {}), /claude/i.test(readFileSync(`/proc/${process.pid}/cmdline`, 'utf8')));
});

test('external_list pages through EVERY transcript; owned and archived ids take no place on a page', async () => {
  const h = setup();
  const now = Date.now() - 3_600_000;
  const infos = Array.from({ length: 75 }, (_, i) => ({ sessionId: `s${String(i).padStart(3, '0')}`, summary: `t${i}`, lastModified: now - i * 1000, cwd: h.repo }));
  const asked = [];
  h.sdk.listSessions = async (o) => { asked.push(o); return infos; };
  const p1 = (await h.req('external_list', { owned: ['s000'], hidden: ['s001', 's002'], page: true, limit: 30 })).data;
  assert.equal(asked[0].limit, undefined, 'no per-project cap');
  assert.deepEqual([p1.total, p1.sessions.length, p1.older, p1.sessions[0].id], [72, 30, true, 's003']);
  const p3 = (await h.req('external_list', { owned: ['s000'], hidden: ['s001', 's002'], page: true, limit: 30, offset: 60 })).data;
  assert.deepEqual([p3.sessions.length, p3.older, p3.sessions.at(-1).id], [12, false, 's074']);
  // An older casa (no `page`) still gets a plain array.
  assert.ok(Array.isArray((await h.req('external_list', { owned: [] })).data));
});

test('external_list tags each transcript: headless (entrypoint sdk-*), entrypoint, continued_from; unreadable stays unknown', async () => {
  const { mkdirSync: mk, writeFileSync: wf } = await import('node:fs');
  const { projectDirName, parseHead } = await import('../src/external.mjs');
  const h = setup();
  const old = Date.now() - 3_600_000;
  const ids = { cli: 'aaaaaaaa-0000-4000-8000-000000000001', p: 'bbbbbbbb-0000-4000-8000-000000000002', cont: 'cccccccc-0000-4000-8000-000000000003', gone: 'dddddddd-0000-4000-8000-000000000004' };
  const dir = join(h.repo, '..', 'cfg', 'projects', projectDirName(h.repo));
  mk(dir, { recursive: true });
  const rec = (o) => `${JSON.stringify(o)}\n`;
  wf(join(dir, `${ids.cli}.jsonl`), rec({ type: 'mode', mode: 'default' }) + rec({ type: 'user', entrypoint: 'cli', message: { content: 'hello from a terminal' } }));
  wf(join(dir, `${ids.p}.jsonl`), rec({ type: 'queue-operation' }) + rec({ type: 'user', entrypoint: 'sdk-cli', message: { content: 'Reply with exactly: ok' } }));
  wf(join(dir, `${ids.cont}.jsonl`), rec({ type: 'user', entrypoint: 'cli', message: { content: [{ type: 'text', text: `[Hand off] You are continuing work from an earlier session, "Casa" (${ids.cli.slice(0, 8)} on HomeLab), which Devon handed off to you.` }] } }));
  h.sdk.listSessions = async () => [ids.cli, ids.p, ids.cont, ids.gone].map((id, i) => ({ sessionId: id, summary: id.slice(0, 4), lastModified: old - i, cwd: h.repo }));
  const out = (await h.req('external_list', { owned: [], page: true })).data.sessions;
  const by = Object.fromEntries(out.map((s) => [s.id, s]));
  assert.deepEqual([by[ids.cli].headless, by[ids.cli].entrypoint, by[ids.cli].continued_from], [false, 'cli', null]);
  assert.deepEqual([by[ids.p].headless, by[ids.p].entrypoint], [true, 'sdk-cli']);
  assert.equal(by[ids.cont].continued_from, ids.cli, 'the hand-off prompt names its source by 8-char prefix');
  assert.deepEqual([by[ids.gone].headless, by[ids.gone].entrypoint], [null, null], 'no file: unknown, not "interactive"');
  // The cut last line of a long head is ignored, not misparsed.
  assert.equal(parseHead('{"type":"user","entrypoint":"cli","message":{"content":"x"}}\n{"type":"us').entrypoint, 'cli');
  assert.equal(parseHead('{"type":"user","entrypoint":"cli"').entrypoint, null);
});

test('external_info gives title and cwd for ids casa holds no body for; unknown ids are absent', async () => {
  const h = setup();
  h.sdk.getSessionInfo = async (id) => (id === 'known' ? { sessionId: 'known', summary: 'A chat', cwd: '/p', lastModified: 5 } : undefined);
  const r = (await h.req('external_info', { items: [{ id: 'known' }, { id: 'nope' }] })).data;
  assert.deepEqual(r.items, [{ id: 'known', title: 'A chat', cwd: '/p', last: 5 }]);
});
