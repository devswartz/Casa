/*
 * The Hand off procedure, casa's half (src/handoff.ts): the template, the
 * secret-shape refusal, archiving terminal sessions, the link graph, a
 * manager's team moving, the cross-account warning and quiesce timing out.
 *
 * Driven by a SCRIPTED FAKE RUNNER over a real WebSocket: it answers each
 * procedure prompt the way a session would (a <quiesce> line, a <handoff>
 * block, …), so every step runs for real on casa's side. Synthetic data only.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { WebSocketServer, WebSocket } from 'ws';
import { ClaudeHub, ClaudeStore, authenticateRunner, parseRunners, secretHash } from '../dist/claude.js';
import { registerClaudeRoutes } from '../dist/claude-routes.js';
import {
  CHECK_PROMPT, SECTIONS, STEPS, TEMPLATE, extractDoc, firstPrompt, gitWarnings, missingSections, parseQuiesce,
  quiescePrompt, renderDoc, scanSecrets, writePrompt, writerPrompt,
} from '../dist/handoff.js';

const SECRET = 'h'.repeat(48);
const WORK = 'w'.repeat(48);
const ENTRY = `ct105:personal:${secretHash(SECRET)},workpc:work:${secretHash(WORK)}`;
const until = async (p, ms = 4000, what = 'condition') => { const t = Date.now(); while (!p()) { if (Date.now() - t > ms) throw new Error(`timed out: ${what}`); await new Promise((r) => setTimeout(r, 5)); } };
const W1 = '11111111-aaaa-4aaa-8aaa-111111111111';
const W2 = '22222222-aaaa-4aaa-8aaa-222222222222';
const TID = '99999999-bbbb-4bbb-8bbb-999999999999';

const GOOD = `# Widget work
## Goal and status
Build the widget. Mid-way.
## Decisions and why
- SQLite — already in use.
## Done
- schema — verified by npm test
## In flight
- Nothing half-applied.
## Next steps
1. Write the API route.
## Gotchas and what not to redo
- None
## Key references
- Files: src/widget.ts
- Memory: project_widget.md
## Open questions for Devon
- None`;

/**
 * A runner whose sessions answer the procedure's prompts. `script` overrides
 * per prompt kind: quiesce | write | check | first | other -> text, or null
 * for "never answers" (a turn that does not end).
 */
async function fakeRunner(url, { id = 'ct105', secret = SECRET, account = 'personal', machine = 'HOMELAB', projects, script = {}, git = null, features = ['team1', 'handoff1'], onReq } = {}) {
  const ws = new WebSocket(url, { headers: { Authorization: `Bearer casarun1.${id}.${secret}` } });
  const got = [];
  let n = 0;
  const send = (f) => { const fid = `f-${++n}-${Math.random()}`; ws.send(JSON.stringify({ id: fid, ...f })); return fid; };
  const ev = (sid, e) => send({ type: 'ev', sid, ts: Date.now(), e });
  const say = (sid, text) => setTimeout(() => {
    if (text === null) return;
    ev(sid, { k: 'text', text });
    ev(sid, { k: 'turn', subtype: 'success', usage: { input: 1, output: 1 } });
  }, 5);
  const kindOf = (t) => (/step 1 of 6: quiesce/.test(t) ? 'quiesce' : /step 2 of 6: write/.test(t) ? 'write' : /step 3 of 6: self-check/.test(t) ? 'check' : /^\[Hand off\] You are continuing/.test(t) ? 'first' : 'other');
  const answer = (sid, t) => {
    const k = kindOf(t);
    const s = script[k];
    if (typeof s === 'function') return say(sid, s(t));
    if (s !== undefined) return say(sid, s);
    say(sid, k === 'quiesce' ? '<quiesce>READY: nothing running</quiesce>'
      : k === 'write' ? `<handoff>${GOOD}</handoff>`
      : k === 'check' ? `<handoff>${GOOD}\n- added: tests pass</handoff>\n<changes>added the test status</changes>`
      : k === 'first' ? '- Goal: widget\n- Next: API route' : 'ok');
  };
  ws.on('message', (b) => {
    const f = JSON.parse(String(b));
    got.push(f);
    if (f.type !== 'req') return;
    let data = { ok: true };
    const a = f.args ?? {};
    const text = typeof a.content === 'string' ? a.content : (a.content ?? []).filter((x) => x.type === 'text').map((x) => x.text).join('\n');
    const own = onReq?.(f);
    if (own !== undefined) data = own;
    else if (f.op === 'git_state') data = git ?? { repo: '/srv/proj', branch: 'main', head: 'abc', upstream: 'origin/main', remote: 'x', ahead: 0, dirty: [] };
    else if (f.op === 'handoff_save') data = { path: `/home/test/handoffs/${a.name}.md` };
    else if (f.op === 'transcript_digest') data = { text: 'USER: GOAL: synthetic widget\nASSISTANT: done the schema', omitted: 0, lines: 2, messages: 2 };
    else if (f.op === 'handoff_team') data = { new_sid: a.new_sid, workers: [] };
    // A refused request starts no turn, so nothing answers it.
    if (!(data instanceof Error) && (f.op === 'send' || f.op === 'start' || f.op === 'handoff_team')) answer(a.new_sid ?? a.sid, text);
    ws.send(JSON.stringify({ type: 'reply', rid: f.rid, ...(data instanceof Error ? { ok: false, error: data.message } : { ok: true, data }) }));
  });
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'hello', v: 1, runner: id, account, machine, projects: projects ?? [{ name: 'proj', path: '/srv/proj' }, { name: 'other', path: '/srv/other' }], models: [], commands: [], live: [], features }));
  await until(() => got.some((f) => f.type === 'welcome'));
  return { ws, got, send, ev, reqs: (op) => got.filter((f) => f.type === 'req' && (!op || f.op === op)), acked: (fid) => until(() => got.some((f) => f.type === 'ack' && f.ids.includes(fid))) };
}

