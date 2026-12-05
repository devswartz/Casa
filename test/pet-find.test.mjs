/*
 * Find Miley (src/pet-find.ts + routes): against a MOCK Home Assistant only.
 * Nothing here can touch the real collar. Asserts the exact HA service calls,
 * the auto-off timer (fake clock, survives a restart), the visible failures
 * ("Couldn't start live mode: ..."), "not configured", and the live points.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';

process.env.CASA_HA_URL = '';
process.env.CASA_HA_TOKEN = '';
const { PetFind, FIND_LIMITS } = await import('../dist/pet-find.js');
const { registerPetFindRoutes } = await import('../dist/pet-find-routes.js');

const MIN = 60_000;
const NOW = Date.UTC(2026, 11, 4, 18, 0);
const dirs = [];
process.on('exit', () => { for (const d of dirs) { try { rmSync(d, { recursive: true, force: true }); } catch { /* temp */ } } });
const CFG = { pet: 'miley', live: 'switch.collar_live_tracking', buzzer: 'switch.collar_buzzer', led: 'switch.collar_led' };

function rig({ cfg = CFG, dir, answer = () => ({ status: 200, body: [] }), connected = true, states } = {}) {
  dir ??= mkdtempSync(join(tmpdir(), 'casa-find-')); dirs.push(dir);
  const clock = { now: NOW };
  const calls = [];
  const boosts = [];
  const pts = [];
  const st = states ?? new Map(Object.values(CFG).filter((v) => v !== 'miley').map((e) => [e, { state: 'off' }]));
  const ha = { connected, states: st, callService: async (d, s, data) => { calls.push(`${d}.${s} ${data.entity_id}`); const r = await answer(d, s, data); if (r.status < 300 && typeof st.get(data.entity_id) !== 'undefined') st.get(data.entity_id).state = s === 'turn_on' ? 'on' : 'off'; return r; } };
  const people = { track: (k, a, b) => ({ track: pts.filter((p) => p.ts >= a && p.ts < b), truncated: false }), boost: (k, u) => boosts.push([k, u]) };
  const logs = [];
  const find = new PetFind({ dataDir: dir, cfg, ha, people, log: (m) => logs.push(m), now: () => clock.now });
  return { find, clock, calls, boosts, pts, ha, logs, dir, st };
}

test('live on: calls switch.turn_on on the configured entity, arms a 5 min off timer and the live-fix boost', async () => {
  const r = rig();
  const res = await r.find.turnOn('live');
  assert.equal(res.ok, true);
  assert.deepEqual(r.calls, ['switch.turn_on switch.collar_live_tracking']);
  assert.equal(res.status.live.on, true);
  assert.equal(res.status.live.until_ms, NOW + 5 * MIN);
  assert.equal(res.status.live.entity, 'on');
  assert.deepEqual(r.boosts.at(-1), ['miley', NOW + 5 * MIN]);
});

test('auto-off: nothing before the time, switch.turn_off after it, boost ended; a restart keeps the timer', async () => {
  const r = rig();
  await r.find.turnOn('live', 10);
  r.clock.now = NOW + 9 * MIN; await r.find.tick();
  assert.equal(r.calls.length, 1, 'not yet');
  // casa restarts inside the window: same sqlite, new object.
  r.find.stop();
  const again = rig({ dir: r.dir }); again.clock.now = NOW + 10 * MIN + 1;
  assert.equal(again.find.status().live.on, true, 'survives a restart');
  await again.find.tick();
  assert.deepEqual(again.calls, ['switch.turn_off switch.collar_live_tracking']);
  assert.equal(again.find.status().live.on, false);
  assert.equal(again.boosts.at(-1)[1], 0, 'every-fix boost ended');
});

test('auto-off that HA refuses stays VISIBLE (off_error) and is retried until it works', async () => {
  let fail = true;
  const r = rig({ answer: (d, s) => (s === 'turn_off' && fail ? { status: 500, body: { message: 'tractive offline' } } : { status: 200, body: [] }) });
  await r.find.turnOn('live', 5);
  r.clock.now = NOW + 6 * MIN; await r.find.tick();
  const s = r.find.status();
  assert.equal(s.live.on, true, 'still on as far as casa can tell');
  assert.match(s.live.off_error, /Home Assistant answered 500: tractive offline/);
  fail = false; r.clock.now += 11_000; await r.find.tick();
  assert.equal(r.find.status().live.on, false);
  assert.equal(r.calls.filter((c) => c.startsWith('switch.turn_off')).length, 2);
});

