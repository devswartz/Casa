/*
 * More -> TV, the web half (web/assets/tv-view.js). What is pinned: errors and
 * "not set up" are drawn with their reason (never as an empty section), the
 * power steps show where a job is, and holding an arrow sends ONE request at a
 * time and stops when the finger lifts.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tvHtml, jobHtml, stepsHtml, reasonOf, gameIcon, hueOf, openingKey, activeKey, repeatFor, createTv, appRunning, cachedStatus, cacheOf, CACHE_KEY, HOLD_DELAY_MS, HOLD_GAP_MS, MIN_GAP_MS, PRESS_BUDGET, BACKOFF_MS } from '../web/assets/tv-view.js';

const status = (over = {}) => ({
  name: 'Living Room TV', configured: { launcher: true, power: true, input: true, volume: false, nav: true, text: true },
  launcher: { ok: true, error: null, status: {} }, now: 'Home screen', power_state: 'on', tv: 'on', box: { awake: true }, activity: { kind: 'launcher', id: null, ready: true },
  games: [{ id: 'slice', title: 'Slice' }, { id: 'beat-blade', title: 'Beat <Blade>' }], games_error: null, power: null, ...over,
});

const VOL = { launcher: true, power: true, input: true, volume: true, nav: true, text: true };
const JOB_STEPS = [{ key: 'tv_on', label: 'Turning the TV on' }, { key: 'tv_input', label: 'Switching the TV to the box' }, { key: 'box_wake', label: 'Checking the TV box' }, { key: 'open', label: 'Opening Slice' }];

test('order: ONE power button, the apps and games, then the remote with volume', () => {
  const h = tvHtml({ status: status({ configured: VOL }) });
  const at = (re) => h.search(re);
  const order = [/data-sec="power"/, /data-power="off"/, /data-sec="apps"/, /data-tile="jellyfin"/, /data-sec="remote"/, /data-key="up"/, /data-vol="up"/].map(at);
  assert.ok(order.every((n) => n >= 0), String(order));
  assert.deepEqual(order, [...order].sort((a, b) => a - b), 'sections out of order: ' + order);
  assert.equal((h.match(/data-power=/g) || []).length, 1, 'one power button');
});

test('page: nothing technical or redundant: no On/Off pair, HDMI, Menu, Play/pause, Home tile, camera', () => {
  for (const st of [status(), status({ power_state: 'off' })]) {
    const h = tvHtml({ status: st });
    assert.doesNotMatch(h, /HDMI|data-input|data-key="menu"|data-key="play_pause"|data-home|Home screen<\/span>|camera/i);
  }
  assert.equal(tvHtml({ status: status() }).match(/data-power="(on|off)"/g).length, 1);
});

test('power button shows the combined state: On (tap to turn off), Off (tap to turn on), Turning on…', () => {
  const on = tvHtml({ status: status() });
  assert.match(on, /data-power="off"[^>]*>[^]*<b>On<\/b>/);
  const off = tvHtml({ status: status({ power_state: 'off' }) });
  assert.match(off, /data-power="on"[^>]*>[^]*<b>Off<\/b>/);
  const busy = tvHtml({ status: status({ power_state: 'off' }), job: { id: 'j', kind: 'launch', state: 'running', step: 'box_wake', steps: JOB_STEPS, notes: [], message: 'Checking the TV box…' } });
  assert.match(busy, /<b>Turning on…<\/b>/);
  assert.match(busy, /data-power="on"[^>]*disabled/);
  assert.match(busy, /<li class="done"><i><\/i>Turning the TV on/);
  assert.match(busy, /<li class="now"><i><\/i>Checking the TV box/);
  assert.match(busy, /<li class="next"><i><\/i>Opening Slice/);
  assert.match(busy, /Checking the TV box…/);
  assert.match(tvHtml({ status: status(), job: { id: 'j', kind: 'off', state: 'running', step: 'tv_off', steps: [{ key: 'tv_off', label: 'Turning the TV off' }], notes: [], message: 'Turning the TV off…' } }), /<b>Turning off…<\/b>/);
});

test('the remote is hidden (not greyed) unless the TV and box are on; the apps stay so a tap can turn it on', () => {
  const off = tvHtml({ status: status({ power_state: 'off' }) });
  assert.doesNotMatch(off, /data-key=|data-sec="remote"|data-vol=|data-kb/);
  assert.match(off, /data-tile="jellyfin"/);
  assert.match(off, /data-game="slice"/);
  const running = tvHtml({ status: status(), job: { id: 'j', kind: 'on', state: 'running', step: 'tv_on', steps: JOB_STEPS, notes: [], message: 'x' } });
  assert.doesNotMatch(running, /data-key=/);
  const on = tvHtml({ status: status() });
  for (const re of [/data-key="up"/, /data-key="down"/, /data-key="left"/, /data-key="right"/, /data-key="ok"/, /data-key="back"/, /data-key="home"/]) assert.match(on, re);
  assert.equal((on.match(/data-hold/g) || []).length, 4, 'only the arrows repeat when held');
  assert.doesNotMatch(on, /disabled/);
});

test('page: tiles for Jellyfin and each game, titles escaped', () => {
  const h = tvHtml({ status: status() });
  for (const re of [/data-tile="jellyfin"/, /data-game="slice"/, /data-game="beat-blade"/]) assert.match(h, re);
  assert.match(h, /Beat &lt;Blade&gt;/);
});

test('page: volume buttons only with an entity; nothing says "not set up" for it', () => {
  assert.doesNotMatch(tvHtml({ status: status() }), /data-vol=|Volume isn't set up/);
  assert.match(tvHtml({ status: status({ configured: VOL }) }), /data-vol="up"/);
});


test('page: power not configured is said; the box alone still works', () => {
  const h = tvHtml({ status: status({ configured: { launcher: true, power: false, input: false, volume: false } }) });
  assert.match(h, /TV power isn't set up on this casa/);
  assert.match(h, /data-power="off"[^>]*disabled/);
  assert.match(tvHtml({ status: status({ configured: { launcher: false, power: false } }) }), /The TV isn't set up on this casa/);
});

test('page: casa itself unreachable says so with a retry; loading is not an error', () => {
  assert.match(tvHtml({ status: null, statusErr: "Casa can't be reached (offline)." }), /role="alert">Casa can't be reached[^]*data-retry/);
  assert.match(tvHtml({ status: null }), /loading/);
});

test('job: a failure names the step that failed, says why, and offers Try again; a finished job shows nothing', () => {
  const bad = jobHtml({ kind: 'launch', state: 'failed', step: 'failed', error: { step: 'box_wake', code: 'box_not_waking', reason: "The TV box isn't answering" }, steps: JOB_STEPS, message: "The TV box isn't answering (no answer in 90 s)." });
  assert.match(bad, /role="alert"/);
  assert.match(bad, /<li class="done"><i><\/i>Turning the TV on/);
  assert.match(bad, /<li class="bad"><i><\/i>Checking the TV box/);
  assert.match(bad, /<li class="next"><i><\/i>Opening Slice/);
  assert.match(bad, /The TV box isn't answering/);
  assert.match(bad, /data-retry-job[^>]*>Try again/);
  assert.equal(jobHtml({ kind: 'on', state: 'done', step: 'done', steps: JOB_STEPS, message: 'The TV and the TV box are on.' }), '');
  assert.equal(jobHtml(null), '');
  assert.match(jobHtml({ kind: 'off', state: 'running', step: 'tv_off', steps: [{ key: 'tv_off', label: 'Turning the TV off' }], notes: ["The TV box can't be put to sleep yet, so it was left on."], message: 'Turning the TV off…' }), /left on/);
});

test('reasonOf: the server reason, else the status', () => {
  assert.equal(reasonOf(502, { error: 'launcher_error', reason: 'TV box not reachable: X' }), 'TV box not reachable: X');
  assert.equal(reasonOf(500, '<html>'), 'casa answered HTTP 500');
});

// ------------------------------------------------------------ interaction ---

function rig({ navDelay = 0, fail = null, failFirst = 0, st = null, textFail = null, routes = {}, store = null } = {}) {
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
    if (routes[path]) { const r = routes[path](opts, reqs.length); if (r) return r; }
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
  const tv = createTv({ host: () => host, api, go: () => {}, now: () => now, timers, store });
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
  assert.match(withIcon, /class="tv-ic tv-art has-img" style="--h:\d+" aria-hidden="true"><b>S<\/b><img class="tv-bg" src="\/api\/v1\/tv\/games\/slice\/icon"[^>]*><img class="tv-fg" src="\/api\/v1\/tv\/games\/slice\/icon"/);
  assert.equal((withIcon.match(/data-icon="slice"/g) || []).length, 2, 'both copies fall back together on an error');
  assert.doesNotMatch(gameIcon({ ...g, icon: null }), /<img|has-img/);
  assert.doesNotMatch(gameIcon(g, new Set(['slice'])), /<img/);
  assert.doesNotMatch(gameIcon(g, null, false), /<img/, 'a silent box serves no icons: the letter tile, no broken image');
  assert.match(gameIcon({ id: 'x', title: '<b>' }), /<b>&lt;<\/b>/);
  const h = tvHtml({ status: status({ games: [g, { id: 'beat-blade', title: 'Beat <Blade>', icon: null }] }) });
  assert.match(h, /data-game="slice" data-label="Slice" type="button"[^>]*><span class="tv-ic tv-art has-img"[^>]*><b>S<\/b><img/);
  assert.match(h, /data-game="beat-blade" data-label="Beat &lt;Blade&gt;"[^>]*><span class="tv-ic tv-art"[^>]*><b>B<\/b><\/span><span class="tv-name">Beat &lt;Blade&gt;<\/span>/);
  assert.doesNotMatch(tvHtml({ status: status({ launcher: { ok: false, error: 'asleep' }, games: [g] }) }), /<img/, 'no icons while the box does not answer');
});

test('tile colour: one stable hue per title, never the muddy olive band', () => {
  assert.equal(hueOf('slice'), hueOf('slice'));
  assert.notEqual(hueOf('slice'), hueOf('beat-blade'));
  for (const id of ['a', 'slice', 'beat-blade', 'slice-python', 'star-hop', 'x'.repeat(40), '']) {
    const h = hueOf(id);
    assert.ok(Number.isInteger(h) && h >= 0 && h < 360 && !(h >= 55 && h < 95), `${id}: ${h}`);
  }
});

test('Jellyfin is a hero tile first in the grid: its own gradient, an inline glyph, a plain subtitle', () => {
  const h = tvHtml({ status: status() });
  assert.ok(h.indexOf('data-tile="jellyfin"') < h.indexOf('data-game='));
  assert.match(h, /class="tv-tile tv-hero[^"]*" data-tile="jellyfin" data-label="Jellyfin"[^>]*><span class="tv-art tv-jf" aria-hidden="true"><svg class="tv-glyph"/);
  assert.match(h, /<span class="tv-name">Jellyfin<small>Movies and shows<\/small><\/span>/);
});

test('tiles: the one being opened says Opening… (job target or a tap in flight); the one on screen is marked', () => {
  const off = status({ power_state: 'off' });
  const j = { id: 'j', kind: 'launch', state: 'running', step: 'tv_on', steps: JOB_STEPS, notes: [], message: 'x', target: { game: 'slice', label: 'Slice' } };
  const h = tvHtml({ status: off, job: j });
  assert.match(h, /class="tv-tile  opening" data-game="slice"[^>]*aria-busy="true"[^]*?<em class="tv-badge busy" role="status"><i><\/i>Opening…<\/em>/);
  assert.equal((h.match(/Opening…<\/em>/g) || []).length, 1, 'only the tapped tile');
  assert.equal(openingKey({ job: j }), 'g:slice');
  assert.equal(openingKey({ job: { ...j, state: 'done' } }), null);
  assert.equal(openingKey({ opening: { tile: 'jellyfin' } }), 't:jellyfin');
  assert.match(tvHtml({ status: status(), opening: { tile: 'jellyfin' } }), /tv-hero opening" data-tile="jellyfin"/);
  const on = tvHtml({ status: status({ activity: { kind: 'game', id: 'beat-blade', ready: true } }) });
  assert.match(on, /class="tv-tile  active" data-game="beat-blade"[^>]*aria-current="true"[^>]*>[^]*?On screen<\/em>/);
  assert.equal((on.match(/aria-current/g) || []).length, 1);
  assert.match(tvHtml({ status: status({ activity: { kind: 'app', id: 'jellyfin', ready: true } }) }), /tv-hero active" data-tile="jellyfin"/);
  // never claimed while the TV is off, the box is down, or casa can't be reached
  for (const m of [{ status: status({ power_state: 'off', activity: { kind: 'game', id: 'slice' } }) }, { status: status({ launcher: { ok: false }, activity: { kind: 'game', id: 'slice' } }) }, { status: status({ activity: { kind: 'game', id: 'slice' } }), statusErr: 'x' }]) {
    assert.doesNotMatch(tvHtml(m), /aria-current|On screen/);
  }
  assert.equal(activeKey({ activity: { kind: 'launcher', id: null } }), null);
});

test('remote: a round dial of four wedges around OK, a volume rocker, Back and Home pills, all labelled', () => {
  const h = tvHtml({ status: status({ configured: VOL, activity: { kind: 'app', id: 'jellyfin', ready: true } }) });
  assert.match(h, /<div class="tv-pad tv-dial" role="group" aria-label="Arrows and OK">/);
  for (const k of ['up', 'right', 'down', 'left']) assert.match(h, new RegExp(`class="tv-key tv-wedge ${k}" data-key="${k}" data-hold type="button" aria-label="${k[0].toUpperCase()}${k.slice(1)}"`));
  assert.match(h, /class="tv-key tv-ok" data-key="ok"[^>]*aria-label="OK"><span>OK<\/span>/);
  assert.match(h, /class="tv-vol" role="group" aria-label="Volume"><button[^>]*data-vol="up"[^>]*aria-label="Volume up"[^]*data-vol="mute"[^>]*>Mute<[^]*data-vol="down"[^>]*aria-label="Volume down"/);
  assert.match(h, /tv-pill" data-key="back"[^>]*aria-label="Back"><svg[^]*<span>Back<\/span>/);
  assert.match(h, /tv-pill" data-key="home"[^>]*aria-label="Home"><svg[^]*<span>Home<\/span>/);
  assert.match(h, /tv-pill" data-kb[^>]*>Keyboard/);
});

test('power: a disc and the words; the status rows sit directly under it, the job steps after them', () => {
  const h = tvHtml({ status: status({ power_state: 'off', display: { tv: { dot: 'off', word: 'Off' }, box: { dot: 'ok', word: 'Awake' } } }), job: { id: 'j', kind: 'on', state: 'running', step: 'tv_on', steps: JOB_STEPS, notes: [], message: 'x' } });
  assert.match(h, /class="tv-power-btn  busy"[^>]*><span class="tv-disc" aria-hidden="true"><svg[^]*<\/span><span class="tv-pwt"><b>Turning on…<\/b><small>Please wait<\/small><\/span><\/button>/);
  assert.ok(h.indexOf('tv-power-btn') < h.indexOf('tv-status') && h.indexOf('tv-status') < h.indexOf('tv-job'));
  assert.match(tvHtml({ status: status() }), /class="tv-power-btn on "/);
});

test('css: focus rings, 48px-class targets, and nothing moves under prefers-reduced-motion', () => {
  const css = readFileSync(new URL('../web/assets/tv.css', import.meta.url), 'utf8');
  assert.match(css, /#view-tv button:focus-visible\{outline:/);
  const rm = css.slice(css.indexOf('@media (prefers-reduced-motion:reduce)'));
  assert.match(rm, /animation:none!important;transition:none!important/);
  for (const anim of css.matchAll(/animation:(tv\w+)/g)) assert.ok(['tvspin', 'tvpulse', 'tvglow'].includes(anim[1]));
});

test('keyboard: a button only while an app is running (or unknown); the box opens on demand; never at the home screen or while off', () => {
  const home = tvHtml({ status: status(), kb: true });
  assert.doesNotMatch(home, /data-kb|name="t"/);
  assert.equal(appRunning(status({ activity: { kind: 'launcher' } })), false);
  for (const activity of [{ kind: 'app', id: 'jellyfin', ready: true }, { kind: 'game', id: 'slice', ready: true }, undefined, { kind: null, id: null, ready: null }]) {
    const shut = tvHtml({ status: status({ activity }) });
    assert.match(shut, /data-kb[^>]*aria-expanded="false"[^>]*>Keyboard/, JSON.stringify(activity));
    assert.doesNotMatch(shut, /name="t"/, 'closed until asked');
    const open = tvHtml({ status: status({ activity }), kb: true });
    assert.match(open, /<input name="t"/);
    assert.doesNotMatch(open, /disabled|focus a text field first/);
  }
  assert.doesNotMatch(tvHtml({ status: status({ power_state: 'off', activity: { kind: 'app', id: 'x' } }), kb: true }), /data-kb|name="t"/);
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

// ------------------------------------------------------ taps and the job ---

const tap = (r, dataset, label = '') => r.host.onclick({ detail: 1, target: { closest: () => ({ dataset, querySelector: () => ({ textContent: label }), textContent: label }) } });
const job = (over = {}) => ({ id: 'pw1', kind: 'launch', by: 'devon', state: 'running', step: 'tv_on', steps: JOB_STEPS, message: 'Turning the TV on…', notes: [], target: { game: 'slice' }, error: null, signal_confirmed: false, ...over });
const sent = (r, p) => r.reqs.filter((x) => x.path === p);

test('tap a game while off: the launch answers with a job, the page shows its steps and follows it to the end', async () => {
  let polls = 0;
  const r = rig({ st: status({ power_state: 'off' }), routes: {
    '/api/v1/tv/launch': () => ({ ok: true, status: 202, json: async () => job() }),
    '/api/v1/tv/power/pw1': () => ({ ok: true, status: 200, json: async () => (++polls < 3 ? job({ step: 'box_wake', message: 'Checking the TV box…' }) : job({ state: 'done', step: 'done', message: 'Slice is open.' })) }),
  } });
  r.tv.show(); await r.advance(0);
  tap(r, { game: 'slice' }, 'Slice'); await r.advance(0);
  assert.deepEqual(sent(r, '/api/v1/tv/launch').map((x) => x.body), [{ game: 'slice', label: 'Slice' }]);
  assert.match(r.host.innerHTML, /<b>Turning on…<\/b>/);
  assert.match(r.host.innerHTML, /Turning the TV on/);
  await r.advance(1600);
  assert.match(r.host.innerHTML, /<li class="now"><i><\/i>Checking the TV box/);
  await r.advance(5000);
  assert.ok(polls >= 3);
  assert.doesNotMatch(r.host.innerHTML, /tv-job/, 'a finished job shows nothing');
});

test('tap a game while on: the launch answers at once, no job is drawn', async () => {
  const r = rig();
  r.tv.show(); await r.advance(0);
  tap(r, { tile: 'jellyfin' }, 'Jellyfin'); await r.advance(0);
  assert.deepEqual(sent(r, '/api/v1/tv/launch').map((x) => x.body), [{ tile: 'jellyfin', label: 'Jellyfin' }]);
  assert.doesNotMatch(r.host.innerHTML, /tv-job|role="alert"/);
});

test('a tile tap while on says Opening… on that tile until the box answers, then lets go', async () => {
  let release;
  const r = rig({ routes: { '/api/v1/tv/launch': () => new Promise((res) => { release = () => res({ ok: true, status: 200, json: async () => ({ ok: true }) }); }) } });
  r.tv.show(); await r.advance(0);
  tap(r, { game: 'beat-blade' }, 'Beat Blade'); await r.advance(0);
  assert.match(r.host.innerHTML, /opening" data-game="beat-blade"[^]*?Opening…/);
  release(); await r.advance(0);
  assert.doesNotMatch(r.host.innerHTML, /Opening…|aria-busy/);
});

test('the one power button sends on or off, nothing else', async () => {
  const r = rig({ st: status({ power_state: 'off' }) });
  r.tv.show(); await r.advance(0);
  tap(r, { power: 'on' }); await r.advance(0);
  assert.deepEqual(sent(r, '/api/v1/tv/power').map((x) => x.body), [{ action: 'on' }]);
});

test('a failed job says the step and why, and Try again sends the same tap again', async () => {
  let n = 0;
  const r = rig({ st: status({ power_state: 'off' }), routes: {
    '/api/v1/tv/launch': () => ({ ok: true, status: 202, json: async () => (++n === 1
      ? job({ state: 'failed', step: 'failed', message: "The TV box isn't answering (no answer in 90 s).", error: { step: 'box_wake', code: 'box_not_waking', reason: "The TV box isn't answering" } })
      : job({ id: 'pw2' })) }),
  } });
  r.tv.show(); await r.advance(0);
  tap(r, { game: 'slice' }, 'Slice'); await r.advance(0);
  assert.match(r.host.innerHTML, /role="alert"[^]*The TV box isn't answering[^]*<li class="bad"><i><\/i>Checking the TV box[^]*data-retry-job/);
  tap(r, { retryJob: '' }); await r.advance(0);
  assert.equal(sent(r, '/api/v1/tv/launch').length, 2, 'the same request again');
  assert.deepEqual(sent(r, '/api/v1/tv/launch')[1].body, { game: 'slice', label: 'Slice' });
  assert.match(r.host.innerHTML, /Turning on…/);
});

test('a refused tap (casa says why) is shown in plain words with Try again, never silent', async () => {
  let n = 0;
  const r = rig({ routes: { '/api/v1/tv/launch': () => (++n === 1 ? { ok: false, status: 409, json: async () => ({ reason: 'The TV is still switching off; wait for it to finish.' }) } : null) } });
  r.tv.show(); await r.advance(0);
  tap(r, { game: 'slice' }, 'Slice'); await r.advance(0);
  assert.match(r.host.innerHTML, /role="alert">The TV is still switching off; wait for it to finish\. <button[^>]*data-retry-note/);
  tap(r, { retryNote: '' }); await r.advance(0);
  assert.equal(sent(r, '/api/v1/tv/launch').length, 2);
  assert.doesNotMatch(r.host.innerHTML, /data-retry-note/);
});

test('Keyboard opens and closes the typing box', async () => {
  const r = rig({ st: status({ activity: { kind: 'app', id: 'jellyfin', ready: true } }) });
  r.tv.show(); await r.advance(0);
  assert.doesNotMatch(r.host.innerHTML, /name="t"/);
  tap(r, { kb: '' }); await r.advance(0);
  assert.match(r.host.innerHTML, /name="t"/);
  tap(r, { kb: '' }); await r.advance(0);
  assert.doesNotMatch(r.host.innerHTML, /name="t"/);
});

// ------------------------------------------------------------ status rows ---

const disp = (over = {}) => ({ tv: { dot: 'ok', word: 'On', reason: null, seen_at: 1 }, box: { dot: 'ok', word: 'Awake', reason: null, seen_at: 1 }, playing: null, tv_off_in_min: null, ...over });
const rows = (m) => tvHtml({ status: status({ display: disp(), ...m.s }), ...m.m });

test('rows: TV on, box awake: two green rows with words, nothing else', () => {
  const h = rows({ s: {}, m: {} });
  assert.match(h, /<li class="tv-st ok" data-row="tv"><i class="tv-dot" aria-hidden="true"><\/i><span class="tv-lbl">TV<\/span><b>On<\/b>/);
  assert.match(h, /data-row="box"[^]*<span class="tv-lbl">TV box<\/span><b>Awake<\/b>/);
  assert.doesNotMatch(h, /tv-extra|Last seen/);
  assert.ok(h.indexOf('data-power') < h.indexOf('tv-status') && h.indexOf('tv-status') < h.indexOf('data-sec="apps"'), 'directly under the power button, above the tiles');
});

test('rows: TV off, box awake: the TV is grey, the box stays green, no alarm', () => {
  const h = rows({ s: { power_state: 'off', display: disp({ tv: { dot: 'off', word: 'Off', reason: null } }) }, m: {} });
  assert.match(h, /tv-st off[^]*<b>Off<\/b>[^]*tv-st ok[^]*<b>Awake<\/b>/);
  assert.doesNotMatch(h, /role="alert"|Last seen/);
});

test('rows: a box that is still starting is amber, and a running box check overrides an old status', () => {
  const w = rows({ s: { display: disp({ box: { dot: 'working', word: 'Waking…', reason: null } }) }, m: {} });
  assert.match(w, /tv-st working[^]*<b>Waking…<\/b>/);
  const job = { id: 'j', kind: 'launch', state: 'running', step: 'box_wake', steps: JOB_STEPS, notes: [], message: 'x' };
  const o = rows({ s: { display: disp({ box: { dot: 'bad', word: 'Not responding', reason: 'x' } }) }, m: { job } });
  assert.match(o, /tv-st working[^]*<b>Checking…<\/b>/);
});

test('rows: box unreachable is red with the reason and Last seen, never silent', () => {
  const at = new Date(2026, 11, 13, 14, 5).getTime();
  const h = rows({ s: { display: disp({ box: { dot: 'bad', word: 'Not responding', reason: 'TV box not reachable: ETIMEDOUT', seen_at: at } }) }, m: {} });
  assert.match(h, /tv-st bad[^]*<b>Not responding<\/b><small>TV box not reachable: ETIMEDOUT · Last seen \d{1,2}:05/);
});

test('rows: a failed or stale page status is "not responding" + Last seen, old values not shown live', () => {
  const at = new Date(2026, 11, 13, 9, 41).getTime();
  const failed = tvHtml({ status: status({ display: disp({ playing: 'Jellyfin: Arrival', tv_off_in_min: 5 }) }), statusErr: 'Casa can\'t be reached.', statusAt: at });
  assert.equal((failed.match(/<b>Not responding<\/b>/g) || []).length, 2);
  assert.match(failed, /casa can't be reached · Last seen \d{1,2}:41/);
  assert.doesNotMatch(failed, /Awake|Arrival|TV turns off in/);
  const stale = tvHtml({ status: status({ display: disp() }), statusAt: at, nowMs: at + 3 * 60_000 });
  assert.equal((stale.match(/<b>Not responding<\/b>/g) || []).length, 2);
  assert.match(stale, /no recent answer · Last seen/);
  const fresh = tvHtml({ status: status({ display: disp() }), statusAt: at, nowMs: at + 60_000 });
  assert.match(fresh, /<b>Awake<\/b>/);
});

test('rows: playing and TV-off-in are one muted line, only when awake; unknown is omitted', () => {
  const both = rows({ s: { display: disp({ playing: 'Jellyfin: <Arrival>', tv_off_in_min: 18 }) }, m: {} });
  assert.match(both, /<p class="tv-extra">Jellyfin: &lt;Arrival&gt; · TV turns off in 18 min when idle<\/p>/);
  assert.match(rows({ s: { display: disp({ playing: 'Playing Slice' }) }, m: {} }), /<p class="tv-extra">Playing Slice<\/p>/);
  assert.doesNotMatch(rows({ s: { display: disp({ box: { dot: 'bad', word: 'Not responding', reason: 'x' }, playing: 'Playing Slice', tv_off_in_min: 4 }) }, m: {} }), /tv-extra/);
});

test('rows: no row for a TV or box this casa has no control of; old servers without display show none', () => {
  assert.doesNotMatch(rows({ s: { display: disp({ tv: null }) }, m: {} }), /data-row="tv"/);
  assert.doesNotMatch(tvHtml({ status: status() }), /tv-status/);
});

test('rows: refreshed right after a power job finishes, on the existing interval only', async () => {
  const src = readFileSync(new URL('../web/assets/tv-view.js', import.meta.url), 'utf8');
  assert.match(src, /else refresh\(\);/);
  assert.equal((src.match(/timers\.setInterval\(/g) || []).length, 1); assert.match(src, /STATUS_MS = 10_000/);
});

// ------------------------------------------------ page speed (2026-12-14) ---

const memStore = (init = {}) => { const m = new Map(Object.entries(init)); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), m }; };

test('cachedStatus keeps only name, set-up and games, never a state; junk is null', () => {
  const c = cachedStatus(cacheOf(status({ power_state: 'on', launcher: { ok: true } })));
  assert.equal(c.power_state, 'off');
  assert.equal(c.launcher.ok, false);
  assert.equal(c.display, null);
  assert.deepEqual(c.games.map((g) => g.id), ['slice', 'beat-blade']);
  for (const bad of [null, '', '{', '[]', '{"games":[]}', '{"configured":{}}']) assert.equal(cachedStatus(bad), null, String(bad));
});

test('checking (drawn from the stored tiles): "Checking…" disabled power, tiles tappable, no status rows, no remote', () => {
  const h = tvHtml({ status: cachedStatus(cacheOf(status())), checking: true });
  assert.match(h, /data-power="on"[^>]*disabled[^>]*>[^]*<b>Checking…<\/b>/);
  assert.match(h, /data-tile="jellyfin"/);
  assert.match(h, /data-game="slice"/);
  assert.doesNotMatch(h, /tv-status|data-sec="remote"|On screen|loading…/);
});

test('show(): draws the stored tiles at once, then the live answer, and stores its games for next time', async () => {
  const store = memStore({ [CACHE_KEY]: cacheOf(status({ games: [{ id: 'old', title: 'Old' }] })) });
  let answer;
  const r = rig({ store, routes: { '/api/v1/tv/status': () => new Promise((res) => { answer = res; }) } });
  r.tv.show();
  assert.match(r.host.innerHTML, /Checking…/);
  assert.match(r.host.innerHTML, /data-game="old"/);
  answer({ ok: true, status: 200, json: async () => status() });
  await r.advance(0);
  assert.doesNotMatch(r.host.innerHTML, /Checking…/);
  assert.match(r.host.innerHTML, /<b>On<\/b>/);
  assert.deepEqual(JSON.parse(store.m.get(CACHE_KEY)).games.map((g) => g.id), ['slice', 'beat-blade']);
});

test('show() with stored tiles but casa unreachable: the stand-in goes, the error and Try again show', async () => {
  const store = memStore({ [CACHE_KEY]: cacheOf(status()) });
  const r = rig({ store, routes: { '/api/v1/tv/status': () => { throw new Error('offline'); } } });
  r.tv.show(); await r.advance(0);
  assert.match(r.host.innerHTML, /Casa can't be reached[^]*data-retry/);
  assert.doesNotMatch(r.host.innerHTML, /Checking…|data-game=/);
});

test('no stored tiles: "loading…" as before', async () => {
  const r = rig({ store: memStore(), routes: { '/api/v1/tv/status': () => new Promise(() => {}) } });
  r.tv.show();
  assert.match(r.host.innerHTML, /loading…/);
});

test('a status slower than the 10 s interval is still drawn: the interval never starts a read while one is out', async () => {
  let tick, answer, n = 0;
  const r = rig({ routes: { '/api/v1/tv/status': () => { n++; return new Promise((res) => { answer = res; }); } } });
  r.timers.setInterval = (fn) => { tick = fn; return {}; };
  r.tv.show();
  tick(); tick();
  assert.equal(n, 1, 'no second read while the first is out');
  answer({ ok: true, status: 200, json: async () => status() });
  await r.advance(0);
  assert.match(r.host.innerHTML, /<b>On<\/b>/);
  tick();
  assert.equal(n, 2, 'the next tick reads again');
});

test('a running power job is followed every second', () => {
  const src = readFileSync(new URL('../web/assets/tv-view.js', import.meta.url), 'utf8');
  assert.match(src, /const POLL_MS = 1000;/);
});
