/*
 * Manager default model: a manager started with no model gets Opus (row and
 * the runner's start request); an explicit model wins; a plain session and
 * workers are untouched. Same fake-runner harness as claude-needs.test.mjs.
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { WebSocketServer, WebSocket } from 'ws';
import { DEFAULT_MANAGER_MODEL, successorModel, ClaudeHub, ClaudeStore, authenticateRunner, parseRunners, secretHash } from '../dist/claude.js';

const SECRET = 'r'.repeat(48);
const ENTRY = `ct105:personal:${secretHash(SECRET)}`;
const until = async (p, ms = 3000) => { const t = Date.now(); while (!p()) { if (Date.now() - t > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 5)); } };
const closers = [];
after(() => { for (const c of closers) c(); });

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'casa-needs-'));
  const store = new ClaudeStore(dir);
  const { entries } = parseRunners(ENTRY);
  const hub = new ClaudeHub(store, entries, { push: null, audit: { log: () => {} }, log: () => {}, signingSecret: 's3cret' });
  const wss = new WebSocketServer({ port: 0 });
  wss.on('connection', (ws, req) => { const a = authenticateRunner(req.headers.authorization, entries); if (!a.ok) { ws.close(); return; } hub.attachRunner(ws, a.entry, '127.0.0.1'); });
  await new Promise((r) => wss.on('listening', r));
  closers.push(() => { for (const c of wss.clients) c.terminate(); wss.close(); });
  const ws = new WebSocket(`ws://127.0.0.1:${wss.address().port}`, { headers: { Authorization: `Bearer casarun1.ct105.${SECRET}` } });
  const got = [];
  ws.on('message', (b) => { const f = JSON.parse(String(b)); got.push(f); if (f.type === 'req') ws.send(JSON.stringify({ type: 'reply', rid: f.rid, ok: true, data: { ok: true } })); });
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'hello', v: 1, runner: 'ct105', account: 'personal', machine: 'TESTBOX', projects: [{ name: 'proj', path: '/srv/proj' }, { name: 'other', path: '/srv/other' }], models: [], commands: [], live: [], features: ['team1'] }));
  await until(() => got.some((f) => f.type === 'welcome'));
  let n = 0;
  const ev = async (sid, e) => { const fid = `f-${++n}`; ws.send(JSON.stringify({ id: fid, type: 'ev', sid, ts: Date.now(), e })); await until(() => got.some((f) => f.type === 'ack' && f.ids.includes(fid))); };
  const spawn = async (sid, parent, root) => { const fid = `s-${++n}`; ws.send(JSON.stringify({ id: fid, type: 'spawn', sid, parent, root, depth: 1, role: 'worker', project: 'proj', cwd: '/wt/x', title: 'w', task: 't', model: 'haiku', scope: [], ts: Date.now() })); await until(() => got.some((f) => f.type === 'ack' && f.ids.includes(fid))); };
  return { hub, store, got };
}
const startArgs = (h, sid) => h.got.find((f) => f.type === 'req' && f.op === 'start' && f.args.sid === sid).args;

test('a manager started with no model defaults to Opus; an explicit model wins; a plain session stays default', async () => {
  assert.equal(DEFAULT_MANAGER_MODEL, 'opus');
  const h = await setup();
  const m = await h.hub.start({ runner: 'ct105', project: 'proj', text: 'lead', owner: 'devon', manager: true });
  assert.equal(h.store.get(m.id).model, 'opus');
  assert.equal(startArgs(h, m.id).model, 'opus');
  const x = await h.hub.start({ runner: 'ct105', project: 'other', text: 'lead', owner: 'devon', manager: true, model: 'sonnet' });
  assert.equal(h.store.get(x.id).model, 'sonnet');
  assert.equal(startArgs(h, x.id).model, 'sonnet');
  const p = await h.hub.start({ runner: 'ct105', project: 'proj', text: 'hi', owner: 'devon' });
  assert.equal(h.store.get(p.id).model, null);
  assert.equal(startArgs(h, p.id).model, null);
});

test('a rotated manager does not inherit Fable; other choices carry over', async () => {
  assert.equal(successorModel('claude-fable-5-2'), 'opus');
  assert.equal(successorModel('sonnet'), 'sonnet');
  assert.equal(successorModel(null), null);
  const h = await setup();
  const m = await h.hub.start({ runner: 'ct105', project: 'proj', text: 'lead', owner: 'devon', manager: true, model: 'fable' });
  assert.equal(h.store.get(m.id).model, 'fable');   // Devon's own pick stands
  const next = '11111111-2222-3333-4444-555555555555';
  h.hub.onSpawn({ entry: { id: 'ct105' } }, { sid: next, rotate_of: m.id, model: 'fable', ts: Date.now() });
  assert.equal(h.store.get(next).model, 'opus');
});
