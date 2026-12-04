/*
 * The maintenance layer, Phase 0/1 (src/maint.ts, src/maint-kinds.ts,
 * src/maint-routes.ts; docs/maintenance-layer.md).
 *
 * Asserted: HTTP ingest auth (401 / 403 source_mismatch / 503 unset), schema
 * limits (400, 413), idempotent event_id, heartbeat not stored, clock_suspect
 * never pushes, the registry (safety cannot be downgraded, unknown kind is
 * maintenance, Vida is not a default recipient), grouping (5 fires = 1 case),
 * flap guard, reopen, settle, WAN collateral, the lock deadline (5/15 min,
 * only earlier, fires with mode off, once, superseded, follow-up), heartbeat
 * missing => urgent, a failed push FAILS VISIBLY (outcome, retries, then a
 * casa.push.failed case and break-glass for safety), no_devices, quiet hours
 * and the morning summary, MQTT ingest, the legacy mirror and the rate limit.
 * No APNs, no broker: fakes throughout.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';

const { Maint, parseEvent, parseEventTokens, sourceForToken, RETRY_DELAYS_MS } = await import('../dist/maint.js');
const { registerMaintRoutes, EVENTS_PATH } = await import('../dist/maint-routes.js');
const { lookupKind, fingerprint, kindFamily, recipientsFor, parseRecipients } = await import('../dist/maint-kinds.js');
const { Audit } = await import('../dist/audit.js');

const T0 = Date.parse('2026-12-04T12:00:00Z'); // noon UTC: daytime, outside quiet hours
const TOKEN = 'ct105-cron-token-0123456789-abcdef';
const HA_TOKEN = 'ha-token-0123456789-abcdefghijkl';
const hex = (s) => createHash('sha256').update(s).digest('hex');

function make({ mode = 'shadow', devices = { devon: ['d1'], vida: ['v1'] }, sendOk = true, home = true, now = T0, recipients = {}, breakGlass } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'maint-'));
  const clock = { t: now };
  const sent = [];
  const bg = [];
  const push = {
    ok: sendOk,
    configured: () => true,
    devicesFor: (u) => devices[u] ?? [],
    async sendToUser(u, payload) {
      sent.push({ user: u, payload });
      return push.ok ? { sent: 1, failed: 0, pruned: 0, errors: [] } : { sent: 0, failed: 1, pruned: 0, errors: ['APNs 500 InternalServerError'] };
    },
  };
  const homeRef = { v: home };
  const m = new Maint({
    dataDir: dir, push, users: () => ['devon', 'vida'], mode, tz: 'UTC', recipients,
    someoneHome: () => homeRef.v, now: () => clock.t,
    breakGlass: breakGlass ?? (async (title, body) => { bg.push({ title, body }); return { ok: true, detail: 'HA 200' }; }),
  });
  return { m, clock, sent, push, bg, homeRef, dir };
}

const ev = (o = {}) => {
  const e = parseEvent({ title: 'Test', kind: 'test.ping', ...o }, 'ha');
  if (e instanceof Error) throw e;
  return e;
};

async function http(opts = {}) {
  const h = make(opts);
  const audit = new Audit(h.dir);
  const app = Fastify();
  const tokens = new Map([['ct105-cron', hex(TOKEN)], ['ha', hex(HA_TOKEN)]]);
  const tok = { v: tokens };
  registerMaintRoutes(app, { maint: h.m, audit, tokens: () => tok.v, canView: (req) => req.headers['x-admin'] === '1' });
  await app.ready();
  const post = (body, token = TOKEN) => app.inject({ method: 'POST', url: EVENTS_PATH, headers: token ? { authorization: `Bearer ${token}` } : {}, payload: body });
  return { ...h, app, post, tok };
}

/* ------------------------------------------------------------ registry --- */

