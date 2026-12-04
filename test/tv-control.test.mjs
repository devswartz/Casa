/*
 * TV control (src/tv-control.ts + /api/v1/tv routes) against a FAKE launcher
 * and a FAKE Home Assistant, in one fake fetch. Nothing reaches a real TV.
 *
 * Pinned down: the power job's states in order (HA on -> wait -> HDMI 2 -> done,
 * "signal not confirmed"), repeated taps joining one job, every failure ending
 * with its reason, an unreachable launcher/HA never reading as success, nav
 * limits, the same gate as Play on TV, the audit trail without tokens or typed
 * text, and tvbox-session-switch never being called.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { TvControl, tvControlConfigFromEnv, nowLine, activityOf, NAV_KEYS } from '../dist/tv-control.js';
import { registerTvRoutes } from '../dist/tv-routes.js';

const env = {
  CASA_TV_LAUNCHER_URL: 'http://tv.lan:8765',
  CASA_TV_LAUNCHER_TOKEN: 'launcher-secret-token',
  CASA_HA_URL: 'http://ha.lan',
  CASA_HA_TOKEN: 'ha-secret-token',
  CASA_TV_VOLUME_ENTITY: 'media_player.living_room_living_room_tv',
};
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
const json = (b, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });

/** A launcher + HA in one fake fetch. `o.<route>` overrides an answer. */
function house(o = {}, e = env) {
  const calls = [];
  const st = { muted: false, gate: null };
  const f = async (url, init = {}) => {
    const u = String(url);
    const method = init.method ?? 'GET';
    calls.push({ url: u, method, auth: init.headers?.Authorization, body: init.body ? JSON.parse(init.body) : null });
    const key = `${method} ${u.replace(/^https?:\/\/[^/]+/, '')}`;
    if (o[key]) return o[key](init);
    if (u.startsWith(e.CASA_HA_URL ?? 'http://ha.lan')) {
      if (o.ha) { const r = o.ha(u, init); if (r) return r; }
      if (/\/api\/states\//.test(u)) return json({ state: 'on', attributes: { is_volume_muted: st.muted } });
      if (/volume_mute/.test(u)) st.muted = JSON.parse(init.body).is_volume_muted;
      if (st.gate && /script\/tv_power_on_safe/.test(u)) await st.gate;
      return json([]);
    }
    if (key === 'GET /v1/status') return json({ activity: 'launcher', jellyfin: false, camera: false });
    if (key === 'GET /v1/games') return json({ games: [{ id: 'slice', title: 'Slice' }, { id: 'beat-blade', title: 'Beat Blade', icon_url: '/v1/games/beat-blade/icon' }, { bad: 1 }, { id: '../etc', title: 'x' }] });
    if (key === 'GET /v1/games/beat-blade/icon') return new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } });
    if (/^POST \/v1\/(launch|home|camera|nav|text)$/.test(key)) return json({ ok: true, key: init.body ? JSON.parse(init.body).key : undefined });
    return json({ error: 'no route' }, 404);
  };
  const sleeps = [];
  const sleep = (ms) => { sleeps.push(ms); return Promise.resolve(); };
  let t = 1_000_000;
  const tv = new TvControl(tvControlConfigFromEnv(e), f, sleep, () => t);
  return { tv, calls, sleeps, st, tick: (ms) => { t += ms; } };
}
const settle = async (tv) => { while (tv.running.size) await Promise.all([...tv.running.values()]); };
const scripts = (calls) => calls.filter((c) => /services\/script/.test(c.url)).map((c) => c.url.split('/').pop());

// ------------------------------------------------------------------ power ---

test('power on: HA on script, a wait, then HDMI 2; ends "sent, signal not confirmed"', async () => {
  const { tv, calls, sleeps } = house();
  const { job } = tv.startJob('devon', 'on');
  assert.equal(job.state, 'running');
  assert.equal(job.step, 'turning_on');
  await settle(tv);
  assert.equal(job.state, 'done');
  assert.deepEqual(scripts(calls), ['tv_power_on_safe', 'tv_select_input']);
  assert.deepEqual(sleeps, [8000]);
  assert.deepEqual(calls.find((c) => /tv_select_input/.test(c.url)).body, { source: 'HDMI 2' });
  assert.match(job.message, /signal not confirmed/i);
  assert.equal(job.signal_confirmed, false);
  assert.equal(job.error, null);
});

