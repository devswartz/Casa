/*
 * Music volume sliders in a real browser (headless Chromium), against a fake
 * casa whose speakers lag the way an Echo does: a volume set is answered and
 * polled with the OLD level for a while, then the new one, rounded to the
 * Echo's 10 % steps. Devon's report (2026-12-20): the slider jumped back to the
 * old level, then the speaker changed, then the slider jumped again. Here the
 * slider must follow the finger, never be re-rendered under it, send the level
 * throttled (newest answer wins) and always the final one, keep the let-go
 * value until the speaker agrees, and on a failure say why and go back.
 * Skipped, visibly, when playwright or a browser is not on this machine.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { extname, join } from 'node:path';

let pw = null;
try { pw = createRequire('/home/agent/x32-simulator/package.json')('playwright'); } catch { /* none */ }
// The browser playwright expects, else any Chromium playwright has installed on this machine.
const CHROME = (() => {
  if (!pw) return null;
  if (existsSync(pw.chromium.executablePath())) return pw.chromium.executablePath();
  const root = join(homedir(), '.cache/ms-playwright');
  const dirs = existsSync(root) ? readdirSync(root).filter((d) => /^chromium-\d+$/.test(d)).sort().reverse() : [];
  return dirs.map((d) => join(root, d, 'chrome-linux64/chrome')).find((f) => existsSync(f)) ?? null;
})();
const HAVE = Boolean(CHROME);
const launch = () => pw.chromium.launch({ executablePath: CHROME });
const WEB = new URL('../web/', import.meta.url).pathname;
const mime = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html' };

// The page: the real music-view.js with a fake casa in the page (fetch-like api).
// /phone.html: the same with the app's own styles, inside the real #view-music section, at phone width.
const PAGE = `<!doctype html><html><head><meta name="viewport" content="width=device-width">
<link rel="stylesheet" href="/assets/music.css"><style>input[type=range]{width:300px}</style></head><body><div id="host"></div>
<script type="module">
import { createMusic } from '/assets/music-view.js';
const room = (id, name, volume, on) => ({ id, name, floor: 'up', status: on ? 'playing' : 'off', on, other: null, volume, can_play: true, note: null, hidden: false });
const F = window.F = {
  // What the speakers really are, and what HA reports (lagging behind).
  real: { office: 20, kitchen: 60, bedroom: 30 }, seen: { office: 20, kitchen: 60, bedroom: 30 },
  // The All rooms mix, as casa keeps it: a base per room and a gain (src/music-rooms.ts masterScale).
  base: { office: 20, kitchen: 60, bedroom: 30 }, gain: 1,
  lagMs: 1200, delays: [], fail: null, calls: [], gets: 0, vnote: {},
  state() {
    const rooms = [room('office', 'Office', F.seen.office, true), room('kitchen', 'Kitchen', F.seen.kitchen, true), room('bedroom', 'Master Bedroom', F.seen.bedroom, false)];
    const top = Math.max(F.base.office, F.base.kitchen);
    for (const r of rooms) if (r.on) r.balance = top > 0 ? F.base[r.id] / top : 1;
    return { spotify: { configured: true, linked: true, reason: null, account: { display_name: 'Devon', premium: true }, missing_scopes: [] },
      now: { playing: true, title: 'Song', artist: 'A', album: 'B', art: null, uri: 'spotify:track:1', duration_ms: 200000, progress_ms: 1000, shuffle: false, repeat: 'off', disallows: [], rooms: ['office', 'kitchen'], label: 'Office and Kitchen', elsewhere: null },
      idle_reason: null, rooms: rooms.map((r) => ({ ...r, volume_note: F.vnote[r.id] ?? null })), floors: [{ id: 'up', name: 'Upstairs', rooms: ['office', 'kitchen', 'bedroom'] }], chips: [], rooms_reason: null, via: null, updated_at: new Date().toISOString() };
  },
  // The Echo takes the level a while later, in its own 10 % steps.
  setLater(id, v) { F.real[id] = v; setTimeout(() => { if (F.real[id] === v) F.seen[id] = Math.round(v / 10) * 10; }, F.lagMs); },
};
const reply = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
async function api(path, opts = {}) {
  const method = opts.method || 'GET';
  if (method === 'GET') { F.gets++; return reply(F.state()); }
  const body = JSON.parse(opts.body || '{}');
  const call = { path, percent: body.percent, at: performance.now() };
  F.calls.push(call);
  await new Promise((r) => setTimeout(r, F.delays.length ? F.delays.shift() : 60));
  if (F.fail) return reply({ error: 'ha_refused', reason: F.fail }, 502);
  const m = path.match(/rooms\\/([^/]+)\\/volume$/);
  if (m) { F.base[m[1]] = body.percent / (F.gain || 1); F.setLater(m[1], body.percent); }
  else if (path.endsWith('/volume')) {
    const top = Math.max(F.base.office, F.base.kitchen);
    F.gain = body.percent / top;
    for (const id of ['office', 'kitchen']) F.setLater(id, Math.round(F.base[id] * F.gain));
  }
  call.answered = performance.now();
  return reply(F.state()); // stale: HA has not caught up yet
}
const host = document.getElementById('host');
window.M = createMusic({ host: () => host, api, timing: { throttle: 150, pending: 2500, poll: 250, again: 300 } });
window.M.show();
// Every frame: what each slider shows, and whether it is still the same element.
window.trace = [];
requestAnimationFrame(function rec() {
  const o = host.querySelector('[data-rvol="office"]'), k = host.querySelector('[data-rvol="kitchen"]'), m = host.querySelector('[data-master]');
  window.trace.push({ t: performance.now(), office: o && Number(o.value), kitchen: k && Number(k.value), master: m && Number(m.value), oMark: o?.__mark, mMark: m?.__mark, note: host.querySelector('.mu-note')?.textContent || '' });
  requestAnimationFrame(rec);
});
</script></body></html>`;