test('registry: longest prefix wins, unknown kinds are maintenance, safety is direct', () => {
  assert.equal(lookupKind('garage.left_open').spec.lane, 'direct');
  assert.equal(lookupKind('garage.left_open').spec.safety, true);
  assert.equal(lookupKind('lock.unavailable').spec.deadline, 'lock');
  assert.equal(lookupKind('media.share_rejected').spec.lane, 'direct');
  assert.equal(lookupKind('media.youtube.done').spec.lane, 'log');
  assert.equal(lookupKind('something.new').spec.lane, 'maintenance');
  assert.equal(lookupKind('garagex').spec.lane, 'maintenance', 'prefix needs a dot boundary');
  assert.equal(kindFamily('net.wan.down'), 'net.wan');
  assert.equal(fingerprint('net.wan.down', 'WAN '), fingerprint('net.wan.up', 'wan'));
});

test('recipients: Vida is in no default list; CASA_MAINT_RECIPIENTS can add her per kind', () => {
  for (const k of ['door.person', 'lock.unlock_failed', 'garage.left_open', 'safety.smoke', 'media.share_rejected']) {
    assert.deepEqual(recipientsFor(k, {}), ['devon'], k);
  }
  const { map, problems } = parseRecipients('door.person=devon,vida; garage=devon; bad entry!');
  assert.deepEqual(recipientsFor('door.person', map), ['devon', 'vida']);
  assert.equal(problems.length, 1);
});

/* -------------------------------------------------------------- ingest --- */

test('http: missing / wrong token 401, unset tokens 503, foreign source 403, prefix source allowed', async () => {
  const h = await http();
  assert.equal((await h.post({ kind: 'test.x', title: 't' }, '')).statusCode, 401);
  assert.equal((await h.post({ kind: 'test.x', title: 't' }, 'wrong-token-0123456789-abcdefghij')).statusCode, 401);
  const r403 = await h.post({ kind: 'test.x', title: 't', source: 'ha' });
  assert.equal(r403.statusCode, 403);
  assert.equal(r403.json().error, 'source_mismatch');
  const ok = await h.post({ kind: 'test.x', title: 't', source: 'ct105-cron:vpnwatch' });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().results[0].outcome, 'logged');
  h.tok.v = new Map();
  assert.equal((await h.post({ kind: 'test.x', title: 't' })).statusCode, 503);
});

test('http: schema limits are 400 (rejected, not truncated); > 8 KB is 413; batch works', async () => {
  const h = await http();
  assert.equal((await h.post({ kind: 'test.x' })).statusCode, 400);
  assert.equal((await h.post({ kind: 'Bad Kind', title: 't' })).statusCode, 400);
  assert.equal((await h.post({ kind: 'test.x', title: 'x'.repeat(81) })).statusCode, 400);
  assert.equal((await h.post({ kind: 'test.x', title: 't', severity: 'loud' })).statusCode, 400);
  assert.equal((await h.post({ kind: 'test.x', title: 't', url: 'https://evil.example' })).statusCode, 400);
  assert.equal((await h.post({ kind: 'test.x', title: 't', payload: { a: 'x'.repeat(4100) } })).statusCode, 400);
  assert.equal((await h.post({ kind: 'test.x', title: 't', body: 'x'.repeat(9000) })).statusCode, 413);
  const b = await h.post({ events: [{ kind: 'test.a', title: 'a' }, { kind: 'test.b', title: 'b' }] });
  assert.equal(b.statusCode, 200);
  assert.equal(b.json().results.length, 2);
});

test('idempotency: the same (source, event_id) is stored once and answers duplicate', async () => {
  const h = await http();
  const e = { kind: 'cron.vpn', title: 'VPN degraded', event_id: 'abc-1' };
  const a = (await h.post(e)).json().results[0];
  const b = (await h.post(e)).json().results[0];
  assert.equal(a.outcome, 'new_case');
  assert.equal(b.outcome, 'duplicate');
  assert.equal(b.id, a.id);
  assert.equal(h.m.db.prepare('SELECT COUNT(*) n FROM maint_events').get().n, 1);
  assert.equal(h.m.db.prepare('SELECT event_count FROM maint_cases').get().event_count, 1);
});

test('heartbeat: updates the source, never a row in maint_events', async () => {
  const h = await http();
  const r = (await h.post({ kind: 'heartbeat', title: 'heartbeat', source: 'ct105-cron:vpnwatch', payload: { expect_every_s: 300 } })).json().results[0];
  assert.equal(r.outcome, 'heartbeat');
  assert.equal(h.m.db.prepare('SELECT COUNT(*) n FROM maint_events').get().n, 0);
  const s = h.m.db.prepare("SELECT * FROM maint_sources WHERE source = 'ct105-cron:vpnwatch'").get();
  assert.equal(s.last_seen, T0);
  assert.equal(s.expect_every_s, 300);
});

