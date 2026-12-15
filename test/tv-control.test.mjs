/*
 * TV control (src/tv-control.ts + /api/v1/tv routes) against a FAKE launcher
 * and a FAKE Home Assistant, in one fake fetch. Nothing reaches a real TV.
 *
 * Pinned down: ONE power action for the TV and the box (on = TV on -> input ->
 * check the box answers; off = the box turns the TV off and stays awake -> casa checks the TV),
 * a tile tap that powers on first then opens (or opens at once when all is on),
 * repeated taps joining one job, a silent box failing visibly, every failure ending
 * with its reason, an unreachable launcher/HA never reading as success, nav
 * limits, the same gate as Play on TV, the audit trail without tokens or typed
 * text, and tvbox-session-switch never being called.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { readFileSync } from 'node:fs';
import { TvControl, tvControlConfigFromEnv, nowLine, activityOf, boxOf, magicPacket, NAV_KEYS, sameInput } from '../dist/tv-control.js';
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
  // boxTv: what the FAKE box does to the TV after a wake: 'none' (nothing), 'on' (on + HDMI 2), 'wrong' (on, other input).
  // boxOff: whether POST /v1/sleep turns the TV off (the box stays awake). `rec` = the tv record the box reports.
  const st = { muted: false, gate: null, tv: 'on', down: 0, sleepStatus: null, source: undefined, boxTv: 'none', boxOff: true, rec: null, wasDown: false };
  const f = async (url, init = {}) => {
    const u = String(url);
    const method = init.method ?? 'GET';
    calls.push({ url: u, method, auth: init.headers?.Authorization, body: init.body ? JSON.parse(init.body) : null });
    const key = `${method} ${u.replace(/^https?:\/\/[^/]+/, '')}`;
    if (o[key]) return o[key](init);
    if (u.startsWith(e.CASA_HA_URL ?? 'http://ha.lan')) {
      if (o.ha) { const r = o.ha(u, init); if (r) return r; }
      if (/\/api\/states\//.test(u)) return json({ state: st.tv, attributes: { is_volume_muted: st.muted, ...(st.source ? { source: st.source } : {}) } });
      if (/volume_mute/.test(u)) st.muted = JSON.parse(init.body).is_volume_muted;
      if (st.gate && /script\/tv_power_on_safe/.test(u)) await st.gate;
      if (/script\/tv_power_on_safe/.test(u)) st.tv = 'on';
      if (/script\/tv_select_input/.test(u)) st.source = JSON.parse(init.body).source;
      if (/script\/tv_off/.test(u)) st.tv = 'off';
      return json([]);
    }
    if (key === 'GET /v1/health' && !o.noHealth) {
      if (st.down > 0) { st.down--; st.wasDown = true; throw Object.assign(new Error('fetch failed'), { cause: { code: 'EHOSTUNREACH' } }); }
      return json({ ok: true });
    }
    if (key === 'GET /v1/status') {
      if (st.down > 0) { st.down--; st.wasDown = true; throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); }
      if (st.wasDown && st.boxTv !== 'none') {
        st.tv = 'on'; st.source = st.boxTv === 'on' ? (st.onSource ?? 'HDMI 2') : 'HDMI 1';
        st.rec = { last_action: st.boxTv === 'on' ? 'input' : 'on', ok: true, ts: (t + 1000) / 1000, input_selected: st.boxTv === 'on' };
      }
      const sl = { ...(st.sleepStatus ?? {}), ...(st.rec ? { tv: st.rec } : {}) };
      return json({ activity: 'launcher', jellyfin: false, ...(Object.keys(sl).length ? { sleep: sl } : {}) });
    }
    if (key === 'POST /v1/sleep') { if (st.boxOff) st.tv = 'off'; return json({ ok: true, result: 'tv-off' }); }
    if (key === 'GET /v1/games') return json({ games: [{ id: 'slice', title: 'Slice' }, { id: 'beat-blade', title: 'Beat Blade', icon_url: '/v1/games/beat-blade/icon' }, { bad: 1 }, { id: '../etc', title: 'x' }] });
    if (key === 'GET /v1/games/beat-blade/icon') return new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } });
    if (/^POST \/v1\/(launch|home|nav|text)$/.test(key)) return json({ ok: true, key: init.body ? JSON.parse(init.body).key : undefined });
    return json({ error: 'no route' }, 404);
  };
  const sleeps = [];
  let t = 1_000_000;
  // The fake clock moves only when something sleeps (or a test ticks it), so timings in notes are exact.
  const sleep = (ms) => { sleeps.push(ms); t += ms; return Promise.resolve(); };
  // wols: casa's own packets, [mac, [{to, port}]] per round. relays: the LAN runner's, [{mac, broadcast, ip}, waker] per round.
  const wols = [], relays = [], wolAt = []; // wolAt: how many fetches had gone out when each round of casa's packets did
  const relay = o.relay === null ? null : async (a, waker) => { relays.push([a, waker]); if (o.relay) return o.relay(a, waker); return { by: waker || 'ct105', sent: 6 }; };
  const tv = new TvControl(tvControlConfigFromEnv(e), f, sleep, () => t, async (mac, targets) => { wols.push([mac, targets]); wolAt.push(calls.length); return targets.length; }, relay);
  return { tv, calls, sleeps, wols, wolAt, relays, st, tick: (ms) => { t += ms; } };
}
const settle = async (tv) => { while (tv.running.size) await Promise.all([...tv.running.values()]); };
const scripts = (calls) => calls.filter((c) => /services\/script/.test(c.url)).map((c) => c.url.split('/').pop());

// ------------------------------------------------------------------ power ---

const stepsOf = (job) => job.steps.map((x) => x.key);
const launcherCalls = (calls) => calls.filter((c) => c.url.startsWith(env.CASA_TV_LAUNCHER_URL) && c.method === 'POST').map((c) => `${c.url.replace(env.CASA_TV_LAUNCHER_URL, '')}${c.body && Object.keys(c.body).length ? ' ' + JSON.stringify(c.body) : ''}`);

test('power on: TV on, then the box input, then wake the box; HDMI is never named to the page', async () => {
  const h = house();
  h.st.tv = 'off';
  const { job } = h.tv.startJob('devon', 'on');
  assert.equal(job.state, 'running');
  assert.equal(job.step, 'box_wake');
  assert.deepEqual(stepsOf(job), ['box_wake', 'tv_wait']);
  await settle(h.tv);
  assert.equal(job.state, 'done');
  assert.deepEqual(scripts(h.calls), ['tv_power_on_safe', 'tv_select_input'], 'the box was already awake, so it will not turn the TV on: casa does');
  assert.deepEqual(stepsOf(job), ['box_wake', 'tv_wait', 'tv_input'], 'the power-on is the parallel start, not a step of its own');
  assert.deepEqual(h.sleeps, [8000], 'the TV gets its pause between the parallel power-on and the input');
  assert.deepEqual(h.calls.find((c) => /tv_select_input/.test(c.url)).body, { source: 'HDMI 2' });
  assert.doesNotMatch(JSON.stringify(job), /HDMI/);
  assert.equal(job.signal_confirmed, false);
  assert.equal(job.error, null);
  assert.deepEqual(h.wols, [], 'the box already answered: no Wake-on-LAN');
});

test('power on with the TV already on skips the TV script but still selects the input', async () => {
  const h = house();
  const { job } = h.tv.startJob('devon', 'on');
  await settle(h.tv);
  assert.equal(job.state, 'done');
  assert.deepEqual(scripts(h.calls), ['tv_select_input']);
  assert.deepEqual(h.sleeps, []);
});

test('a silent box with tv.box_mac gets ONE harmless Wake-on-LAN round, is not waited for, and the job fails visibly', async () => {
  const mac = 'aa:bb:cc:dd:ee:ff';
  const h = house({}, { ...env, CASA_TV_BOX_MAC: mac, CASA_TV_BOX_BROADCAST: '192.168.12.255' });
  h.st.tv = 'off'; h.st.down = Infinity;
  const { job } = h.tv.startJob('devon', 'on');
  await settle(h.tv);
  assert.equal(job.state, 'failed');
  assert.equal(h.wols.length, 1, 'one round, no burst, no resending');
  assert.deepEqual(h.wols[0], [mac, [{ to: '192.168.12.255', port: 9 }]], 'no box IP (the launcher is a name): the broadcast on 9 only');
  assert.deepEqual(h.sleeps, [], 'no waiting for the box to wake');
});

test('no MAC configured: no Wake-on-LAN, and a silent box fails the job at once', async () => {
  const h = house();
  h.st.down = Infinity;
  const { job } = h.tv.startJob('devon', 'on');
  await settle(h.tv);
  assert.equal(job.state, 'failed');
  assert.deepEqual(h.wols, []);
  assert.deepEqual(h.sleeps, []);
});

test('a box that does not answer is a visible failure at the box step, with the reason, at once', async () => {
  const h = house();
  h.st.down = Infinity;
  const { job } = h.tv.startJob('devon', 'on');
  await settle(h.tv);
  assert.equal(job.state, 'failed');
  assert.equal(job.error.code, 'box_not_waking');
  assert.equal(job.error.step, 'box_wake');
  assert.match(job.message, /^The TV box isn't answering\. Check it is plugged in and on the network, then try again\.$/);
  assert.deepEqual(h.sleeps, [], 'no 90 s wait');
  assert.deepEqual(scripts(h.calls), [], 'the TV is not touched when the box is gone');
});

test('a malformed MAC is refused at start-up, not at 2 a.m.', () => {
  assert.throws(() => new TvControl(tvControlConfigFromEnv({ ...env, CASA_TV_BOX_MAC: 'nope' })), /not a MAC address/);
  assert.equal(magicPacket('aa:bb:cc:dd:ee:ff').length, 102);
    assert.equal(tvControlConfigFromEnv(env, { box_mac: 'aa:bb:cc:dd:ee:ff' }).boxMac, 'aa:bb:cc:dd:ee:ff');
  assert.equal('boxSleep' in tvControlConfigFromEnv(env, { box_sleep: true }), false, 'box_sleep is gone: the box never suspends');
});

test('boxOf: awake unless the box says it is still starting (ready:false); a sleep block does not matter', () => {
  assert.deepEqual(boxOf({ activity: 'launcher' }), { awake: true });
  assert.deepEqual(boxOf({ sleep: { state: 'tv-off/idle', idle_action: 'tv-off' }, ready: true }), { awake: true }, 'TV off is not box asleep');
  assert.deepEqual(boxOf({ sleep: { sleeping: true } }), { awake: true }, 'the old sleeping flag is ignored');
  assert.equal(boxOf({ ready: false }).awake, false);
});

test('repeated taps join the running job; the opposite action is refused as busy', async () => {
  const h = house();
  h.st.tv = 'off';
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

test('power off with no launcher: script.tv_off only, verified', async () => {
  const h = house({}, { ...env, CASA_TV_LAUNCHER_URL: '', CASA_TV_LAUNCHER_TOKEN: '' });
  const { job } = h.tv.startJob('devon', 'off');
  assert.deepEqual(stepsOf(job), ['tv_off']);
  await settle(h.tv);
  assert.equal(job.state, 'done');
  assert.deepEqual(scripts(h.calls), ['tv_off']);
  assert.deepEqual(launcherCalls(h.calls), []);
});

test('power off asks the box to turn the TV off (it stays awake) and casa only checks', async () => {
  const h = house();
  const { job } = h.tv.startJob('devon', 'off');
  assert.deepEqual(stepsOf(job), ['box_tv_off', 'tv_off']);
  assert.deepEqual(job.steps.map((x) => x.label), ['Asking the TV box to turn the TV off', 'Making sure the TV is off']);
  await settle(h.tv);
  assert.equal(job.state, 'done');
  assert.equal(job.message, 'The TV is off.');
  assert.deepEqual(launcherCalls(h.calls), ['/v1/sleep {"now":true}']);
  assert.deepEqual(scripts(h.calls), [], 'the box turned the TV off and casa saw it read off: no TV command from casa');
  assert.deepEqual(job.notes, []);
});

test('power off on a launcher not yet updated (409 although the TV-off happens): no error, the TV reading decides', async () => {
  const h = house({ 'POST /v1/sleep': () => { h.st.tv = 'off'; return json({ error: 'cannot sleep now' }, 409); } });
  const { job } = h.tv.startJob('devon', 'off');
  await settle(h.tv);
  assert.equal(job.state, 'done');
  assert.equal(job.error, null);
  assert.deepEqual(job.notes, []);
  assert.deepEqual(scripts(h.calls), []);
  // the same 409 when the TV did NOT go off: casa does it itself and says so
  const h2 = house({ 'POST /v1/sleep': () => json({ error: 'cannot sleep now' }, 409) });
  const j2 = h2.tv.startJob('devon', 'off').job;
  await settle(h2.tv);
  assert.equal(j2.state, 'done');
  assert.deepEqual(scripts(h2.calls), ['tv_off']);
  assert.match(j2.notes.join(' '), /TV box didn't turn the TV off; Casa did/);
});

test('power off on an old launcher (404 / 501) is skipped with a note; casa turns the TV off', async () => {
  for (const status of [404, 501]) {
    const h = house({ 'POST /v1/sleep': () => json({ error: 'no route' }, status) });
    const { job } = h.tv.startJob('devon', 'off');
    await settle(h.tv);
    assert.equal(job.state, 'done', String(status));
    assert.match(job.notes.join(' '), /can't turn the TV off yet/);
    assert.deepEqual(scripts(h.calls), ['tv_off']);
  }
});

test('power off where the box fails for another reason fails the job before the TV is touched', async () => {
  const h = house({ 'POST /v1/sleep': () => json({ error: 'boom' }, 500) });
  const { job } = h.tv.startJob('devon', 'off');
  await settle(h.tv);
  assert.equal(job.state, 'failed');
  assert.equal(job.error.step, 'box_tv_off');
  assert.deepEqual(scripts(h.calls), []);
});

test('tile tap with the TV off: the box is checked, casa powers the TV and sets the input, THEN the app opens, one job', async () => {
  const h = house();
  h.st.tv = 'off';
  const r = await h.tv.open('devon', { game: 'slice' }, 'Slice');
  assert.ok('job' in r && !r.reused);
  assert.deepEqual(stepsOf(r.job), ['box_wake', 'tv_wait', 'open']);
  await settle(h.tv);
  assert.equal(r.job.state, 'done');
  assert.equal(r.job.message, 'Slice is open.');
  const order = h.calls.map((c) => c.url).filter((u) => /script|\/v1\/launch/.test(u)).map((u) => u.split('/').pop());
  assert.deepEqual(order, ['tv_power_on_safe', 'tv_select_input', 'launch']);
  assert.deepEqual(launcherCalls(h.calls), ['/v1/launch {"game":"slice"}'], 'the label is casa\'s, never sent to the box');
});

test('tile tap with everything on opens at once: no job, no power scripts', async () => {
  const h = house();
  const r = await h.tv.open('devon', { tile: 'jellyfin' });
  assert.equal(r.ready, true);
  assert.deepEqual(scripts(h.calls), []);
  assert.deepEqual(launcherCalls(h.calls), ['/v1/launch {"tile":"jellyfin"}']);
  assert.equal(h.tv.jobs.size, 0);
});

test('tile tap when the box never wakes: a visible failure, the app is never launched', async () => {
  const h = house();
  h.st.tv = 'off'; h.st.down = Infinity;
  const r = await h.tv.open('devon', { game: 'slice' }, 'Slice');
  await settle(h.tv);
  assert.equal(r.job.state, 'failed');
  assert.equal(r.job.error.step, 'box_wake');
  assert.match(r.job.message, /TV box isn't answering/);
  assert.deepEqual(launcherCalls(h.calls), []);
});

test('concurrent tile taps join ONE job; a later tap changes what opens at the end', async () => {
  const h = house();
  h.st.tv = 'off'; h.st.down = 1;
  let release; h.st.gate = new Promise((r) => { release = r; });
  const [a, b, c] = await Promise.all([
    h.tv.open('devon', { game: 'slice' }, 'Slice'),
    h.tv.open('vida', { game: 'slice' }, 'Slice'),
    h.tv.open('devon', { tile: 'jellyfin' }, 'Jellyfin'),
  ]);
  assert.equal(a.job.id, b.job.id);
  assert.equal(a.job.id, c.job.id);
  assert.equal(h.tv.jobs.size, 1);
  release();
  await settle(h.tv);
  assert.deepEqual(scripts(h.calls), ['tv_power_on_safe', 'tv_select_input'], 'one run');
  assert.deepEqual(launcherCalls(h.calls), ['/v1/launch {"tile":"jellyfin"}'], 'launched once, the last choice');
  assert.equal(a.job.steps.filter((x) => x.key === 'open').length, 1);
});

test('a tap while the TV is switching off is refused as busy', async () => {
  const h = house();
  let release; h.st.gate = new Promise((r) => { release = r; });
  h.tv.startJob('devon', 'off');
  await assert.rejects(() => h.tv.open('devon', { game: 'slice' }), (e) => e.code === 'busy' && /switching off/.test(e.reason));
  release();
  await settle(h.tv);
});

test('power not set up: a tile tap just launches (nothing else to do)', async () => {
  const h = house({}, { ...env, CASA_HA_TOKEN: '' });
  const r = await h.tv.open('devon', { game: 'slice' });
  assert.equal(r.ready, true);
});

test('status: power_state follows the TV; the box has its own flag; games survive a silent box', async () => {
  const h = house();
  let s = await h.tv.status();
  assert.equal(s.power_state, 'on');
  assert.equal(s.tv, 'on');
  assert.deepEqual(s.box, { awake: true });
  assert.equal(s.games.length, 2);
  h.st.tv = 'off'; h.st.down = 2; // status and the health check behind it both fail
  s = await h.tv.status();
  assert.equal(s.power_state, 'off');
  assert.equal(s.launcher.ok, false);
  assert.equal(s.box.awake, false);
  assert.deepEqual(s.games.map((g) => g.id), ['slice', 'beat-blade'], 'tiles stay so a tap still shows them');
  assert.equal(s.games_error, null);
});

test('HA failure on the on script stops the job with the reason and the step; the input is not attempted', async () => {
  const h = house({ ha: (u) => (/power_on_safe/.test(u) ? json({ message: 'tv not found' }, 500) : null) });
  h.st.tv = 'off';
  const { job } = h.tv.startJob('devon', 'on');
  await settle(h.tv);
  assert.equal(job.state, 'failed');
  assert.equal(job.step, 'failed');
  assert.equal(job.error.step, 'tv_on');
  assert.equal(job.error.code, 'ha_error');
  assert.match(job.error.reason, /Couldn't turn on the TV.*HTTP 500.*tv not found/);
  assert.deepEqual(scripts(h.calls), ['tv_power_on_safe', 'tv_power_on_safe'], 'the parallel start failed (a note), then the fast path tried once more and failed the job');
  assert.match(job.notes.join(' '), /power-on from casa failed/);
});

test('HA unreachable on the input step is a failed job, not a done one', async () => {
  const { tv } = house({ ha: (u) => { if (/select_input/.test(u)) throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); } });
  const { job } = tv.startJob('devon', 'on');
  await settle(tv);
  assert.equal(job.state, 'failed');
  assert.equal(job.error.code, 'ha_unreachable');
  assert.equal(job.error.step, 'tv_input');
  assert.match(job.error.reason, /TV box.*Home Assistant is unreachable \(ECONNREFUSED\)/);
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
  assert.ok(calls.filter((c) => c.url.startsWith(env.CASA_TV_LAUNCHER_URL)).every((c) => c.auth === 'Bearer launcher-secret-token'));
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

test('launch: tile or game, exactly one, a plain name; home', async () => {
  const { tv, calls } = house();
  await tv.launch({ tile: 'jellyfin' });
  await tv.launch({ game: 'beat-blade' });
  await tv.home();
  assert.deepEqual(calls.map((c) => [c.method, c.url.replace(env.CASA_TV_LAUNCHER_URL, ''), c.body]), [
    ['POST', '/v1/launch', { tile: 'jellyfin' }], ['POST', '/v1/launch', { game: 'beat-blade' }],
    ['POST', '/v1/home', {}]]);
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
  await assert.rejects(() => tv.volume('devon', 'up'), (e) => e.code === 'not_configured');
  assert.equal(calls.filter((c) => /ha\.lan/.test(c.url)).length, 0);
  assert.equal((await tv.status()).configured.volume, false);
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
  h.st.tv = 'off';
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

test('routes: launch (200 when all is on, 202 + one job when not), home, nav, volume, text each act and are audited', async () => {
  const h = house();
  let release;
  const { a, tv, audited, calls } = await app(h);
  assert.equal((await post(a, '/api/v1/tv/input', { hdmi: 2 })).statusCode, 404, 'no HDMI route any more');
  assert.equal((await post(a, '/api/v1/tv/camera', {})).statusCode, 404, 'no camera route any more');
  audited.length = 0;
  const ok = await post(a, '/api/v1/tv/launch', { game: 'slice' });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().ok, true);
  h.st.tv = 'off';
  h.st.gate = new Promise((r) => { release = r; });
  const l1 = await post(a, '/api/v1/tv/launch', { game: 'slice', label: 'Slice' });
  assert.equal(l1.statusCode, 202);
  assert.deepEqual(l1.json().steps.map((x) => x.key), ['box_wake', 'tv_wait', 'open']);
  assert.equal((await post(a, '/api/v1/tv/launch', { game: 'slice' })).json().id, l1.json().id, 'joins');
  release();
  await settle(tv);
  assert.equal((await a.inject({ url: `/api/v1/tv/power/${l1.json().id}` })).json().state, 'done');
  audited.length = 0;
  assert.equal((await post(a, '/api/v1/tv/launch', { game: 'slice' })).statusCode, 200);
  assert.equal((await post(a, '/api/v1/tv/home', {})).json().ok, true);
  assert.deepEqual((await post(a, '/api/v1/tv/nav', { key: 'left', repeat: 3 })).json(), { ok: true, key: 'left' });
  assert.equal((await post(a, '/api/v1/tv/volume', { action: 'up' })).json().action, 'up');
  assert.equal((await post(a, '/api/v1/tv/text', { text: 'my secret pw' })).json().ok, true);
  assert.deepEqual(audited.map((e) => e.target), ['launch slice', 'home', 'nav left', 'volume up', 'text']);
  assert.ok(audited.every((e) => e.decision === 'allow' && e.source === 'ui'));
  assert.equal(audited.at(-1).params.chars, 12);
  assert.doesNotMatch(JSON.stringify(audited), /my secret pw|secret-token/, 'typed text and tokens never reach the audit log');
  assert.ok(calls.length > 0);
});

test('routes: bad input is 400, a missing feature 503/501, a rate limit 429, an unreachable box 502 (all with a reason)', async () => {
  const { a } = await app(house({ 'POST /v1/nav': () => json({ error: 'no route' }, 404) }));
  assert.equal((await post(a, '/api/v1/tv/power', { action: 'toggle' })).statusCode, 400);
  assert.equal((await post(a, '/api/v1/tv/launch', { game: '../x' })).statusCode, 400);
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
  h.st.tv = 'off';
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
  for (const [u, b] of [['power', { action: 'off' }], ['launch', { game: 'slice' }], ['home', {}], ['nav', { key: 'ok' }], ['volume', { action: 'mute' }]]) await post(a, `/api/v1/tv/${u}`, b);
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

// --------------------------------------------------- status rows (display) ---

const stJson = (over) => ({ 'GET /v1/status': () => json({ activity: 'launcher', activity_kind: 'launcher', ready: true, ts: 1000, ...over }) });

test('display: TV on + box awake, with a TV-off-in minute count only when the idle TV-off is really coming', async () => {
  const idle = (o = {}) => ({ state: 'awake', idle_action: 'tv-off', enabled: true, next_sleep_in: 1080, ...o });
  const { tv } = house(stJson({ sleep: idle() }));
  const d = (await tv.status()).display;
  assert.equal(d.tv.dot, 'ok'); assert.equal(d.tv.word, 'On');
  assert.equal(d.box.dot, 'ok'); assert.equal(d.box.word, 'Awake');
  assert.equal(d.tv_off_in_min, 18);
  for (const sleep of [idle({ state: 'tv-off/idle' }), idle({ enabled: false }), idle({ next_sleep_in: null }), idle({ kill_switch: true }), { mode: 'suspend', enabled: true, next_sleep_in: 60 }]) {
    assert.equal((await house(stJson({ sleep })).tv.status()).display.tv_off_in_min, null, JSON.stringify(sleep));
  }
  assert.equal((await house(stJson({})).tv.status()).display.tv_off_in_min, null, 'unknown is omitted');
});

test('display: TV off by the box (tv-off/idle): the TV row is grey, the box is still Awake (green)', async () => {
  const h = house(stJson({ sleep: { state: 'tv-off/idle', idle_action: 'tv-off', last_action: { action: 'tv-off', why: 'idle' } } }));
  h.st.tv = 'off';
  const d = (await h.tv.status()).display;
  assert.deepEqual([d.tv.dot, d.tv.word], ['off', 'Off']);
  assert.deepEqual([d.box.dot, d.box.word], ['ok', 'Awake']);
});

test('display: TV off is grey; an unanswering TV is red with a reason, never silent', async () => {
  const off = house({ ha: (u) => (/\/api\/states\//.test(u) ? json({ state: 'off' }) : null) });
  const d = (await off.tv.status()).display;
  assert.deepEqual([d.tv.dot, d.tv.word], ['off', 'Off']);
  const gone = house({ ha: (u) => { if (/\/api\/states\//.test(u)) throw new Error('fetch failed'); return null; } });
  const g = (await gone.tv.status()).display;
  assert.deepEqual([g.tv.dot, g.tv.word], ['bad', 'Not responding']);
  assert.match(g.tv.reason, /Home Assistant/);
});

test('display: box not ready yet is Waking…', async () => {
  const d = (await house(stJson({ ready: false })).tv.status()).display;
  assert.deepEqual([d.box.dot, d.box.word, d.playing], ['working', 'Waking…', null]);
});

test('display: unreachable box is red with the reason and Last seen, whatever it last said', async () => {
  let up = true;
  const down = () => { throw Object.assign(new Error('fetch failed'), { cause: { code: 'EHOSTUNREACH' } }); };
  const h = house({
    'GET /v1/status': () => { if (!up) down(); return json({ activity: 'launcher', ready: true, ts: 1000 - 5, sleep: { last_action: { action: 'tv-off' } } }); },
    'GET /v1/health': () => { if (!up) down(); return json({ ok: true }); },
  });
  await h.tv.status();
  up = false;
  const b = (await h.tv.status()).display.box;
  assert.deepEqual([b.dot, b.word], ['bad', 'Not responding']);
  assert.match(b.reason, /EHOSTUNREACH/);
  assert.equal(b.seen_at, 995_000, 'Last seen is the last good answer');
});

test('display: an unanswering box is red Not responding even while the TV reads off (the box never sleeps)', async () => {
  const down = () => { throw Object.assign(new Error('fetch failed'), { cause: { code: 'EHOSTUNREACH' } }); };
  const h = house({ 'GET /v1/status': down, 'GET /v1/health': down, 'GET /v1/games': down });
  for (const tv of ['off', 'on']) {
    h.st.tv = tv;
    const d = (await h.tv.status()).display;
    assert.deepEqual([d.box.dot, d.box.word], ['bad', 'Not responding'], tv);
    assert.match(d.box.reason, /EHOSTUNREACH/);
    assert.equal(d.box.seen_at, null);
  }
});

test('display: a status older than 2 minutes is not shown as live', async () => {
  const d = (await house(stJson({ ts: 1000 - 600 })).tv.status()).display;
  assert.deepEqual([d.box.dot, d.box.word], ['bad', 'Not responding']);
  assert.match(d.box.reason, /old/);
  assert.equal(d.box.seen_at, 400_000, 'Last seen is the box timestamp');
  assert.equal(d.playing, null);
});

test('display: playing line is Jellyfin: <title> (paused noted) or the running game', async () => {
  const jf = (player) => house(stJson({ activity: 'jellyfin', activity_kind: 'app', jellyfin: true, player }));
  assert.equal((await jf({ available: true, status: 'playing', title: 'Arrival' }).tv.status()).display.playing, 'Jellyfin: Arrival');
  assert.equal((await jf({ available: true, status: 'paused', title: 'Arrival' }).tv.status()).display.playing, 'Jellyfin: Arrival (paused)');
  assert.equal((await jf({ available: false }).tv.status()).display.playing, null);
  assert.equal((await house(stJson({ activity: 'game:slice', activity_kind: 'game' })).tv.status()).display.playing, 'Playing Slice');
});

test('display: no TV box configured -> no box row', async () => {
  const d = (await house({}, {}).tv.status()).display;
  assert.deepEqual([d.tv, d.box], [null, null]);
});


// ------------------------------------- the box never suspends (2026-12-14) ---
// The launcher stays awake: Off = stop any game + TV off over ECP, On = WoL (a harmless
// no-op) + TV on in parallel. casa checks the box once and never waits for it to wake.

const boxEnv = { ...env, CASA_TV_BOX_MAC: 'aa:bb:cc:dd:ee:ff' };

test('ON with the box up and the TV off (someone turned it off): straight to casa, no waiting, no packets', async () => {
  const h = house({}, boxEnv);
  h.st.tv = 'off';
  const { job } = h.tv.startJob('devon', 'on');
  await settle(h.tv);
  assert.equal(job.state, 'done');
  assert.deepEqual(scripts(h.calls), ['tv_power_on_safe', 'tv_select_input']);
  assert.deepEqual(h.wols, []);
  assert.deepEqual(stepsOf(job), ['box_wake', 'tv_wait', 'tv_input']);
  assert.deepEqual(job.steps.map((x) => x.label).slice(0, 2), ['Checking the TV box', 'Waiting for the TV']);
  assert.match(job.notes.join(' '), /TV power-on sent 0\.0 s after the tap/);
  assert.match(job.notes.join(' '), /Picture ready after 8\.0 s from the tap \(casa finished the TV itself\)/);
  assert.doesNotMatch(job.notes.join(' '), /TV box didn't/, 'no claim that the box failed: it was never going to do it');
});

test('ON with the box up and the TV already on its input: nothing is sent at all', async () => {
  const h = house({}, boxEnv);
  h.st.source = 'HDMI 2';
  const { job } = h.tv.startJob('devon', 'on');
  await settle(h.tv);
  assert.equal(job.state, 'done');
  assert.deepEqual(scripts(h.calls), []);
  assert.deepEqual(h.wols, []);
});

test('ON with the TV on but another input: only the input is sent', async () => {
  const h = house({}, boxEnv);
  h.st.source = 'HDMI 1';
  const { job } = h.tv.startJob('devon', 'on');
  await settle(h.tv);
  assert.equal(job.state, 'done');
  assert.deepEqual(scripts(h.calls), ['tv_select_input']);
});

test('the TV power-on starts at the tap, in parallel with the box check, and the check never waits for the script', async () => {
  const h = house({}, boxEnv);
  h.st.tv = 'off';
  let release; h.st.gate = new Promise((r) => { release = r; }); // the power script hangs for a long time
  const { job } = h.tv.startJob('devon', 'on');
  for (let i = 0; i < 200 && job.step !== 'tv_wait'; i++) await new Promise((r) => setImmediate(r));
  assert.ok(scripts(h.calls).includes('tv_power_on_safe'), 'the power-on was sent');
  assert.equal(job.step, 'tv_wait', 'the box check finished while the power script was still running');
  release();
  await settle(h.tv);
  assert.equal(job.state, 'done');
});

test('a TV already on: no parallel power-on is sent, and the note says so', async () => {
  const h = house({}, boxEnv);
  const { job } = h.tv.startJob('devon', 'on');
  await settle(h.tv);
  assert.deepEqual(scripts(h.calls), ['tv_select_input']);
  assert.match(job.notes[0], /already on, so casa sent no power-on/);
});

test('no input switch from casa before the box check passes', async () => {
  const h = house({}, boxEnv);
  h.st.tv = 'off';
  let healthSeen = false, inputBeforeHealth = false;
  const f0 = h.tv.f;
  h.tv.f = (u, i) => {
    if (String(u).endsWith('/v1/health')) healthSeen = true;
    if (/tv_select_input/.test(String(u)) && !healthSeen) inputBeforeHealth = true;
    return f0(u, i);
  };
  const { job } = h.tv.startJob('devon', 'on');
  await settle(h.tv);
  assert.equal(job.state, 'done');
  assert.equal(inputBeforeHealth, false);
});

test('OFF: the box turns the TV off and stays awake; casa verifies it reads off and sends no TV command', async () => {
  const h = house({}, boxEnv);
  const { job } = h.tv.startJob('devon', 'off');
  await settle(h.tv);
  assert.equal(job.state, 'done');
  assert.equal(job.message, 'The TV is off.');
  assert.deepEqual(launcherCalls(h.calls), ['/v1/sleep {"now":true}']);
  assert.deepEqual(scripts(h.calls), []);
  assert.deepEqual(job.notes, []);
});

test('OFF where the TV stays on after the box was asked: casa turns it off itself, with a note, and verifies', async () => {
  const h = house({}, boxEnv);
  h.st.boxOff = false;
  const { job } = h.tv.startJob('devon', 'off');
  await settle(h.tv);
  assert.equal(job.state, 'done');
  assert.deepEqual(scripts(h.calls), ['tv_off']);
  assert.match(job.notes.join(' '), /TV box didn't turn the TV off; Casa did/);
  assert.equal(job.message, 'The TV is off.');
});

test('OFF where nothing can turn the TV off: the job FAILS, it never says "off"', async () => {
  const h = house({ ha: (u) => (/script\/tv_off/.test(u) ? json([]) : null) }, boxEnv);
  h.st.boxOff = false;
  h.st.tv = 'on';
  const { job } = h.tv.startJob('devon', 'off');
  // the fake script above does nothing to the TV: it still reads on
  await settle(h.tv);
  assert.equal(job.state, 'failed');
  assert.match(job.error.reason, /still shows as on/);
});

test('OFF with the launcher unreachable: casa turns the TV off and says the box did not answer', async () => {
  const h = house({}, boxEnv);
  h.st.down = Infinity;
  const f = h.tv.f;
  h.tv.f = (url, init) => (String(url).includes('/v1/sleep') ? Promise.reject(Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } })) : f(url, init));
  const { job } = h.tv.startJob('devon', 'off');
  await settle(h.tv);
  assert.equal(job.state, 'done');
  assert.deepEqual(scripts(h.calls), ['tv_off']);
  assert.match(job.notes.join(' '), /box didn't answer/);
});

// ------------------------------- Wake-on-LAN (harmless now) (2026-12-13) ---
// casa-api sits on a Docker bridge: its own broadcast never reaches the LAN, so
// the packets go out from a runner on the LAN as well as casa's directed packet.
// The box no longer suspends, so a round is only sent when it is silent, once.

const lanEnv = { ...env, CASA_TV_LAUNCHER_URL: 'http://192.168.12.112:8765', CASA_TV_BOX_MAC: '6c:4b:90:b0:a3:57', CASA_TV_BOX_BROADCAST: '192.168.12.255' };
const REAL_STATUS = JSON.parse(readFileSync(new URL('./fixtures/tv-status-awake-2026-12-13.json', import.meta.url), 'utf8'));

test('WoL: a silent box gets one round: casa sends one directed packet, the LAN runner the rest; then the job fails at once', async () => {
  const h = house({}, lanEnv);
  h.st.tv = 'off'; h.st.down = Infinity;
  const { job } = h.tv.startJob('devon', 'on');
  await settle(h.tv);
  assert.equal(job.state, 'failed');
  assert.equal(h.wols.length, 1);
  assert.deepEqual(h.wols[0], ['6c:4b:90:b0:a3:57', [{ to: '192.168.12.112', port: 9 }]], 'one directed packet, no UDP 7, no 255.255.255.255');
  assert.equal(h.relays.length, 1);
  assert.deepEqual(h.relays[0], [{ mac: '6c:4b:90:b0:a3:57', broadcast: '192.168.12.255', ip: '192.168.12.112' }, ''], 'the box address comes from the launcher URL; waker defaults on the server');
  assert.match(job.message, /^The TV box isn't answering \(7 wake packets sent, no reply\)\. Check it is plugged in/);
  assert.deepEqual(h.sleeps, []);
});

test('fast path: a box that already answers gets no wake packets and no waiting', async () => {
  const h = house({}, lanEnv);
  h.st.source = 'HDMI 2';
  const { job } = h.tv.startJob('devon', 'on');
  await settle(h.tv);
  assert.equal(job.state, 'done');
  assert.equal(h.wols.length, 0); assert.equal(h.relays.length, 0);
  assert.deepEqual(h.sleeps, []);
  assert.deepEqual(scripts(h.calls), []);
});

test('WoL: tv.box_ip and tv.box_waker from the config file are used; a bad box_ip is refused at start-up', async () => {
  const cfg = tvControlConfigFromEnv({ ...env, CASA_TV_BOX_MAC: 'aa:bb:cc:dd:ee:ff' }, { box_ip: '192.168.12.50', box_waker: 'ct105' });
  assert.equal(cfg.boxIp, '192.168.12.50');
  assert.equal(cfg.boxWaker, 'ct105');
  assert.equal(tvControlConfigFromEnv(env).boxIp, '', 'a launcher by name: no directed packet');
  assert.equal(tvControlConfigFromEnv(lanEnv).boxIp, '192.168.12.112');
  assert.throws(() => new TvControl(tvControlConfigFromEnv({ ...lanEnv, CASA_TV_BOX_IP: 'tv.lan' })), /not an IPv4 address/);
  const h = house({}, { ...lanEnv, CASA_TV_BOX_WAKER: 'homelab2' });
  h.st.down = Infinity;
  h.tv.startJob('devon', 'on');
  await settle(h.tv);
  assert.equal(h.relays[0][1], 'homelab2');
});

test('WoL: the LAN runner offline is said plainly once; casa still sends its own packet; the job fails with the count', async () => {
  const h = house({ relay: async () => { throw new Error('ct105, which sends them on the LAN, is offline'); } }, lanEnv);
  h.st.down = Infinity;
  const { job } = h.tv.startJob('devon', 'on');
  await settle(h.tv);
  assert.equal(job.state, 'failed');
  assert.equal(h.wols.length, 1);
  assert.equal(job.notes.filter((n) => /from the LAN couldn't be sent: ct105, which sends them on the LAN, is offline/.test(n)).length, 1, job.notes.join(' | '));
  assert.match(job.message, /1 wake packet sent, no reply/);
});

test('WoL: no LAN runner wired: only casa\'s own packet goes out', async () => {
  const h = house({ relay: null }, lanEnv);
  h.st.down = Infinity;
  const { job } = h.tv.startJob('devon', 'on');
  await settle(h.tv);
  assert.equal(job.state, 'failed');
  assert.equal(h.wols.length, 1);
  assert.match(job.message, /1 wake packet sent/);
});

test('liveness is /v1/health: an up box whose /v1/status fails is still awake', async () => {
  const h = house({ 'GET /v1/status': () => json({ error: 'boom' }, 500) }, lanEnv);
  assert.deepEqual(await h.tv.boxState(), { awake: true });
  const s = await h.tv.status();
  assert.equal(s.box.awake, true);
  assert.equal(s.display.box.word, 'Awake');
  assert.match(s.display.box.reason, /status didn't come through/);
  const h2 = house({ 'GET /v1/status': () => json({ ready: false }) }, lanEnv);
  assert.deepEqual(await h2.tv.boxState(), { awake: false }, 'ready:false is still starting');
  const h3 = house({}, lanEnv); h3.st.down = 1;
  assert.deepEqual(await h3.tv.boxState(), { awake: false }, 'health unreachable = not awake');
  // A box with no /v1/health yet (404): /v1/status alone, as before.
  const h4 = house({ noHealth: true }, lanEnv);
  assert.deepEqual(await h4.tv.boxState(), { awake: true });
  assert.ok(h4.calls.some((c) => c.url.endsWith('/v1/health')), 'asked health first');
});

test('the REAL /v1/status of an awake box (2026-12-13 fixture) reads as awake; the new tv-off sleep block gives the idle countdown', async () => {
  assert.deepEqual(boxOf(REAL_STATUS), { awake: true });
  const h = house({ 'GET /v1/status': () => json(REAL_STATUS) }, lanEnv);
  assert.deepEqual(await h.tv.boxState(), { awake: true });
  const s = await h.tv.status();
  assert.equal(s.display.box.word, 'Awake');
  assert.equal(s.display.tv_off_in_min, null, 'the old suspend block has no idle_action: no countdown');
  const now = house({ 'GET /v1/status': () => json({ ...REAL_STATUS, sleep: { state: 'awake', idle_action: 'tv-off', enabled: true, next_sleep_in: 1560 } }) }, lanEnv);
  assert.equal((await now.tv.status()).display.tv_off_in_min, 26);
});

// ------------------------------------------------- stored games list ---

test('games list is stored on disk and a restarted casa shows it while the box sleeps', async () => {
  const { mkdtempSync, readFileSync: rf } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'tvgames-'));
  const e = { ...env, CASA_DATA: dir };
  const h1 = house({}, e);
  assert.equal((await h1.tv.status()).games.length, 2);
  assert.deepEqual(JSON.parse(rf(join(dir, 'tv-games.json'), 'utf8')).map((g) => g.id), ['slice', 'beat-blade']);
  // A new process: the box is asleep from the first request.
  const h2 = house({}, e);
  h2.st.tv = 'off'; h2.st.down = 2;
  const s = await h2.tv.status();
  assert.equal(s.launcher.ok, false);
  assert.deepEqual(s.games.map((g) => g.id), ['slice', 'beat-blade']);
  assert.equal(s.games_error, null);
  assert.equal(s.games[1].icon, '/api/v1/tv/games/beat-blade/icon');
});

test('a corrupt stored games list is logged and ignored: Jellyfin only, then refreshed by the box', async () => {
  const { mkdtempSync, writeFileSync, readFileSync: rf } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  for (const bad of ['{not json', '{"a":1}', '[{"id":"../x","title":"x"}]']) {
    const dir = mkdtempSync(join(tmpdir(), 'tvgames-'));
    writeFileSync(join(dir, 'tv-games.json'), bad);
    const warns = [];
    const w = console.warn; console.warn = (m) => warns.push(String(m));
    let h;
    let asleep = true;
    try { h = house({ 'GET /v1/games': () => { if (asleep) throw Object.assign(new Error('fetch failed'), { cause: { code: 'EHOSTUNREACH' } }); return json({ games: [{ id: 'slice', title: 'Slice' }, { id: 'beat-blade', title: 'Beat Blade' }] }); } }, { ...env, CASA_DATA: dir }); } finally { console.warn = w; }
    assert.equal(warns.length, 1, bad);
    assert.match(warns[0], /unreadable.*ignoring/);
    h.st.tv = 'off'; h.st.down = 2; // status, health
    const s = await h.tv.status();
    assert.deepEqual(s.games, [], 'no tiles from a bad file');
    assert.ok(s.games_error, 'the fault is visible');
    asleep = false; h.st.down = 0;
    const s2 = await h.tv.status();
    assert.equal(s2.games.length, 2, 'the box answering again repairs the file');
    assert.equal(JSON.parse(rf(join(dir, 'tv-games.json'), 'utf8')).length, 2);
  }
});

// ----------------------------------------------- speed (2026-12-14) ---

test('sameInput: Roku names inputs with a no-break space; spaces and case do not matter, empty never matches', () => {
  assert.equal(sameInput('HDMI\u00a02', 'HDMI 2'), true);
  assert.equal(sameInput(' hdmi  2 ', 'HDMI 2'), true);
  assert.equal(sameInput('HDMI\u00a01\u00a0(ARC)', 'HDMI 2'), false);
  assert.equal(sameInput('', 'HDMI 2'), false);
  assert.equal(sameInput('', ''), false);
});

test('status asks Home Assistant and the box (status, games, health) all at once, each with a short cap', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const h = house({ ha: (u) => (/api\/states\//.test(u) ? gate.then(() => json({ state: 'on', attributes: {} })) : null) });
  const p = h.tv.status();
  await new Promise((r) => setImmediate(r));
  const box = h.calls.filter((c) => c.url.startsWith(env.CASA_TV_LAUNCHER_URL)).map((c) => c.url.replace(env.CASA_TV_LAUNCHER_URL, '')).sort();
  assert.deepEqual(box, ['/v1/games', '/v1/health', '/v1/status'], 'the box is asked while HA is still answering');
  release();
  const s = await p;
  assert.equal(s.tv, 'on');
  assert.equal(s.launcher.ok, true);
  assert.equal(tvControlConfigFromEnv(env).statusProbeMs, 2000);
  assert.equal(tvControlConfigFromEnv({ ...env, CASA_TV_STATUS_PROBE_MS: '1200' }).statusProbeMs, 1200);
});

test('status with the box silent: health failing too keeps it not awake (red); a status that fails while health answers is Awake', async () => {
  const down = () => { throw Object.assign(new Error('fetch failed'), { cause: { code: 'EHOSTUNREACH' } }); };
  const silent = house({ 'GET /v1/status': down, 'GET /v1/health': down, 'GET /v1/games': down });
  silent.st.tv = 'off';
  const a = await silent.tv.status();
  assert.equal(a.box.awake, false);
  assert.equal(a.display.box.word, 'Not responding');
  const up = house({ 'GET /v1/status': down });
  const b = await up.tv.status();
  assert.equal(b.box.awake, true);
  assert.equal(b.display.box.word, 'Awake');
});

test('two pages asking for status at once share one read of the box', async () => {
  const h = house();
  const [a, b] = await Promise.all([h.tv.status(), h.tv.status()]);
  assert.equal(a, b);
  assert.equal(h.calls.filter((c) => c.url.endsWith('/v1/status')).length, 1);
  await h.tv.status();
  assert.equal(h.calls.filter((c) => c.url.endsWith('/v1/status')).length, 2, 'a later call reads afresh');
});

test('an On right after the page saw the box silent sends its one packet before any probe', async () => {
  const h = house({}, boxEnv);
  h.st.tv = 'off'; h.st.down = 1000;
  await h.tv.status();
  const before = h.calls.length;
  const { job } = h.tv.startJob('devon', 'on');
  await settle(h.tv);
  assert.equal(job.state, 'failed');
  assert.deepEqual(h.calls.slice(before, h.wolAt[0]).filter((c) => c.url.startsWith(env.CASA_TV_LAUNCHER_URL)), [], 'the packet went out before the job asked the box anything');
  assert.equal(h.wols.length, 1);
});

test('a box seen silent that came up by itself before the tap: one harmless packet, then the job goes on', async () => {
  const h = house({}, boxEnv);
  h.st.tv = 'off'; h.st.down = 1000;
  await h.tv.status();
  h.st.down = 0;
  const { job } = h.tv.startJob('devon', 'on');
  await settle(h.tv);
  assert.equal(job.state, 'done');
  assert.equal(h.wols.length, 1);
  assert.deepEqual(h.sleeps, [8000], 'only the input pause');
});

test('without a recent silent status a wake still probes first, and an awake box gets no packets', async () => {
  const h = house({}, boxEnv);
  const { job } = h.tv.startJob('devon', 'on');
  await settle(h.tv);
  assert.equal(job.state, 'done');
  assert.deepEqual(h.wols, []);
});
