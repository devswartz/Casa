/*
 * Claude Code from the phone — casa's half: runner authentication and the
 * handshake, the session index, replay, approvals, faults, reconnects, push.
 *
 * Driven by a FAKE RUNNER over a real WebSocket, speaking the same frames as
 * runner/src/link.mjs. Synthetic data only; nothing here talks to Claude.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import YAML from 'yaml';
import {
  ClaudeHub, ClaudeStore, OfflineError, authenticateRunner, b64len, claudeAvailableFor, parseRunners, secretHash, titleFrom,
} from '../dist/claude.js';
import { fileHeaders } from '../dist/claude-routes.js';
import { canSurface, validatePolicy } from '../dist/policy.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const SECRET = 'r'.repeat(48);
const ENTRY = `ct105:personal:${secretHash(SECRET)}`;
const lookup = (o) => (k) => o[k];
const until = async (p, ms = 3000) => { const t = Date.now(); while (!p()) { if (Date.now() - t > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 5)); } };

// ------------------------------------------------------------ config/auth ---

test('runner config: id:account:sha256, and a plaintext secret is refused', () => {
  const { entries, problems } = parseRunners(`${ENTRY}, work-pc:work:${secretHash('w'.repeat(40))}`);
  assert.deepEqual(entries.map((e) => [e.id, e.accounts]), [['ct105', ['personal']], ['work-pc', ['work']]]);
  assert.deepEqual(problems, []);
  const bad = parseRunners(`ct105:personal:${SECRET},BAD ID:x:${secretHash('x')},nohash,${ENTRY},${ENTRY}`);
  assert.equal(bad.entries.length, 1);
  assert.equal(bad.problems.length, 4);
  assert.match(bad.problems[0], /SHA-256.*never the secret/);
  assert.equal(parseRunners('').entries.length, 0);
});

test('runner auth: the right secret in, everything else out', () => {
  const { entries } = parseRunners(ENTRY);
  const ok = authenticateRunner(`Bearer casarun1.ct105.${SECRET}`, entries);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.entry.accounts, ['personal']);
  assert.deepEqual(authenticateRunner(`Bearer casarun1.ct105.${'x'.repeat(48)}`, entries), { ok: false, reason: 'wrong secret', claimed: 'ct105' });
  assert.deepEqual(authenticateRunner(`Bearer casarun1.ghost.${SECRET}`, entries), { ok: false, reason: 'unknown runner', claimed: 'ghost' });
  assert.equal(authenticateRunner(undefined, entries).reason, 'no runner credential');
  assert.equal(authenticateRunner(`Bearer ${SECRET}`, entries).ok, false);
  assert.equal(authenticateRunner('Bearer casarun1.ct105.short', entries).ok, false);
});

test('the surface exists only with runners configured, and NEVER in fixture mode', () => {
  assert.equal(claudeAvailableFor(lookup({ CASA_CLAUDE_RUNNERS: ENTRY })), true);
  assert.equal(claudeAvailableFor(lookup({})), false);
  assert.equal(claudeAvailableFor(lookup({ CASA_CLAUDE_RUNNERS: 'garbage' })), false);
  assert.equal(claudeAvailableFor(lookup({ CASA_CLAUDE_RUNNERS: ENTRY, CASA_FIXTURE_FILE: '/app/config/fixture-states.json' })), false);
});

test('the demo carries no runner config, and the example policy keeps claude admin-only', () => {
  const compose = YAML.parse(readFileSync(join(root, 'docker-compose.yml'), 'utf8'));
  assert.equal(compose.services.demo.environment.CASA_CLAUDE_RUNNERS, undefined);
  assert.ok(compose.services.demo.environment.CASA_FIXTURE_FILE, 'demo is in fixture mode');
  const policy = YAML.parse(readFileSync(join(root, 'config', 'policy.example.yaml'), 'utf8'));
  assert.deepEqual(validatePolicy(policy), []);
  assert.equal(canSurface(policy, 'admin', 'claude').allow, true);
  assert.equal(canSurface(policy, 'member', 'claude').allow, false);
});

test('titles come from the first prompt, no model asked', () => {
  assert.equal(titleFrom('\n  fix the build\nthen more'), 'fix the build');
  assert.equal(titleFrom('x'.repeat(80)).length, 58);
  assert.equal(titleFrom(''), 'New session');
  assert.equal(b64len(Buffer.alloc(300).toString('base64')), 300);
});

test('files are served sandboxed; non-viewable types download', () => {
  const html = fileHeaders('text/html', 'page.html');
  assert.match(html['content-security-policy'], /^sandbox allow-scripts/);
  assert.doesNotMatch(html['content-security-policy'], /allow-same-origin/, 'an HTML file must never get casa\'s origin');
  assert.equal(html['x-content-type-options'], 'nosniff');
  assert.match(html['content-disposition'], /^inline/);
  assert.match(fileHeaders('application/zip', 'a.zip')['content-disposition'], /^attachment/);
  assert.match(fileHeaders('image/svg+xml', 'a"b.svg')['content-disposition'], /filename="a_b.svg"/);
});

// ------------------------------------------------------------- the hub ---

function fakePush() {
  const sent = [];
  return { sent, configured: () => true, devicesFor: () => ['tok1'], send: async (t, p) => { sent.push(p); return { status: 200, body: '' }; } };
}

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'casa-claude-'));
  const store = new ClaudeStore(dir);
  const audits = [];
  const push = fakePush();
  const { entries } = parseRunners(ENTRY);
  const hub = new ClaudeHub(store, entries, { push, audit: { log: (a) => audits.push(a) }, log: () => {}, signingSecret: 's3cret' });
  const wss = new WebSocketServer({ port: 0 });
  wss.on('connection', (ws, req) => {
    const a = authenticateRunner(req.headers.authorization, entries);
    if (!a.ok) { hub.noteRejected(a.claimed, a.reason, '127.0.0.1'); ws.close(); return; }
    hub.attachRunner(ws, a.entry, '127.0.0.1');
  });
  await new Promise((r) => wss.on('listening', r));
  const url = `ws://127.0.0.1:${wss.address().port}`;
  return { hub, store, audits, push, wss, url, close: () => wss.close() };
}

/** A runner that answers every request ok and records what it was asked. */
async function fakeRunner(url, { hello = {}, onReq } = {}) {
  const ws = new WebSocket(url, { headers: { Authorization: `Bearer casarun1.ct105.${SECRET}` } });
  const got = [];
  ws.on('message', (b) => {
    const f = JSON.parse(String(b));
    got.push(f);
    if (f.type === 'req') {
      const data = onReq ? onReq(f) : { ok: true };
      ws.send(JSON.stringify({ type: 'reply', rid: f.rid, ok: !(data instanceof Error), ...(data instanceof Error ? { error: data.message } : { data }) }));
    }
  });
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'hello', v: 1, runner: 'ct105', account: 'personal', machine: 'TESTBOX', projects: [{ name: 'proj', path: '/srv/proj' }], models: [], commands: [], live: [], ...hello }));
  await until(() => got.some((f) => f.type === 'welcome' || f.type === 'reject'));
  let n = 0;
  const ev = (sid, e) => { const id = `ev-${++n}-${Math.random()}`; ws.send(JSON.stringify({ type: 'ev', id, sid, ts: Date.now(), e })); return id; };
  return { ws, got, ev };
}