test('rate limit: over 120/min from one source is 429 and opens ONE ingest.flood case', async () => {
  const h = await http();
  for (let i = 0; i < 120; i++) assert.equal((await h.post({ kind: 'test.x', title: 't' })).statusCode, 200);
  assert.equal((await h.post({ kind: 'test.x', title: 't' })).statusCode, 429);
  assert.equal((await h.post({ kind: 'test.x', title: 't' })).statusCode, 429);
  await new Promise((r) => setImmediate(r));
  assert.equal(h.m.db.prepare("SELECT COUNT(*) n FROM maint_cases WHERE kind = 'ingest.flood'").get().n, 1);
});

test('admin read API: 404 without the surface, overview and case detail with it', async () => {
  const h = await http();
  await h.post({ kind: 'cron.vpn', title: 'VPN degraded' });
  assert.equal((await h.app.inject({ url: '/api/v1/maint/overview' })).statusCode, 404);
  const o = (await h.app.inject({ url: '/api/v1/maint/overview', headers: { 'x-admin': '1' } })).json();
  assert.equal(o.cases.length, 1);
  assert.equal(o.health.mode, 'shadow');
  const d = (await h.app.inject({ url: `/api/v1/maint/cases/${o.cases[0].id}`, headers: { 'x-admin': '1' } })).json();
  assert.equal(d.events.length, 1);
});

test('tokens: parsed from source=sha256 pairs; a bad entry is reported, never guessed', () => {
  const { tokens, problems } = parseEventTokens(`ha=${hex(HA_TOKEN)}, broken=xyz`);
  assert.equal(tokens.size, 1);
  assert.equal(problems.length, 1);
  assert.equal(sourceForToken(HA_TOKEN, tokens), 'ha');
  assert.equal(sourceForToken('short', tokens), null);
});

/* ---------------------------------------------------------- the lanes --- */

test('direct lane: pushes Devon at once; caller cannot add Vida; cooldown dedupes', async () => {
  const h = make();
  const r = await h.m.ingest(ev({ kind: 'door.person', dedupe_key: 'front_door', title: 'Person at Front Door', to: ['devon', 'vida'] }), 'mqtt');
  assert.equal(r.outcome, 'pushed');
  assert.deepEqual(h.sent.map((s) => s.user), ['devon']);
  assert.match(r.detail, /not a recipient of door\.person: vida/);
  const r2 = await h.m.ingest(ev({ kind: 'door.person', dedupe_key: 'front_door', title: 'Person at Front Door' }), 'mqtt');
  assert.equal(r2.outcome, 'deduped');
  h.clock.t += 181_000;
  assert.equal((await h.m.ingest(ev({ kind: 'door.person', dedupe_key: 'front_door', title: 'Person' }), 'mqtt')).outcome, 'pushed');
});

test('direct lane: Vida only when the per-kind config says so', async () => {
  const h = make({ recipients: { 'door.person': ['devon', 'vida'] } });
  await h.m.ingest(ev({ kind: 'door.person', dedupe_key: 'front_door', title: 'Person' }), 'mqtt');
  assert.deepEqual(h.sent.map((s) => s.user).sort(), ['devon', 'vida']);
});

test('direct lane: a safety kind cannot be downgraded by the caller and is time-sensitive', async () => {
  const h = make();
  const r = await h.m.ingest(ev({ kind: 'lock.unlock_failed', title: 'Front door did not unlock', severity: 'debug' }), 'mqtt');
  assert.equal(r.lane, 'direct');
  assert.equal(r.outcome, 'pushed');
  assert.equal(h.sent[0].payload.aps['interruption-level'], 'time-sensitive');
});

