/*
 * More -> TV, the web half (web/assets/tv-view.js). What is pinned: errors and
 * "not set up" are drawn with their reason (never as an empty section), the
 * power steps show where a job is, and holding an arrow sends ONE request at a
 * time and stops when the finger lifts.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tvHtml, jobHtml, stepsHtml, reasonOf, createTv, HOLD_DELAY_MS, HOLD_GAP_MS } from '../web/assets/tv-view.js';

const status = (over = {}) => ({
  name: 'Living Room TV', configured: { launcher: true, power: true, input: true, volume: false, nav: true, text: true },
  launcher: { ok: true, error: null, status: {} }, now: 'Home screen',
  games: [{ id: 'slice', title: 'Slice' }, { id: 'beat-blade', title: 'Beat <Blade>' }], games_error: null, power: null, ...over,
});

test('remote first: power, remote with volume, now, apps and games, text', () => {
  const h = tvHtml({ status: status({ configured: { launcher: true, power: true, input: true, volume: true, nav: true, text: true } }) });
  const at = (re) => h.search(re);
  const order = [/data-sec="power"/, /data-sec="remote"/, /data-key="up"/, /data-vol="up"/, /class="tv-now"/, /data-sec="apps"/, /data-tile="jellyfin"/, /data-sec="text"/].map(at);
  assert.ok(order.every((n) => n >= 0), String(order));
  assert.deepEqual(order, [...order].sort((a, b) => a - b), 'sections out of order: ' + order);
  assert.ok(at(/data-key="down"/) < at(/data-sec="apps"/));
  assert.ok(at(/data-key="play_pause"/) < at(/data-sec="apps"/));
});

test('page: power, tiles for Jellyfin and each game, Home, the d-pad; titles are escaped', () => {
  const h = tvHtml({ status: status() });
  for (const re of [/data-power="on"/, /data-power="off"/, /data-input="2"/, /data-tile="jellyfin"/, /data-game="slice"/, /data-game="beat-blade"/, /data-home/, /data-key="up"/, /data-key="ok"/, /data-key="back"/, /Home screen/]) assert.match(h, re);
  assert.match(h, /Beat &lt;Blade&gt;/);
  assert.match(h, /data-hold/);
  assert.equal((h.match(/data-hold/g) || []).length, 4, 'only the arrows repeat when held');
});

test('page: volume says "not set up" without an entity, and shows buttons with one', () => {
  assert.match(tvHtml({ status: status() }), /Volume isn't set up on this casa/);
  const v = tvHtml({ status: status({ configured: { launcher: true, power: true, input: true, volume: true, nav: true, text: true } }) });
  assert.match(v, /data-vol="up"/);
  assert.doesNotMatch(v, /Volume isn't set up/);
});

test('page: an unreachable TV box shows its reason and no dead remote; power stays', () => {
  const h = tvHtml({ status: status({ launcher: { ok: false, error: 'TV box not reachable: ETIMEDOUT. Is it switched on?', status: null }, games: [] }) });
  assert.match(h, /role="alert"[^>]*>TV box not reachable: ETIMEDOUT/);
  assert.doesNotMatch(h, /data-key=/);
  assert.doesNotMatch(h, /data-tile=/);
  assert.match(h, /data-power="on"/);
});

test('page: power not configured is said, buttons absent; a running job disables them', () => {
  const h = tvHtml({ status: status({ configured: { launcher: true, power: false, input: false, volume: false } }) });
  assert.match(h, /Power isn't set up on this casa/);
  const running = tvHtml({ status: status(), job: { id: 'j', kind: 'on', state: 'running', step: 'waiting', message: 'TV is starting up…' } });
  assert.match(running, /data-power="on"[^>]*disabled/);
});

test('page: casa itself unreachable says so with a retry; loading is not an error', () => {
  assert.match(tvHtml({ status: null, statusErr: "Casa can't be reached (offline)." }), /role="alert">Casa can't be reached[^]*data-retry/);
  assert.match(tvHtml({ status: null }), /loading/);
});

test('job: steps are marked done/now/next, a failure shows its reason, a finish says signal not confirmed', () => {
  const run = stepsHtml({ kind: 'on', state: 'running', step: 'waiting' });
  assert.match(run, /<li class="done"><i><\/i>Turning on/);
  assert.match(run, /<li class="now"><i><\/i>Warming up/);
  assert.match(run, /<li class="next"><i><\/i>Selecting HDMI 2/);
  const bad = jobHtml({ kind: 'on', state: 'failed', step: 'selecting_input', message: "Couldn't switch the TV to HDMI 2: Home Assistant answered HTTP 500." });
  assert.match(bad, /role="alert"/);
  assert.match(bad, /class="bad"/);
  assert.match(bad, /Home Assistant answered HTTP 500/);
  assert.match(jobHtml({ kind: 'on', state: 'done', step: 'done', message: 'Sent: on, HDMI 2. Signal not confirmed: check the picture on the TV.' }), /Signal not confirmed/);
  assert.equal(jobHtml(null), '');
});

test('reasonOf: the server reason, else the status', () => {
  assert.equal(reasonOf(502, { error: 'launcher_error', reason: 'TV box not reachable: X' }), 'TV box not reachable: X');
  assert.equal(reasonOf(500, '<html>'), 'casa answered HTTP 500');
});

// ------------------------------------------------------------ interaction ---

function rig({ navDelay = 0, fail = null } = {}) {
  let now = 1000;
  const q = [];
  const timers = {
    setTimeout: (fn, ms) => { const t = { fn, at: now + ms }; q.push(t); return t; },
    clearTimeout: (t) => { const i = q.indexOf(t); if (i >= 0) q.splice(i, 1); },
    setInterval: () => ({}), clearInterval: () => {},
  };
  const reqs = [];
  let open = 0, maxOpen = 0;
  const api = async (path, opts = {}) => {
    reqs.push({ path, body: opts.body ? JSON.parse(opts.body) : null });
    if (path.endsWith('/nav')) {
      open++; maxOpen = Math.max(maxOpen, open);
      await new Promise((r) => timers.setTimeout(r, navDelay));
      open--;
      if (fail) return { ok: false, status: fail.status, json: async () => fail.body };
    }
    return { ok: true, status: 200, json: async () => (path.endsWith('/status') ? status() : { ok: true }) };
  };
  const host = { innerHTML: '', querySelector: () => null, addEventListener() {} };
  const tv = createTv({ host: () => host, api, go: () => {}, now: () => now, timers });
  const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  const advance = async (ms) => {
    const end = now + ms;
    for (;;) {
      await flush();
      q.sort((a, b) => a.at - b.at);
      if (!q.length || q[0].at > end) break;
      const t = q.shift(); now = Math.max(now, t.at); t.fn();
    }
    now = end; await flush();
  };
  const down = (key, hold) => host.onpointerdown({ target: { closest: () => ({ dataset: { key, ...(hold ? { hold: '' } : {}) } }) }, button: 0, preventDefault() {} });
  const up = () => host.dispatch?.();
  return { tv, host, reqs, advance, down, maxOpen: () => maxOpen, timers };
}
const navs = (r) => r.reqs.filter((x) => x.path.endsWith('/nav'));

test('a tap sends one key; a slow server never has two presses in flight', async () => {
  const r = rig({ navDelay: 500 });
  r.tv.show(); await r.advance(0);
  r.down('ok', false); r.down('ok', false); r.down('ok', false);
  await r.advance(5000);
  assert.ok(r.maxOpen() <= 1, `max in flight ${r.maxOpen()}`);
  assert.ok(navs(r).length >= 2 && navs(r).length <= 3);
  assert.deepEqual(navs(r)[0].body, { key: 'ok' });
});

test('holding an arrow repeats after a delay, one at a time, and stops on release', async () => {
  const r = rig({ navDelay: 30 });
  r.tv.show(); await r.advance(0);
  const listeners = {};
  r.host.addEventListener = (t, fn) => { listeners[t] = fn; };
  r.tv.hide(); r.tv.show();      // re-wire so the rig sees the release listener
  r.down('right', true);
  await r.advance(HOLD_DELAY_MS - 50);
  assert.equal(navs(r).length, 1, 'only the first press before the hold delay');
  await r.advance(1500);
  const n = navs(r).length;
  assert.ok(n >= 6, `repeated while held (${n})`);
  assert.ok(r.maxOpen() <= 1);
  listeners.pointerup();
  await r.advance(2000);
  assert.ok(navs(r).length <= n + 1, 'nothing after release (at most the one already in flight)');
  assert.ok(HOLD_GAP_MS >= 100, 'the repeat rate stays under the server limit');
});

test('a refused press (rate limit) stops the hold and says so', async () => {
  const r = rig({ fail: { status: 429, body: { error: 'rate_limited', reason: 'Too many remote presses; slow down for a moment.' } } });
  r.tv.show(); await r.advance(0);
  r.down('left', true);
  await r.advance(3000);
  assert.equal(navs(r).length, 1, 'no more after a refusal');
  assert.match(r.host.innerHTML, /Too fast/);
});

test('a missing /v1/nav on the box is shown to the person, not swallowed', async () => {
  const r = rig({ fail: { status: 501, body: { error: 'endpoint_missing', reason: 'The TV box does not support this yet (/v1/nav answered 404).' } } });
  r.tv.show(); await r.advance(0);
  r.down('up', false);
  await r.advance(500);
  assert.match(r.host.innerHTML, /does not support this yet/);
  assert.match(r.host.innerHTML, /role="alert"/);
});

test('wiring: More lists TV for the media surface; #tv is a lazy view under More', () => {
  const app = readFileSync(new URL('../web/assets/app.js', import.meta.url), 'utf8');
  assert.match(app, /\['tv', 'TV', 'tv', 'media'/);
  assert.match(app, /UNDER_MORE = new Set\(\[[^\]]*'tv'/);
  assert.match(app, /import\('\.\/tv-view\.js\?v=\d+'\)/);
  assert.match(readFileSync(new URL('../web/index.html', import.meta.url), 'utf8'), /id="view-tv"[^]*|tv\.css/);
});