test('power on: the job passes through turning_on, waiting, selecting_input in order', async () => {
  const seen = [];
  const step = () => [...tv.jobs.values()][0]?.step;
  const tv = new TvControl(tvControlConfigFromEnv(env), async () => { seen.push(step()); return json([]); },
    () => { seen.push(step()); return Promise.resolve(); }, () => 1);
  tv.startJob('devon', 'on');
  await settle(tv);
  assert.deepEqual([...new Set(seen)], ['turning_on', 'waiting', 'selecting_input']);
});

test('repeated taps join the running job; a different action is refused as busy', async () => {
  const h = house();
  let release; h.st.gate = new Promise((r) => { release = r; });
  const a = h.tv.startJob('devon', 'on');
  const b = h.tv.startJob('vida', 'on');
  assert.equal(b.reused, true);
  assert.equal(b.job.id, a.job.id);
  assert.throws(() => h.tv.startJob('devon', 'off'), (e) => e.code === 'busy' && /switching on/.test(e.reason));
  release();
  await settle(h.tv);
  assert.deepEqual(scripts(h.calls), ['tv_power_on_safe', 'tv_select_input'], 'one run, not two');
  assert.equal(h.tv.startJob('devon', 'off').reused, false, 'free again once finished');
});

test('power off runs script.tv_off only', async () => {
  const { tv, calls } = house();
  const { job } = tv.startJob('devon', 'off');
  await settle(tv);
  assert.equal(job.state, 'done');
  assert.deepEqual(scripts(calls), ['tv_off']);
});

test('input: HDMI 2 only runs the input script', async () => {
  const { tv, calls } = house();
  const { job } = tv.startJob('devon', 'input', 2);
  await settle(tv);
  assert.equal(job.state, 'done');
  assert.deepEqual(scripts(calls), ['tv_select_input']);
  assert.match(job.message, /signal not confirmed/i);
});

test('HA failure on the on script stops the job with the reason; the input is not attempted', async () => {
  const { tv, calls } = house({ ha: (u) => (/power_on_safe/.test(u) ? json({ message: 'tv not found' }, 500) : null) });
  const { job } = tv.startJob('devon', 'on');
  await settle(tv);
  assert.equal(job.state, 'failed');
  assert.equal(job.step, 'failed');
  assert.equal(job.error.code, 'ha_error');
  assert.match(job.error.reason, /Couldn't turn on the TV.*HTTP 500.*tv not found/);
  assert.deepEqual(scripts(calls), ['tv_power_on_safe']);
});

test('HA unreachable on the input step is a failed job, not a done one', async () => {
  const { tv } = house({ ha: (u) => { if (/select_input/.test(u)) throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); } });
  const { job } = tv.startJob('devon', 'on');
  await settle(tv);
  assert.equal(job.state, 'failed');
  assert.equal(job.error.code, 'ha_unreachable');
  assert.match(job.error.reason, /HDMI 2.*Home Assistant is unreachable \(ECONNREFUSED\)/);
});

test('no Home Assistant: power is "not configured", say so up front', () => {
  const { tv } = house({}, { ...env, CASA_HA_TOKEN: '' });
  assert.equal(tv.capabilities().power, false);
  assert.equal(tv.capabilities().volume, false);
  assert.throws(() => tv.startJob('devon', 'on'), (e) => e.code === 'not_configured');
});

test('a forbidden script can never be configured', () => {
  assert.throws(() => new TvControl(tvControlConfigFromEnv({ ...env, CASA_TV_HA_INPUT_SCRIPT: 'script.tvbox-session-switch' })), /never call/);
});

// --------------------------------------------------------------- launcher ---