test('direct lane: clock_suspect is logged, never pushed (bad data)', async () => {
  const h = make();
  const r = await h.m.ingest(ev({ kind: 'door.person', title: 'Person', occurred_at: new Date(T0 - 2 * 86_400_000).toISOString() }), 'mqtt');
  assert.equal(r.outcome, 'logged');
  assert.equal(h.sent.length, 0);
  assert.equal(h.m.db.prepare('SELECT clock_suspect FROM maint_events').get().clock_suspect, 1);
});

test('a failed push FAILS VISIBLY: push_failed, 3 retries, then a casa.push.failed case and break-glass', async () => {
  const h = make({ sendOk: false });
  const r = await h.m.ingest(ev({ kind: 'garage.left_open', title: 'Garage open' }), 'mqtt');
  assert.equal(r.outcome, 'push_failed');
  assert.match(r.detail, /APNs 500/);
  assert.equal(h.m.db.prepare("SELECT outcome FROM maint_events WHERE kind = 'garage.left_open'").get().outcome, 'push_failed');
  for (const d of RETRY_DELAYS_MS) { h.clock.t += d; await h.m.tick(); }
  const attempts = h.m.db.prepare("SELECT attempt, outcome FROM maint_deliveries WHERE person = 'devon' ORDER BY id").all();
  assert.deepEqual(attempts.map((a) => a.attempt), [1, 2, 3, 4]);
  assert.ok(attempts.every((a) => a.outcome === 'failed'));
  assert.equal(h.m.db.prepare("SELECT COUNT(*) n FROM maint_cases WHERE kind = 'casa.push.failed'").get().n, 1);
  assert.equal(h.bg.length, 1, 'safety kind => break-glass');
  assert.match(h.bg[0].body, /Casa could not deliver: Garage open/);
  assert.equal(h.m.stats().deliveries_failed_24h >= 4, true);
});

test('a retry that succeeds marks the event pushed', async () => {
  const h = make({ sendOk: false });
  await h.m.ingest(ev({ kind: 'door.person', title: 'Person' }), 'mqtt');
  h.push.ok = true;
  h.clock.t += RETRY_DELAYS_MS[0];
  await h.m.tick();
  assert.equal(h.m.db.prepare("SELECT outcome FROM maint_events WHERE kind = 'door.person'").get().outcome, 'pushed');
  assert.equal(h.bg.length, 0);
});

test('no device: its own outcome and a casa.push.no_devices case, not a quiet success', async () => {
  const h = make({ devices: {} });
  const r = await h.m.ingest(ev({ kind: 'door.person', title: 'Person' }), 'mqtt');
  assert.equal(r.outcome, 'push_failed');
  assert.match(r.detail, /no push device registered for devon/);
  assert.equal(h.m.db.prepare("SELECT COUNT(*) n FROM maint_cases WHERE kind = 'casa.push.no_devices'").get().n, 1);
});

/* ---------------------------------------------------- grouping & flaps --- */

test('grouping: 5 fires of one fingerprint = 1 case with event_count 5, no pushes in shadow', async () => {
  const h = make();
  for (let i = 0; i < 5; i++) { await h.m.ingest(ev({ kind: 'svc.noteapp.health', dedupe_key: 'prod', title: 'NoteApp down' }), 'mqtt'); h.clock.t += 10_000; }
  const cases = h.m.db.prepare('SELECT * FROM maint_cases').all();
  assert.equal(cases.length, 1);
  assert.equal(cases[0].event_count, 5);
  assert.equal(cases[0].fire_count, 1);
  assert.equal(h.sent.length, 0);
});

test('flap guard: fire/resolve ×4 in an hour = 1 case, fire_count 4, flapping, wake_at never earlier', async () => {
  const h = make();
  const first = await h.m.ingest(ev({ kind: 'net.wan.down', dedupe_key: 'wan', title: 'Internet down' }), 'mqtt');
  const wake0 = h.m.db.prepare('SELECT wake_at FROM maint_cases').get().wake_at;
  for (let i = 0; i < 3; i++) {
    h.clock.t += 60_000;
    await h.m.ingest(ev({ kind: 'net.wan.up', dedupe_key: 'wan', title: 'Internet up', state: 'resolved' }), 'mqtt');
    h.clock.t += 60_000;
    const r = await h.m.ingest(ev({ kind: 'net.wan.down', dedupe_key: 'wan', title: 'Internet down' }), 'mqtt');
    assert.equal(r.case_id, first.case_id);
  }
  const c = h.m.db.prepare('SELECT * FROM maint_cases').get();
  assert.equal(h.m.db.prepare('SELECT COUNT(*) n FROM maint_cases').get().n, 1);
  assert.equal(c.fire_count, 4);
  assert.equal(c.wake_at, wake0);
  assert.equal(h.m.isFlapping(c), true);
});

