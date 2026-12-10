/*
 * Apple build status (src/builds.ts, src/builds-routes.ts, web/assets/builds-view.js;
 * docs/builds.md).
 *
 * Asserted: Apple's signature test vector and the three credentials (bearer,
 * x-apple-signature, per-app Xcode Cloud URL key), refusal when the secret is
 * unset or short; strict notify validation; Xcode Cloud / ASC payload mapping;
 * 2xx only after a durable write (an unreadable store refuses, never
 * overwritten); the 50-event ring buffer; push rules (every failure, success
 * only on TestFlight) and dedupe per app+build across senders and retries; a
 * failed push is a 502 to notify.sh; stale / running / lost; the read API for
 * runner bearers and admins only; dispatch refusals (busy, no token, no repo,
 * bad ref, GitHub error) and the request it sends; the preHandler bypass is
 * exact; the card renders faults; server.ts wires it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHmac } from 'node:crypto';
import Fastify from 'fastify';

const here = dirname(fileURLToPath(import.meta.url));
const B = await import('../dist/builds.js');
const R = await import('../dist/builds-routes.js');
const V = await import('../web/assets/builds-view.js');

const SECRET = 'test-builds-secret-0123456789-NOT-REAL';
const H = { authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' };
const T0 = Date.parse('2026-12-10T12:00:00Z');
const APPS = [
  { key: 'casahub', name: 'CasaHub', repo: 'devswartz/Casa', workflow: 'apple.yml', nightly: true, expectedHours: 26, ascAppId: '111', xcProductId: 'prod-1' },
  { key: 'x32', name: 'X32', repo: null, workflow: 'apple.yml', nightly: false, expectedHours: null, ascAppId: null, xcProductId: null },
];
const ev = (o = {}) => ({ app: 'casahub', lane: 'nightly', stage: 'archive', status: 'running', ...o });
const sign = (body, secret = SECRET) => 'hmacsha256=' + createHmac('sha256', secret).update(body).digest('hex');

function xc(eventType, extra = {}) {
  return {
    webhook: { id: 'w', name: 'casa', url: 'https://x' },
    metadata: { type: 'metadata', attributes: { createdDate: '2026-12-10T12:00:00Z', eventType } },
    app: { id: '111', type: 'apps' },
    ciProduct: { id: 'prod-1', type: 'ciProducts', attributes: { name: 'CasaHub', productType: 'APP' } },
    ciWorkflow: { id: 'wf', attributes: { name: 'Release' } },
    ciBuildRun: { id: 'run-1', type: 'ciBuildRuns', attributes: { number: 104, sourceCommit: { commitSha: 'ABCDEF1234567' }, executionProgress: 'COMPLETE', startedDate: '2026-12-10T11:46:00Z', finishedDate: '2026-12-10T12:00:00Z', ...extra } },
    ciBuildActions: [{ attributes: { name: 'Archive - iOS', actionType: 'ARCHIVE', completionStatus: 'FAILED', issueCounts: { errors: 2, testFailures: 0 } } }],
  };
}

async function harness(o = {}) {
  const dir = o.dir ?? mkdtempSync(join(tmpdir(), 'builds-'));
  const store = o.store ?? new B.BuildStore(dir, false);
  const audits = [];
  const sent = [];
  const fetches = [];
  const clock = { t: o.t ?? T0 };
  const cfg = { secret: o.secret ?? SECRET, token: o.token ?? 'ghp_NOT_REAL', pushOk: o.pushOk ?? true };
  const app = Fastify();
  // Same shape as src/server.ts: skip session auth for exactly these, a fake principal otherwise.
  app.addHook('preHandler', async (req, reply) => {
    if (!req.url.startsWith('/api/')) return;
    if (R.isBuildEventsPath(req.method, req.url)) return;
    if (R.isAgentBuildsRead(req.method, req.url, req.headers.authorization)) return;
    if (req.headers.authorization === 'Bearer admin') { req.principal = { user: 'devon', role: 'admin' }; return; }
    if (req.headers.authorization === 'Bearer kid') { req.principal = { user: 'kid', role: 'guest' }; return; }
    return reply.code(401).send({ error: 'unauthorized' });
  });
  app.post('/api/v1/other', async () => ({ ok: 1 }));
  R.registerBuildsRoutes(app, {
    store, audit: { log: (a) => audits.push(a) }, enabled: o.enabled ?? true,
    apps: () => ({ apps: APPS, problems: [] }),
    secret: () => cfg.secret, webhookSecret: () => cfg.secret, githubToken: () => cfg.token,
    push: { async sendToUser(user, payload) { sent.push({ user, payload }); return cfg.pushOk ? { sent: 1, failed: 0, pruned: 0, errors: [] } : { sent: 0, failed: 1, pruned: 0, errors: ['APNs is not configured'] }; } },
    pushTo: 'devon',
    canView: (req) => req.principal?.role === 'admin',
    runnerFor: (h) => (h === 'Bearer casarun1.ct105.' + 's'.repeat(40) ? 'ct105' : null),
    fetch: async (url, init) => { fetches.push({ url, init }); return o.gh ? o.gh(url, init) : new Response(null, { status: 204 }); },
    now: () => clock.t,
  });
  await app.ready();
  const post = (body, headers = H, url = R.BUILD_EVENTS_PATH) => app.inject({ method: 'POST', url, headers, payload: typeof body === 'string' ? body : JSON.stringify(body) });
  return { app, dir, store, audits, sent, fetches, clock, cfg, post };
}

/* ------------------------------------------------------------ signature --- */