const PHONE = PAGE
  .replace('<link rel="stylesheet" href="/assets/music.css"><style>input[type=range]{width:300px}</style>', '<link rel="stylesheet" href="/assets/styles.css"><link rel="stylesheet" href="/assets/music.css">')
  .replace('<body><div id="host"></div>', '<body><main><section id="view-music" class="view panelui on"><div id="host"></div></section></main>');

async function boot() {
  const srv = createServer((q, s) => {
    const u = q.url.split('?')[0];
    if (u === '/t.html') { s.writeHead(200, { 'content-type': 'text/html' }); return s.end(PAGE); }
    if (u === '/phone.html') { s.writeHead(200, { 'content-type': 'text/html' }); return s.end(PHONE); }
    const f = join(WEB, u);
    if (u.includes('..') || !existsSync(f)) { s.writeHead(404); return s.end(); }
    s.writeHead(200, { 'content-type': mime[extname(f)] || 'text/plain' }); s.end(readFileSync(f));
  });
  await new Promise((r) => srv.listen(0, r));
  return { srv, url: `http://localhost:${srv.address().port}/t.html` };
}

/** Drag a range input from its value to `to`, in `steps` moves `ms` apart; release unless told not to. */
async function drag(page, sel, from, to, { steps = 20, ms = 40, up = true } = {}) {
  let r = null; // a poll may repaint the page between finding the slider and measuring it: look again
  for (let i = 0; i < 20 && !r; i++) r = await page.locator(sel).boundingBox().catch(() => null);
  // The thumb travels the width less the thumb (music.css: 30 px, 34 px on a phone).
  const th = await page.evaluate((s) => (matchMedia('(max-width:559px)').matches ? 34 : 30), sel);
  const x = (v) => r.x + th / 2 + (r.width - th) * (v / 100);
  const y = r.y + r.height / 2;
  await page.mouse.move(x(from), y);
  await page.mouse.down();
  // From here on the finger is down: this element must survive until it is lifted.
  const t0 = await page.evaluate((s) => { document.querySelector(s).__mark = 'drag'; return performance.now(); }, sel);
  for (let i = 1; i <= steps; i++) { await page.mouse.move(x(from + ((to - from) * i) / steps), y); await page.waitForTimeout(ms); }
  const tUp = await page.evaluate(() => performance.now()); // the last moment the finger is surely down
  if (up) await page.mouse.up();
  return { t0, tUp };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('room slider: follows the finger, never re-rendered while held, throttled sends, newest answer wins, keeps the let-go value through stale reads', { skip: !HAVE && 'playwright/chromium not available', timeout: 60000 }, async () => {
  const browser = await launch();
  const t = await boot();
  try {
    const page = await browser.newPage({ viewport: { width: 600, height: 900 } });
    await page.goto(t.url);
    await page.waitForSelector('[data-rvol="office"]');
    // The first request is slow: its (older) answer arrives after newer ones and must not count.
    await page.evaluate(() => { F.delays = [900, 50, 50, 50, 50, 50, 50, 50, 50, 50, 50, 50, 50, 50]; window.trace.length = 0; });
    const { t0, tUp } = await drag(page, '[data-rvol="office"]', 20, 73, { steps: 24, ms: 45 });
    await sleep(4500); // past the Echo's lag and the pending window, polls running all along
    const { trace, calls, seen } = await page.evaluate(() => ({ trace: window.trace, calls: F.calls, seen: F.seen }));
    const during = trace.filter((f) => f.t >= t0 && f.t <= tUp);
    const after = trace.filter((f) => f.t > tUp + 50);
    // While held: the same element the whole time, and the value only ever goes up with the finger.
    assert.ok(during.length > 10, 'frames were recorded');
    assert.ok(during.every((f) => f.oMark === "drag"), `the slider under the finger was never re-rendered: ${JSON.stringify(during.filter((f) => f.oMark !== "drag").slice(0, 3))} of ${during.length}`);
    for (let i = 1; i < during.length; i++) assert.ok(during[i].office >= during[i - 1].office, `jumped back while dragging: ${during[i - 1].office} → ${during[i].office}`);
    // Throttled: fewer sends than moves, but more than one; the last one is the final value.
    const offs = calls.filter((c) => /rooms\/office\/volume$/.test(c.path));
    assert.ok(offs.length >= 3 && offs.length < 24, `throttled sends (${offs.length})`);
    // While sliding, ~150 ms apart (the release sends the final level at once, so it is not counted).
    for (let i = 1; i < offs.length - 1; i++) assert.ok(offs[i].at - offs[i - 1].at >= 120, `sends are ~150 ms apart: ${offs.map((c) => Math.round(c.at))}`);
    const final = offs.at(-1).percent;
    assert.ok(Math.abs(final - 73) <= 2, `final level sent on release (${final})`);
    // After release: stays at the let-go value through stale answers and polls, until the speaker agrees.
    const back = after.find((f) => f.office !== final && f.office !== seen.office);
    assert.equal(back, undefined, `slider moved off the let-go value: ${JSON.stringify(back)}`);
    assert.ok(after.slice(0, 20).every((f) => f.office === final), 'kept at the let-go value right after release');
    assert.ok(after.every((f) => !f.note), 'no error shown');
    // In the end the page shows what the speaker says (the Echo rounded it to its step).
    assert.equal(after.at(-1).office, seen.office);
    assert.ok(Math.abs(seen.office - final) < 10);
    assert.ok((await page.evaluate(() => F.gets)) > 5, 'the page kept polling');
  } finally { await browser.close(); t.srv.close(); }
});

test('All rooms slider: the rooms move with it, the master stays where it was let go; a refused change says why and goes back', { skip: !HAVE && 'playwright/chromium not available', timeout: 60000 }, async () => {
  const browser = await launch();
  const t = await boot();
  try {
    const page = await browser.newPage({ viewport: { width: 600, height: 900 } });
    await page.goto(t.url);
    await page.waitForSelector('[data-master]');
    assert.equal(await page.locator('[data-master]').inputValue(), '60', 'All rooms shows the loudest room');
    await page.evaluate(() => { window.trace.length = 0; });
    const { t0 } = await drag(page, '[data-master]', 60, 30, { steps: 10, ms: 50, up: false });
    // Mid-drag: both room sliders follow by the same FACTOR (20 : 60 stays 1 : 3), before any repaint.
    const mid = await page.evaluate(() => ({ m: Number(document.querySelector('[data-master]').value), o: Number(document.querySelector('[data-rvol="office"]').value), k: Number(document.querySelector('[data-rvol="kitchen"]').value) }));
    assert.equal(mid.k, mid.m, 'the loudest room is the master');
    assert.ok(Math.abs(mid.o - mid.m / 3) <= 0.5, `the balance is kept (${JSON.stringify(mid)})`);
    await page.mouse.up();
    const tUp = await page.evaluate(() => performance.now());
    await sleep(4000);
    const { trace, calls } = await page.evaluate(() => ({ trace: window.trace, calls: F.calls }));
    const during = trace.filter((f) => f.t >= t0 && f.t <= tUp - 30);
    assert.ok(during.every((f) => f.mMark === 'drag'), 'the master was never re-rendered under the finger');
    for (let i = 1; i < during.length; i++) assert.ok(during[i].master <= during[i - 1].master, 'master never jumped back');
    const ms = calls.filter((c) => /\/music\/volume$/.test(c.path));
    const final = ms.at(-1).percent;
    assert.ok(Math.abs(final - 30) <= 2, `final master level sent (${final})`);
    const after = trace.filter((f) => f.t > tUp + 50);
    assert.ok(after.every((f) => f.master === final), `master stayed at ${final}: ${[...new Set(after.map((f) => f.master))]}`);
    assert.equal(after.at(-1).kitchen, final);
    assert.equal(after.at(-1).office, Math.round(final / 3), 'the balance is kept after the speakers report');

    // A refusal: the reason shows, and the slider goes back to what the speaker says.
    const before = await page.evaluate(() => Number(document.querySelector('[data-rvol="office"]').value));
    await page.evaluate(() => { F.fail = 'Home Assistant did not change the volume in Office.'; });
    await drag(page, '[data-rvol="office"]', before, 90, { steps: 8, ms: 40 });
    await page.waitForFunction(() => /did not change the volume in Office/.test(document.querySelector('.mu-note.bad')?.textContent || ''), null, { timeout: 3000 });
    await page.waitForFunction((b) => Number(document.querySelector('[data-rvol="office"]').value) === b, before, { timeout: 3000 });
  } finally { await browser.close(); t.srv.close(); }
});

/** Drag with a finger (CDP touch events), the way a phone does. */
async function touchDrag(page, sel, from, to, steps = 12) {
  await page.evaluate((s) => document.querySelector(s).scrollIntoView({ block: 'center' }), sel);
  await page.waitForTimeout(100);
  const r = await page.locator(sel).boundingBox();
  const x = (v) => r.x + 17 + (r.width - 34) * (v / 100);
  const y = r.y + r.height / 2;
  const cdp = await page.context().newCDPSession(page);
  const at = (type, v) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x: x(v), y }] });
  await at('touchStart', from);
  for (let i = 1; i <= steps; i++) { await at('touchMove', from + ((to - from) * i) / steps); await page.waitForTimeout(30); }
  await at('touchEnd');
}