const phone = () => {
  const out = [];
  const ws = { readyState: 1, send: (s) => out.push(JSON.parse(s)), on: () => {} };
  return { ws, out };
};

test('handshake: a hello claiming another account is rejected and shown', async () => {
  const h = await setup();
  const r = await fakeRunner(h.url, { hello: { account: 'work' } });
  assert.ok(r.got.some((f) => f.type === 'reject'));
  assert.equal(h.hub.overview().runners[0].online, false);
  assert.match(h.hub.overview().rejected[0].reason, /claims account work/);
  r.ws.close(); h.close();
});

test('handshake: a wrong secret is refused before anything, and listed', async () => {
  const h = await setup();
  const ws = new WebSocket(h.url, { headers: { Authorization: `Bearer casarun1.ct105.${'z'.repeat(40)}` } });
  await new Promise((r) => ws.on('close', r));
  assert.equal(h.hub.overview().rejected[0].reason, 'wrong secret');
  assert.equal(h.audits.at(-1).decision, 'deny');
  h.close();
});

test('a session end to end: start, events, index, approval, answer, turn, push', async () => {
  const h = await setup();
  const r = await fakeRunner(h.url);
  assert.equal(h.hub.overview().runners[0].online, true);
  const p = phone();
  h.hub.attachPhone(p.ws, { user: 'devon', role: 'admin' });

  const row = await h.hub.start({ runner: 'ct105', project: 'proj', text: 'say hi\nplease', owner: 'devon' });
  assert.equal(row.title, 'say hi');
  assert.equal(row.cwd, '/srv/proj');
  assert.equal(row.account, 'personal');
  const req = r.got.find((f) => f.type === 'req' && f.op === 'start');
  assert.equal(req.args.sid, row.id);
  assert.equal(req.args.title, 'say hi');
  assert.deepEqual(req.args.content, [{ type: 'text', text: 'say hi\nplease' }]);

  r.ev(row.id, { k: 'account', tokenSource: 'CLAUDE_CODE_OAUTH_TOKEN', apiKeySource: 'none' });
  r.ev(row.id, { k: 'init', model: 'claude-x', mode: 'default', apiKeySource: 'none' });
  const askId = r.ev(row.id, { k: 'ask', rid: 'rid-1', tool: 'Bash', input: { command: 'touch x' } });
  r.ev(row.id, { k: 'status', status: 'waiting' });
  await until(() => h.store.get(row.id).status === 'waiting');
  let s = h.store.get(row.id);
  assert.equal(s.pending, 1);
  assert.equal(s.api_key_source, 'none');
  assert.equal(s.model, 'claude-x');
  await until(() => r.got.some((f) => f.type === 'ack' && f.ids.includes(askId)));
  assert.equal(h.push.sent.length, 1, 'one push for the approval');
  assert.match(h.push.sent[0].aps.alert.body, /wants to use Bash: touch x/);
  assert.equal(h.push.sent[0].casa_url, `casa://claude/${row.id}`);

  // A replayed frame (the runner's outbox after a reconnect) is stored once.
  r.ws.send(JSON.stringify({ type: 'ev', id: askId, sid: row.id, ts: Date.now(), e: { k: 'ask', rid: 'rid-1', tool: 'Bash', input: {} } }));
  await new Promise((x) => setTimeout(x, 50));
  assert.equal(h.store.events(row.id).filter((x) => x.e.k === 'ask').length, 1);

  await h.hub.answer(h.store.get(row.id), 'rid-1', { behavior: 'allow' });
  assert.ok(r.got.some((f) => f.op === 'answer' && f.args.rid === 'rid-1'));
  await assert.rejects(() => h.hub.answer(h.store.get(row.id), 'rid-nope', { behavior: 'allow' }), /no longer waiting/);
  r.ev(row.id, { k: 'answered', rid: 'rid-1', behavior: 'allow', by: 'phone' });
  r.ev(row.id, { k: 'text', text: 'Hi' });
  r.ev(row.id, { k: 'turn', subtype: 'success', cost: 0.01, usage: { input: 100, output: 20 } });
  r.ev(row.id, { k: 'status', status: 'idle' });
  await until(() => h.store.get(row.id).status === 'idle');
  s = h.store.get(row.id);
  assert.equal(s.pending, 0);
  assert.equal(s.cost_usd, undefined, 'no cost in the index: on a subscription it is not spend');
  assert.equal(s.tokens_out, 20);
  assert.equal(h.push.sent.length, 1, 'finishing a turn pushes nothing (claude-push-policy.ts)');

  // Replay: everything, in order, from seq 0 — and from a midpoint.
  const all = h.store.events(row.id);
  assert.deepEqual(all.map((x) => x.e.k), ['user', 'account', 'init', 'ask', 'status', 'answered', 'text', 'turn', 'status']);
  assert.deepEqual(all.map((x) => x.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.equal(h.store.events(row.id, 6)[0].e.k, 'text');
  // The phone got index updates even while not focused on the session.
  assert.ok(p.out.some((f) => f.type === 'session' && f.session.id === row.id));
  assert.equal(p.out.some((f) => f.type === 'ev'), false, 'events only to a phone focused on that session');
  r.ws.close(); h.close();
});

test('no push while Devon is looking at the session', async () => {
  const h = await setup();
  const r = await fakeRunner(h.url);
  const row = await h.hub.start({ runner: 'ct105', project: 'proj', text: 'x', owner: 'devon' });
  const p = phone();
  h.hub.attachPhone(p.ws, { user: 'devon', role: 'admin' });
  // focus is set by the phone's own frame
  const handlers = {};
  const ws2 = { readyState: 1, send: (s) => p.out.push(JSON.parse(s)), on: (ev, fn) => { handlers[ev] = fn; } };
  h.hub.attachPhone(ws2, { user: 'devon', role: 'admin' });
  handlers.message(JSON.stringify({ type: 'focus', sid: row.id, visible: true }));
  r.ev(row.id, { k: 'ask', rid: 'r', tool: 'Bash', input: {} });
  await until(() => h.store.get(row.id).pending === 1);
  await new Promise((x) => setTimeout(x, 20));
  assert.equal(h.push.sent.length, 0);
  assert.ok(p.out.some((f) => f.type === 'ev' && f.e.k === 'ask'), 'the focused phone got the event live');
  r.ws.close(); h.close();
});

test('FORCED FAULT relayed: the session is marked fault, audited, pushed, and refuses follow-ups', async () => {
  const h = await setup();
  const r = await fakeRunner(h.url);
  const row = await h.hub.start({ runner: 'ct105', project: 'proj', text: 'say hi', owner: 'devon' });
  r.ev(row.id, { k: 'fault', code: 'api_key_in_use', detail: 'Claude Code reports apiKeySource=ANTHROPIC_API_KEY' });
  await until(() => h.store.get(row.id).status === 'fault');
  assert.match(h.store.get(row.id).fault, /^api_key_in_use: .*ANTHROPIC_API_KEY/);
  assert.ok(h.audits.some((a) => a.method === 'claude.fault' && a.decision === 'deny'));
  assert.match(h.push.sent.at(-1).aps.alert.title, /billing guard/);
  await assert.rejects(() => h.hub.send(h.store.get(row.id), { text: 'again', by: 'devon' }), /billing guard/);
  r.ws.close(); h.close();
});

test('a runner preflight fault in its hello refuses new sessions', async () => {
  const h = await setup();
  const r = await fakeRunner(h.url, { hello: { fault: { code: 'api_key_in_use', detail: 'x' } } });
  assert.equal(h.hub.overview().runners[0].fault.code, 'api_key_in_use');
  await assert.rejects(() => h.hub.start({ runner: 'ct105', project: 'proj', text: 'x', owner: 'devon' }), /preflight fault/);
  r.ws.close(); h.close();
});

test('offline: history stays readable, a follow-up is HELD (queued, shown as such; test/held-messages.test.mjs), a new session is refused', async () => {
  const h = await setup();
  const r = await fakeRunner(h.url);
  const row = await h.hub.start({ runner: 'ct105', project: 'proj', text: 'x', owner: 'devon' });
  r.ev(row.id, { k: 'text', text: 'hello' });
  await until(() => h.store.events(row.id).length === 2);
  r.ws.close();
  await until(() => !h.hub.online('ct105'));
  const before = h.store.events(row.id).length;
  assert.deepEqual(await h.hub.send(h.store.get(row.id), { text: 'are you there', by: 'devon' }), { queued: true });
  assert.deepEqual(h.store.events(row.id).slice(before).map((x) => [x.e.k, x.e.text]), [['user', 'are you there'], ['note', 'Queued: delivers when TESTBOX reconnects (TESTBOX is offline)']], 'recorded as queued, not as sent');
  assert.equal(h.store.events(row.id)[1].e.text, 'hello', 'history still served');
  await assert.rejects(() => h.hub.start({ runner: 'ct105', project: 'proj', text: 'x', owner: 'devon' }), /offline/);
  h.close();
});

test('reconnect: a runner that came back without the session marks it lost and expires its approvals', async () => {
  const h = await setup();
  const r = await fakeRunner(h.url);
  const row = await h.hub.start({ runner: 'ct105', project: 'proj', text: 'x', owner: 'devon' });
  const idle = await h.hub.start({ runner: 'ct105', project: 'proj', text: 'y', owner: 'devon' });
  r.ev(row.id, { k: 'ask', rid: 'gone', tool: 'Bash', input: {} });
  r.ev(row.id, { k: 'status', status: 'waiting' });
  r.ev(idle.id, { k: 'status', status: 'idle' });
  await until(() => h.store.get(row.id).status === 'waiting' && h.store.get(idle.id).status === 'idle');
  r.ws.close();
  await until(() => !h.hub.online('ct105'));
  // Still waiting while the runner is merely away — it may come back with it.
  assert.equal(h.store.get(row.id).pending, 1);
  const r2 = await fakeRunner(h.url, { hello: { live: [] } });
  await until(() => h.store.get(row.id).status === 'lost');
  assert.equal(h.store.get(row.id).pending, 0);
  assert.equal(h.store.get(idle.id).status, 'done', 'an idle session is simply closed, not lost');
  assert.ok(h.store.events(row.id).some((x) => x.e.k === 'answered' && x.e.by === 'lost'));
  r2.ws.close(); h.close();
});

test('reconnect: a runner still holding the approval keeps it pending', async () => {
  const h = await setup();
  const r = await fakeRunner(h.url);
  const row = await h.hub.start({ runner: 'ct105', project: 'proj', text: 'x', owner: 'devon' });
  r.ev(row.id, { k: 'ask', rid: 'kept', tool: 'Bash', input: {} });
  r.ev(row.id, { k: 'status', status: 'waiting' });
  await until(() => h.store.get(row.id).pending === 1);
  r.ws.close();
  await until(() => !h.hub.online('ct105'));
  const r2 = await fakeRunner(h.url, { hello: { live: [{ sid: row.id, status: 'waiting', asks: [{ rid: 'kept' }] }] } });
  await new Promise((x) => setTimeout(x, 30));
  assert.equal(h.store.get(row.id).status, 'waiting');
  assert.deepEqual(h.store.pending(row.id).map((a) => a.rid), ['kept']);
  r2.ws.close(); h.close();
});

test('files: stored from the runner, decorated with a signed URL; images from the phone become blocks', async () => {
  const h = await setup();
  const r = await fakeRunner(h.url);
  const row = await h.hub.start({ runner: 'ct105', project: 'proj', text: 'look', images: [{ mime: 'image/png', data: Buffer.from('png!').toString('base64') }], owner: 'devon' });
  const start = r.got.find((f) => f.op === 'start');
  assert.equal(start.args.content[0].type, 'image');
  assert.equal(start.args.content[0].source.media_type, 'image/png');
  const user = h.store.events(row.id)[0].e;
  assert.equal(user.images.length, 1);
  assert.match(h.hub.decorate(user).images_meta[0].url, /^\/api\/v1\/s\/cfile\/[0-9a-f-]{36}\?exp=\d+&sig=/);

  const fid = '44444444-4444-4444-8444-444444444444';
  r.ws.send(JSON.stringify({ type: 'file', id: 'f1', fid, sid: row.id, name: 'shot.png', mime: 'image/png', data: Buffer.from('PNG').toString('base64') }));
  r.ev(row.id, { k: 'show', fid, name: 'shot.png', mime: 'image/png', caption: 'here' });
  await until(() => h.store.events(row.id).some((x) => x.e.k === 'show'));
  const show = h.hub.decorate(h.store.events(row.id).find((x) => x.e.k === 'show').e);
  assert.equal(show.file.name, 'shot.png');
  assert.equal(readFileSync(join(h.store.filesDir, fid), 'utf8'), 'PNG');
  r.ws.close(); h.close();
});

test('attachments are bounded', () => {
  const hub = new ClaudeHub(new ClaudeStore(mkdtempSync(join(tmpdir(), 'casa-c-'))), [], { push: null, audit: null, log: () => {}, signingSecret: '' });
  assert.equal(hub.validateAttachments([{ mime: 'image/png', data: 'AAAA' }], []), null);
  assert.match(hub.validateAttachments([{ mime: 'image/tiff', data: 'AAAA' }]), /unsupported/);
  assert.match(hub.validateAttachments([{ mime: 'image/png', data: 'A'.repeat(8 * 1024 * 1024) }]), /5 MB/);
  assert.match(hub.validateAttachments([], Array(6).fill({ name: 'a', data: '' })), /at most 5/);
});

test('a runner may only write events into its own sessions', async () => {
  const h = await setup();
  const r = await fakeRunner(h.url);
  h.store.create({ id: '55555555-5555-4555-8555-555555555555', runner: 'work-pc', account: 'work', machine: 'W', project: 'p', cwd: '/p', title: 't', status: 'idle', mode: 'default', model: null, owner: 'devon', created_at: 1, last_activity: 1, fault: null, detail: null, tokens_in: 0, tokens_out: 0, origin: 'casa', api_key_source: null, archived: 0 });
  r.ev('55555555-5555-4555-8555-555555555555', { k: 'text', text: 'injected' });
  await new Promise((x) => setTimeout(x, 50));
  assert.equal(h.store.events('55555555-5555-4555-8555-555555555555').length, 0);
  r.ws.close(); h.close();
});

test('handshake: an unknown protocol version is refused by name', async () => {
  const h = await setup();
  const r = await fakeRunner(h.url, { hello: { v: 2 } });
  assert.ok(r.got.some((f) => f.type === 'reject' && /protocol v2/.test(f.reason)));
  assert.equal(h.hub.overview().runners[0].online, false);
  r.ws.close(); h.close();
});

test('usage: windows from hello and usage frames; a row per rate-limit event and per turn, none of it money', async () => {
  const h = await setup();
  const w1 = { five_hour: { utilization: 0.07, resetsAt: 1, status: 'allowed' }, seven_day: { utilization: 0.74, resetsAt: 2, status: 'allowed' } };
  const r = await fakeRunner(h.url, { hello: { usage: { windows: w1, at: 1000 } } });
  const acctUsage = () => h.hub.overview().runners[0].accounts.find((a) => a.name === 'personal').usage;
  assert.deepEqual(acctUsage(), { windows: w1, at: 1000 });
  r.ws.send(JSON.stringify({ type: 'usage', account: 'personal', windows: { five_hour: { utilization: 0.1, resetsAt: 3, status: 'allowed' } }, at: 2000 }));
  await until(() => acctUsage().at === 2000);
  const row = await h.hub.start({ runner: 'ct105', project: 'proj', text: 'x', owner: 'devon' });
  r.ev(row.id, { k: 'limit', info: { status: 'allowed', overage: false }, windows: w1 });
  r.ev(row.id, { k: 'limit', info: { status: 'allowed_warning', overage: false }, windows: w1 });
  r.ev(row.id, { k: 'turn', subtype: 'success', usage: { input: 1, output: 2, cache_read: 3, cache_write: 4 }, turns: 2, ms: 9, api_ms: 8, models: ['m1'], relative_weight: 0.25 });
  await until(() => h.store.db.prepare('SELECT COUNT(*) n FROM claude_turns').get().n === 1);
  const rl = h.store.db.prepare('SELECT * FROM claude_ratelimits ORDER BY id').all();
  assert.equal(rl.length, 2, 'every snapshot is a row, not just the latest');
  assert.equal(rl[0].seven_day_util, 0.74);
  assert.equal(rl[1].status, 'allowed_warning');
  const t = h.store.db.prepare('SELECT * FROM claude_turns').get();
  assert.deepEqual([t.account, t.models, t.input_tokens, t.cache_creation_tokens, t.duration_api_ms, t.relative_weight], ['personal', '["m1"]', 1, 4, 8, 0.25]);
  const cols = h.store.db.prepare("SELECT name FROM pragma_table_info('claude_turns')").all().map((c) => c.name);
  assert.equal(cols.some((c) => /usd|cost|price/i.test(c)), false, 'nothing that reads as money');
  const scols = h.store.db.prepare("SELECT name FROM pragma_table_info('claude_sessions')").all().map((c) => c.name);
  assert.equal(scols.some((c) => /usd|cost/i.test(c)), false);
  for (const c of ['kind', 'name', 'description']) assert.ok(scols.includes(c), `claude_sessions.${c} reserved for named agents`);
  r.ws.close(); h.close();
});

test('take-over over HTTP: re-checked on the runner, history copied in without side effects, then resumable', async () => {
  const { default: Fastify } = await import('fastify');
  const { registerClaudeRoutes, HISTORY_KINDS } = await import('../dist/claude-routes.js');
  const { hub, store, close, url } = await setup();
  const TID = '44444444-4444-4444-8444-444444444444';
  const asked = [];
  let live = false;
  const r = await fakeRunner(url, { onReq: (f) => {
    asked.push(f.op);
    if (f.op === 'takeover_check') return live ? new Error('refused: that session may still be live elsewhere (running as pid 7)') : { ok: true };
    if (f.op === 'external_read') return { live: false, events: [
      { k: 'user', text: 'fix the lights' }, { k: 'text', text: 'On it.' },
      { k: 'tool', id: 't1', name: 'Bash', input: { command: 'ls' } }, { k: 'result', id: 't1', text: 'ok', files: ['not-ours'] },
      { k: 'ask', rid: 'old', tool: 'Bash' }, { k: 'status', status: 'running' }, { k: 'turn', subtype: 'success', usage: { output: 9 } }, { k: 'init', model: 'x' },
    ] };
    return { ok: true };
  } });
  const app = Fastify();
  app.addHook('preHandler', async (req) => { req.principal = { user: 'devon', role: 'admin', device: 'test' }; });
  registerClaudeRoutes(app, { hub, policy: { surfaces: { claude: { roles: ['admin'] } } }, audit: { log: () => {} }, signingSecret: 's3cret' });
  const take = (body) => app.inject({ method: 'POST', url: `/api/v1/claude/external/ct105/${TID}/takeover`, payload: body });

  assert.equal((await take({ cwd: '/srv/proj' })).statusCode, 400, 'never without an explicit confirm');
  assert.equal((await take({ confirm: true, cwd: '/elsewhere' })).statusCode, 400, 'only inside a project');
  live = true;
  const refused = await take({ confirm: true, cwd: '/srv/proj/sub', title: 'Lights' });
  assert.equal(refused.statusCode, 422);
  assert.match(refused.json().detail, /may still be live/);
  assert.ok(!store.get(TID), 'a live one is never adopted');

  live = false;
  const ok = await take({ confirm: true, cwd: '/srv/proj/sub', title: 'Lights' });
  assert.equal(ok.statusCode, 200);
  const row = store.get(TID);
  assert.equal(row.origin, 'takeover');
  assert.equal(row.project, 'proj');
  assert.equal(row.status, 'done', 'history changed nothing about the session');
  assert.equal(row.tokens_out, 0);
  assert.deepEqual(store.pending(TID), []);
  const kinds = store.events(TID).map((x) => x.e.k);
  assert.deepEqual(kinds, ['user', 'text', 'tool', 'result', 'note']);
  assert.ok(kinds.every((k) => HISTORY_KINDS.has(k)));
  assert.deepEqual(store.events(TID)[3].e.files, [], 'file ids from elsewhere are dropped');
  assert.match(store.events(TID)[4].e.text, /from a terminal on TESTBOX/);
  assert.deepEqual(asked.filter((o) => o !== 'takeover_check'), ['external_read']);
  assert.equal((await take({ confirm: true, cwd: '/srv/proj' })).statusCode, 409, 'once only');

  // The first send still asks the runner to re-check: the take-over flag rides along.
  await hub.send(store.get(TID), { text: 'carry on', by: 'devon' });
  await until(() => r.got.some((f) => f.type === 'req' && f.op === 'send'));
  assert.equal(r.got.find((f) => f.op === 'send').args.takeover, true);
  r.ws.close(); await app.close(); close();
});

test('default permission mode: bypass unless Devon picks; a runner may override; pinned when chosen', async () => {
  const h = await setup();
  const r = await fakeRunner(h.url);
  const a = await h.hub.start({ runner: 'ct105', project: 'proj', text: 'x', owner: 'devon' });
  assert.equal(a.mode, 'bypassPermissions');
  assert.equal(h.store.get(a.id).mode_pinned, 0);
  assert.equal(r.got.find((f) => f.op === 'start' && f.args.sid === a.id).args.mode, 'bypassPermissions');
  const b = await h.hub.start({ runner: 'ct105', project: 'proj', text: 'y', owner: 'devon', mode: 'default' });
  assert.equal(b.mode, 'default');
  assert.equal(h.store.get(b.id).mode_pinned, 1, 'Ask picked on purpose is pinned');
  const c = await h.hub.start({ runner: 'ct105', project: 'proj', text: 'z', owner: 'devon', mode: 'bypassPermissions' });
  assert.equal(h.store.get(c.id).mode_pinned, 0, 'picking the default is not a pin');
  assert.equal(h.hub.overview().runners[0].default_mode, 'bypassPermissions');
  r.ws.close();
  await until(() => !h.hub.online('ct105'));
  const r2 = await fakeRunner(h.url, { hello: { defaultMode: 'plan' } });
  assert.equal(h.hub.defaultModeFor('ct105'), 'plan', "the runner's own config wins over casa's");
  const d = await h.hub.start({ runner: 'ct105', project: 'proj', text: 'w', owner: 'devon' });
  assert.equal(d.mode, 'plan');
  r2.ws.close(); h.close();
});

test('existing sessions on the OLD default move to the new one at hello; pinned, workers and faults stay', async () => {
  const h = await setup();
  const now = Date.now();
  const mk = (id, extra = {}) => h.store.create({ id, runner: 'ct105', account: 'personal', machine: 'T', project: 'proj', cwd: '/srv/proj',
    title: id, status: 'done', mode: 'default', model: null, owner: 'devon', created_at: now, last_activity: now, fault: null, detail: null,
    tokens_in: 0, tokens_out: 0, origin: 'casa', api_key_source: null, archived: 0, ...extra });
  const OLD = '10000000-0000-4000-8000-000000000001', LIVE = '10000000-0000-4000-8000-000000000002';
  const PIN = '10000000-0000-4000-8000-000000000003', WORKER = '10000000-0000-4000-8000-000000000004';
  const FAULT = '10000000-0000-4000-8000-000000000005', OTHER = '10000000-0000-4000-8000-000000000006';
  mk(OLD); mk(LIVE, { status: 'idle' }); mk(PIN); h.store.update(PIN, { mode_pinned: 1 });
  const MGR = '10000000-0000-4000-8000-000000000007';
  mk(MGR, { role: 'manager', root_id: MGR }); h.store.update(MGR, { mode_pinned: 1 });
  mk(WORKER, { parent_id: OLD, root_id: OLD, role: 'worker' }); mk(FAULT, { status: 'fault' }); mk(OTHER, { runner: 'workpc' });
  const r = await fakeRunner(h.url, { hello: { live: [{ sid: LIVE, status: 'idle', mode: 'default' }] } });
  await until(() => h.store.get(OLD).mode === 'bypassPermissions' && r.got.some((f) => f.op === 'mode'));
  const m = r.got.find((f) => f.op === 'mode');
  assert.deepEqual([m.args.sid, m.args.mode], [LIVE, 'bypassPermissions'], 'the live process is switched now, not at its next resume');
  r.ev(LIVE, { k: 'mode', mode: 'bypassPermissions' });
  await until(() => h.store.get(LIVE).mode === 'bypassPermissions');
  assert.equal(r.got.filter((f) => f.op === 'mode').length, 1, 'only the live one needs the runner');
  assert.equal(h.store.get(PIN).mode, 'default', 'Devon chose Ask: left alone');
  await until(() => h.store.get(MGR).mode === 'bypassPermissions');
  assert.equal(h.store.get(MGR).mode, 'bypassPermissions', 'a manager never prompts: moved even when pinned');
  assert.equal(h.store.get(WORKER).mode, 'default', 'team members below the top are not touched');
  assert.equal(h.store.get(FAULT).mode, 'default');
  assert.equal(h.store.get(OTHER).mode, 'default', "another runner's sessions wait for that runner's hello");
  assert.ok(h.store.events(OLD).some((x) => x.e.k === 'note' && /new default/.test(String(x.e.text))), 'the switch is visible in the session');
  r.ws.close(); h.close();
});

test('the mode picker pins a session; "always" is no longer passed through', async () => {
  const { default: Fastify } = await import('fastify');
  const { registerClaudeRoutes } = await import('../dist/claude-routes.js');
  const { hub, store, close, url } = await setup();
  const r = await fakeRunner(url, { onReq: (f) => (f.op === 'mode' ? { live: true, mode: f.args.mode } : { ok: true }) });
  const app = Fastify();
  app.addHook('preHandler', async (req) => { req.principal = { user: 'devon', role: 'admin', device: 'test' }; });
  registerClaudeRoutes(app, { hub, policy: { surfaces: { claude: { roles: ['admin'] } } }, audit: { log: () => {} }, signingSecret: 's3cret' });
  const row = await hub.start({ runner: 'ct105', project: 'proj', text: 'x', owner: 'devon' });
  assert.equal(store.get(row.id).mode_pinned, 0);
  const res = await app.inject({ method: 'POST', url: `/api/v1/claude/sessions/${row.id}/mode`, payload: { mode: 'default' } });
  assert.equal(res.statusCode, 200);
  assert.equal(store.get(row.id).mode_pinned, 1);
  r.ev(row.id, { k: 'ask', rid: 'rid-9', tool: 'AskUserQuestion', input: { questions: [] } });
  await until(() => store.pendingRids(row.id).includes('rid-9'));
  await app.inject({ method: 'POST', url: `/api/v1/claude/sessions/${row.id}/answer`, payload: { rid: 'rid-9', behavior: 'allow', always: true } });
  const ans = r.got.find((f) => f.op === 'answer');
  assert.equal(ans.args.answer.always, undefined);
  r.ws.close(); await app.close(); close();
});

// ---------------------------------------------------------- push pruning ---

async function pushOutcome(results) {
  const forgotten = [];
  const push = { configured: () => true, devicesFor: () => Object.keys(results), forget: (t) => { forgotten.push(t); return true; }, send: async (t) => results[t] };
  const hub = new ClaudeHub(new ClaudeStore(mkdtempSync(join(tmpdir(), 'casa-c-'))), [], { push, audit: null, log: () => {}, signingSecret: '' });
  await hub.notify({ id: 'x', owner: 'devon', title: 't', role: null, parent_id: null, kind: 'session' }, 'waiting', {});
  return { forgotten, stats: hub.pushStats };
}

test('push: BadDeviceToken is pruned and leaves no sticky error', async () => {
  const { forgotten, stats } = await pushOutcome({ dead: { status: 400, body: '{"reason":"BadDeviceToken"}' }, good: { status: 200, body: '' } });
  assert.deepEqual(forgotten, ['dead']);
  assert.equal(stats.pruned, 1);
  assert.equal(stats.failed, 0);
  assert.equal(stats.last_error, null);
});

test('push: 410 Unregistered is pruned', async () => {
  const { forgotten, stats } = await pushOutcome({ gone: { status: 410, body: '{"reason":"Unregistered"}' } });
  assert.deepEqual(forgotten, ['gone']);
  assert.equal(stats.pruned, 1);
  assert.equal(stats.last_error, null);
});

test('push: 403 and TopicDisallowed are kept and stay visible', async () => {
  const { forgotten, stats } = await pushOutcome({ a: { status: 403, body: '{"reason":"InvalidProviderToken"}' }, b: { status: 400, body: '{"reason":"TopicDisallowed"}' } });
  assert.deepEqual(forgotten, []);
  assert.equal(stats.failed, 2);
  assert.match(stats.last_error, /TopicDisallowed/);
});

test('an attachment alone is a message: a file with no text starts and sends; nothing at all is refused, saying why', async () => {
  const { default: Fastify } = await import('fastify');
  const { registerClaudeRoutes } = await import('../dist/claude-routes.js');
  const { hub, close, url } = await setup();
  const r = await fakeRunner(url, { onReq: (f) => (f.op === 'upload' ? { path: `/srv/proj/.casa-uploads/${f.args.name}` } : { ok: true }) });
  const app = Fastify();
  app.addHook('preHandler', async (req) => { req.principal = { user: 'devon', role: 'admin', device: 'test' }; });
  registerClaudeRoutes(app, { hub, policy: { surfaces: { claude: { roles: ['admin'] } } }, audit: { log: () => {} }, signingSecret: 's3cret' });
  try {
  const post = (u, payload) => app.inject({ method: 'POST', url: u, payload });
  const csv = { name: 'back-pressure.csv', data: Buffer.from('a,b\n1,2\n').toString('base64') };

  const none = await post('/api/v1/claude/sessions', { runner: 'ct105', project: 'proj', text: '  ' });
  assert.equal(none.statusCode, 400);
  assert.equal(none.json().error, 'empty_prompt');
  assert.ok(none.json().detail, 'the refusal says why, for the banner');

  const started = await post('/api/v1/claude/sessions', { runner: 'ct105', project: 'proj', text: '', files: [csv] });
  assert.equal(started.statusCode, 200, started.body);
  const sid = started.json().id;
  assert.equal(started.json().title, 'back-pressure.csv', 'named after the file, not "New session"');
  const start = r.got.find((f) => f.op === 'start' && f.args.sid === sid);
  const txt = start.args.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  assert.match(txt, /attached a file: \/srv\/proj\/\.casa-uploads\/back-pressure\.csv/, 'Claude is told where the file is');

  hub.store.update(sid, { status: 'idle' });
  const n = r.got.length;
  const sent = await post(`/api/v1/claude/sessions/${sid}/message`, { text: '', files: [csv] });
  assert.equal(sent.statusCode, 200, sent.body);
  const ups = r.got.slice(n).filter((f) => f.op === 'upload');
  assert.equal(ups.length, 1, 'the file went to the machine');
  const emptyMsg = await post(`/api/v1/claude/sessions/${sid}/message`, { text: '' });
  assert.equal(emptyMsg.statusCode, 400);
  assert.equal(emptyMsg.json().error, 'empty_prompt');
  const imgOnly = await post(`/api/v1/claude/sessions/${sid}/message`, { images: [{ mime: 'image/png', data: Buffer.from('png').toString('base64') }] });
  assert.equal(imgOnly.statusCode, 200, imgOnly.body);
  } finally { await app.close(); r.ws.close(); close(); }
});