// A test that fails before its h.close() must not leave sockets that keep the file running.
const closers = [];
after(() => { for (const c of closers) c(); });

async function setup(o = {}) {
  const store = new ClaudeStore(mkdtempSync(join(tmpdir(), 'casa-handoff-')));
  const { entries } = parseRunners(ENTRY);
  const logs = [];
  const hub = new ClaudeHub(store, entries, { push: null, audit: { log: () => {} }, log: (m) => logs.push(m), signingSecret: 's', handoff: o.timeouts ?? {} });
  const wss = new WebSocketServer({ port: 0 });
  wss.on('connection', (ws, req) => { const a = authenticateRunner(req.headers.authorization, entries); if (a.ok) hub.attachRunner(ws, a.entry, '127.0.0.1'); else ws.close(); });
  await new Promise((r) => wss.on('listening', r));
  const url = `ws://127.0.0.1:${wss.address().port}`;
  closers.push(() => { for (const c of wss.clients) c.terminate(); wss.close(); });
  const r = await fakeRunner(url, o.runner ?? {});
  const app = Fastify();
  app.addHook('preHandler', async (req) => { req.principal = { user: 'devon', role: 'admin', device: 'test' }; });
  registerClaudeRoutes(app, { hub, policy: { surfaces: { claude: { roles: ['admin'] } } }, audit: { log: () => {} }, signingSecret: 's' });
  const post = (u, payload = {}) => app.inject({ method: 'POST', url: u, payload });
  const get = (u) => app.inject({ method: 'GET', url: u });
  const session = async (text = 'build the widget') => {
    const s = await hub.start({ runner: 'ct105', project: 'proj', text, owner: 'devon' });
    await until(() => store.get(s.id).last_activity && store.events(s.id).some((x) => x.e.k === 'turn'), 4000, 'first turn');
    r.ev(s.id, { k: 'status', status: 'idle' });
    await until(() => store.get(s.id).status === 'idle');
    return store.get(s.id);
  };
  const settle = async () => { await Promise.all([...hub.handoff.runs.values()]); };
  const card = (sid) => store.events(sid).filter((x) => x.e.k === 'handoff').at(-1)?.e;
  return { hub, store, r, url, post, get, session, settle, card, logs, close: () => { r.ws.close(); wss.close(); } };
}

// ------------------------------------------------------------- template ---