test('status: launcher status and games, capabilities, a plain Now line; bad game rows dropped', async () => {
  const { tv, calls } = house();
  const s = await tv.status();
  assert.equal(s.launcher.ok, true);
  assert.deepEqual(s.games.map((g) => g.id), ['slice', 'beat-blade']);
  assert.equal(s.games[1].icon, '/api/v1/tv/games/beat-blade/icon', 'casa\'s own icon route, never the box URL');
  assert.equal(s.games[0].icon, null);
  assert.deepEqual(s.activity, { kind: 'launcher', id: null, ready: null });
  assert.deepEqual(s.configured, { launcher: true, power: true, input: true, volume: true, nav: true, text: true });
  assert.equal(s.now, 'Home screen');
  assert.ok(calls.every((c) => c.auth === 'Bearer launcher-secret-token'));
});

test('status: an unreachable launcher says why and lists nothing, never looks empty-but-fine', async () => {
  const { tv } = house({ 'GET /v1/status': () => { throw Object.assign(new Error('fetch failed'), { cause: { code: 'EHOSTUNREACH' } }); },
    'GET /v1/games': () => { throw Object.assign(new Error('fetch failed'), { cause: { code: 'EHOSTUNREACH' } }); } });
  const s = await tv.status();
  assert.equal(s.launcher.ok, false);
  assert.match(s.launcher.error, /^TV box not reachable: EHOSTUNREACH/);
  assert.match(s.games_error, /EHOSTUNREACH/);
  assert.deepEqual(s.games, []);
});

test('status: nothing configured is reported as such and calls nothing', async () => {
  const { tv, calls } = house({}, {});
  const s = await tv.status();
  assert.equal(s.launcher.ok, false);
  assert.match(s.launcher.error, /not set up/);
  assert.deepEqual(Object.values(s.configured), [false, false, false, false, false, false]);
  assert.equal(calls.length, 0);
});

test('Now line from the launcher status', () => {
  const games = [{ id: 'slice', title: 'Slice' }];
  assert.equal(nowLine({ activity: 'game:slice', activity_kind: 'game', ready: true }, games), 'Playing Slice');
  assert.equal(nowLine({ activity: 'game:beat-blade', activity_kind: 'game' }, games), 'Playing Beat Blade');
  assert.equal(nowLine({ activity: 'jellyfin', activity_kind: 'app', jellyfin: true }), 'Jellyfin');
  assert.equal(nowLine({ activity: 'desktop', activity_kind: 'app' }), 'Desktop');
  assert.equal(nowLine({ activity: 'launcher', activity_kind: 'launcher', ready: true }), 'Home screen');
  assert.equal(nowLine({ activity: 'launcher', activity_kind: 'launcher', ready: false }), 'TV box starting…');
  // an older box: no activity_kind
  assert.equal(nowLine({ activity: 'slice' }), 'Slice');
  assert.equal(nowLine({ activity: 'launcher', jellyfin: true }), 'Home screen');
  assert.equal(nowLine({ activity: { title: 'Beat Blade' } }), 'Beat Blade');
  assert.equal(nowLine({}), null);
  assert.deepEqual(activityOf({ activity: 'game:slice' }), { kind: 'game', id: 'slice', ready: null });
});

test('status: activity_kind and ready reach the page, the Now line names the running game', async () => {
  const { tv } = house({ 'GET /v1/status': () => json({ activity: 'game:slice', activity_kind: 'game', jellyfin: false, ready: true }) });
  const s = await tv.status();
  assert.equal(s.now, 'Playing Slice');
  assert.deepEqual(s.activity, { kind: 'game', id: 'slice', ready: true });
});

test('launch: tile or game, exactly one, a plain name; home; camera', async () => {
  const { tv, calls } = house();
  await tv.launch({ tile: 'jellyfin' });
  await tv.launch({ game: 'beat-blade' });
  await tv.home();
  await tv.camera();
  assert.deepEqual(calls.map((c) => [c.method, c.url.replace(env.CASA_TV_LAUNCHER_URL, ''), c.body]), [
    ['POST', '/v1/launch', { tile: 'jellyfin' }], ['POST', '/v1/launch', { game: 'beat-blade' }],
    ['POST', '/v1/home', {}], ['POST', '/v1/camera', {}]]);
  for (const bad of [{}, { tile: 'a', game: 'b' }, { game: '../x' }, { tile: '' }, { game: 'a b' }]) {
    await assert.rejects(() => tv.launch(bad), (e) => e.code === 'bad_request');
  }
});