test("Apple's published test vector verifies; tampering, wrong secret and bad formats do not", () => {
  const body = Buffer.from('Hello, World!');
  const hdr = 'hmacsha256=7f062172b01cb00b53ca068614674a3d982a34062a0f5d37687d5e3377e54657';
  assert.equal(B.verifyAppleSignature(hdr, body, 'This is my secret'), true);
  assert.equal(B.verifyAppleSignature(hdr.toUpperCase().replace('HMACSHA256', 'hmacsha256'), body, 'This is my secret'), true);
  assert.equal(B.verifyAppleSignature(hdr, Buffer.from('Hello, World?'), 'This is my secret'), false);
  assert.equal(B.verifyAppleSignature(hdr, body, 'other secret'), false);
  assert.equal(B.verifyAppleSignature(hdr.replace('hmacsha256=', 'sha256='), body, 'This is my secret'), false);
  assert.equal(B.verifyAppleSignature(undefined, body, 'This is my secret'), false);
  assert.equal(B.verifyAppleSignature(hdr, body, ''), false);
});

test('the Xcode Cloud URL key is per app and constant-time compared', () => {
  const k = B.xcodeCloudKey(SECRET, 'casahub');
  assert.match(k, /^[0-9a-f]{64}$/);
  assert.equal(B.xcodeCloudKeyMatches(k, SECRET, 'casahub'), true);
  assert.equal(B.xcodeCloudKeyMatches(k, SECRET, 'x32'), false);
  assert.equal(B.xcodeCloudKeyMatches(k.slice(0, 63), SECRET, 'casahub'), false);
  assert.notEqual(k, SECRET);
});

/* ---------------------------------------------------------- credentials --- */

test('intake: unset or short secret refuses with the reason (503), never open', async () => {
  for (const secret of ['', 'short']) {
    const h = await harness({ secret });
    const r = await h.post(ev(), { authorization: 'Bearer ', 'content-type': 'application/json' });
    assert.equal(r.statusCode, 503);
    assert.match(r.json().reason, /CASA_BUILDS_TOKEN/);
    assert.equal(h.store.events('casahub').length, 0);
  }
});

test('intake: wrong bearer, bad signature, bad URL key and no credential are 401 and store nothing', async () => {
  const h = await harness();
  const body = JSON.stringify(xc('BUILD_STARTED'));
  const cases = [
    h.post(ev(), { authorization: 'Bearer nope-nope-nope-nope-nope-nope', 'content-type': 'application/json' }),
    h.post(body, { 'x-apple-signature': sign(body, 'wrong'), 'content-type': 'application/json' }),
    h.post(body, { 'x-apple-signature': sign(body + ' '), 'content-type': 'application/json' }),
    h.post(body, { 'content-type': 'application/json' }, `${R.BUILD_EVENTS_PATH}?app=casahub&key=${'0'.repeat(64)}`),
    h.post(body, { 'content-type': 'application/json' }, `${R.BUILD_EVENTS_PATH}?app=x32&key=${B.xcodeCloudKey(SECRET, 'casahub')}`),
    h.post(ev(), { 'content-type': 'application/json' }),
  ];
  for (const r of await Promise.all(cases)) assert.equal(r.statusCode, 401, r.body);
  assert.equal(h.store.events('casahub').length, 0);
  assert.ok(h.audits.some((a) => a.decision === 'deny'));
  assert.ok(!JSON.stringify(h.audits).includes(SECRET), 'secret never audited');
});