test('settle closes a case; a re-fire within reopenS reopens the SAME case', async () => {
  const h = make();
  const a = await h.m.ingest(ev({ kind: 'tuya.watchdog', dedupe_key: 'back', title: 'Tuya offline' }), 'mqtt');
  await h.m.ingest(ev({ kind: 'tuya.watchdog', dedupe_key: 'back', title: 'Tuya back', state: 'resolved' }), 'mqtt');
  h.clock.t += 301_000;
  await h.m.tick();
  let c = h.m.db.prepare('SELECT * FROM maint_cases').get();
  assert.equal(c.state, 'resolved');
  assert.equal(c.resolution, 'self_healed');
  h.clock.t += 600_000;
  const b = await h.m.ingest(ev({ kind: 'tuya.watchdog', dedupe_key: 'back', title: 'Tuya offline' }), 'mqtt');
  assert.equal(b.outcome, 'reopened');
  assert.equal(b.case_id, a.case_id);
  c = h.m.db.prepare('SELECT * FROM maint_cases').get();
  assert.equal(c.state, 'open');
  assert.equal(c.fire_count, 2);
  h.clock.t += 3_600_000;
  await h.m.ingest(ev({ kind: 'tuya.watchdog', dedupe_key: 'back', title: 'Tuya back', state: 'resolved' }), 'mqtt');
  h.clock.t += 301_000; await h.m.tick();
  h.clock.t += 1_801_000;
  assert.equal((await h.m.ingest(ev({ kind: 'tuya.watchdog', dedupe_key: 'back', title: 'Tuya offline' }), 'mqtt')).outcome, 'new_case');
});

test('WAN collateral: child links to the parent, no wake_at, closes as collateral; a lingering child gets a wake', async () => {
  const h = make();
  const wan = await h.m.ingest(ev({ kind: 'net.wan.down', dedupe_key: 'wan', title: 'Internet down' }), 'mqtt');
  const na = await h.m.ingest(ev({ kind: 'svc.noteapp.health', dedupe_key: 'prod', title: 'NoteApp down' }), 'mqtt');
  const tu = await h.m.ingest(ev({ kind: 'tuya.watchdog', dedupe_key: 'x', title: 'Tuya down' }), 'mqtt');
  assert.equal(na.outcome, 'collateral');
  const child = h.m.db.prepare('SELECT * FROM maint_cases WHERE id = ?').get(na.case_id);
  assert.equal(child.parent_case_id, wan.case_id);
  assert.equal(child.wake_at, null);
  await h.m.ingest(ev({ kind: 'net.wan.up', dedupe_key: 'wan', title: 'up', state: 'resolved' }), 'mqtt');
  await h.m.ingest(ev({ kind: 'svc.noteapp.health', dedupe_key: 'prod', title: 'up', state: 'resolved' }), 'mqtt');
  h.clock.t += 301_000; await h.m.tick();
  assert.equal(h.m.db.prepare('SELECT resolution FROM maint_cases WHERE id = ?').get(na.case_id).resolution, 'collateral');
  h.clock.t += 600_001; await h.m.tick();
  const t = h.m.db.prepare('SELECT * FROM maint_cases WHERE id = ?').get(tu.case_id);
  assert.equal(t.state, 'open');
  assert.equal(t.wake_at, h.clock.t, 'still firing 10 min after the parent resolved: not just collateral');
});

/* ------------------------------------------------------- lock deadline --- */

