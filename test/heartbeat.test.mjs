/*
 * The WebSocket heartbeat: casa's sockets were cut by the proxy path when
 * idle (the runner link dropped every ~125 s). Asserted with real `ws`
 * sockets over loopback: a live peer is pinged and kept, a peer that stops
 * answering is terminated, and src/server.ts really wires it to both servers.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';
import { heartbeat, HEARTBEAT_MS, MISSED_LIMIT } from '../dist/heartbeat.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const until = async (p, ms = 3000) => { const t = Date.now(); while (!p()) { if (Date.now() - t > ms) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 10)); } };

async function pair(clientOpts = {}) {
  const wss = new WebSocketServer({ port: 0 });
  await new Promise((r) => wss.on('listening', r));
  const server = new Promise((r) => wss.once('connection', r));
  const client = new WebSocket(`ws://127.0.0.1:${wss.address().port}`, clientOpts);
  await new Promise((r) => client.on('open', r));
  return { wss, client, sock: await server };
}

test('the defaults are well under the ~100 s proxy idle cut', () => {
  assert.ok(HEARTBEAT_MS <= 30_000);
  assert.equal(MISSED_LIMIT, 2);
});

test('a peer that answers pings is pinged and kept open', async () => {
  const { wss, client, sock } = await pair();
  let pings = 0;
  client.on('ping', () => pings++);
  let dead = 0;
  const stop = heartbeat(wss, { intervalMs: 30, onDead: () => dead++ });
  await until(() => pings >= 6);
  assert.equal(dead, 0);
  assert.equal(sock.readyState, WebSocket.OPEN);
  stop();
  client.close();
  wss.close();
});

test('a peer that stops answering is terminated after two missed pongs', async () => {
  // autoPong:false is a client whose path has died: it receives nothing back.
  const { wss, client, sock } = await pair({ autoPong: false });
  let pings = 0;
  client.on('ping', () => pings++);
  const dead = [];
  const stop = heartbeat(wss, { intervalMs: 30, onDead: (ws) => dead.push(ws) });
  const closed = new Promise((r) => sock.on('close', r));
  await closed;
  assert.equal(dead.length, 1);
  assert.equal(dead[0], sock);
  assert.equal(pings, MISSED_LIMIT, 'terminated on the tick after the second unanswered ping');
  stop();
  wss.close();
});

test('any message also counts as alive', async () => {
  const { wss, client, sock } = await pair({ autoPong: false });
  const t = setInterval(() => client.send('x'), 10);
  let dead = 0;
  const stop = heartbeat(wss, { intervalMs: 30, onDead: () => dead++ });
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(dead, 0);
  assert.equal(sock.readyState, WebSocket.OPEN);
  clearInterval(t); stop(); client.close(); wss.close();
});

test('src/server.ts heartbeats BOTH socket servers and stops them on shutdown', () => {
  const src = readFileSync(join(root, 'src/server.ts'), 'utf8');
  assert.match(src, /import \{ heartbeat \} from '\.\/heartbeat\.js'/);
  assert.match(src, /heartbeat\(wss\)/, 'the HA state stream (/api/v1/stream)');
  assert.match(src, /heartbeat\(claudeWss/, 'runners and the Claude page (/api/v1/claude/*)');
  assert.match(src, /for \(const stop of stopHeartbeats\) stop\(\)/);
});