test('intake: the bypass is exact; the secret opens no other route', async () => {
  assert.equal(R.isBuildEventsPath('POST', '/api/builds/events'), true);
  assert.equal(R.isBuildEventsPath('POST', '/api/builds/events?app=x&key=y'), true);
  assert.equal(R.isBuildEventsPath('GET', '/api/builds/events'), false);
  assert.equal(R.isBuildEventsPath('POST', '/api/builds/events/x'), false);
  assert.equal(R.isBuildEventsPath('POST', '/api/builds/casahub/dispatch'), false);
  assert.equal(R.isAgentBuildsRead('GET', '/api/builds?app=x', 'Bearer casarun1.ct105.abc'), true);
  assert.equal(R.isAgentBuildsRead('POST', '/api/builds/casahub/dispatch', 'Bearer casarun1.ct105.abc'), false);
  assert.equal(R.isAgentBuildsRead('GET', '/api/builds', 'Bearer admin'), false);
  const h = await harness();
  assert.equal((await h.app.inject({ method: 'POST', url: '/api/v1/other', headers: H, payload: {} })).statusCode, 401);
  assert.equal((await h.app.inject({ method: 'POST', url: '/api/builds/casahub/dispatch', headers: H, payload: {} })).statusCode, 401);
  assert.equal((await h.app.inject({ method: 'GET', url: '/api/builds', headers: H })).statusCode, 401);
});

/* ----------------------------------------------------------- validation --- */

test('notify events are validated strictly, each with its own reason', async () => {
  const known = (a) => a === 'casahub';
  const bad = [
    [null, /JSON object/], [[], /JSON object/],
    [{ ...ev(), extra: 1 }, /unknown field "extra"/],
    [{ ...ev(), app: undefined }, /app is required/],
    [ev({ app: 'Casa Hub' }), /app must be/],
    [ev({ app: 'nope' }), /not configured/],
    [ev({ lane: '' }), /lane is required/],
    [ev({ lane: 'Night ly' }), /lane must be/],
    [ev({ stage: undefined }), /stage is required/],
    [ev({ status: 'done' }), /status must be one of queued\|running\|success\|failure/],
    [ev({ version: '1.0 beta' }), /version must be/],
    [ev({ build: 'abc' }), /build must be/],
    [ev({ build: -1 }), /build must be/],
    [ev({ sha: 'XYZ' }), /sha must be/],
    [ev({ duration_s: -3 }), /duration_s/], [ev({ duration_s: '12' }), /duration_s/], [ev({ duration_s: 1e9 }), /duration_s/],
    [ev({ url: 'http://github.com/x' }), /https/], [ev({ url: 'javascript:alert(1)' }), /https/],
    [ev({ error: 'x'.repeat(501) }), /longer than 500/], [ev({ error: 5 }), /must be a string/],
  ];
  for (const [raw, re] of bad) {
    const r = B.parseNotifyEvent(raw, known);
    assert.ok(r instanceof Error, JSON.stringify(raw));
    assert.match(r.message, re);
  }
  const ok = B.parseNotifyEvent(ev({ status: 'success', stage: 'testflight', version: '1.0.3', build: 104, sha: 'abcdef1', duration_s: 840.4, url: 'https://github.com/devswartz/Casa/actions/runs/1', error: 'line1\u0007' }), known);
  assert.deepEqual(ok, { app: 'casahub', lane: 'nightly', stage: 'testflight', status: 'success', version: '1.0.3', build: '104', sha: 'abcdef1', duration_s: 840, url: 'https://github.com/devswartz/Casa/actions/runs/1', error: 'line1 ' });

  const h = await harness();
  const r = await h.post(ev({ status: 'nope' }));
  assert.equal(r.statusCode, 400);
  assert.match(r.json().reason, /status must be/);
  assert.equal((await h.post('{not json')).statusCode, 400);
  assert.equal(h.store.events('casahub').length, 0);
});

test('config: builds.apps parsed with defaults; bad entries reported and left out', async () => {
  const { apps, problems } = B.parseBuildsConfig({ builds: { apps: [
    { key: 'casahub', name: 'CasaHub', repo: 'devswartz/Casa', nightly: true },
    { key: 'x32', repo: 'devswartz/X32-Simulator', expected_hours: 48, workflow: 'ios.yaml' },
    { key: 'Bad Key' }, { key: 'casahub' }, { key: 'r', repo: 'not a repo' }, { key: 'w', workflow: '../x' }, { key: 'h', expected_hours: 0 },
  ] } });
  assert.deepEqual(apps.map((a) => [a.key, a.workflow, a.nightly, a.expectedHours]), [['casahub', 'apple.yml', true, 26], ['x32', 'ios.yaml', false, 48]]);
  assert.equal(problems.length, 5);
  assert.deepEqual(B.parseBuildsConfig({}), { apps: [], problems: [] });
  assert.match(B.parseBuildsConfig({ builds: { apps: 'x' } }).problems[0], /must be a list/);
  // The committed example parses clean.
  const YAML = (await import('yaml')).default;
  const ex = B.parseBuildsConfig(YAML.parse(readFileSync(join(here, '..', 'config', 'lab.example.yaml'), 'utf8')));
  assert.deepEqual(ex.problems, []);
  assert.ok(ex.apps.length >= 1);
});

/* ------------------------------------------------------ apple mapping --- */