test('launcher answers become plain reasons, never raw codes: 400 409 429 503 (nav, text and the rest)', async () => {
  const none = (r) => assert.doesNotMatch(r, /HTTP|\b(400|409|429|503)\b|adb|uinput/i, r);
  const cases = [
    ['/v1/nav', 400, 'launcher_rejected', /didn't accept that key/],
    ['/v1/nav', 409, 'launcher_busy', /can't do that on this screen/],
    ['/v1/nav', 429, 'launcher_rate_limited', /^Too fast: easing off\.$/],
    ['/v1/nav', 503, 'launcher_unavailable', /^The TV box has no input device\.$/],
    ['/v1/text', 409, 'launcher_busy', /^Open an app and focus a text field first\.$/],
    ['/v1/text', 503, 'launcher_unavailable', /^Typing isn't available on the TV box right now\.$/],
  ];
  for (const [path, status, code, re] of cases) {
    const { tv } = house({ [`POST ${path}`]: () => json({ reason: 'uinput: no /dev/uinput (adb)' }, status) });
    const run = path === '/v1/nav' ? () => tv.nav('devon', 'up') : () => tv.text('devon', 'hi');
    await assert.rejects(run, (e) => { none(e.reason); return e.code === code && re.test(e.reason); }, `${path} ${status}`);
  }
  for (const [status, body, code, re] of [
    [409, { reason: 'game running' }, 'launcher_busy', /can't do that on this screen/],
    [503, { reason: 'warming up' }, 'launcher_unavailable', /not ready: warming up/],
    [401, {}, 'launcher_refused', /refused casa's token/],
    [500, { error: 'boom' }, 'launcher_error', /HTTP 500: boom/],
  ]) {
    const { tv } = house({ 'POST /v1/home': () => json(body, status) });
    await assert.rejects(() => tv.home(), (e) => e.code === code && re.test(e.reason), `${status}`);
  }
});

test('501 and a 404 "no route" are an OLD box (endpoint_missing); 503 is a current box that cannot', async () => {
  for (const r of [() => json({ error: 'not implemented' }, 501), () => json({ error: 'no route' }, 404)]) {
    const { tv } = house({ 'POST /v1/nav': r });
    await assert.rejects(() => tv.nav('devon', 'up'), (e) => e.code === 'endpoint_missing' && /does not support this yet/.test(e.reason));
  }
  const { tv } = house({ 'POST /v1/nav': () => json({}, 503) });
  await assert.rejects(() => tv.nav('devon', 'up'), (e) => e.code === 'launcher_unavailable');
});

test('a launcher 429 carries its Retry-After (capped) so the page can back off', async () => {
  const { tv } = house({ 'POST /v1/nav': () => new Response('{}', { status: 429, headers: { 'retry-after': '2' } }) });
  await assert.rejects(() => tv.nav('devon', 'up'), (e) => e.code === 'launcher_rate_limited' && e.retryAfterS === 2);
  const h = house({ 'POST /v1/nav': () => new Response('{}', { status: 429, headers: { 'retry-after': '999' } }) });
  await assert.rejects(() => h.tv.nav('devon', 'up'), (e) => e.retryAfterS === 30);
});

test('nav: a per-person budget per 5 s well under the box\'s shared 40, counting repeat as N', async () => {
  assert.ok(tvControlConfigFromEnv(env).navPer5s <= 30);
  const h = house();
  await h.tv.nav('devon', 'up', 10);
  await h.tv.nav('devon', 'up', 10);
  await h.tv.nav('devon', 'up', 10);   // 30 in 5 s: allowed
  await assert.rejects(() => h.tv.nav('devon', 'up'), (e) => e.code === 'rate_limited' && /^Too fast: easing off\.$/.test(e.reason));
  await h.tv.nav('vida', 'up');         // someone else's own budget
  h.tick(5_001);
  await h.tv.nav('devon', 'up', 10);    // the window slid
  const calls = h.calls.filter((c) => c.method === 'POST' && /nav/.test(c.url));
  assert.equal(calls.length, 5, 'refused presses never reached the box');
});

test('nav: a box without /v1/nav says so (endpoint_missing), not success', async () => {
  const { tv } = house({ 'POST /v1/nav': () => json({ error: 'no route' }, 404) });
  await assert.rejects(() => tv.nav('devon', 'up'), (e) => e.code === 'endpoint_missing' && /does not support this yet/.test(e.reason));
});

test('nav: keys, repeat bounds, and the body sent to the box', async () => {
  const { tv, calls } = house();
  await tv.nav('devon', 'ok');
  await tv.nav('devon', 'down', 4);
  assert.deepEqual(calls.map((c) => c.body), [{ key: 'ok' }, { key: 'down', repeat: 4 }]);
  for (const k of NAV_KEYS) await tv.nav('devon', k);
  for (const bad of [['reboot'], ['up', 0], ['up', 11], ['up', 1.5], ['up', 'x'], [5]]) {
    await assert.rejects(() => tv.nav('devon', ...bad), (e) => e.code === 'bad_request', JSON.stringify(bad));
  }
});

test('nav: a rate limit per person per minute, weighted by repeat, that frees up', async () => {
  const h = house({}, { ...env, CASA_TV_NAV_PER_MIN: '12' });
  await h.tv.nav('devon', 'up', 10);
  await h.tv.nav('devon', 'up', 2);
  await assert.rejects(() => h.tv.nav('devon', 'up'), (e) => e.code === 'rate_limited');
  await h.tv.nav('vida', 'up');
  h.tick(61_000);
  await h.tv.nav('devon', 'up');
});

test('text: bounded, sent as typed, rate limited', async () => {
  const { tv, calls } = house();
  await tv.text('devon', 'hello');
  assert.deepEqual(calls[0].body, { text: 'hello' });
  for (const bad of ['', 'x'.repeat(201), 5, null]) await assert.rejects(() => tv.text('devon', bad), (e) => e.code === 'bad_request');
  for (let i = 0; i < 29; i++) await tv.text('devon', 'a');
  await assert.rejects(() => tv.text('devon', 'a'), (e) => e.code === 'rate_limited');
});

// ----------------------------------------------------------------- volume ---

test('volume: HA media_player up/down; mute toggles from the current state', async () => {
  const { tv, calls } = house();
  await tv.volume('devon', 'up');
  await tv.volume('devon', 'down');
  assert.deepEqual((await tv.volume('devon', 'mute')).muted, true);
  assert.deepEqual((await tv.volume('devon', 'mute')).muted, false);
  const svc = calls.filter((c) => c.method === 'POST').map((c) => [c.url.split('/').pop(), c.body]);
  assert.deepEqual(svc[0], ['volume_up', { entity_id: env.CASA_TV_VOLUME_ENTITY }]);
  assert.deepEqual(svc[2], ['volume_mute', { entity_id: env.CASA_TV_VOLUME_ENTITY, is_volume_muted: true }]);
  await assert.rejects(() => tv.volume('devon', 'max'), (e) => e.code === 'bad_request');
});

test('volume: not configured without CASA_TV_VOLUME_ENTITY (visible, no HA call)', async () => {
  const { CASA_TV_VOLUME_ENTITY, ...rest } = env;
  const { tv, calls } = house({}, rest);
  assert.equal((await tv.status()).configured.volume, false);
  await assert.rejects(() => tv.volume('devon', 'up'), (e) => e.code === 'not_configured');
  assert.equal(calls.filter((c) => /ha\.lan/.test(c.url)).length, 0);
});

// ----------------------------------------------------------------- routes ---

async function app(h = house()) {
  const a = Fastify();
  const audited = [];
  a.addHook('onRequest', async (req) => { req.principal = { user: req.headers['x-user'] ?? 'devon', role: req.headers['x-role'] ?? 'admin', device: 'd', sub: 's' }; });
  registerTvRoutes(a, {
    tv: h.tv, audit: { log: (e) => audited.push(e) },
    gate: (req, reply, surface) => (req.headers['x-deny'] ? (reply.code(404).send({ error: 'not_found', surface }), null) : req.principal),
  });
  return { a, audited, ...h };
}
const post = (a, url, payload, headers = {}) => a.inject({ method: 'POST', url, payload, headers });

test('routes: the media gate and guests are refused before anything is called', async () => {
  const { a, calls } = await app();
  assert.equal((await a.inject({ url: '/api/v1/tv/status', headers: { 'x-deny': '1' } })).statusCode, 404);
  assert.equal((await post(a, '/api/v1/tv/power', { action: 'on' }, { 'x-deny': '1' })).statusCode, 404);
  assert.equal((await post(a, '/api/v1/tv/nav', { key: 'up' }, { 'x-role': 'guest' })).statusCode, 403);
  assert.equal(calls.length, 0);
});

test('routes: Vida (member) is allowed like Play on TV; the gate asked is `media`', async () => {
  const h = house();
  const asked = [];
  const a = Fastify();
  registerTvRoutes(a, { tv: h.tv, audit: { log() {} }, gate: (req, reply, s) => { asked.push(s); return { user: 'vida', role: 'member' }; } });
  assert.equal((await a.inject({ url: '/api/v1/tv/status' })).statusCode, 200);
  assert.deepEqual(asked, ['media']);
});

test('routes: power returns 202 + a job to poll; coalesces; poll reaches done', async () => {
  const h = house();
  let release; h.st.gate = new Promise((r) => { release = r; });
  const { a, tv, audited } = await app(h);
  const r = await post(a, '/api/v1/tv/power', { action: 'on' });
  assert.equal(r.statusCode, 202);
  const job = r.json();
  assert.equal(job.state, 'running');
  assert.equal((await post(a, '/api/v1/tv/power', { action: 'on' })).json().id, job.id);
  release();
  await settle(tv);
  const g = await a.inject({ url: `/api/v1/tv/power/${job.id}` });
  assert.equal(g.json().state, 'done');
  assert.equal((await a.inject({ url: '/api/v1/tv/power/nope' })).statusCode, 404);
  assert.equal(audited[0].user, 'devon');
  assert.match(audited[0].method, /POST \/api\/v1\/tv\/power/);
  assert.equal(audited[0].target, 'power on');
});

test('routes: input, launch, home, nav, volume, text each act and are audited', async () => {
  const { a, tv, audited, calls } = await app();
  assert.equal((await post(a, '/api/v1/tv/input', { hdmi: 2 })).statusCode, 202);
  await settle(tv);
  assert.equal((await post(a, '/api/v1/tv/launch', { game: 'slice' })).json().ok, true);
  assert.equal((await post(a, '/api/v1/tv/home', {})).json().ok, true);
  assert.deepEqual((await post(a, '/api/v1/tv/nav', { key: 'left', repeat: 3 })).json(), { ok: true, key: 'left' });
  assert.equal((await post(a, '/api/v1/tv/volume', { action: 'up' })).json().action, 'up');
  assert.equal((await post(a, '/api/v1/tv/text', { text: 'my secret pw' })).json().ok, true);
  assert.deepEqual(audited.map((e) => e.target), ['input hdmi 2', 'launch slice', 'home', 'nav left', 'volume up', 'text']);
  assert.ok(audited.every((e) => e.decision === 'allow' && e.source === 'ui'));
  assert.equal(audited.at(-1).params.chars, 12);
  assert.doesNotMatch(JSON.stringify(audited), /my secret pw|secret-token/, 'typed text and tokens never reach the audit log');
  assert.ok(calls.length > 0);
});

test('routes: bad input is 400, a missing feature 503/501, a rate limit 429, an unreachable box 502 (all with a reason)', async () => {
  const { a } = await app(house({ 'POST /v1/nav': () => json({ error: 'no route' }, 404) }));
  assert.equal((await post(a, '/api/v1/tv/power', { action: 'toggle' })).statusCode, 400);
  assert.equal((await post(a, '/api/v1/tv/input', { hdmi: 9 })).statusCode, 400);
  assert.equal((await post(a, '/api/v1/tv/nav', { key: 'up', repeat: 99 })).statusCode, 400);
  const miss = await post(a, '/api/v1/tv/nav', { key: 'up' });
  assert.equal(miss.statusCode, 501);
  assert.equal(miss.json().error, 'endpoint_missing');
  assert.ok(miss.json().reason);

  const b = await app(house({ 'POST /v1/home': () => { throw Object.assign(new Error('fetch failed'), { cause: { code: 'ETIMEDOUT' } }); } }));
  const down = await post(b.a, '/api/v1/tv/home', {});
  assert.equal(down.statusCode, 502);
  assert.match(down.json().reason, /TV box not reachable: ETIMEDOUT/);
  assert.equal(b.audited[0].decision, 'deny', 'a failure is audited as such');

  const c = await app(house({}, { ...env, CASA_TV_NAV_PER_MIN: '1' }));
  assert.equal((await post(c.a, '/api/v1/tv/nav', { key: 'up' })).statusCode, 200);
  assert.equal((await post(c.a, '/api/v1/tv/nav', { key: 'up' })).statusCode, 429);

  const d = await app(house({}, {}));
  assert.equal((await post(d.a, '/api/v1/tv/power', { action: 'on' })).statusCode, 503);
  assert.equal((await post(d.a, '/api/v1/tv/volume', { action: 'up' })).statusCode, 503);
});

test('no token ever appears in a reply, a job or an error; tvbox-session-switch is never called', async () => {
  const h = house({ ha: (u) => (/power_on_safe/.test(u) ? json({ message: 'bad token ha-secret-token' }, 401) : null),
    'POST /v1/launch': () => json({ reason: 'rejected launcher-secret-token' }, 500) });
  const { a, tv, calls } = await app(h);
  const out = [];
  out.push((await post(a, '/api/v1/tv/power', { action: 'on' })).body);
  await settle(tv);
  out.push((await a.inject({ url: `/api/v1/tv/power/${[...tv.jobs.keys()][0]}` })).body);
  out.push((await post(a, '/api/v1/tv/launch', { tile: 'jellyfin' })).body);
  out.push((await a.inject({ url: '/api/v1/tv/status' })).body);
  for (const [, j] of tv.jobs) out.push(JSON.stringify(j));
  for (const o of out) assert.doesNotMatch(o, /secret-token/);
  assert.match(out[1], /\*\*\*/, 'the echoed secret was masked');
  // exercise every action, then check what was ever called
  for (const [u, b] of [['power', { action: 'off' }], ['launch', { game: 'slice' }], ['home', {}], ['camera', {}], ['nav', { key: 'ok' }], ['volume', { action: 'mute' }]]) await post(a, `/api/v1/tv/${u}`, b);
  await settle(tv);
  assert.ok(calls.length > 8);
  assert.ok(calls.every((c) => !/session[-_]?switch/i.test(c.url)), 'forbidden endpoint untouched');
});


// ------------------------------------------------------------------ icons ---

test('icon proxy: authenticated, the bearer goes to the box only, image + cache headers', async () => {
  const h = await app();
  const r = await h.a.inject({ method: 'GET', url: '/api/v1/tv/games/beat-blade/icon' });
  assert.equal(r.statusCode, 200);
  assert.equal(r.headers['content-type'], 'image/png');
  assert.match(r.headers['cache-control'], /^private, max-age=\d+/);
  assert.equal(r.headers['x-content-type-options'], 'nosniff');
  assert.deepEqual(r.rawPayload, PNG);
  const hit = h.calls.find((c) => /\/icon$/.test(c.url));
  assert.equal(hit.url, 'http://tv.lan:8765/v1/games/beat-blade/icon');
  assert.equal(hit.auth, 'Bearer launcher-secret-token');
  // the second request comes from casa's cache: the box is not asked again
  await h.a.inject({ method: 'GET', url: '/api/v1/tv/games/beat-blade/icon' });
  assert.equal(h.calls.filter((c) => /\/icon$/.test(c.url)).length, 1);
  assert.equal((await h.a.inject({ method: 'GET', url: '/api/v1/tv/games/beat-blade/icon', headers: { 'x-deny': '1' } })).statusCode, 404, 'same gate as the rest');
  assert.equal((await h.a.inject({ method: 'GET', url: '/api/v1/tv/games/beat-blade/icon', headers: { 'x-role': 'guest' } })).statusCode, 403);
});

test('icon proxy: unknown id, traversal and odd ids never reach a box path', async () => {
  const h = await app();
  for (const id of ['nope', '..%2Fstatus', '..%2F..%2Fv1%2Fstatus', '%2e%2e', 'a%2Fb', 'x%00y', '../etc', 'slice%3Fx%3D1', 'a b']) {
    const r = await h.a.inject({ method: 'GET', url: `/api/v1/tv/games/${id}/icon` });
    assert.ok([400, 404].includes(r.statusCode), `${id} -> ${r.statusCode}`);
  }
  assert.deepEqual(h.calls.filter((c) => /\/icon$/.test(c.url)), [], 'no icon fetch for any of them');
  assert.ok(h.calls.every((c) => /^http:\/\/tv\.lan:8765\/v1\/(games|status)$/.test(c.url)), 'only the games list was consulted');
  // even a listed-looking id from a hostile box list is dropped (the box list is not trusted either)
  const s = await h.tv.status();
  assert.ok(!s.games.some((g) => g.id === '../etc'));
});

test('icon proxy: only images, size capped, a box without the icon is a 404, an unreachable box is 502', async () => {
  const mk = (o) => app(house({ 'GET /v1/games/slice/icon': o, 'GET /v1/games': () => json({ games: [{ id: 'slice', title: 'Slice', icon_url: '/v1/games/slice/icon' }] }) }));
  const html = await mk(() => new Response('<script>', { status: 200, headers: { 'content-type': 'text/html' } }));
  assert.equal((await html.a.inject({ method: 'GET', url: '/api/v1/tv/games/slice/icon' })).statusCode, 502);
  const big = await mk(() => new Response(Buffer.alloc(600 * 1024), { status: 200, headers: { 'content-type': 'image/png' } }));
  const rb = await big.a.inject({ method: 'GET', url: '/api/v1/tv/games/slice/icon' });
  assert.equal(rb.statusCode, 502);
  assert.match(rb.json().reason, /too large/);
  const gone = await mk(() => new Response('', { status: 404 }));
  assert.equal((await gone.a.inject({ method: 'GET', url: '/api/v1/tv/games/slice/icon' })).statusCode, 404);
  const down = await mk(() => { throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); });
  const rd = await down.a.inject({ method: 'GET', url: '/api/v1/tv/games/slice/icon' });
  assert.equal(rd.statusCode, 502);
  assert.match(rd.json().reason, /ECONNREFUSED/);
});

test('routes: a launcher 429 is a 429 with Retry-After; 409/503 on text carry the plain sentences', async () => {
  const a = await app(house({ 'POST /v1/nav': () => new Response('{}', { status: 429, headers: { 'retry-after': '3' } }),
    'POST /v1/text': () => json({}, 409) }));
  const r = await post(a.a, '/api/v1/tv/nav', { key: 'up' });
  assert.equal(r.statusCode, 429);
  assert.equal(r.headers['retry-after'], '3');
  assert.equal(r.json().reason, 'Too fast: easing off.');
  const t = await post(a.a, '/api/v1/tv/text', { text: 'x' });
  assert.equal(t.statusCode, 409);
  assert.equal(t.json().reason, 'Open an app and focus a text field first.');
  const b = await app(house({ 'POST /v1/text': () => json({}, 503), 'POST /v1/nav': () => json({}, 503) }));
  const t2 = await post(b.a, '/api/v1/tv/text', { text: 'x' });
  assert.equal(t2.statusCode, 503);
  assert.equal(t2.json().reason, "Typing isn't available on the TV box right now.");
  assert.equal((await post(b.a, '/api/v1/tv/nav', { key: 'up' })).json().reason, 'The TV box has no input device.');
});