test('lock deadline: 15 min when someone is home in the day; urgent push with NO agent, mode off, once', async () => {
  const h = make({ mode: 'off' });
  const r = await h.m.ingest(ev({ kind: 'lock.lock_failed', dedupe_key: 'lock.back_door', title: 'Back door failed to lock' }), 'mqtt');
  const c = h.m.db.prepare('SELECT * FROM maint_cases WHERE id = ?').get(r.case_id);
  assert.equal(c.deadline_at - T0, 15 * 60_000);
  h.sent.length = 0; // mode off passthrough push for the new error case
  h.clock.t += 14 * 60_000; await h.m.tick();
  assert.equal(h.sent.length, 0);
  h.clock.t += 61_000; await h.m.tick();
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].user, 'devon');
  assert.equal(h.sent[0].payload.aps['interruption-level'], 'time-sensitive');
  assert.equal(h.sent[0].payload.casa_url, `casa://lab/maintenance/case/${r.case_id}`);
  h.clock.t += 60_000; await h.m.tick();
  assert.equal(h.sent.length, 1, 'once per case');
});

test('lock deadline: 5 min when the house is empty or unknown, and at night', async () => {
  for (const [home, at] of [[false, T0], [null, T0], [true, Date.parse('2026-12-04T23:00:00Z')]]) {
    const h = make({ home, now: at });
    const r = await h.m.ingest(ev({ kind: 'lock.unavailable', dedupe_key: 'lock.front_door', title: 'Front lock offline' }), 'mqtt');
    assert.equal(h.m.db.prepare('SELECT deadline_at FROM maint_cases WHERE id = ?').get(r.case_id).deadline_at - at, 5 * 60_000, `home=${home}`);
  }
});

test('lock deadline: moves only EARLIER when the house empties; muted/collateral cannot stop it', async () => {
  const h = make();
  await h.m.ingest(ev({ kind: 'net.wan.down', dedupe_key: 'wan', title: 'Internet down' }), 'mqtt');
  const r = await h.m.ingest(ev({ kind: 'lock.unavailable', dedupe_key: 'lock.front_door', title: 'Front lock offline' }), 'mqtt');
  assert.equal(r.outcome, 'collateral');
  h.clock.t += 2 * 60_000;
  h.homeRef.v = false;
  await h.m.tick();
  assert.equal(h.m.db.prepare('SELECT deadline_at FROM maint_cases WHERE id = ?').get(r.case_id).deadline_at, T0 + 5 * 60_000);
  h.homeRef.v = true;
  await h.m.tick();
  assert.equal(h.m.db.prepare('SELECT deadline_at FROM maint_cases WHERE id = ?').get(r.case_id).deadline_at, T0 + 5 * 60_000, 'never later again');
  h.clock.t += 3 * 60_000 + 1; await h.m.tick();
  assert.equal(h.sent.filter((s) => s.payload.casa_case === r.case_id).length, 1);
});

test('lock deadline: not sent when the case settled first; superseded retry; follow-up after a sent deadline', async () => {
  const h = make();
  const r = await h.m.ingest(ev({ kind: 'lock.lock_failed', dedupe_key: 'lock.back_door', title: 'Back door failed to lock' }), 'mqtt');
  await h.m.ingest(ev({ kind: 'lock.lock_failed', dedupe_key: 'lock.back_door', title: 'locked', state: 'resolved' }), 'mqtt');
  h.clock.t += 16 * 60_000; await h.m.tick();
  assert.equal(h.sent.length, 0, 'settled before the deadline: nothing sent');

  const g = make({ sendOk: false });
  const r2 = await g.m.ingest(ev({ kind: 'lock.lock_failed', dedupe_key: 'lock.back_door', title: 'Back door failed to lock' }), 'mqtt');
  g.clock.t += 15 * 60_000; await g.m.tick();
  assert.equal(g.m.db.prepare("SELECT outcome FROM maint_escalations WHERE by = 'rule:lock_deadline'").get().outcome, 'failed');
  await g.m.ingest(ev({ kind: 'lock.lock_failed', dedupe_key: 'lock.back_door', title: 'locked', state: 'resolved' }), 'mqtt');
  g.clock.t += RETRY_DELAYS_MS[0]; await g.m.tick();
  assert.equal(g.m.db.prepare("SELECT outcome FROM maint_escalations WHERE by = 'rule:lock_deadline'").get().outcome, 'superseded');
  assert.equal(g.m.db.prepare("SELECT COUNT(*) n FROM maint_escalations WHERE by = 'rule:lock_followup'").get().n, 0);

  const f = make();
  const r3 = await f.m.ingest(ev({ kind: 'lock.lock_failed', dedupe_key: 'lock.back_door', title: 'Back door failed to lock' }), 'mqtt');
  f.clock.t += 15 * 60_000; await f.m.tick();
  await f.m.ingest(ev({ kind: 'lock.lock_failed', dedupe_key: 'lock.back_door', title: 'locked', state: 'resolved' }), 'mqtt');
  assert.equal(f.sent.length, 2);
  assert.match(f.sent[1].payload.aps.alert.title, /fixed/);
  void r; void r2; void r3;
});