test('failures say why: HA refuses, HA unreachable, HA down, entity missing/unavailable; nothing is armed', async () => {
  const refuse = rig({ answer: () => ({ status: 400, body: { message: 'Entity is unavailable' } }) });
  const a = await refuse.find.turnOn('live');
  assert.equal(a.ok, false); assert.equal(a.http, 502);
  assert.equal(a.error, "Couldn't start live mode: Home Assistant answered 400: Entity is unavailable");
  assert.equal(refuse.find.status().live.on, false, 'no timer for a call that failed');
  const boom = rig({ answer: () => { throw new Error('ECONNREFUSED'); } });
  assert.match((await boom.find.turnOn('live')).error, /^Couldn't start live mode: Home Assistant did not answer \(ECONNREFUSED\)/);
  const down = rig({ connected: false });
  assert.equal((await down.find.turnOn('live')).error, "Couldn't start live mode: Home Assistant is not connected");
  assert.equal(down.calls.length, 0, 'no call when HA is down');
  const gone = rig({ states: new Map() });
  assert.match((await gone.find.turnOn('buzzer')).error, /^Couldn't turn on the buzzer: Home Assistant has no switch\.collar_buzzer/);
  const unav = rig({ states: new Map([[CFG.live, { state: 'unavailable' }]]) });
  assert.match((await unav.find.turnOn('live')).error, /collar is unavailable/);
});

test('not configured is said, per button, and never a silent success', async () => {
  const r = rig({ cfg: { pet: 'miley', live: '', buzzer: '', led: '' } });
  const s = r.find.status();
  assert.equal(s.configured, false);
  assert.match(s.message, /Find Miley is not configured on this server \(CASA_TRACTIVE_LIVE_ENTITY is not set\)/);
  assert.deepEqual(s.missing, ['CASA_TRACTIVE_LIVE_ENTITY', 'CASA_TRACTIVE_BUZZER_ENTITY', 'CASA_TRACTIVE_LED_ENTITY']);
  const res = await r.find.turnOn('live');
  assert.equal(res.ok, false); assert.equal(res.http, 503);
  assert.match(res.error, /^Not configured: CASA_TRACTIVE_LIVE_ENTITY/);
  assert.equal(r.calls.length, 0);
  const odd = rig({ cfg: { pet: 'miley', live: 'light.kitchen', buzzer: '', led: '' }, states: new Map([['light.kitchen', { state: 'on' }]]) });
  assert.match((await odd.find.turnOn('live')).error, /is not a switch entity/, 'only switch.* may ever be called');
  assert.equal(odd.calls.length, 0);
});

test('durations are capped: more than 10 min live, or 0, is refused; buzzer defaults to a minute', async () => {
  const r = rig();
  assert.equal((await r.find.turnOn('live', 11)).http, 400);
  assert.equal((await r.find.turnOn('live', 0)).http, 400);
  assert.equal((await r.find.turnOn('live', 10)).ok, true);
  const b = await r.find.turnOn('buzzer');
  assert.equal(b.status.buzzer.until_ms, NOW + FIND_LIMITS.buzzer.dfltMs);
  assert.deepEqual(r.calls.at(-1), 'switch.turn_on switch.collar_buzzer');
  assert.equal((await r.find.turnOff('buzzer')).ok, true);
  assert.equal(r.find.status().buzzer.on, false);
});

test('live points since live mode started come with the status; none when it is off', async () => {
  const r = rig();
  r.pts.push({ ts: NOW - MIN, lat: 1, lon: 2, accuracy: 5 });
  assert.deepEqual(r.find.status().points, []);
  await r.find.turnOn('live');
  r.clock.now = NOW + 20_000; r.pts.push({ ts: NOW + 10_000, lat: 1.0001, lon: 2, accuracy: 4 }, { ts: NOW + 13_000, lat: 1.0002, lon: 2, accuracy: 4 });
  const s = r.find.status();
  assert.equal(s.points.length, 3);
  assert.equal(s.last_point_ms, NOW + 13_000);
});

// ---------------------------------------------------------------- routes ---

async function app(find, { allowed = true, role = 'admin' } = {}) {
  const a = Fastify();
  a.addHook('preHandler', async (req) => { req.principal = { user: 'devon', role, device: 'd' }; });
  const audit = []; 
  registerPetFindRoutes(a, { find, people: { visibleTo: (rl) => (rl === 'admin' ? [{ key: 'miley' }, { key: 'devon' }] : [{ key: 'devon' }]) }, audit: { log: (e) => audit.push(e) }, surfaceAllowed: () => allowed });
  await a.ready();
  return { a, audit };
}

test('routes: status, start, visible failure body, wrong pet / role / thing are refused', async () => {
  const r = rig();
  const { a, audit } = await app(r.find);
  assert.equal((await a.inject({ url: '/api/v1/pets/miley/find' })).json().configured, true);
  assert.equal((await a.inject({ url: '/api/v1/pets/devon/find' })).statusCode, 404, 'only the configured pet');
  const ok = await a.inject({ method: 'POST', url: '/api/v1/pets/miley/find', payload: { thing: 'live', on: true, minutes: 5 } });
  assert.equal(ok.statusCode, 200); assert.equal(ok.json().live.on, true);
  assert.equal((await a.inject({ method: 'POST', url: '/api/v1/pets/miley/find', payload: { thing: 'door', on: true } })).statusCode, 400);
  assert.equal((await a.inject({ method: 'POST', url: '/api/v1/pets/miley/find', payload: { thing: 'live' } })).statusCode, 400);
  assert.equal(audit.at(0).decision, 'allow');
  const bad = rig({ answer: () => ({ status: 503, body: {} }) });
  const b = await app(bad.find);
  const res = await b.a.inject({ method: 'POST', url: '/api/v1/pets/miley/find', payload: { thing: 'live', on: true } });
  assert.equal(res.statusCode, 502);
  assert.equal(res.json().error, "Couldn't start live mode: Home Assistant answered 503");
  assert.equal(b.audit.at(0).decision, 'deny');
  const member = await app(r.find, { role: 'member' });
  assert.equal((await member.a.inject({ url: '/api/v1/pets/miley/find' })).statusCode, 404, 'a role that cannot see Miley cannot find her');
  const off = await app(r.find, { allowed: false });
  assert.equal((await off.a.inject({ url: '/api/v1/pets/miley/find' })).statusCode, 404);
  const none = await app(rig({ cfg: { pet: 'miley', live: '', buzzer: '', led: '' } }).find);
  const nc = await none.a.inject({ method: 'POST', url: '/api/v1/pets/miley/find', payload: { thing: 'live', on: true } });
  assert.equal(nc.statusCode, 503); assert.match(nc.json().error, /^Not configured/);
});

// ------------------------------------------------------------------ card ---

test('card markup: failure and off_error are shown, not-configured is said, countdown reads mm:ss', async () => {
  const { findHtml, left } = await import('../web/assets/pet-find.js');
  const st = { configured: true, can: { live: true, buzzer: true, led: false }, missing: [], live: { on: true, until_ms: 200_000, off_error: 'HA answered 500', entity: 'on' }, buzzer: { on: false }, led: { on: false }, points: [], last_point_ms: null };
  const h = findHtml('Miley', st, "Couldn't start live mode: Home Assistant is not connected", false, 0);
  assert.match(h, /Find Miley now · 3:20 · Stop/);
  assert.match(h, /Couldn’t start live mode|Couldn't start live mode: Home Assistant is not connected/);
  assert.match(h, /Couldn’t turn off live mode: HA answered 500/);
  assert.match(h, /data-find="on:buzzer"/); assert.doesNotMatch(h, /data-find="on:led"/, 'no LED entity, no LED button');
  assert.match(findHtml('Miley', { configured: false, missing: ['CASA_TRACTIVE_LIVE_ENTITY'] }, null, false), /not set up on this server/);
  assert.equal(findHtml('Miley', null, null, false), '');
  assert.equal(left(65_000, 0), '1:05');
});

test('status carries the collar: battery and the DEVICE last-report time, with ok / old / silent states', () => {
  const r = rig();
  const set = (o) => { r.find.deps = null; };
  void set;
  const mk = (row) => {
    const d = rig();
    d.find.deps.people.live = () => [{ key: 'miley', battery: 44, battery_state: null, ...row }];
    return d.find.status().collar;
  };
  assert.deepEqual(mk({ last_ms: NOW - 5 * MIN }), { state: 'ok', power_saving: false, report_ms: NOW - 5 * MIN, battery: 44, charging: false });
  assert.equal(mk({ last_ms: NOW - 3 * 60 * MIN }).state, 'old');
  assert.equal(mk({ last_ms: NOW - 13 * 60 * MIN }).state, 'silent');
  assert.equal(mk({ last_ms: null }).state, 'unknown');
  assert.equal(r.find.status().collar, null, 'no live() on this server: no claim');
});

test('unavailable switch while the collar saves power at Home: plain, non-fault wording; otherwise the old wording', async () => {
  for (const [saving, want] of [[true, /Miley is at Home and her collar is saving power, so live mode and the buzzer aren't available until she leaves Home/], [false, /the collar is unavailable in Home Assistant/]]) {
    const r = rig();
    r.st.set(CFG.live, { state: 'unavailable' });
    const dir = r.dir;
    r.find.stop();
    const clock = { now: NOW };
    const people = { track: () => ({ track: [], truncated: false }), live: () => [{ key: 'miley', battery: 100, battery_state: null, last_ms: NOW - 3 * 3_600_000, report_ms: NOW - 3 * 3_600_000, power_saving: saving }] };
    const find = new PetFind({ dataDir: dir, cfg: CFG, ha: { connected: true, states: r.st, callService: async () => ({ status: 200, body: [] }) }, people, log: () => {}, now: () => clock.now });
    const res = await find.turnOn('live');
    assert.equal(res.ok, false);
    assert.match(res.error, want);
    assert.equal(res.status.collar.power_saving, saving);
    assert.equal(res.status.collar.state, saving ? 'ok' : 'old');
    find.stop();
  }
});