test('Xcode Cloud payloads map to events; unknown types are acknowledged, not stored', () => {
  assert.equal(B.mapXcodeCloud(xc('BUILD_CREATED'), 'casahub').status, 'queued');
  assert.equal(B.mapXcodeCloud(xc('BUILD_STARTED'), 'casahub').status, 'running');
  const ok = B.mapXcodeCloud(xc('BUILD_COMPLETED', { completionStatus: 'SUCCEEDED' }), 'casahub');
  assert.deepEqual([ok.status, ok.build, ok.sha, ok.duration_s, ok.lane, ok.stage], ['success', '104', 'abcdef1234567', 840, 'xcode-cloud', 'release']);
  assert.equal(B.reachedTestFlight(ok), false, 'an Xcode Cloud success alone is not "on TestFlight"');
  const bad = B.mapXcodeCloud(xc('BUILD_COMPLETED', { completionStatus: 'FAILED' }), 'casahub');
  assert.equal(bad.status, 'failure');
  assert.equal(bad.error, 'Archive - iOS failed (2 errors)');
  assert.equal(B.mapXcodeCloud(xc('BUILD_COMPLETED', { completionStatus: 'ERRORED' }), 'casahub').status, 'failure');
  assert.equal(B.mapXcodeCloud(xc('BUILD_COMPLETED', { completionStatus: 'CANCELED' }), 'casahub').status, 'canceled');
  assert.equal(B.mapXcodeCloud(xc('UNRECOGNIZED'), 'casahub'), null);
  assert.equal(B.appForApplePayload(xc('BUILD_STARTED'), APPS, null).key, 'casahub', 'placed by its ASC app id');
  assert.equal(B.appForApplePayload({ app: { id: 'zzz' } }, APPS, null), null);
  // App Store Connect API webhooks
  const up = (s) => ({ data: { type: 'buildUploadStateUpdated', id: 'e', version: 1, attributes: { newState: s }, relationships: { instance: { data: { type: 'buildUploads', id: 'u-1' } } } } });
  assert.equal(B.mapAscWebhook(up('COMPLETE'), 'casahub').status, 'success');
  assert.equal(B.mapAscWebhook(up('FAILED'), 'casahub').status, 'failure');
  assert.equal(B.mapAscWebhook({ data: { type: 'webhookPingCreated' } }, 'casahub'), null);
});

test('signed (ASC) and URL-keyed (Xcode Cloud) deliveries are stored; a ping is acknowledged', async () => {
  const h = await harness();
  const started = JSON.stringify(xc('BUILD_STARTED'));
  const r1 = await h.post(started, { 'x-apple-signature': sign(started), 'content-type': 'application/json; charset=utf-8' });
  assert.equal(r1.statusCode, 200, r1.body);
  assert.equal(h.store.events('casahub').at(-1).source, 'xcode-cloud');
  const done = JSON.stringify(xc('BUILD_COMPLETED', { completionStatus: 'SUCCEEDED' }));
  const r2 = await h.post(done, { 'content-type': 'application/json' }, `${R.BUILD_EVENTS_PATH}?app=casahub&key=${B.xcodeCloudKey(SECRET, 'casahub')}`);
  assert.equal(r2.statusCode, 200, r2.body);
  assert.equal(h.store.events('casahub').at(-1).status, 'success');
  const ping = JSON.stringify({ data: { type: 'webhookPingCreated', id: 'p' } });
  const r3 = await h.post(ping, { 'x-apple-signature': sign(ping) }, `${R.BUILD_EVENTS_PATH}?app=casahub`);
  assert.equal(r3.statusCode, 200);
  assert.equal(r3.json().ignored, true);
  assert.equal(h.store.events('casahub').length, 2);
  const notXc = JSON.stringify({ hello: 1 });
  assert.equal((await h.post(notXc, {}, `${R.BUILD_EVENTS_PATH}?app=casahub&key=${B.xcodeCloudKey(SECRET, 'casahub')}`)).statusCode, 400);
  assert.equal(h.sent.length, 0, 'no push for started/success-not-TestFlight');
});

/* ---------------------------------------------------------- durability --- */

test('2xx only after the write: the file holds the event when the reply comes; reload reads it back', async () => {
  const h = await harness();
  const r = await h.post(ev({ build: '104' }));
  assert.equal(r.statusCode, 200);
  const onDisk = JSON.parse(readFileSync(join(h.dir, 'builds.json'), 'utf8'));
  assert.equal(onDisk.events.casahub[0].id, r.json().event_id);
  assert.equal(new B.BuildStore(h.dir, false).events('casahub')[0].build, '104');
});