test('phone (390 px): every room a full-width card, a tall full-width slider of its own, separate big buttons, a finger drag moves it', { skip: !HAVE && 'playwright/chromium not available', timeout: 60000 }, async () => {
  const browser = await launch();
  const t = await boot();
  const shots = process.env.MU_SHOTS; // a path prefix: screenshots for the report
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    await page.goto(t.url.replace('/t.html', '/phone.html'));
    await page.waitForSelector('[data-rvol="office"]');
    const box = (el) => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, b: r.bottom, r: r.right }; };
    const m = await page.evaluate((src) => {
      const box = eval(src);
      const rooms = [...document.querySelectorAll('.mu-room')].map((c) => ({
        card: box(c), top: box(c.querySelector('.mu-rtop')), range: c.querySelector('input[type=range]') && box(c.querySelector('input[type=range]')),
        only: c.querySelector('.mu-only') && box(c.querySelector('.mu-only')), touch: getComputedStyle(c.querySelector('input[type=range]')).touchAction,
      }));
      const mi = document.querySelector('[data-master]');
      return { rooms, master: box(mi.closest('.mu-master')), mrange: box(mi), mtouch: getComputedStyle(mi).touchAction, text: document.body.innerText };
    }, `(${box})`);
    assert.equal(m.rooms.length, 3);
    for (const r of m.rooms) {
      assert.ok(r.card.w > 340, `a full-width card (${r.card.w} px)`);
      assert.equal(Math.round(r.card.x), Math.round(m.rooms[0].card.x), 'one column');
      assert.ok(r.range.h >= 44, `slider touch height ${r.range.h} px`);
      assert.ok(r.range.w >= 0.75 * r.card.w, `slider spans the card (${r.range.w} of ${r.card.w})`);
      assert.ok(r.range.y >= r.top.b - 1, 'the slider has its own row, under the name');
      assert.ok(r.top.h >= 44, 'room on/off is a big target');
      assert.match(r.touch, /pan-y/, 'a vertical swipe still scrolls the page');
      if (r.only) {
        assert.ok(r.only.h >= 44 && r.only.w >= 44, `Only/Move is a big target (${r.only.w}x${r.only.h})`);
        assert.ok(r.only.x >= r.top.r - 1 && r.only.b <= r.range.y + 1, 'Only/Move is its own target, not on the slider or the name');
      }
    }
    assert.ok(m.mrange.h >= 44 && m.mrange.w >= 0.75 * m.master.w, `All rooms slider is tall and wide (${m.mrange.w}x${m.mrange.h} of ${m.master.w})`);
    assert.match(m.mtouch, /pan-y/);
    assert.doesNotMatch(m.text, /echo|\bdot\b|alexa|spotify connect|speaker group/i, 'no device names');
    if (shots) await page.screenshot({ path: `${shots}rooms.png`, fullPage: true });

    // A finger drag moves the slider and sends the level.
    await touchDrag(page, '[data-rvol="bedroom"]', 30, 70);
    await page.waitForFunction(() => F.calls.some((c) => /bedroom\/volume$/.test(c.path)), null, { timeout: 3000 });
    const v = await page.evaluate(() => Number(document.querySelector('[data-rvol="bedroom"]').value));
    assert.ok(Math.abs(v - 70) <= 3, `the finger moved it to ${v}`);
    if (shots) await page.screenshot({ path: `${shots}after-drag.png`, fullPage: true });

    // casa gave up on a change: the room says so, under its slider.
    await page.evaluate(() => { F.vnote.kitchen = "The volume didn't change here: too many changes too quickly. Try again in a moment."; });
    await page.waitForSelector('.mu-vnote', { timeout: 3000 });
    assert.match(await page.locator('.mu-vnote').innerText(), /didn't change/);
    if (shots) await page.screenshot({ path: `${shots}note.png`, fullPage: true });
    // A wider screen (iPad, desktop): two cards a row, the name not squeezed by Only here.
    await page.setViewportSize({ width: 820, height: 1000 });
    const wide = await page.evaluate(() => [...document.querySelectorAll('.mu-room')].map((c) => [c.getBoundingClientRect().width, c.querySelector('.mu-rtop').getBoundingClientRect().width]));
    assert.ok(wide.every(([w, n]) => w > 250 && n > 150), `wide cards ${JSON.stringify(wide)}`);
    if (shots) await page.screenshot({ path: `${shots}wide.png`, fullPage: true });
  } finally { await browser.close(); t.srv.close(); }
});
