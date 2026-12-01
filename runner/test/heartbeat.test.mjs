/*
 * The runner side of the heartbeat: the link pings casa, survives while casa
 * answers, and treats two unanswered pings as link-down (then reconnects).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocketServer } from 'ws';
import { Link, HEARTBEAT_MS, MISSED_LIMIT } from '../src/link.mjs';

const SECRET = 's'.repeat(48);
const until = async (p, ms = 3000) => { const t = Date.now(); while (!p()) { if (Date.now() - t > ms) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 10)); } };

function server(opts = {}) {
  const wss = new WebSocketServer({ port: 0, ...opts });
  const sockets = [];
  let pings = 0;
  wss.on('connection', (ws) => {
    sockets.push(ws);
    ws.on('ping', () => pings++);
    ws.on('message', (b) => { if (JSON.parse(String(b)).type === 'hello') ws.send(JSON.stringify({ type: 'welcome' })); });
  });
  return new Promise((r) => wss.on('listening', () => r({ wss, sockets, pings: () => pings, url: `ws://127.0.0.1:${wss.address().port}` })));
}

test('defaults: 25 s, two misses', () => {
  assert.equal(HEARTBEAT_MS, 25_000);
  assert.equal(MISSED_LIMIT, 2);
});

test('the link pings casa and stays up while casa answers', async () => {
  const s = await server();
  const link = new Link({ url: s.url, runnerId: 'ct105', secret: SECRET, hello: () => ({}), heartbeatMs: 30 });
  let downs = 0;
  link.on('down', () => downs++);
  link.start();
  await until(() => link.ready);
  await until(() => s.pings() >= 6);
  assert.equal(downs, 0);
  assert.equal(s.sockets.length, 1);
  link.stop();
  s.wss.close();
});

test('two unanswered pings = link down, then a reconnect', async () => {
  // autoPong:false is casa behind a dead path: nothing ever answers.
  const s = await server({ autoPong: false });
  const link = new Link({ url: s.url, runnerId: 'ct105', secret: SECRET, hello: () => ({}), heartbeatMs: 30 });
  link.backoff = 20;
  const downs = [];
  link.on('down', (c) => downs.push(c));
  link.start();
  await until(() => downs.length >= 1);
  assert.match(link.lastError, /no pong from casa for 2 heartbeats/);
  assert.equal(downs[0].code, 1006, 'terminated, not a clean close');
  let atReady;
  link.once('ready', () => { atReady = link.lastError; });
  await until(() => s.sockets.length >= 2 && atReady !== undefined);
  assert.equal(atReady, null, 'cleared on the new connection');
  link.stop();
  s.wss.close();
});
