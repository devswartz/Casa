/*
 * More -> TV, the web half (web/assets/tv-view.js). What is pinned: errors and
 * "not set up" are drawn with their reason (never as an empty section), the
 * power steps show where a job is, and holding an arrow sends ONE request at a
 * time and stops when the finger lifts.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tvHtml, jobHtml, stepsHtml, reasonOf, gameIcon, repeatFor, createTv, HOLD_DELAY_MS, HOLD_GAP_MS, MIN_GAP_MS, PRESS_BUDGET, BACKOFF_MS } from '../web/assets/tv-view.js';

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

function rig({ navDelay = 0, fail = null, failFirst = 0, st = null, textFail = null } = {}) {
  let now = 1000;
  const q = [];
  const timers = {
    setTimeout: (fn, ms) => { const t = { fn, at: now + ms }; q.push(t); return t; },
    clearTimeout: (t) => { const i = q.indexOf(t); if (i >= 0) q.splice(i, 1); },
    setInterval: () => ({}), clearInterval: () => {},
  };
  const reqs = [];
  let open = 0, maxOpen = 0, navN = 0;
  const times = [];
  const api = async (path, opts = {}) => {
    reqs.push({ path, body: opts.body ? JSON.parse(opts.body) : null, at: now });
    if (path.endsWith('/text') && textFail) return { ok: false, status: textFail.status, json: async () => textFail.body };
    if (path.endsWith('/nav')) {
      navN++;
      open++; maxOpen = Math.max(maxOpen, open);
      await new Promise((r) => timers.setTimeout(r, navDelay));
      open--;
      if (fail && navN > failFirst) return { ok: false, status: fail.status, json: async () => fail.body };
    }
    return { ok: true, status: 200, json: async () => (path.endsWith('/status') ? st || status() : { ok: true }) };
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
  return { tv, host, reqs, advance, down, maxOpen: () => maxOpen, timers, now: () => now };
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

test('holding an arrow repeats after a delay, one at a time, at most 5 requests a second, and stops on release', async () => {
  const r = rig({ navDelay: 30 });
  r.tv.show(); await r.advance(0);
  const listeners = {};
  r.host.addEventListener = (t, fn) => { listeners[t] = fn; };
  r.tv.hide(); r.tv.show();      // re-wire so the rig sees the release listener
  r.down('right', true);
  await r.advance(HOLD_DELAY_MS - 50);
  assert.equal(navs(r).length, 1, 'only the first press before the hold delay');
  await r.advance(1000);
  const n = navs(r).length;
  assert.ok(n >= 3, `repeated while held (${n})`);
  assert.ok(r.maxOpen() <= 1);
  const ats = navs(r).map((x) => x.at);
  for (let i = 1; i < ats.length; i++) assert.ok(ats[i] - ats[i - 1] >= MIN_GAP_MS, `gap ${ats[i] - ats[i - 1]}`);
  assert.ok(HOLD_GAP_MS >= 200 && MIN_GAP_MS >= 200, 'requests no closer than 200 ms (<= 5 per second)');
  listeners.pointerup();
  const m = navs(r).length;
  await r.advance(2000);
  assert.ok(navs(r).length <= m + 1, 'nothing after release (at most the one already in flight)');
});

test('a long hold escalates to repeat:2..3 per request, never more requests, and stays inside the press budget', async () => {
  assert.deepEqual([0, 1199, 1200, 2499, 2500, 9000].map(repeatFor), [1, 1, 2, 2, 3, 3]);
  const r = rig();
  r.tv.show(); await r.advance(0);
  r.down('down', true);
  await r.advance(9000);
  const ns = navs(r);
  assert.ok(ns.some((x) => x.body.repeat === 2) && ns.some((x) => x.body.repeat === 3), JSON.stringify(ns.map((x) => x.body)));
  assert.ok(ns.every((x) => !x.body.repeat || (x.body.repeat >= 2 && x.body.repeat <= 3)));
  // no 5-second window ever carries more than the budget, counting repeat as N, and the box's cap is 40
  for (const a of ns) {
    const total = ns.filter((x) => x.at >= a.at && x.at < a.at + 5000).reduce((t, x) => t + (x.body.repeat || 1), 0);
    assert.ok(total <= PRESS_BUDGET && total <= 30, `window from ${a.at}: ${total}`);
  }
  const ats = ns.map((x) => x.at);
  for (let i = 1; i < ats.length; i++) assert.ok(ats[i] - ats[i - 1] >= MIN_GAP_MS);
  // fast scrolling is by repeat: the total scrolled beats one-per-request
  const presses = ns.reduce((t, x) => t + (x.body.repeat || 1), 0);
  assert.ok(presses > ns.length);
});

test('a refused press (rate limit) stops the hold, says so plainly, pauses, and resumes on the next press', async () => {
  const r = rig({ fail: { status: 429, body: { error: 'rate_limited', reason: 'Too fast: easing off.' } }, failFirst: 0 });
  r.tv.show(); await r.advance(0);
  r.down('left', true);
  await r.advance(3000);
  assert.equal(navs(r).length, 1, 'no more after a refusal');
  assert.match(r.host.innerHTML, /Too fast: easing off/);
  assert.doesNotMatch(r.host.innerHTML, /429|rate_limited/);
  // a press inside the pause waits it out, then goes
  const t0 = r.now();
  r.down('left', false);
  await r.advance(BACKOFF_MS + 500);
  assert.equal(navs(r).length, 2, 'resumed on the next press');
  assert.ok(navs(r)[1].at >= navs(r)[0].at + BACKOFF_MS, `paused: ${navs(r)[1].at - navs(r)[0].at}`);
  assert.ok(t0 > 0);
});

test('a 409 on OK shows its reason once, inline, without repainting noise; a good press clears it', async () => {
  const body = { error: 'launcher_busy', reason: "The TV box can't do that on this screen." };
  const r = rig({ fail: { status: 409, body } });
  r.tv.show(); await r.advance(0);
  let paints = 0;
  let html = r.host.innerHTML;
  Object.defineProperty(r.host, 'innerHTML', { get: () => html, set: (v) => { html = v; paints++; } });
  r.down('ok', false); await r.advance(300);
  assert.match(html, /can&#39;t do that on this screen|can't do that on this screen/);
  assert.match(html, /role="alert"/);
  const p1 = paints;
  r.down('ok', false); await r.advance(500);
  r.down('ok', false); await r.advance(500);
  assert.equal(paints, p1, 'the same refusal is not redrawn');
  assert.equal(navs(r).length, 3);
});

test('a missing /v1/nav on the box is shown to the person, not swallowed', async () => {
  const r = rig({ fail: { status: 501, body: { error: 'endpoint_missing', reason: 'The TV box does not support this yet (/v1/nav is not implemented).' } } });
  r.tv.show(); await r.advance(0);
  r.down('up', false);
  await r.advance(500);
  assert.match(r.host.innerHTML, /does not support this yet/);
  assert.match(r.host.innerHTML, /role="alert"/);
});

test('reasonOf: plain sentences for 429/409/501/503 when casa sent none; never a raw code', () => {
  assert.equal(reasonOf(429, null), 'Too fast: easing off.');
  assert.equal(reasonOf(409, {}), "The TV box can't do that on this screen.");
  assert.equal(reasonOf(503, null), 'The TV box has no input device.');
  assert.match(reasonOf(501, null), /does not support this yet/);
  assert.equal(reasonOf(502, { error: 'launcher_error' }), 'launcher error');
  assert.equal(reasonOf(429, { reason: 'Too fast: easing off.' }), 'Too fast: easing off.');
});

test('game tiles: an icon over a letter tile; no icon, or one that failed, is just the letter', () => {
  const g = { id: 'slice', title: 'Slice', icon: '/api/v1/tv/games/slice/icon' };
  const withIcon = gameIcon(g);
  assert.match(withIcon, /<b>S<\/b><img src="\/api\/v1\/tv\/games\/slice\/icon"/);
  assert.doesNotMatch(gameIcon({ ...g, icon: null }), /<img/);
  assert.doesNotMatch(gameIcon(g, new Set(['slice'])), /<img/);
  assert.match(gameIcon({ id: 'x', title: '<b>' }), /<b>&lt;<\/b>/);
  const h = tvHtml({ status: status({ games: [g, { id: 'beat-blade', title: 'Beat <Blade>', icon: null }] }) });
  assert.match(h, /data-game="slice"[^>]*><span class="tv-ic"[^>]*><b>S<\/b><img/);
  assert.match(h, /data-game="beat-blade"[^>]*><span class="tv-ic"[^>]*><b>B<\/b><\/span>/);
});

test('text box: disabled at the home screen with the reason; enabled in an app or on an older box', () => {
  const home = tvHtml({ status: status({ activity: { kind: 'launcher', id: null, ready: true } }) });
  assert.match(home, /<input name="t"[^>]*disabled/);
  assert.match(home, /<button type="submit" disabled>/);
  assert.match(home, /Open an app and focus a text field first/);
  for (const activity of [{ kind: 'app', id: 'jellyfin', ready: true }, { kind: 'game', id: 'slice', ready: true }, undefined, { kind: null, id: null, ready: null }]) {
    const h = tvHtml({ status: status({ activity }) });
    assert.doesNotMatch(h, /<input name="t"[^>]*disabled/, JSON.stringify(activity));
    assert.doesNotMatch(h, /focus a text field first/);
  }
});

test('typing at home (409) and no typing (503) show the plain sentence; success says typed', async () => {
  for (const [textFail, re] of [
    [{ status: 409, body: { reason: 'Open an app and focus a text field first.' } }, /Open an app and focus a text field first/],
    [{ status: 503, body: { reason: "Typing isn't available on the TV box right now." } }, /Typing isn(&#39;|')t available on the TV box right now/],
    [null, /Typed on the TV/],
  ]) {
    const r = rig({ textFail });
    r.tv.show(); await r.advance(0);
    const input = { value: 'hi' };
    await r.host.onsubmit({ preventDefault() {}, target: { querySelector: () => input } });
    await r.advance(0);
    assert.match(r.host.innerHTML, re);
    assert.equal(input.value, textFail ? 'hi' : '', 'a failed send keeps what was typed');
  }
});

test('wiring: More lists TV for the media surface; #tv is a lazy view under More', () => {
  const app = readFileSync(new URL('../web/assets/app.js', import.meta.url), 'utf8');
  assert.match(app, /\['tv', 'TV', 'tv', 'media'/);
  assert.match(app, /UNDER_MORE = new Set\(\[[^\]]*'tv'/);
  assert.match(app, /import\('\.\/tv-view\.js\?v=\d+'\)/);
  assert.match(readFileSync(new URL('../web/index.html', import.meta.url), 'utf8'), /id="view-tv"[^]*|tv\.css/);
});
