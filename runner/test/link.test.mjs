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

function server({ accept = true, status = 401 } = {}) {
  const wss = new WebSocketServer({ port: 0, verifyClient: (info, cb) => {
    if (typeof accept === 'function' ? !accept() : !accept) return cb(false, status, 'no');
    if (info.req.headers.authorization !== `Bearer casarun1.ct105.${SECRET}`) return cb(false, 401);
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

test('HTTP 530 from the proxy (tunnel down) is "unreachable", not a refusal: no secret hint, no 60 s back-off, back as soon as casa answers', async () => {
  // 2026-12-04 10:04 UTC: through a WAN outage Cloudflare answered 530 and the
  // ct105 runner logged "casa REFUSED this runner ... check the secret", then
  // waited out the 15 s handshake timeout and a 60 s back-off per attempt.
  let up = false;
  const s = await server({ accept: () => up, status: 530 });
  const link = new Link({ url: s.url, runnerId: 'ct105', secret: SECRET, hello: () => ({}) });
  const refused = [];
  const unreachable = [];
  const downs = [];
  link.on('refused', (c) => refused.push(c));
  link.on('unreachable', (c) => unreachable.push(c));
  link.on('down', () => downs.push(link.lastError));
  link.backoff = 20;
  link.start();
  await until(() => downs.length >= 1, 2000); // closed at once, not after the 15 s handshake timeout
  assert.deepEqual(unreachable.slice(0, 1), [530]);
  assert.deepEqual(refused, [], 'a 5xx is never reported as a refusal');
  assert.match(downs[0], /unreachable: HTTP 530/, 'the close carries the real reason');
  assert.ok(link.backoff < 60_000, 'normal back-off, not the refusal one');
  up = true;
  link.backoff = 20;
  await until(() => link.ready, 3000);
  link.stop();
  s.wss.close();
});

test('control: a 401 is still a refusal with the long back-off', async () => {
  const s = await server({ accept: false, status: 401 });
  const link = new Link({ url: s.url, runnerId: 'ct105', secret: SECRET, hello: () => ({}) });
  const unreachable = [];
  link.on('unreachable', (c) => unreachable.push(c));
  let refused = null;
  link.on('refused', (c) => { refused = c; });
  link.start();
  await until(() => refused !== null);
  assert.equal(refused, 401);
  assert.deepEqual(unreachable, []);
  assert.ok(link.backoff >= 60_000);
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

test('fallback URLs: an unreachable primary moves on to the fallback; a drop of an open fallback link tries the primary again', async () => {
  const s = await server();
  // A port nothing listens on: grab one, then close it.
  const dead = await server();
  const deadUrl = dead.url;
  await new Promise((r) => dead.wss.close(r));
  const link = new Link({ url: deadUrl, fallback: [s.url], runnerId: 'ct105', secret: SECRET, hello: () => ({}) });
  link.backoff = 50;
  link.start();
  await until(() => link.ready);
  assert.equal(link.url, s.url, 'connected through the fallback');
  s.sockets[0].terminate();
  await until(() => !link.ready);
  assert.equal(link.urlIndex, 0, 'an open link that drops goes back to the primary first');
  link.backoff = 50;
  await until(() => link.ready && s.sockets.length === 2);
  assert.equal(link.url, s.url);
  link.stop();
  s.wss.close();
});

test('a single URL behaves exactly as before', async () => {
  const s = await server();
  const link = new Link({ url: s.url, runnerId: 'ct105', secret: SECRET, hello: () => ({}) });
  link.start();
  await until(() => link.ready);
  assert.deepEqual(link.urls, [s.url]);
  assert.equal(link.url, s.url);
  link.stop();
  s.wss.close();
});