test('an unreadable store is never overwritten: writes refuse with the reason (500), reads show it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'builds-'));
  writeFileSync(join(dir, 'builds.json'), '{"v":1,"events":{');
  const h = await harness({ dir });
  const r = await h.post(ev());
  assert.equal(r.statusCode, 500);
  assert.match(r.json().reason, /unreadable/);
  assert.equal(readFileSync(join(dir, 'builds.json'), 'utf8'), '{"v":1,"events":{');
  const g = await h.app.inject({ method: 'GET', url: '/api/builds', headers: { authorization: 'Bearer admin' } });
  assert.match(g.json().store_error, /unreadable/);
  const d = await h.app.inject({ method: 'POST', url: '/api/builds/casahub/dispatch', headers: { authorization: 'Bearer admin' }, payload: {} });
  assert.equal(d.statusCode, 500);
  assert.equal(h.fetches.length, 0);
});

test('a write that fails (data dir gone) is a 500 with the reason, not a 2xx', async () => {
  const h = await harness({ dir: join(tmpdir(), 'builds-does-not-exist-' + process.pid) });
  const r = await h.post(ev());
  assert.equal(r.statusCode, 500);
  assert.equal(r.json().error, 'not_stored');
});

test('ring buffer: the last 50 events per app, other apps untouched', async () => {
  const h = await harness();
  for (let i = 0; i < 57; i++) { h.clock.t += 1000; assert.equal((await h.post(ev({ build: String(i) }))).statusCode, 200); }
  await h.post(ev({ app: 'x32', build: '1' }));
  const evs = h.store.events('casahub');
  assert.equal(evs.length, B.MAX_EVENTS_PER_APP);
  assert.equal(evs[0].build, '7');
  assert.equal(evs.at(-1).build, '56');
  assert.equal(h.store.events('x32').length, 1);
  assert.equal(JSON.parse(readFileSync(join(h.dir, 'builds.json'), 'utf8')).events.casahub.length, 50);
});

test('a retried delivery (same content, within 15 min) is not stored twice', async () => {
  const h = await harness();
  const a = await h.post(ev({ build: '9' }));
  h.clock.t += 60_000;
  const b = await h.post(ev({ build: '9' }));
  assert.equal(b.json().duplicate, true);
  assert.equal(b.json().event_id, a.json().event_id);
  assert.equal(h.store.events('casahub').length, 1);
  h.clock.t += 20 * 60_000;
  assert.equal((await h.post(ev({ build: '9' }))).json().duplicate, false);
});

/* ---------------------------------------------------------------- push --- */

test('push: every failure; success only on TestFlight; stages never push', async () => {
  const h = await harness();
  for (const stage of ['checks', 'archive', 'validate']) await h.post(ev({ stage, status: 'success', build: '104' }));
  await h.post(ev({ stage: 'upload', status: 'success', build: '104' }));
  assert.equal(h.sent.length, 0, 'success short of TestFlight does not push');
  const r = await h.post(ev({ stage: 'testflight', status: 'success', build: '104', version: '1.0.3', duration_s: 840 }));
  assert.equal(r.json().push.kind, 'testflight');
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].user, 'devon');
  assert.equal(h.sent[0].payload.aps.alert.title, 'CasaHub 1.0.3 (104) on TestFlight, 14 min');
  assert.equal(h.sent[0].payload.casa_url, 'casa://lab/builds');
  await h.post(ev({ lane: 'testflight', stage: 'done', status: 'success', build: '105' }));
  assert.equal(h.sent.length, 2, 'a testflight-lane run that is done counts');
  await h.post(ev({ stage: 'validate', status: 'failure', build: '106', error: 'altool: invalid binary\nmore' }));
  assert.equal(h.sent.length, 3);
  assert.equal(h.sent[2].payload.aps.alert.title, 'CasaHub (106) build failed');
  assert.equal(h.sent[2].payload.aps.alert.body, 'validate (nightly): altool: invalid binary');
});

test('dedupe: one push per app+build per kind, across stages and senders; other apps/builds still push', async () => {
  const h = await harness();
  await h.post(ev({ stage: 'archive', status: 'failure', build: '104', error: 'a' }));
  await h.post(ev({ stage: 'notify', status: 'failure', build: '104', error: 'b' }));
  // Xcode Cloud reports the same build's failure: same build number, no second push.
  const body = JSON.stringify(xc('BUILD_COMPLETED', { completionStatus: 'FAILED' }));
  assert.equal((await h.post(body, { 'x-apple-signature': sign(body) })).json().push.deduped, true);
  assert.equal(h.sent.length, 1);
  await h.post(ev({ app: 'x32', stage: 'archive', status: 'failure', build: '104' }));
  await h.post(ev({ stage: 'archive', status: 'failure', build: '107' }));
  assert.equal(h.sent.length, 3);
  // Survives a restart: the record is on disk.
  const h2 = await harness({ dir: h.dir, store: new B.BuildStore(h.dir, false) });
  await h2.post(ev({ stage: 'upload', status: 'failure', build: '107', error: 'again' }));
  assert.equal(h2.sent.length, 0);
  assert.equal(B.dedupeKey({ app: 'a', build: null, sha: 'abcdef1', id: 'i' }, 'failure'), 'failure:a:sabcdef1');
});

