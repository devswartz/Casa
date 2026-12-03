/*
 * Home Assistant -> phone push: POST /api/v1/notify/ha (src/ha-notify.ts).
 *
 * Asserted: auth (missing / wrong / unset / too-short token => each its own
 * visible answer), SCOPE (the token reaches no other route, and other
 * credentials do not reach this one), validation limits, url scheme
 * rejection, dedupe + cooldown, the rate limit, no-devices 409 / push
 * failure 502 (never a quiet success), payload shape (urgent =>
 * time-sensitive), health counters, and that the token is never logged or
 * audited. The route is wired through the real module; the last tests read
 * src/server.ts to prove production composes it the way this harness does.
 * No APNs is contacted: the push is a recording fake.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import Fastify from 'fastify';
import Database from 'better-sqlite3';

const here = dirname(fileURLToPath(import.meta.url));
process.env.CASA_HA_URL = '';
process.env.CASA_HA_TOKEN = '';
const { HaNotify, NOTIFY_PATH, urlAllowed, tokenMatches, RATE_PER_HOUR, TITLE_MAX, BODY_MAX } = await import('../dist/ha-notify.js');
const { Audit } = await import('../dist/audit.js');
const { verifyToken, AuthError } = await import('../dist/auth.js');

const TOKEN = 'test-token-0123456789-abcdefghij-NOT-REAL';
const H = { authorization: `Bearer ${TOKEN}` };
const ok = { title: 'Front door lock unavailable', body: 'unavailable for 5 min', key: 'lock.front_door.unavailable' };

async function harness({ token = TOKEN, devices = { devon: ['aaaa'] }, configured = true, sendResult } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ha-notify-'));
  const audit = new Audit(dir);
  const sent = [];
  const logs = [];
  const clock = { t: Date.parse('2026-12-03T12:00:00Z') };
  const push = {
    configured: () => configured,
    devicesFor: (u) => devices[u] ?? [],
    async sendToUser(u, payload) {
      sent.push({ user: u, payload });
      return sendResult ?? { sent: (devices[u] ?? []).length, failed: 0, pruned: 0, errors: [] };
    },
  };
  const tok = { v: token };
  const n = new HaNotify({ dataDir: dir, audit, token: () => tok.v, users: () => ['devon', 'vida'], defaultTo: 'devon', push, now: () => clock.t });
  const app = Fastify({ logger: { level: 'info', stream: { write: (s) => logs.push(s) } } });
  // The same shape as src/server.ts: skip auth for exactly this route, the real
  // verifyToken for everything else.
  app.addHook('preHandler', async (req, reply) => {
    if (!req.url.startsWith('/api/')) return;
    if (req.method === 'POST' && req.url.split('?')[0] === NOTIFY_PATH) return;
    try { await verifyToken(String(req.headers.authorization ?? '').slice(7), []); }
    catch { return reply.code(401).send({ error: 'unauthorized' }); }
  });
  app.get('/api/v1/other', async () => ({ secret: 'data' }));
  app.post('/api/v1/other', async () => ({ did: 'it' }));
  n.register(app);
  await app.ready();
  const db = new Database(join(dir, 'casa.db'));
  const post = (payload, headers = H, url = NOTIFY_PATH) => app.inject({ method: 'POST', url, headers, payload });
  return { app, n, sent, logs, clock, tok, db, post, dir, audit };
}

test('auth: missing, wrong, and right bearer', async () => {
  const h = await harness();
  assert.equal((await h.post(ok, {})).statusCode, 401);
  assert.equal((await h.post(ok, { authorization: 'Bearer wrong' })).statusCode, 401);
  assert.equal((await h.post(ok, { authorization: `Bearer ${TOKEN}x` })).statusCode, 401);
  assert.equal(h.sent.length, 0, 'a rejected call sent a push');
  const r = await h.post(ok);
  assert.equal(r.statusCode, 200);
  assert.deepEqual({ sent: r.json().sent, deduped: r.json().deduped }, { sent: 1, deduped: false });
  assert.equal(h.sent.length, 1);
  assert.equal(tokenMatches(TOKEN, TOKEN), true);
  assert.equal(tokenMatches('', ''), false, 'empty matches empty');
});

test('auth: the token in a query string is not accepted', async () => {
  const h = await harness();
  const r = await h.post(ok, {}, `${NOTIFY_PATH}?access_token=${TOKEN}`);
  assert.equal(r.statusCode, 401);
});

test('auth: unset or too-short token disables the endpoint with a reason (503), even for a matching bearer', async () => {
  for (const token of ['', 'short']) {
    const h = await harness({ token });
    const r = await h.post(ok, { authorization: `Bearer ${token}` });
    assert.equal(r.statusCode, 503);
    assert.match(r.json().reason, /CASA_HA_NOTIFY_TOKEN/);
    assert.equal(h.sent.length, 0);
    assert.equal(h.n.stats().enabled, false);
  }
});

test('scope: the token reaches no other route, and no other credential reaches this one', async () => {
  const h = await harness();
  for (const [method, url] of [['GET', '/api/v1/other'], ['POST', '/api/v1/other'], ['GET', NOTIFY_PATH], ['POST', `${NOTIFY_PATH}/x`]]) {
    const r = await h.app.inject({ method, url, headers: H, payload: method === 'POST' ? ok : undefined });
    assert.ok([401, 404, 405].includes(r.statusCode), `${method} ${url} answered ${r.statusCode}`);
    assert.doesNotMatch(r.body, /data|"did"/);
  }
  assert.equal((await h.post(ok, { authorization: 'Bearer casa1.0123456789abcdef.' + 'x'.repeat(30) })).statusCode, 401, 'a device credential opened the notify door');
  await assert.rejects(() => verifyToken(TOKEN, []), (e) => e instanceof AuthError || e instanceof Error);
});

test('scope: src/server.ts skips auth for exactly POST + the exact path, nothing broader', () => {
  const src = readFileSync(join(here, '..', 'src', 'server.ts'), 'utf8');
  assert.ok(src.includes("req.method === 'POST' && req.url.split('?')[0] === NOTIFY_PATH"), 'the skip is not an exact method+path match');
  assert.ok(!/startsWith\(NOTIFY_PATH|startsWith\('\/api\/v1\/notify/.test(src), 'a prefix test admits sibling paths');
  assert.ok(src.includes('haNotify.register(app)') && src.includes('ha_notify: haNotify.stats()'));
});

test('validation: required title, length limits, types, unknown person', async () => {
  const h = await harness();
  const bad = async (p, re) => { const r = await h.post(p); assert.equal(r.statusCode, 400, JSON.stringify(p).slice(0, 80)); assert.match(r.json().reason, re); };
  await bad({ body: 'x' }, /title is required/);
  await bad({ title: '' }, /title is required/);
  await bad({ title: 5 }, /title must be a string/);
  await bad({ title: 'x'.repeat(TITLE_MAX + 1) }, /title is longer/);
  await bad({ title: 'x', body: 'y'.repeat(BODY_MAX + 1) }, /body is longer/);
  await bad({ title: 'x', urgent: 'yes' }, /urgent/);
  await bad({ title: 'x', cooldown_s: 86_401 }, /cooldown_s/);
  await bad({ title: 'x', cooldown_s: -1 }, /cooldown_s/);
  await bad({ title: 'x', to: 'nobody' }, /unknown person/);
  const edge = await h.post({ title: 'x'.repeat(TITLE_MAX), body: 'y'.repeat(BODY_MAX) });
  assert.equal(edge.statusCode, 200, 'the limits themselves must be accepted');
  const arr = await h.app.inject({ method: 'POST', url: NOTIFY_PATH, headers: { ...H, 'content-type': 'application/json' }, payload: '[1]' });
  assert.equal(arr.statusCode, 400);
  const big = await h.app.inject({ method: 'POST', url: NOTIFY_PATH, headers: H, payload: { title: 'x', junk: 'z'.repeat(6000) } });
  assert.equal(big.statusCode, 413, 'body size limit');
  assert.equal(h.sent.length, 1);
});

test('url: casa:// and same-origin relative accepted; everything else rejected', async () => {
  for (const u of ['casa://alerts', 'casa://map/history', '/locks', '/locks?x=1']) assert.equal(urlAllowed(u), true, u);
  for (const u of ['https://evil.example/x', 'http://x', '//evil.example', '/\\evil', 'javascript:alert(1)', 'casa:evil', 'file:///etc/passwd', 'casa://a b', '/a\nb', 'tel:123'])
    assert.equal(urlAllowed(u), false, u);
  const h = await harness();
  assert.equal((await h.post({ ...ok, url: 'https://evil.example' })).statusCode, 400);
  assert.equal(h.sent.length, 0);
  const r = await h.post({ ...ok, url: 'casa://map' });
  assert.equal(r.statusCode, 200);
  assert.equal(h.sent[0].payload.casa_url, 'casa://map');
});

test('payload: urgent => time-sensitive; default carries a thread id and the default deep link', async () => {
  const h = await harness();
  await h.post({ ...ok, key: 'a' });
  await h.post({ ...ok, key: 'b', urgent: true });
  assert.equal(h.sent[0].payload.aps['interruption-level'], undefined);
  assert.equal(h.sent[1].payload.aps['interruption-level'], 'time-sensitive');
  assert.equal(h.sent[0].payload.aps.alert.title, ok.title);
  assert.equal(h.sent[0].payload.aps['thread-id'], 'ha-a');
  assert.equal(h.sent[0].payload.casa_url, 'casa://alerts');
  assert.equal(h.sent[0].user, 'devon', 'default recipient');
});

test('to: another household member with a device is allowed; one with none is a 409', async () => {
  const h = await harness({ devices: { devon: ['a'], vida: ['b'] } });
  assert.equal((await h.post({ ...ok, to: 'vida' })).statusCode, 200);
  assert.equal(h.sent[0].user, 'vida');
  const h2 = await harness({ devices: { devon: ['a'] } });
  const r = await h2.post({ ...ok, to: 'vida' });
  assert.equal(r.statusCode, 409);
  assert.equal(r.json().error, 'no_devices');
  assert.equal(h2.sent.length, 0);
});

test('no devices => 409, APNs unconfigured => 503, all-failed => 502: never a quiet success', async () => {
  const a = await harness({ devices: {} });
  const ra = await a.post(ok);
  assert.equal(ra.statusCode, 409);
  assert.match(ra.json().reason, /no push device/);
  const b = await harness({ configured: false });
  assert.equal((await b.post(ok)).statusCode, 503);
  const c = await harness({ sendResult: { sent: 0, failed: 1, pruned: 0, errors: ['APNs 500'] } });
  const rc = await c.post(ok);
  assert.equal(rc.statusCode, 502);
  assert.match(rc.json().reason, /APNs 500/);
  // A failed send starts no cooldown: the retry is attempted.
  const rc2 = await c.post(ok);
  assert.equal(rc2.statusCode, 502);
  assert.equal(c.sent.length, 2);
  assert.equal(c.n.stats().sent_24h, 0);
  assert.equal(c.n.stats().failed_24h, 2);
});

test('dedupe: same key within the cooldown is collapsed; after it, or with another key/person, it sends', async () => {
  const h = await harness({ devices: { devon: ['a'], vida: ['b'] } });
  assert.equal((await h.post(ok)).json().sent, 1);
  const d = await h.post(ok);
  assert.equal(d.statusCode, 200);
  assert.deepEqual({ sent: d.json().sent, deduped: d.json().deduped }, { sent: 0, deduped: true });
  assert.equal(h.sent.length, 1);
  assert.equal((await h.post({ ...ok, key: 'other' })).json().sent, 1, 'another key');
  assert.equal((await h.post({ ...ok, to: 'vida' })).json().sent, 1, 'another person, same key');
  h.clock.t += 601_000;
  assert.equal((await h.post(ok)).json().deduped, false, 'default cooldown is 10 minutes');
  // No key => never deduped. cooldown_s override.
  assert.equal((await h.post({ title: 'k' })).json().sent, 1);
  assert.equal((await h.post({ title: 'k' })).json().sent, 1);
  await h.post({ ...ok, key: 'long', cooldown_s: 3600 });
  h.clock.t += 1_800_000;
  assert.equal((await h.post({ ...ok, key: 'long', cooldown_s: 3600 })).json().deduped, true);
  h.clock.t += 1_900_000;
  assert.equal((await h.post({ ...ok, key: 'long', cooldown_s: 3600 })).json().deduped, false);
});

test('rate limit: the 31st attempt in an hour is a 429; the window rolls', async () => {
  const h = await harness();
  for (let i = 0; i < RATE_PER_HOUR; i++) assert.equal((await h.post({ title: `n${i}`, key: `k${i}` })).statusCode, 200, `call ${i}`);
  const r = await h.post({ title: 'one too many', key: 'zz' });
  assert.equal(r.statusCode, 429);
  assert.equal(r.json().error, 'rate_limited');
  assert.equal(h.sent.length, RATE_PER_HOUR);
  h.clock.t += 3_601_000;
  assert.equal((await h.post({ title: 'later', key: 'zz' })).statusCode, 200);
});

test('health stats: counts for 24h, last sent, and the last failure', async () => {
  const h = await harness();
  assert.deepEqual({ ...h.n.stats(), }, { enabled: true, disabled_reason: null, sent_24h: 0, deduped_24h: 0, failed_24h: 0, last_sent_ms: null, last_sent_key: null, last_failure: null });
  await h.post(ok); await h.post(ok);
  const s = h.n.stats();
  assert.equal(s.sent_24h, 1); assert.equal(s.deduped_24h, 1);
  assert.equal(s.last_sent_ms, h.clock.t); assert.equal(s.last_sent_key, ok.key);
  h.clock.t += 25 * 3_600_000;
  assert.equal(h.n.stats().sent_24h, 0, '24h window');
  assert.equal(h.n.stats().last_sent_ms !== null, true, 'last_sent persists past the window');
});

test('the token is never logged, audited, stored or echoed', async () => {
  const h = await harness();
  await h.post(ok);
  await h.post(ok, { authorization: `Bearer ${TOKEN}-wrong` });
  await h.post({ ...ok, to: 'nobody' });
  const rows = JSON.stringify(h.db.prepare('SELECT * FROM audit').all()) + JSON.stringify(h.db.prepare('SELECT * FROM ha_notify_log').all());
  assert.ok(!rows.includes(TOKEN), 'token in audit/log tables');
  assert.ok(!h.logs.join('').includes(TOKEN), 'token in the request log');
  assert.ok(!JSON.stringify(h.n.stats()).includes(TOKEN));
  assert.ok(h.db.prepare("SELECT COUNT(*) n FROM audit WHERE user = 'home-assistant'").get().n >= 3, 'calls are audited');
  const denied = h.db.prepare("SELECT * FROM audit WHERE decision = 'deny'").all();
  assert.ok(denied.length >= 2, 'refusals are audited');
});

test.after(() => {});