test('template rendering: every section, in order; the prompts carry what each case needs; the document header', () => {
  for (const s of SECTIONS) assert.match(TEMPLATE, new RegExp(`\\n## ${s}\\n`));
  const idx = SECTIONS.map((s) => TEMPLATE.indexOf(`## ${s}`));
  assert.deepEqual(idx, [...idx].sort((a, b) => a - b), 'sections in order');
  assert.equal(STEPS.length, 6);
  const w = writePrompt();
  assert.ok(w.includes(TEMPLATE));
  assert.match(w, /NEVER include a secret/);
  assert.match(w, /memory conventions/);
  assert.match(writePrompt({ manager: true }), /list EVERY worker/);
  assert.match(writePrompt({ cross: { machine: 'Work PC', account: 'work', otherAccount: true }, warnings: ['2 uncommitted files'] }), /moves to Work PC \(the work account[\s\S]*2 uncommitted files/);
  assert.match(quiescePrompt(), /Stop every background process/);
  assert.match(quiescePrompt({ manager: true }), /do NOT stop, merge or message them/);
  assert.match(quiescePrompt({ commitPush: true, cross: { machine: 'Work PC' } }), /commit everything[\s\S]*push[\s\S]*Never force-push/);
  assert.doesNotMatch(quiescePrompt(), /commit everything/);
  assert.match(writerPrompt('USER: hi', { title: 'T', machine: 'M', cwd: '/x', omitted: 3 }), /<transcript>\n\nUSER: hi\n\n<\/transcript>/);
  const f = firstPrompt({ doc: 'DOC', oldTitle: 'Widget', oldId: W1, machine: 'HOMELAB', path: '/h/x.md' });
  assert.match(f, /FIRST reply, before using any tool: confirm the key points back/);
  assert.match(f, /stop and wait for Devon's go-ahead/);
  assert.match(f, /also saved at \/h\/x\.md/);
  assert.ok(f.endsWith('DOC'));
  assert.match(firstPrompt({ doc: 'D', oldTitle: 'M', oldId: W1, machine: 'X', path: null, manager: true }), /carry on as the manager/);
  const doc = renderDoc(GOOD, { at: Date.UTC(2026, 11, 1, 16, 33), oldTitle: 'Widget', oldId: W1, from: 'HOMELAB', newId: W2, to: 'HOMELAB/proj', warnings: ['1 commit not pushed'] });
  assert.equal(doc.split('\n')[0], '> casa hand off · 2026-12-01 16:33 UTC · from “Widget” (11111111, HOMELAB) → 22222222 (HOMELAB/proj)');
  assert.equal(doc.split('\n')[1], '> ⚠ 1 commit not pushed');
  assert.deepEqual(missingSections(doc), []);
  assert.deepEqual(missingSections('## Goal and status\nx'), SECTIONS.slice(1));
  assert.equal(extractDoc('<handoff>draft</handoff> then <handoff>fixed</handoff>'), 'fixed', 'the corrected block wins');
  assert.equal(extractDoc('nothing'), null);
  assert.deepEqual(parseQuiesce('<quiesce>READY: stopped the watcher</quiesce>'), { ok: true, detail: 'stopped the watcher' });
  assert.deepEqual(parseQuiesce('<quiesce>BLOCKED: a deploy is mid-way</quiesce>'), { ok: false, detail: 'a deploy is mid-way' });
  assert.equal(parseQuiesce('ok'), null);
  assert.match(CHECK_PROMPT, /<changes>/);
});

// -------------------------------------------------------------- secrets ---

test('secret shapes: real-looking keys are caught by kind and line, never echoed; ordinary handoff text is not', () => {
  const fakeAnt = ['sk', 'ant', 'oat01', 'Q'.repeat(40)].join('-');
  const lines = [
    `token is ${fakeAnt}`,
    `GH: ${'ghp_'}${'a1B2'.repeat(9)}`,
    `aws ${'AKIA'}${'ABCDEFGHIJKLMNOP'}`,
    '-----BEGIN OPENSSH PRIVATE KEY-----',
    'db: postgres://app:hunter2hunter2@db.local/x',
    'password = Zq8xLmP3vR7tW2yK',
    `bearer ${'eyJhbGciOiJIUzI1NiJ9'}.${'eyJzdWIiOiIxMjM0NTY3ODkwIn0'}.${'dozjgNryP4J3jVmNHl0w5N'}`,
    `secret blob ${'Ab3'.repeat(15)}`,
  ];
  const hits = scanSecrets(lines.join('\n'));
  assert.deepEqual(hits.map((h) => h.line), [1, 2, 3, 4, 5, 6, 7, 8]);
  for (const h of hits) assert.doesNotMatch(h.preview, /Q{10}|hunter2|ABCDEFGHIJ/, 'the value is never shown');
  const clean = [
    'The HA token lives at /home/agent/.ha_token (read it, never paste it).',
    'token: CLAUDE_CODE_OAUTH_TOKEN in /home/agent/.claude-token.env',
    'password: in Vaultwarden, item "Homelab / casa"',
    'commit 0123456789abcdef0123456789abcdef01234567 on main',
    `session ${W1}, sha256 ${'a'.repeat(64)}`,
    'Path /home/agent/casa/.claude/worktrees/agent-a0ebbd644ecebdb9f/src',
    GOOD,
  ].join('\n');
  assert.deepEqual(scanSecrets(clean), []);
});

test('the secret refusal: a draft shaped like a key stops the procedure visibly; nothing stored, saved, archived or started', async () => {
  const fakeKey = ['sk', 'ant', 'api03', 'Z'.repeat(40)].join('-');
  const h = await setup({ runner: { script: { write: `<handoff>${GOOD}\n- Key: ${fakeKey}</handoff>` } } });
  const s = await h.session();
  const res = await h.post(`/api/v1/claude/sessions/${s.id}/handoff`, {});
  assert.equal(res.statusCode, 200, res.body);
  await h.settle();
  const c = h.card(s.id);
  assert.equal(c.state, 'refused');
  assert.match(c.why, /shaped like a secret: an Anthropic key or token on line \d+/);
  assert.doesNotMatch(JSON.stringify(c), /ZZZZZZZZZZ/, 'the card never shows the value');
  assert.deepEqual(c.steps.map((x) => x.state), ['ok', 'fail', 'todo', 'todo', 'todo', 'todo']);
  const row = h.hub.handoff.store.get(res.json().hid);
  assert.deepEqual([row.state, row.doc, row.doc_path], ['refused', null, null]);
  assert.equal(h.r.reqs('handoff_save').length, 0);
  assert.equal(h.r.reqs('start').length, 1, 'only the original session ever started');
  assert.deepEqual([h.store.get(s.id).archived, h.store.get(s.id).moved_to], [0, null]);
  // Devon can send to it again (the procedure is over), and hand off again.
  assert.equal(h.hub.readOnly(h.store.get(s.id)), null);
  h.close();
});

// ------------------------------------------------- same project, the graph ---

test('the link graph: same-project hand off runs all six steps, stores it twice, archives the old one read-only, links both ways', async () => {
  const h = await setup();
  const s = await h.session();
  const res = await h.post(`/api/v1/claude/sessions/${s.id}/handoff`, {});
  assert.equal(res.statusCode, 200, res.body);
  const { hid, new_id: newId } = res.json();
  // While it runs Devon cannot type into it (the procedure's turns are its only input).
  assert.equal((await h.post(`/api/v1/claude/sessions/${s.id}/message`, { text: 'hey' })).statusCode, 409);
  await h.settle();
  const c = h.card(s.id);
  assert.equal(c.state, 'done');
  assert.deepEqual(c.steps.map((x) => x.state), ['ok', 'ok', 'ok', 'ok', 'ok', 'ok']);
  assert.match(c.steps[2].detail, /added the test status/);

  // Prompts in order, each recorded in the old session's log as a command.
  const prompts = h.store.events(s.id).filter((x) => x.e.k === 'user' && x.e.by === 'handoff').map((x) => x.e.text);
  assert.deepEqual(prompts.map((t) => /step (\d) of 6/.exec(t)[1]), ['1', '2', '3']);

  // Stored in casa and on disk (on the target machine), with the corrected doc.
  const row = h.hub.handoff.store.get(hid);
  assert.equal(row.state, 'started');
  assert.match(row.doc, /^> casa hand off ·/);
  assert.match(row.doc, /added: tests pass/, 'the self-checked version, not the draft');
  const save = h.r.reqs('handoff_save')[0];
  assert.match(save.args.name, /^build-the-widget-\d{4}-\d\d-\d\d-[0-9a-f]{8}$/);
  assert.equal(save.args.text, row.doc);
  assert.equal(row.doc_path, `/home/test/handoffs/${save.args.name}.md`);

  // The new session: pre-allocated id, same project, the old title, the doc as its first prompt.
  const start = h.r.reqs('start').at(-1);
  assert.equal(start.args.sid, newId);
  assert.equal(start.args.project, 'proj');
  assert.equal(start.args.title, s.title);
  const first = start.args.content.at(-1).text;
  assert.match(first, /confirm the key points back/);
  assert.ok(first.includes(row.doc.trim()));
  await until(() => h.store.events(newId).some((x) => x.e.k === 'text' && /Goal: widget/.test(x.e.text)), 4000, 'confirmation reply');

  // The graph, both ways.
  assert.deepEqual(h.hub.useStore.handoffsOf(s.id), { from: null, to: [newId], writing: false });
  assert.equal(h.hub.useStore.handoffsOf(newId).from, s.id);
  assert.ok(h.store.events(s.id).some((x) => x.e.k === 'note' && x.e.link === newId && /Moved to/.test(x.e.text)));
  assert.ok(h.store.events(newId).some((x) => x.e.k === 'note' && x.e.link === s.id && x.e.doc === hid));

  // Archived, read-only, closed; listed under Archived with its "moved to".
  const old = h.store.get(s.id);
  assert.deepEqual([old.archived, old.moved_to], [1, newId]);
  assert.ok(!h.hub.overview().sessions.some((x) => x.id === s.id));
  const arch = (await h.get('/api/v1/claude/archived')).json();
  assert.equal(arch.sessions.find((x) => x.id === s.id).moved_title, s.title);
  const sendOld = await h.post(`/api/v1/claude/sessions/${s.id}/message`, { text: 'more' });
  assert.equal(sendOld.statusCode, 409);
  assert.equal(sendOld.json().error, 'read_only');
  assert.equal((await h.post(`/api/v1/claude/sessions/${s.id}/handoff`, {})).json().error, 'handoff_moved');
  await until(() => h.r.reqs('close').some((f) => f.args.sid === s.id), 4000, 'old closed');

  // The document view.
  const doc = (await h.get(`/api/v1/claude/handoffs/${hid}`)).json();
  assert.deepEqual([doc.source.id, doc.new_id, doc.doc_path, doc.state], [s.id, newId, row.doc_path, 'started']);
  h.close();
});

test('Fresh start (the usage phase\'s button) is this procedure, to the same project', async () => {
  const h = await setup();
  const s = await h.session();
  const r = await h.post(`/api/v1/claude/sessions/${s.id}/fresh`);
  assert.equal(r.statusCode, 200);
  await h.settle();
  assert.equal(h.card(s.id).state, 'done');
  assert.equal(h.store.get(r.json().new_id).project, 'proj');
  h.close();
});

test('quiesce BLOCKED stops the procedure with the reason; nothing after it happens', async () => {
  const h = await setup({ runner: { script: { quiesce: '<quiesce>BLOCKED: a migration is half-applied</quiesce>' } } });
  const s = await h.session();
  await h.post(`/api/v1/claude/sessions/${s.id}/handoff`, {});
  await h.settle();
  const c = h.card(s.id);
  assert.equal(c.state, 'failed');
  assert.match(c.why, /cannot reach a clean point: a migration is half-applied/);
  assert.deepEqual(c.steps.map((x) => x.state), ['fail', 'todo', 'todo', 'todo', 'todo', 'todo']);
  assert.equal(h.r.reqs('send').length, 1, 'only the quiesce prompt was sent');
  assert.equal(h.store.get(s.id).archived, 0);
  h.close();
});

// ---------------------------------------------------------------- timing ---

test('quiesce timing out: a turn that never ends, and a quiesce turn that never answers, both stop it visibly', async () => {
  const h = await setup({ timeouts: { busyMs: 60, turnMs: 60 }, runner: { script: { quiesce: null } } });
  const s = await h.session();
  // 1. Mid-turn: waited for, never interrupted, then given up on.
  h.r.ev(s.id, { k: 'status', status: 'running' });
  await until(() => h.store.get(s.id).status === 'running');
  await h.post(`/api/v1/claude/sessions/${s.id}/handoff`, {});
  await h.settle();
  let c = h.card(s.id);
  assert.equal(c.state, 'failed');
  assert.match(c.why, /could not quiesce: the turn in progress did not finish within 60 ms/);
  assert.equal(h.r.reqs('send').length, 0, 'nothing was sent into a running turn');
  assert.equal(h.r.reqs('interrupt').length, 0, 'and it was never interrupted');
  // 2. Idle, but the quiesce turn never ends.
  h.r.ev(s.id, { k: 'status', status: 'idle' });
  await until(() => h.store.get(s.id).status === 'idle');
  await h.post(`/api/v1/claude/sessions/${s.id}/handoff`, {});
  await h.settle();
  c = h.card(s.id);
  assert.match(c.why, /the quiesce turn did not finish within 60 ms/);
  assert.equal(h.store.get(s.id).archived, 0);
  assert.equal(h.hub.readOnly(h.store.get(s.id)), null, 'a stopped procedure leaves the session usable');
  h.close();
});

test('a session that faults during the hand off stops it with the reason', async () => {
  const h = await setup({ runner: { script: { write: null } } });
  const s = await h.session();
  await h.post(`/api/v1/claude/sessions/${s.id}/handoff`, {});
  await until(() => h.r.reqs('send').length === 2, 4000, 'write prompt');
  h.r.ev(s.id, { k: 'fault', code: 'overage_in_use', detail: 'stopped' });
  await h.settle();
  assert.match(h.card(s.id).why, /the session stopped/);
  h.close();
});

// --------------------------------------------------------- cross-account ---

test('cross-account: local-only work is warned about before (check), during (card) and after (document, first prompt)', async () => {
  const dirty = { repo: '/srv/proj', branch: 'feat', head: 'abc', upstream: null, remote: 'https://github.com/example/proj.git', ahead: null, dirty: ['src/a.ts', 'src/b.ts'] };
  assert.deepEqual(gitWarnings(dirty, 'HOMELAB', '/srv/proj'), ['2 uncommitted files on HOMELAB (src/a.ts, src/b.ts)', 'branch feat has no upstream: its commits exist only on HOMELAB']);
  assert.deepEqual(gitWarnings({ ...dirty, upstream: 'origin/feat', ahead: 3, dirty: [] }, 'H', '/p'), ['3 commits on feat not pushed to origin/feat']);
  assert.deepEqual(gitWarnings({ ...dirty, upstream: 'origin/feat', ahead: 0, dirty: [] }, 'H', '/p'), [], 'pushed and clean: nothing to warn about');
  assert.match(gitWarnings({ repo: null, dirty: [] }, 'H', '/p')[0], /not a git repository: its files exist only on H/);
  assert.match(gitWarnings(null, 'H', '/p')[0], /could not read git state/);

  const h = await setup({ runner: { git: dirty } });
  const work = await fakeRunner(h.url, { id: 'workpc', secret: WORK, account: 'work', machine: 'WORKPC', projects: [{ name: 'repo', path: 'C:\\code\\repo' }] });
  const s = await h.session();
  const chk = (await h.post('/api/v1/claude/handoff/check', { source: { kind: 'casa', id: s.id }, target: { runner: 'workpc' } })).json();
  assert.deepEqual([chk.cross, chk.other_account, chk.warnings.length], [true, true, 2]);
  const same = (await h.post('/api/v1/claude/handoff/check', { source: { kind: 'casa', id: s.id }, target: { runner: 'ct105' } })).json();
  assert.deepEqual(same, { cross: false, other_account: false, warnings: [], git: null });

  const res = await h.post(`/api/v1/claude/sessions/${s.id}/handoff`, { target: { runner: 'workpc', project: 'repo' }, commit_push: true });
  assert.equal(res.statusCode, 200, res.body);
  await h.settle();
  const c = h.card(s.id);
  assert.equal(c.state, 'done');
  assert.equal(c.steps[0].state, 'warn', 'quiesced, with a warning');
  assert.match(c.steps[0].detail, /⚠ 2 uncommitted files/);
  assert.equal(c.warnings.length, 2);
  const sends = h.r.reqs('send').map((f) => f.args.content.at(-1).text);
  assert.match(sends[0], /commit everything on the current branch/, 'Devon asked to commit and push first');
  assert.match(sends[1], /moves to WORKPC \(the work account/);
  const row = h.hub.handoff.store.get(res.json().hid);
  assert.match(row.doc, /^> ⚠ 2 uncommitted files on HOMELAB/m);
  // Stored on the TARGET machine; the new session runs there.
  assert.equal(h.r.reqs('handoff_save').length, 0);
  assert.equal(work.reqs('handoff_save').length, 1);
  const start = work.reqs('start')[0];
  assert.equal(start.args.project, 'repo');
  assert.match(start.args.content.at(-1).text, /written on HOMELAB; check Key references/);
  assert.equal(h.store.get(res.json().new_id).account, 'work');
  // Every project is a repo: the remote and branch ride in the doc, the project record and the first instruction.
  assert.match(row.doc, /^> Repo: https:\/\/github.com\/example\/proj.git · branch feat · abc$/m);
  assert.match(start.args.content.at(-1).text, /FIRST, before anything else: bring the code over. If C:\\code\\repo is not yet a checkout of https:\/\/github.com\/example\/proj.git, clone it there[\s\S]*check out feat and pull \(it should include commit abc\)/);
  assert.deepEqual(h.store.projectSettings('ct105', 'proj').repo?.url, 'https://github.com/example/proj.git');
  assert.equal(h.store.projectSettings('ct105', 'proj').repo.branch, 'feat');
  work.ws.close();
  h.close();
});

// --------------------------------------------------------------- managers ---

test('a manager hand off keeps its team: casa re-parents the workers, the runner moves its team, the project has one manager', async () => {
  const h = await setup();
  const mgr = await h.hub.start({ runner: 'ct105', project: 'proj', text: 'lead', owner: 'devon', manager: true });
  await until(() => h.store.events(mgr.id).some((x) => x.e.k === 'turn'));
  h.r.ev(mgr.id, { k: 'status', status: 'idle' });
  const spawn = (sid, o = {}) => h.r.send({ type: 'spawn', sid, parent: o.parent ?? mgr.id, root: mgr.id, depth: o.depth ?? 1, role: o.role ?? 'worker', project: 'proj', cwd: '/wt', title: 't', task: 'x', model: 'haiku', scope: ['src'], branch: 'casa/x', worktree: '/wt', budget: {}, ts: Date.now() });
  await h.r.acked(spawn(W1, { role: 'manager' }));
  await h.r.acked(spawn(W2, { parent: W1, depth: 2 }));
  await until(() => h.store.get(mgr.id).status === 'idle');

  // rotate_self arrives as a handoff_req frame: casa runs the procedure on it.
  await h.r.acked(h.r.send({ type: 'handoff_req', sid: mgr.id, note: 'phase one done', ts: Date.now() }));
  await until(() => h.hub.handoff.runs.size === 1, 2000, 'procedure started');
  await h.settle();
  const c = h.card(mgr.id);
  assert.equal(c.state, 'done', JSON.stringify(c));
  assert.match(h.r.reqs('send')[0].args.content.at(-1).text, /do NOT stop, merge or message them/);
  assert.ok(h.r.reqs('send').every((f) => f.args.team?.role === 'manager'), 'every procedure turn carries the team argument');
  const move = h.r.reqs('handoff_team')[0];
  const newId = move.args.new_sid;
  assert.equal(move.args.sid, mgr.id);
  assert.match(move.args.content.at(-1).text, /carry on as the manager/);
  assert.equal(h.r.reqs('start').length, 1, 'no plain start: the runner launches the new manager with its team');
  // casa's index: the direct worker re-parented, the whole tree re-rooted, the old one rotated and archived.
  assert.deepEqual([h.store.get(W1).parent_id, h.store.get(W1).root_id], [newId, newId]);
  assert.deepEqual([h.store.get(W2).parent_id, h.store.get(W2).root_id], [W1, newId]);
  assert.deepEqual([h.store.get(mgr.id).rotated_to, h.store.get(mgr.id).moved_to, h.store.get(mgr.id).archived], [newId, newId, 1]);
  assert.equal(h.store.activeManager('ct105', 'proj').id, newId);
  assert.deepEqual(h.store.team(newId).map((x) => x.id).sort(), [W1, W2].sort());
  assert.deepEqual(h.store.team(mgr.id), [], 'nothing left under the old manager');
  assert.equal(h.hub.useStore.handoffsOf(newId).from, mgr.id);
  h.close();
});

test('MODEL: a hand off asks for the model that was chosen, not the id it resolved to: a manager and a plain session', async () => {
  for (const [chosen, asked] of [[undefined, 'opus'], ['sonnet', 'sonnet'], ['claude-opus-5-5', 'claude-opus-5-5']]) {
    for (const manager of [true, false]) {
      const h = await setup();
      const s = await h.hub.start({ runner: 'ct105', project: 'proj', text: 'lead', owner: 'devon', manager, model: chosen });
      await until(() => h.store.events(s.id).some((x) => x.e.k === 'turn'));
      const ran = asked.startsWith('claude-') ? asked : `claude-${asked}-5-5`;
      h.r.ev(s.id, { k: 'init', model: ran, mode: s.mode, apiKeySource: 'none' });
      h.r.ev(s.id, { k: 'status', status: 'idle' });
      await until(() => h.store.get(s.id).status === 'idle');
      assert.equal(h.store.get(s.id).model, ran, 'the page still shows what it runs on');
      await h.hub.handoff.begin({ kind: 'casa', id: s.id }, { runner: 'ct105', project: 'proj' }, { by: 'devon' });
      await h.settle();
      assert.equal(h.card(s.id).state, 'done', JSON.stringify(h.card(s.id)));
      const want = manager ? asked : chosen ?? null;
      assert.ok(h.r.reqs('send').every((f) => f.args.model === want), 'a resume asks for the choice too');
      const move = manager ? h.r.reqs('handoff_team')[0] : h.r.reqs('start')[1];
      assert.equal(move.args.model, want);
      assert.equal(h.store.get(move.args.new_sid ?? move.args.sid).model_choice, want);
      h.close();
    }
  }
});

test('a manager hand off whose team move fails puts every row back and says so', async () => {
  const h = await setup({ runner: { onReq: (f) => (f.op === 'handoff_team' ? new Error('the manager is running; it must be quiet') : undefined) } });
  const mgr = await h.hub.start({ runner: 'ct105', project: 'proj', text: 'lead', owner: 'devon', manager: true });
  // The first message's own turn must be over, or it would end the quiesce step.
  await until(() => h.store.events(mgr.id).some((x) => x.e.k === 'turn'));
  await h.r.acked(h.r.send({ type: 'spawn', sid: W1, parent: mgr.id, root: mgr.id, depth: 1, role: 'worker', project: 'proj', cwd: '/wt', title: 't', task: 'x', scope: ['src'], ts: Date.now() }));
  h.r.ev(mgr.id, { k: 'status', status: 'idle' });
  await until(() => h.store.get(mgr.id).status === 'idle');
  // The fake runner answers the three prompts itself, one turn per prompt. Never
  // add turns by hand here: a second one ends whichever step is waiting by then.
  const res = await h.hub.handoff.begin({ kind: 'casa', id: mgr.id }, { runner: 'ct105', project: 'proj' }, { by: 'devon' });
  await h.settle();
  const c = h.card(mgr.id);
  assert.equal(c.state, 'failed');
  assert.equal(h.r.reqs('handoff_team').length, 1, 'the move was asked for once, and refused');
  assert.match(c.why, /the new session did not start: the manager is running/);
  assert.equal(c.steps[4].state, 'skip', 'the archive was undone');
  assert.deepEqual([h.store.get(W1).parent_id, h.store.get(W1).root_id], [mgr.id, mgr.id]);
  assert.deepEqual([h.store.get(mgr.id).rotated_to, h.store.get(mgr.id).moved_to, h.store.get(mgr.id).archived], [null, null, 0]);
  assert.equal(h.store.activeManager('ct105', 'proj').id, mgr.id);
  assert.equal(h.store.get(res.new_id).archived, 1);
  h.close();
});

test('a manager cannot be handed to another project or machine (its team lives where it is)', async () => {
  const h = await setup();
  const mgr = await h.hub.start({ runner: 'ct105', project: 'proj', text: 'lead', owner: 'devon', manager: true });
  h.r.ev(mgr.id, { k: 'status', status: 'idle' });
  await until(() => h.store.get(mgr.id).status === 'idle');
  const r = await h.post(`/api/v1/claude/sessions/${mgr.id}/handoff`, { target: { runner: 'ct105', project: 'other' } });
  assert.equal(r.statusCode, 409);
  assert.match(r.json().detail, /hand it off within that project/);
  h.close();
});

// ------------------------------------------------------- terminal sessions ---

test('archiving a terminal session: keyed by runner + transcript id, reversible, and the transcript is never touched', async () => {
  const h = await setup({ runner: { onReq: (f) => (f.op === 'external_list' ? [{ id: TID, title: 'tmux work', cwd: '/srv/proj' }, { id: W2, title: 'other', cwd: '/srv/proj' }] : undefined) } });
  // A stand-in transcript on disk: casa must never write it.
  const file = join(mkdtempSync(join(tmpdir(), 'tx-')), `${TID}.jsonl`);
  writeFileSync(file, '{"type":"user"}\n');
  const before = statSync(file).mtimeMs;
  const reqsBefore = h.r.reqs().length;
  const a = await h.post(`/api/v1/claude/external/ct105/${TID}/archive`, { archived: true, cwd: '/srv/proj', title: 'tmux work' });
  assert.equal(a.statusCode, 200);
  assert.equal(h.r.reqs().length, reqsBefore, 'archiving sends the runner nothing at all');
  assert.equal((await h.get('/api/v1/claude/external?runner=ct105')).json().sessions.map((x) => x.id).join(), W2, 'gone from the list');
  const arch = (await h.get('/api/v1/claude/archived')).json();
  assert.deepEqual(arch.terminal.map((x) => [x.runner, x.tid, x.title]), [['ct105', TID, 'tmux work']]);
  // Same id on ANOTHER runner is a different key.
  assert.equal(h.hub.handoff.store.isHidden('workpc', TID), null);
  // Reversible.
  await h.post(`/api/v1/claude/external/ct105/${TID}/archive`, { archived: false });
  assert.deepEqual((await h.get('/api/v1/claude/external?runner=ct105')).json().sessions.map((x) => x.id).sort(), [TID, W2].sort());
  assert.equal(readFileSync(file, 'utf8'), '{"type":"user"}\n');
  assert.equal(statSync(file).mtimeMs, before);
  assert.equal((await h.post(`/api/v1/claude/external/ct105/not-a-uuid/archive`, {})).statusCode, 404);
  h.close();
});

test('hand off a terminal session: a tool-less writer on the light tier writes it from the transcript, then the six steps run', async () => {
  const h = await setup();
  h.hub.store.setProjectSettings('ct105', 'proj', { models: { light: 'claude-haiku-x' } }, 'devon');
  const res = await h.post(`/api/v1/claude/external/ct105/${TID}/handoff`, { cwd: '/srv/proj/sub', title: 'tmux work' });
  assert.equal(res.statusCode, 200, res.body);
  const { hid, card, new_id: newId } = res.json();
  await h.settle();
  const writer = h.store.get(card);
  assert.deepEqual([writer.kind, writer.archived, writer.model, writer.project], ['handoff_writer', 1, 'claude-haiku-x', 'proj']);
  const ws = h.r.reqs('start').find((f) => f.args.sid === card);
  assert.equal(ws.args.bare, true, 'no tools');
  assert.match(ws.args.content.at(-1).text, /<transcript>\n\nUSER: GOAL: synthetic widget/);
  assert.equal(h.r.reqs('send').find((f) => f.args.sid === card).args.bare, true, 'still bare at its self-check');
  const c = h.card(card);
  assert.equal(c.state, 'done');
  assert.match(c.steps[0].detail, /not running in a terminal; read 2 messages/);
  const hidden = h.hub.handoff.store.isHidden('ct105', TID);
  assert.deepEqual([hidden.moved_to, hidden.title], [newId, 'tmux work']);
  assert.equal(h.store.get(newId).project, 'proj');
  assert.equal(h.hub.useStore.handoffsOf(newId).from, TID);
  assert.ok(!h.hub.overview().sessions.some((x) => x.id === card), 'the writer is not in the list');
  assert.equal(h.hub.readOnly(writer) !== null, true, 'and it is read-only');
  await until(() => h.r.reqs('close').some((f) => f.args.sid === card), 4000, 'writer closed');
  // Taking over a handed-off transcript is refused: it lives on in the new session.
  const t = await h.post(`/api/v1/claude/external/ct105/${TID}/takeover`, { confirm: true, cwd: '/srv/proj' });
  assert.equal(t.json().error, 'moved');
  assert.equal(h.hub.handoff.store.get(hid).src_kind, 'terminal');
  h.close();
});

test('a live terminal session is refused at quiesce, with the runner\'s reason', async () => {
  const h = await setup({ runner: { onReq: (f) => (f.op === 'transcript_digest' ? new Error('refused: that session may still be live (running as pid 42 in tmux agent-1)') : undefined) } });
  const r = await h.post(`/api/v1/claude/external/ct105/${TID}/handoff`, { cwd: '/srv/proj' });
  assert.equal(r.statusCode, 409);
  assert.equal(r.json().error, 'handoff_quiesce');
  assert.match(r.json().detail, /pid 42 in tmux agent-1/);
  assert.equal(h.r.reqs('start').length, 0);
  assert.equal(h.hub.handoff.store.isHidden('ct105', TID), null);
  h.close();
});

test('a casa restart mid-procedure fails it visibly instead of leaving it running forever', async () => {
  const h = await setup({ runner: { script: { write: null } } });
  const s = await h.session();
  await h.post(`/api/v1/claude/sessions/${s.id}/handoff`, {});
  await until(() => h.r.reqs('send').length === 2, 4000);
  // A second hub on the same database is what a restart looks like.
  const { entries } = parseRunners(ENTRY);
  const again = new ClaudeHub(h.store, entries, { push: null, audit: null, log: () => {}, signingSecret: 's' });
  const row = again.handoff.store.get(1);
  assert.equal(row.state, 'failed');
  assert.match(row.detail, /casa restarted/);
  assert.ok(h.store.events(s.id).some((x) => x.e.k === 'note' && /casa restarted/.test(x.e.text)));
  h.close();
});

// ------------------------------------------------ terminal archive hygiene ---

const T1 = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const T2 = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
const T3 = 'cccccccc-3333-4333-8333-cccccccccccc';
const T4 = 'dddddddd-4444-4444-8444-dddddddddddd';
const NOW = Date.now();
const day = 86_400_000;
const EXT = [
  { id: T1, title: 'old chat', cwd: '/srv/proj', last: NOW - 10 * day, live: false, headless: false },
  { id: T2, title: 'old probe', cwd: '/srv/proj', last: NOW - 9 * day, live: false, headless: true },
  { id: T3, title: 'running now', cwd: '/srv/proj', last: NOW - 20 * day, live: true, headless: false },
  { id: T4, title: 'today', cwd: '/srv/proj', last: NOW - 1000, live: false, headless: false },
];

test('archive route REQUIRES a title; the archived list then has a name for every row', async () => {
  const h = await setup({ runner: { onReq: () => undefined } });
  const bad = await h.post(`/api/v1/claude/external/ct105/${T1}/archive`, {});
  assert.equal(bad.statusCode, 400);
  assert.equal(bad.json().error, 'title_required');
  assert.equal((await h.post(`/api/v1/claude/external/ct105/${T1}/archive`, { title: '   ' })).statusCode, 400);
  assert.equal(h.hub.handoff.store.isHidden('ct105', T1), null, 'nothing was written');
  assert.equal((await h.post(`/api/v1/claude/external/ct105/${T1}/archive`, { title: 'old chat', cwd: '/srv/proj' })).statusCode, 200);
  // Un-archiving needs no title.
  assert.equal((await h.post(`/api/v1/claude/external/ct105/${T1}/archive`, { archived: false })).statusCode, 200);
  h.close();
});

test('hidden rows with no title/cwd are backfilled from the runner when the Archived list is read', async () => {
  const asked = [];
  const h = await setup({ runner: { onReq: (f) => { if (f.op === 'external_info') { asked.push(f.args); return { items: [{ id: T1, title: 'Casa app manager agent', cwd: '/srv/proj' }] }; } return undefined; } } });
  h.hub.handoff.store.hide({ runner: 'ct105', tid: T1, by: 'agent' });
  h.hub.handoff.store.hide({ runner: 'ct105', tid: T2, by: 'agent' });
  const arch = (await h.get('/api/v1/claude/archived')).json();
  assert.deepEqual(asked[0].items.map((i) => i.id).sort(), [T1, T2]);
  const by = Object.fromEntries(arch.terminal.map((x) => [x.tid, x]));
  assert.deepEqual([by[T1].title, by[T1].cwd], ['Casa app manager agent', '/srv/proj']);
  assert.equal(by[T2].title, null, 'a transcript the runner does not know stays untitled, not invented');
  // A title already there is never overwritten.
  h.hub.handoff.store.hide({ runner: 'ct105', tid: T1, by: 'devon', title: 'Devon renamed' });
  h.hub.handoff.store.fillHidden('ct105', T1, 'other', '/x');
  assert.equal(h.hub.handoff.store.isHidden('ct105', T1).title, 'Devon renamed');
  h.close();
});

test('archive-before: one machine, older than a time; live and newer stay; headless-only; dry run writes nothing', async () => {
  const h = await setup({ runner: { onReq: (f) => (f.op === 'external_list' ? { sessions: EXT.filter((x) => !(f.args.hidden ?? []).includes(x.id)), total: EXT.length, offset: 0, older: false } : undefined) } });
  const before = NOW - 2 * day;
  const dry = (await h.post('/api/v1/claude/external/ct105/archive-before', { before, dry: true })).json();
  assert.deepEqual([dry.dry, dry.would_archive, dry.archived, dry.skipped_live], [true, 2, 0, 1]);
  assert.equal(h.hub.handoff.store.hidden('ct105').length, 0);
  const only = (await h.post('/api/v1/claude/external/ct105/archive-before', { before: new Date(before).toISOString(), headless: true })).json();
  assert.equal(only.archived, 1);
  assert.deepEqual(h.hub.handoff.store.hidden('ct105').map((x) => [x.tid, x.title, x.cwd]), [[T2, 'old probe', '/srv/proj']]);
  const all = (await h.post('/api/v1/claude/external/ct105/archive-before', { before })).json();
  assert.equal(all.archived, 1, 'T2 is already archived; T1 joins it');
  assert.deepEqual(h.hub.handoff.store.hidden('ct105').map((x) => x.tid).sort(), [T1, T2]);
  assert.equal(h.hub.handoff.store.isHidden('ct105', T3), null, 'live: never');
  assert.equal(h.hub.handoff.store.isHidden('ct105', T4), null, 'newer than the cut-off: never');
  assert.equal(h.hub.handoff.store.isHidden('workpc', T1), null, 'another machine is untouched');
  // A bad cut-off is refused, not read as "everything".
  assert.equal((await h.post('/api/v1/claude/external/ct105/archive-before', {})).statusCode, 400);
  assert.equal((await h.post('/api/v1/claude/external/ct105/archive-before', { before: 'soon' })).statusCode, 400);
  assert.equal((await h.post('/api/v1/claude/external/nope/archive-before', { before })).statusCode, 404);
  h.close();
});

test('archive-many: each item needs a uuid and a title; the rest are archived and the bad ones named', async () => {
  const h = await setup({ runner: { onReq: () => undefined } });
  const r = (await h.post('/api/v1/claude/external/ct105/archive-many', { items: [{ id: T1, title: 'a', cwd: '/p' }, { id: T2 }, { id: 'nope', title: 'x' }] })).json();
  assert.deepEqual([r.archived, r.rejected.length], [1, 2]);
  assert.deepEqual(h.hub.handoff.store.hidden('ct105').map((x) => x.tid), [T1]);
  assert.equal((await h.post('/api/v1/claude/external/ct105/archive-many', { items: [] })).statusCode, 400);
  h.close();
});