test('a failed push is a 502 to notify.sh (so it falls back to HA notify), stored, and retried next time', async () => {
  const h = await harness({ pushOk: false });
  const r = await h.post(ev({ status: 'failure', build: '200' }));
  assert.equal(r.statusCode, 502);
  assert.equal(r.json().stored, true);
  assert.match(r.json().reason, /APNs/);
  h.cfg.pushOk = true;
  const again = await h.post(ev({ status: 'failure', build: '200' }));
  assert.equal(again.statusCode, 200);
  assert.equal(again.json().duplicate, true);
  assert.equal(again.json().push.sent, 1);
  assert.equal(h.store.events('casahub').length, 1);
  // Apple has no fallback: its delivery is a 200 even when the push failed.
  h.cfg.pushOk = false;
  const body = JSON.stringify(xc('BUILD_COMPLETED', { completionStatus: 'FAILED', number: 300 }));
  assert.equal((await h.post(body, { 'x-apple-signature': sign(body) })).statusCode, 200);
});

/* --------------------------------------------------------------- status --- */

test('stale: nightly app with no event for 26 h (or none ever) is STALE with the reason; non-nightly never', () => {
  const [nightly, plain] = APPS;
  const s0 = B.appStatus(nightly, [], T0);
  assert.equal(s0.stale, true);
  assert.match(s0.stale_reason, /no build event received yet/);
  const e = { id: '1', at: T0, source: 'notify', app: 'casahub', lane: 'nightly', stage: 'testflight', status: 'success', version: '1.0', build: '1', sha: null, duration_s: 60, url: null, error: null };
  assert.equal(B.appStatus(nightly, [e], T0 + 25.9 * 3_600_000).stale, false);
  const late = B.appStatus(nightly, [e], T0 + 31 * 3_600_000);
  assert.equal(late.stale, true);
  assert.match(late.stale_reason, /no build event for 31 h \(nightly expected every 26 h\)/);
  assert.equal(B.appStatus(plain, [], T0).stale, false);
  assert.equal(B.appStatus({ ...plain, expectedHours: 48 }, [e], T0 + 49 * 3_600_000).stale, true);
});

test('running / lost / last failure / last TestFlight', () => {
  const [a] = APPS;
  const mk = (o) => ({ id: Math.random().toString(), at: T0, source: 'notify', app: 'casahub', lane: 'nightly', stage: 'archive', status: 'running', version: null, build: '5', sha: null, duration_s: null, url: null, error: null, ...o });
  const tf = mk({ stage: 'testflight', status: 'success', version: '1.0.3', build: '4', at: T0 - 7_200_000, duration_s: 600 });
  let s = B.appStatus(a, [tf, mk({ at: T0 - 60_000 })], T0);
  assert.equal(s.running.stage, 'archive');
  assert.equal(s.last_testflight.build, '4');
  assert.equal(s.lost, null);
  s = B.appStatus(a, [tf, mk({ at: T0 - 7 * 3_600_000 })], T0);
  assert.equal(s.running, null);
  assert.equal(s.lost.stage, 'archive', 'a run silent for 6 h is a fault, not "running"');
  s = B.appStatus(a, [tf, mk({ status: 'failure', stage: 'validate', error: 'x' })], T0);
  assert.equal(s.last_failure.stage, 'validate');
  s = B.appStatus(a, [mk({ status: 'failure' }), mk({ stage: 'testflight', status: 'success' })], T0);
  assert.equal(s.last_failure, null, 'a later success clears the failure line');
});

/* ----------------------------------------------------------------- read --- */

test('GET /api/builds: admin and runner bearer read; others 404; ?app= gives events newest first', async () => {
  const h = await harness();
  await h.post(ev({ build: '1' }));
  h.clock.t += 1000;
  await h.post(ev({ build: '2' }));
  const admin = await h.app.inject({ method: 'GET', url: '/api/builds', headers: { authorization: 'Bearer admin' } });
  assert.equal(admin.statusCode, 200);
  assert.deepEqual(admin.json().apps.map((r) => r.key), ['casahub', 'x32']);
  assert.equal(admin.json().apps[0].running.build, '2');
  assert.match(admin.json().apps[1].dispatch_unavailable, /no GitHub repo/);
  const agent = await h.app.inject({ method: 'GET', url: '/api/builds?app=casahub', headers: { authorization: 'Bearer casarun1.ct105.' + 's'.repeat(40) } });
  assert.equal(agent.statusCode, 200);
  assert.deepEqual(agent.json().events.map((e) => e.build), ['2', '1']);
  assert.equal((await h.app.inject({ method: 'GET', url: '/api/builds', headers: { authorization: 'Bearer casarun1.ct105.' + 'x'.repeat(40) } })).statusCode, 404);
  assert.equal((await h.app.inject({ method: 'GET', url: '/api/builds', headers: { authorization: 'Bearer kid' } })).statusCode, 404);
  const unk = await h.app.inject({ method: 'GET', url: '/api/builds?app=nope', headers: { authorization: 'Bearer admin' } });
  assert.equal(unk.statusCode, 404);
  assert.match(unk.json().reason, /known: casahub, x32/);
  assert.ok(!admin.body.includes('ghp_'), 'the token never leaves the server');
  const off = await harness({ enabled: false });
  assert.equal((await off.app.inject({ method: 'GET', url: '/api/builds', headers: { authorization: 'Bearer admin' } })).statusCode, 404);
  assert.equal((await off.post(ev())).statusCode, 404);
});

