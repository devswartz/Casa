/*
 * Two processes holding one runner's secret (seen on the Work PC 2026-12-01:
 * an old launcher loop kept a second runner alive after the switch to the
 * supervisor). They used to replace each other every second and every
 * session went "lost". casa now keeps the live first instance and refuses the
 * second with 4009, visibly; a silent old socket is still replaced.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';
import { ClaudeHub, ClaudeStore, authenticateRunner, parseRunners, secretHash, DUPLICATE_MS } from '../dist/claude.js';

const SECRET = 'd'.repeat(48);
const until = async (p, ms = 3000) => { const t = Date.now(); while (!p()) { if (Date.now() - t > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 5)); } };

async function setup() {
  const store = new ClaudeStore(mkdtempSync(join(tmpdir(), 'casa-dup-')));
  const { entries } = parseRunners(`ct105:personal:${secretHash(SECRET)}`);
  const hub = new ClaudeHub(store, entries, { push: null, audit: { log: () => {} }, log: () => {}, signingSecret: 's', duplicateProbeMs: 300 });
  const wss = new WebSocketServer({ port: 0 });
  wss.on('connection', (ws, req) => { const a = authenticateRunner(req.headers.authorization, entries); if (!a.ok) { ws.close(); return; } hub.attachRunner(ws, a.entry, '127.0.0.1'); });
  await new Promise((r) => wss.on('listening', r));
  const url = `ws://127.0.0.1:${wss.address().port}`;
  const connect = () => {
    const ws = new WebSocket(url, { headers: { Authorization: `Bearer casarun1.ct105.${SECRET}` } });
    const c = { ws, closed: null };
    ws.on('close', (code, reason) => { c.closed = { code, reason: String(reason) }; });
    return c;
  };
  return { hub, connect, close: () => wss.close() };
}

test('a second live instance of one runner is refused with 4009 and shown; the first keeps its connection', async () => {
  const h = await setup();
  const a = h.connect();
  await until(() => a.ws.readyState === WebSocket.OPEN && h.hub.runners.get('ct105'));
  const first = h.hub.runners.get('ct105');
  const b = h.connect();
  await until(() => b.closed);
  assert.equal(b.closed.code, 4009);
  assert.equal(a.closed, null, 'the working instance was not touched');
  assert.equal(h.hub.runners.get('ct105'), first);
  assert.match(h.hub.rejected[0].reason, /second instance of runner ct105/);
  a.ws.close(); h.close();
});

test('a silent old connection (half-open) is still replaced, so a real reconnect is never locked out', async () => {
  const h = await setup();
  const a = h.connect();
  await until(() => a.ws.readyState === WebSocket.OPEN && h.hub.runners.get('ct105'));
  h.hub.runners.get('ct105').heard = Date.now() - DUPLICATE_MS - 1000; // nothing heard for over a minute
  const b = h.connect();
  await until(() => a.closed);
  assert.equal(a.closed.code, 4000);
  await until(() => b.ws.readyState === WebSocket.OPEN);
  assert.equal(b.closed, null);
  b.ws.close(); h.close();
});

test('an old connection that was heard recently but no longer answers a ping is replaced after the probe', async () => {
  const h = await setup();
  const a = h.connect();
  await until(() => a.ws.readyState === WebSocket.OPEN && h.hub.runners.get('ct105'));
  a.ws.pause(); // stops reading: the client's automatic pong never goes out (a half-open socket)
  const b = h.connect();
  await until(() => b.ws.readyState === WebSocket.OPEN);
  await until(() => h.hub.runners.get('ct105')?.ws !== undefined && h.hub.runners.get('ct105').since > 0 && b.closed === null && h.hub.rejected.length === 0, 2000);
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(b.closed, null, 'the newcomer was accepted');
  assert.equal(h.hub.rejected.length, 0);
  a.ws.terminate(); b.ws.close(); h.close();
});

test('frames the newcomer sends during the probe are not lost', async () => {
  const h = await setup();
  const a = h.connect();
  await until(() => a.ws.readyState === WebSocket.OPEN && h.hub.runners.get('ct105'));
  a.ws.pause();
  const b = h.connect();
  await until(() => b.ws.readyState === WebSocket.OPEN);
  b.ws.send(JSON.stringify({ type: 'hello', runner: 'ct105', account: 'personal', machine: 'TEST', projects: [], features: [] }));
  const got = [];
  b.ws.on('message', (m) => got.push(JSON.parse(String(m))));
  try {
    await until(() => got.some((f) => f.type === 'welcome' || f.type === 'reject'), 3000);
    // Either answer proves the hello sent DURING the probe reached the handler
    // instead of being dropped (this minimal hello may be refused for its content).
    assert.ok(got.some((f) => f.type === 'welcome' || f.type === 'reject'));
  } finally { a.ws.terminate(); b.ws.terminate(); h.close(); }
});