/* ----------------------------------------------------------- heartbeat --- */

test('heartbeat: HA silent 15 min => ha.heartbeat_missing case + URGENT push; a heartbeat resolves it', async () => {
  const h = make();
  await h.m.tick();
  assert.equal(h.sent.length, 0, 'HA never heard from: no alarm before the automation exists');
  await h.m.ingestMqtt(Buffer.from(JSON.stringify({ kind: 'heartbeat', title: 'heartbeat', source: 'spoof' })));
  assert.equal(h.m.db.prepare("SELECT last_seen FROM maint_sources WHERE source = 'ha'").get().last_seen, T0, 'MQTT forces source ha');
  h.clock.t += 14 * 60_000; await h.m.tick();
  assert.equal(h.sent.length, 0);
  h.clock.t += 61_000; await h.m.tick();
  const c = h.m.db.prepare("SELECT * FROM maint_cases WHERE kind = 'ha.heartbeat_missing'").get();
  assert.equal(c.severity, 'critical');
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].payload.aps['interruption-level'], 'time-sensitive');
  assert.match(h.sent[0].payload.aps.alert.title, /HA hasn't checked in since 12:00/);
  h.clock.t += 60_000; await h.m.tick();
  assert.equal(h.sent.length, 1, 'one alarm, not one per tick');
  await h.m.ingestMqtt(JSON.stringify({ kind: 'heartbeat', title: 'heartbeat' }));
  await new Promise((r) => setImmediate(r));
  assert.equal(h.m.db.prepare('SELECT state FROM maint_cases WHERE id = ?').get(c.id).state, 'settling');
});

test('heartbeat: a silent cron source opens cron.<job>.silent and a NORMAL escalation', async () => {
  const h = make();
  await h.m.ingest(ev({ kind: 'heartbeat', source: 'ct105-cron:vpnwatch', payload: { expect_every_s: 300 } }), 'http');
  h.clock.t += 16 * 60_000; await h.m.tick();
  assert.equal(h.m.db.prepare("SELECT COUNT(*) n FROM maint_cases WHERE kind = 'cron.vpnwatch.silent'").get().n, 1);
  assert.equal(h.m.db.prepare("SELECT level FROM maint_escalations WHERE by = 'rule:heartbeat'").get().level, 'normal');
});

/* ------------------------------------------- escalation & quiet hours --- */

test('quiet hours: a normal escalation at night is deferred, then ONE morning summary at 07:30', async () => {
  const h = make({ now: Date.parse('2026-12-04T23:00:00Z') });
  const a = await h.m.escalate(null, 'normal', 'Backup stale', 'no backup 3 days', 'rule:test');
  assert.equal(a.outcome, 'deferred_quiet');
  const u = await h.m.escalate(null, 'urgent', 'HA down', 'x', 'rule:test');
  assert.equal(u.outcome, 'sent', 'urgent ignores quiet hours');
  assert.equal(h.sent.length, 1);
  h.clock.t = Date.parse('2026-12-05T07:31:00Z'); await h.m.tick();
  assert.equal(h.sent.length, 2);
  assert.match(h.sent[1].payload.aps.alert.title, /Maintenance: 1 thing needs you/);
  h.clock.t += 60_000; await h.m.tick();
  assert.equal(h.sent.length, 2, 'one summary a day');
});