/* ------------------------------------------------------------- dispatch --- */

const dispatch = (h, app = 'casahub', body = {}, who = 'admin') => h.app.inject({ method: 'POST', url: `/api/builds/${app}/dispatch`, headers: { authorization: `Bearer ${who}` }, payload: body });

test('dispatch: sends workflow_dispatch testflight=true on the ref, records it queued, then refuses a second tap', async () => {
  const h = await harness();
  const r = await dispatch(h, 'casahub', { ref: 'v1.0.3' });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().dispatched, true);
  assert.equal(h.fetches.length, 1);
  const f = h.fetches[0];
  assert.equal(f.url, 'https://api.github.com/repos/devswartz/Casa/actions/workflows/apple.yml/dispatches');
  assert.equal(f.init.method, 'POST');
  assert.equal(f.init.headers.authorization, 'Bearer ghp_NOT_REAL');
  assert.deepEqual(JSON.parse(f.init.body), { ref: 'v1.0.3', inputs: { testflight: 'true' } });
  assert.equal(h.store.events('casahub').at(-1).status, 'queued');
  const again = await dispatch(h);
  assert.equal(again.statusCode, 409);
  assert.equal(again.json().error, 'busy');
  assert.equal(h.fetches.length, 1, 'refused before GitHub is called');
  assert.ok(h.audits.some((a) => a.decision === 'allow' && a.target === 'casahub'));
});

test('dispatch refusals: running build, no token, no repo, bad ref, non-admin, GitHub error', async () => {
  const h = await harness();
  await h.post(ev({ status: 'running' }));
  assert.equal((await dispatch(h)).json().error, 'busy');
  await h.post(ev({ status: 'queued', stage: 'checks' }));
  assert.match((await dispatch(h)).json().reason, /queued/);
  h.clock.t += 7 * 3_600_000; // the run went silent: no longer blocks
  assert.equal((await dispatch(h)).statusCode, 200);

  const nt = await harness({ token: '' });
  const r = await dispatch(nt);
  assert.equal(r.statusCode, 409);
  assert.match(r.json().reason, /token not set/);
  assert.equal(nt.fetches.length, 0);
  assert.match((await nt.app.inject({ method: 'GET', url: '/api/builds', headers: { authorization: 'Bearer admin' } })).json().apps[0].dispatch_unavailable, /token not set/);

  const h2 = await harness();
  assert.match((await dispatch(h2, 'x32')).json().reason, /no GitHub repo/);
  assert.equal((await dispatch(h2, 'casahub', { ref: '../etc' })).statusCode, 400);
  assert.equal((await dispatch(h2, 'casahub', { ref: 'a b' })).statusCode, 400);
  assert.equal((await dispatch(h2, 'casahub', {}, 'kid')).statusCode, 404);
  assert.equal((await dispatch(h2, 'nope')).statusCode, 404);
  assert.equal(h2.fetches.length, 0);

  const gh = await harness({ gh: () => new Response(JSON.stringify({ message: 'Resource not accessible by personal access token' }), { status: 403 }) });
  const e = await dispatch(gh);
  assert.equal(e.statusCode, 502);
  assert.match(e.json().reason, /GitHub answered 403: Resource not accessible/);
  assert.equal(gh.store.events('casahub').length, 0, 'a failed dispatch records nothing');
});

test('refs: main plus tags for the picker; GitHub down still offers main', async () => {
  const h = await harness({ gh: () => new Response(JSON.stringify([{ name: 'v1.0.3' }, { name: 'v1.0.2' }, { name: 'bad name' }]), { status: 200 }) });
  const r = await h.app.inject({ method: 'GET', url: '/api/builds/casahub/refs', headers: { authorization: 'Bearer admin' } });
  assert.deepEqual(r.json().refs, ['main', 'v1.0.3', 'v1.0.2']);
  const down = await harness({ gh: () => new Response('x', { status: 500 }) });
  const d = await down.app.inject({ method: 'GET', url: '/api/builds/casahub/refs', headers: { authorization: 'Bearer admin' } });
  assert.equal(d.statusCode, 502);
  assert.deepEqual(d.json().refs, ['main']);
});

