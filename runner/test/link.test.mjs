/*
 * The link to casa: the auth header, refusal, and that nothing durable is lost
 * across a dropped connection.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocketServer } from 'ws';
import { Link, authHeader } from '../src/link.mjs';

const SECRET = 's'.repeat(48);

test('the auth header is shaped and validated', () => {
  assert.equal(authHeader('ct105', SECRET), `Bearer casarun1.ct105.${SECRET}`);
  assert.throws(() => authHeader('CT 105', SECRET), /runner id/);
  assert.throws(() => authHeader('ct105', 'short'), /32/);
});

function server({ accept = true } = {}) {
  const wss = new WebSocketServer({ port: 0, verifyClient: (info, cb) => {
    if (!accept || info.req.headers.authorization !== `Bearer casarun1.ct105.${SECRET}`) return cb(false, 401);
    cb(true);
  } });
  const got = [];
  const sockets = [];
  wss.on('connection', (ws) => {
    sockets.push(ws);
    ws.on('message', (b) => {
      const f = JSON.parse(String(b));
      got.push(f);
      if (f.type === 'hello') ws.send(JSON.stringify({ type: 'welcome' }));
    });
  });
  return new Promise((r) => wss.on('listening', () => r({ wss, got, sockets, url: `ws://127.0.0.1:${wss.address().port}` })));
}

const until = async (p, ms = 3000) => { const t = Date.now(); while (!p()) { if (Date.now() - t > ms) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 10)); } };

test('durable frames are held until acked and replayed after a reconnect', async () => {
  const s = await server();
  const link = new Link({ url: s.url, runnerId: 'ct105', secret: SECRET, hello: () => ({ runner: 'ct105' }) });
  link.backoff = 50;
  link.start();
  await until(() => link.ready);
  link.sendDurable({ type: 'ev', id: 'e1', sid: 'x', e: { k: 'text', text: 'one' } });
  await until(() => s.got.some((f) => f.id === 'e1'));
  assert.equal(link.outbox.size, 1, 'not yet acked');
  // Drop the link before the ack, and queue another while it is down.
  s.sockets[0].terminate();
  await until(() => !link.ready);
  link.sendDurable({ type: 'ev', id: 'e2', sid: 'x', e: { k: 'text', text: 'two' } });
  link.send({ type: 'delta', sid: 'x', text: 'lost on purpose' });
  link.backoff = 50;
  await until(() => s.sockets.length === 2 && link.ready);
  await until(() => s.got.filter((f) => f.id === 'e1').length === 2 && s.got.some((f) => f.id === 'e2'));
  const hellos = s.got.filter((f) => f.type === 'hello');
  assert.equal(hellos.length, 2, 'hello on every connect');
  assert.equal(s.got.some((f) => f.text === 'lost on purpose'), false, 'ephemeral frames are not queued');
  s.sockets[1].send(JSON.stringify({ type: 'ack', ids: ['e1', 'e2'] }));
  await until(() => link.outbox.size === 0);
  link.stop();
  s.wss.close();
});

test('a refused runner is reported, not silently retried at full speed', async () => {
  const s = await server({ accept: false });
  const link = new Link({ url: s.url, runnerId: 'ct105', secret: SECRET, hello: () => ({}) });
  let refused = null;
  link.on('refused', (c) => { refused = c; });
  link.start();
  await until(() => refused !== null);
  assert.equal(refused, 401);
  assert.ok(link.backoff >= 60_000, 'backs right off');
  assert.match(link.lastError, /401/);
  link.stop();
  s.wss.close();
});

test('a full outbox drops the oldest and says so', () => {
  const link = new Link({ url: 'ws://127.0.0.1:1', runnerId: 'ct105', secret: SECRET, hello: () => ({}), maxOutbox: 2 });
  const dropped = [];
  link.on('overflow', (id) => dropped.push(id));
  for (const id of ['a', 'b', 'c']) link.sendDurable({ id });
  assert.deepEqual([...link.outbox.keys()], ['b', 'c']);
  assert.deepEqual(dropped, ['a']);
});