test('maintenance escalations never go to Vida, and mode off is a passthrough (one push per error case)', async () => {
  const h = make({ mode: 'off' });
  for (let i = 0; i < 3; i++) await h.m.ingest(ev({ kind: 'backup.failed', title: 'Backup failed', severity: 'error' }), 'mqtt');
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].user, 'devon');
  const s = make({ mode: 'shadow' });
  await s.m.ingest(ev({ kind: 'backup.failed', title: 'Backup failed', severity: 'error' }), 'mqtt');
  assert.equal(s.sent.length, 0, 'shadow: no agent yet, nothing sends');
});

/* -------------------------------------------------------- MQTT, legacy --- */

test('MQTT: bad messages are counted on the health block, never silently dropped', async () => {
  const h = make();
  assert.equal(await h.m.ingestMqtt('not json'), null);
  assert.equal(await h.m.ingestMqtt(JSON.stringify({ kind: 'x.y' })), null);
  const st = h.m.stats();
  assert.equal(st.mqtt_rejected_24h, 2);
  assert.match(st.last_mqtt_reject.reason, /title is required/);
  const ok = await h.m.ingestMqtt(JSON.stringify({ kind: 'appliance.washer.done', title: 'Washer done', event_id: 'ctx1' }));
  assert.equal(ok.outcome, 'logged');
  assert.equal((await h.m.ingestMqtt(JSON.stringify({ kind: 'appliance.washer.done', title: 'Washer done', event_id: 'ctx1' }))).outcome, 'duplicate');
});

test('legacy shim: every /notify/ha outcome is mirrored as a direct-lane event; failures open a case', async () => {
  const h = make();
  h.m.recordLegacy({ key: 'lock.front', person: 'devon', title: 'Lock unavailable', body: 'x', source: 'ha', urgent: true, outcome: 'sent', sent: 1, detail: null });
  h.m.recordLegacy({ key: 'lock.front', person: 'devon', title: 'Lock unavailable', body: 'x', source: 'ha', urgent: true, outcome: 'push_failed', sent: 0, detail: 'APNs 500' });
  await new Promise((r) => setImmediate(r));
  const rows = h.m.db.prepare("SELECT via, lane, outcome FROM maint_events WHERE kind = 'legacy.ha_notify' ORDER BY id").all();
  assert.deepEqual(rows.map((r) => r.outcome), ['pushed', 'push_failed']);
  assert.ok(rows.every((r) => r.via === 'legacy' && r.lane === 'direct'));
  assert.equal(h.m.db.prepare("SELECT COUNT(*) n FROM maint_cases WHERE kind = 'casa.push.failed'").get().n, 1);
});

test('production wiring: server.ts skips auth for exactly POST /api/v1/events, subscribes casa/ingest/ha, mirrors legacy', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8');
  assert.match(src, /req\.method === 'POST' && req\.url\.split\('\?'\)\[0\] === EVENTS_PATH\) return;/);
  assert.match(src, /haMqtt\.addIngest\('casa\/ingest\/ha'/);
  assert.match(src, /onRecord: \(r\) => maint\.recordLegacy\(r\)/);
  assert.match(src, /maint: maint\.stats\(\)/);
  assert.match(src, /maint\.start\(\)/);
});

test('legacy route end to end: HaNotify answers as before and its outcome lands in maint.db', async () => {
  const { HaNotify } = await import('../dist/ha-notify.js');
  const h = make();
  const audit = new Audit(h.dir);
  const tok = 'legacy-token-0123456789-abcdefghij';
  const n = new HaNotify({ dataDir: h.dir, audit, token: () => tok, users: () => ['devon', 'vida'], defaultTo: 'devon',
    push: { configured: () => true, devicesFor: () => ['d'], sendToUser: async () => ({ sent: 1, failed: 0, pruned: 0, errors: [] }) },
    now: () => h.clock.t, onRecord: (r) => h.m.recordLegacy(r) });
  const app = Fastify();
  n.register(app);
  const r = await app.inject({ method: 'POST', url: '/api/v1/notify/ha', headers: { authorization: `Bearer ${tok}` }, payload: { title: 'Lock unavailable', key: 'lock.front', urgent: true } });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.json(), { sent: 1, deduped: false, failed: 0 });
  const e = h.m.db.prepare("SELECT * FROM maint_events WHERE via = 'legacy'").get();
  assert.equal(e.outcome, 'pushed');
  assert.equal(e.title, 'Lock unavailable');
});