/* --------------------------------------------------------------- secrets --- */

test('readSecret: env, then NAME_FILE, then the default file; trimmed; missing = empty', () => {
  const dir = mkdtempSync(join(tmpdir(), 'builds-sec-'));
  writeFileSync(join(dir, 'a'), '  from-file\n');
  writeFileSync(join(dir, 'b'), 'from-default\n');
  assert.equal(R.readSecret('X', join(dir, 'b'), { X: ' env ' }), 'env');
  assert.equal(R.readSecret('X', join(dir, 'b'), { X_FILE: join(dir, 'a') }), 'from-file');
  assert.equal(R.readSecret('X', join(dir, 'b'), {}), 'from-default');
  assert.equal(R.readSecret('X', join(dir, 'missing'), {}), '');
});

/* ------------------------------------------------------------------- UI --- */

test('card: faults are visible (stale, failure, lost, config, intake off, load error); Ship disabled with the reason', () => {
  const row = { key: 'casahub', name: 'CasaHub', stale: true, stale_reason: 'no build event for 31 h (nightly expected every 26 h)', running: null, lost: null,
    last_failure: { stage: 'validate', lane: 'nightly', build: '9', error: 'bad <b>', at: T0 - 60_000, url: null },
    last_testflight: { version: '1.0.3', build: '104', at: T0 - 7_200_000, lane: 'nightly', duration_s: 840, url: 'https://github.com/x' }, dispatch_unavailable: 'GitHub token not set (see docs/builds.md: secrets/github-dispatch-token)' };
  const html = V.buildsCardHtml({ apps: [row], problems: ['builds.apps[2]: bad'], intake: 'CASA_BUILDS_TOKEN is not set', store_error: null }, T0);
  assert.match(html, /STALE/);
  assert.match(html, /no build event for 31 h/);
  assert.match(html, /Last build failed at validate/);
  assert.match(html, /bad &lt;b&gt;/);
  assert.match(html, /1\.0\.3 \(104\)<\/b> on TestFlight · 2 h ago · nightly · 14 min/);
  assert.match(html, /data-bship="casahub" disabled/);
  assert.match(html, /token not set/);
  assert.match(html, /Config: builds.apps\[2\]: bad/);
  assert.match(html, /CASA_BUILDS_TOKEN is not set/);
  assert.match(V.buildsCardHtml({ err: 'HTTP 500' }), /Could not load build status: HTTP 500/);
  assert.match(V.buildsCardHtml({ apps: [], problems: [] }), /No apps configured/);
  assert.equal(V.buildsCardHtml(null), '');
  const busy = V.buildRowHtml({ ...row, stale: false, last_failure: null, dispatch_unavailable: null, running: { status: 'queued', lane: 'manual', stage: 'dispatch', build: null, since: T0, url: null } }, T0);
  assert.match(busy, /QUEUED/);
  assert.match(busy, /data-bship="casahub" disabled/);
  const free = V.buildRowHtml({ ...row, stale: false, last_failure: null, dispatch_unavailable: null }, T0);
  assert.doesNotMatch(free, /disabled/);
  const sheet = V.shipSheetHtml({ app: 'casahub', name: 'CasaHub', refs: ['main', 'v1.0.3'], ref: 'main', msg: '<img>', kind: 'bad' });
  assert.match(sheet, /Ship CasaHub to TestFlight\?/);
  assert.match(sheet, /<option value="v1.0.3">/);
  assert.match(sheet, /&lt;img&gt;/);
  assert.doesNotMatch(readFileSync(join(here, '..', 'web', 'assets', 'app.js'), 'utf8').match(/async function shipClick[\s\S]*?\n}\n/)[0], /window\.confirm|\bconfirm\(/, 'in-page sheet, not window.confirm');
});

test('server.ts wires the routes, the bypasses, the secrets and the fixture switch', () => {
  const src = readFileSync(join(here, '..', 'src', 'server.ts'), 'utf8');
  assert.match(src, /if \(isBuildEventsPath\(req\.method, req\.url\)\) return;/);
  assert.match(src, /if \(isAgentBuildsRead\(req\.method, req\.url, req\.headers\.authorization\)\) return;/);
  assert.match(src, /registerBuildsRoutes\(app, \{/);
  assert.match(src, /enabled: !ha\.isFixture/);
  assert.match(src, /readSecret\('CASA_BUILDS_TOKEN', '\/secrets\/builds-token'\)/);
  assert.match(src, /readSecret\('CASA_GITHUB_DISPATCH_TOKEN', '\/secrets\/github-dispatch-token'\)/);
});
