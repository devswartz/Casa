/*
 * The Home tab's level slider: its rules (web/assets/slider.js) with a fake
 * clock, and the markup/CSS/wiring that make it usable by a thumb. The
 * in-browser half, with real touch, is tools/slider-render/run.mjs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { THUMB, clampLevel, createLevelControl, intent, levelFromX, levelOfState, thumbX } from '../web/assets/slider.js';

const read = (f) => readFileSync(new URL('../web/' + f, import.meta.url), 'utf8');

/** A clock and a send() the test settles by hand. */
function rig({ interval = 120, settle = 5000 } = {}) {
  let t = 0; let timers = []; const sent = []; const shown = []; const fails = []; let pending = [];
  const c = createLevelControl({
    send: (v) => { sent.push(v); return new Promise((res) => pending.push(res)); },
    now: () => t,
    setTimer: (fn, ms) => { const h = { fn, at: t + ms }; timers.push(h); return h; },
    clearTimer: (h) => { timers = timers.filter((x) => x !== h); },
    interval, settle, onValue: (v) => shown.push(v), onFail: (v) => fails.push(v),
  });
  const flush = () => new Promise((r) => setImmediate(r));
  return {
    c, sent, shown, fails,
    async advance(ms) { const to = t + ms; for (;;) { const nx = timers.filter((x) => x.at <= to).sort((a, b) => a.at - b.at)[0]; if (!nx) break; t = nx.at; timers = timers.filter((x) => x !== nx); nx.fn(); await flush(); } t = to; await flush(); },
    async answer(ok = true) { const r = pending.shift(); r(ok); await flush(); },
    get inflight() { return pending.length; }, get timers() { return timers.length; },
  };
}

test('geometry: the thumb sits where levelFromX puts the finger, ends included', () => {
  const rect = { left: 100, width: 104 };
  assert.equal(levelFromX(100, rect), 1, 'finger at the very left clamps to 1');
  assert.equal(levelFromX(204, rect), 100);
  assert.equal(levelFromX(500, rect), 100);
  for (const lvl of [1, 17, 50, 83, 100]) {
    const x = rect.left + thumbX(lvl, rect.width);
    assert.equal(levelFromX(x, rect), lvl, `round trip at ${lvl}`);
  }
  assert.equal(thumbX(1, 104), THUMB / 2);
  assert.equal(thumbX(100, 104), 104 - THUMB / 2);
  // grabbing the thumb off-centre keeps the offset instead of jumping to the finger
  const x = rect.left + thumbX(40, rect.width);
  assert.equal(levelFromX(x + 7, rect, { grab: 7 }), 40);
  assert.equal(clampLevel(0), 1); assert.equal(clampLevel(101.4), 100); assert.equal(clampLevel(49.6), 50);
});

test('a drag is sent at most once per interval, one in flight, latest value wins', async () => {
  const r = rig();
  r.c.begin(50);
  r.c.move(51);                                   // first move: sent at once (leading edge)
  assert.deepEqual(r.sent, [51]);
  for (let v = 52; v <= 70; v++) { r.c.move(v); await r.advance(10); }
  assert.deepEqual(r.sent, [51], 'the first is still in flight: nothing else goes out');
  await r.answer(); await r.advance(0);           // answered at t=190: 120ms have passed since the send
  assert.deepEqual(r.sent, [51, 70], 'the newest value, not every value');
  assert.equal(r.inflight, 1);
});

test('the throttle waits out the interval after a quick answer', async () => {
  const r = rig();
  r.c.begin(10); r.c.move(20);
  await r.answer();                               // answered at t=0
  r.c.move(30); r.c.move(40);
  assert.deepEqual(r.sent, [20], 'inside the 120ms window nothing is sent');
  await r.advance(119); assert.deepEqual(r.sent, [20]);
  await r.advance(1);   assert.deepEqual(r.sent, [20, 40]);
});

test('a one-second drag stays bounded', async () => {
  const r = rig();
  r.c.begin(1);
  for (let i = 1; i <= 60; i++) { r.c.move(1 + i); await r.advance(16); if (r.inflight) await r.answer(); }
  assert.ok(r.sent.length <= 9, `${r.sent.length} sends in ~960ms`);
  assert.ok(r.sent.length >= 5);
});

test('release always sends the final value, once, even while a send is in flight', async () => {
  const r = rig();
  r.c.begin(50); r.c.move(60); r.c.move(80);
  const done = r.c.end();
  assert.deepEqual(r.sent, [60], 'end waits for the one in flight');
  await r.answer();
  assert.deepEqual(r.sent, [60, 80]);
  await r.answer();
  assert.deepEqual(await done, { ok: true, value: 80 });
  assert.equal(r.sent.filter((v) => v === 80).length, 1);
});

test('release with nothing new sends nothing more', async () => {
  const r = rig();
  r.c.begin(50); r.c.move(60); await r.answer();
  const done = r.c.end();
  assert.deepEqual(await done, { ok: true, value: 60 });
  assert.deepEqual(r.sent, [60]);
});

test('a tap (begin, move, end) is exactly one send', async () => {
  const r = rig();
  r.c.begin(30); r.c.move(75);
  const done = r.c.end();
  await r.answer();
  assert.deepEqual(await done, { ok: true, value: 75 });
  assert.deepEqual(r.sent, [75]);
});

test('active: the control owns the tile while dragging, in flight, and until the light reports the value', async () => {
  const r = rig({ settle: 5000 });
  assert.equal(r.c.active, false);
  r.c.begin(50); assert.ok(r.c.active && r.c.dragging);
  r.c.move(60);
  r.c.echo(55);                                                  // an echo mid-drag changes nothing
  const done = r.c.end(); await r.answer(); await done;
  assert.equal(r.c.dragging, false);
  assert.ok(r.c.active, 'just after release the control still owns the tile');
  r.c.echo(50); await r.advance(2000);                          // the OLD level, echoed late (HA does this)
  assert.ok(r.c.active, 'a stale echo of the old value never takes the tile back');
  r.c.echo(null);   assert.ok(r.c.active, 'nor does an echo with no level');
  r.c.echo(60);     assert.equal(r.c.active, false, 'the echo of what was sent hands the tile back at once');
  assert.equal(r.c.shown, 60);
});

test('the hold is bounded: no confirming echo, and the server value rules after `settle`', async () => {
  const r = rig({ settle: 5000 });
  r.c.begin(50); r.c.move(60); const done = r.c.end(); await r.answer(); await done;
  await r.advance(4999); assert.ok(r.c.active);
  await r.advance(2);    assert.equal(r.c.active, false, 'a light that rounds 60 to 58 is not held forever');
});

test('the hold counts from the LAST answer, and an echo matching an earlier value does not end it', async () => {
  const r = rig({ settle: 5000 });
  r.c.begin(10); r.c.move(30); r.c.move(80);
  const done = r.c.end();
  await r.advance(3000); await r.answer();                      // 30 answered late; 80 goes out now
  r.c.echo(30); assert.ok(r.c.active, 'in flight: still ours');
  await r.answer(); await done;
  r.c.echo(30); await r.advance(4000); assert.ok(r.c.active, 'the intermediate 30 is not a confirmation of 80');
  r.c.echo(79); assert.equal(r.c.active, false, 'within one level (brightness is 0..255 underneath)');
});

test('a gesture that sent nothing holds nothing', async () => {
  const r = rig();
  r.c.begin(50); const done = r.c.end();
  assert.deepEqual(await done, { ok: true, value: 50 });
  assert.deepEqual(r.sent, []);
  assert.equal(r.c.active, false);
});

test('a failed send snaps back to the last accepted value and says so once', async () => {
  const r = rig();
  r.c.begin(50); r.c.move(60); await r.answer(true);          // 60 accepted
  await r.advance(120); r.c.move(90);
  await r.answer(false);                                        // 90 refused
  assert.deepEqual(r.fails, [60]);
  assert.equal(r.c.shown, 60);
  r.c.move(95); await r.advance(500);                           // finger still down: ignored
  assert.deepEqual(r.sent, [60, 90], 'no more sends after a failure');
  assert.deepEqual(await r.c.end(), { ok: false, value: 60 });
  assert.equal(r.fails.length, 1);
});

test('a failure of the very first send returns to where the drag began', async () => {
  const r = rig();
  r.c.begin(42); r.c.move(80);
  const done = r.c.end();
  await r.answer(false);
  assert.deepEqual(await done, { ok: false, value: 42 });
  assert.deepEqual(r.fails, [42]);
});

test('send() throwing (network down) is a failure, not an unhandled rejection', async () => {
  let t = 0;
  const fails = [];
  const c = createLevelControl({ send: () => Promise.reject(new Error('offline')), now: () => t, setTimer: () => 0, clearTimer: () => {}, onFail: (v) => fails.push(v) });
  c.begin(20); c.move(70);
  assert.deepEqual(await c.end(), { ok: false, value: 20 });
  assert.deepEqual(fails, [20]);
});

test('cancel (the browser took the touch) sends nothing more and shows what was sent', async () => {
  const r = rig();
  r.c.begin(50); r.c.move(55); await r.answer();
  r.c.move(70);                                                 // queued, not yet sent
  const done = r.c.cancel();
  await r.advance(500);
  assert.deepEqual(r.sent, [55], 'the queued 70 is dropped');
  assert.equal(r.c.shown, 55);
  assert.equal(r.c.dragging, false);
  assert.deepEqual(await done, { ok: true, value: 55 });
});

test('cancel with the FIRST send still in flight shows that value, not the start (the "first try jumps back" bug)', async () => {
  // casa-api, 2026-12-03 20:53: the first attempt after each load was exactly one
  // /api/v1/action (200). The light moved to it; the old cancel() showed the start.
  const r = rig();
  r.c.begin(39); r.c.move(45);                                  // live after 4px: 45 goes out
  r.c.move(52);                                                 // the next one waits on the throttle
  const done = r.c.cancel();
  assert.equal(r.c.shown, 45, 'where the light is going');
  assert.ok(r.c.active, 'and held while it is in flight');
  await r.answer(true);
  assert.deepEqual(await done, { ok: true, value: 45 });
  assert.deepEqual(r.sent, [45]);
  r.c.echo(39); assert.ok(r.c.active, 'the old level echoed afterwards does not move it back');
  r.c.echo(45); assert.equal(r.c.active, false);
});

test('cancel whose in-flight send then fails snaps back to the start, visibly', async () => {
  const r = rig();
  r.c.begin(39); r.c.move(45);
  const done = r.c.cancel();
  await r.answer(false);
  assert.deepEqual(await done, { ok: false, value: 39 });
  assert.deepEqual(r.fails, [39]);
});

test('cancel before anything was sent changes nothing', async () => {
  const r = rig();
  r.c.begin(39);
  assert.deepEqual(await r.c.cancel(), { ok: true, value: 39 });
  assert.deepEqual(r.sent, []);
  assert.equal(r.c.active, false);
});

test('intent: a touch is a slide only when it goes sideways more than up or down', () => {
  assert.equal(intent(2, 1), null, 'under 4px: still maybe a tap');
  assert.equal(intent(4, 0), 'slide');
  assert.equal(intent(-6, 3), 'slide');
  assert.equal(intent(4, 4), 'scroll', 'a 45-degree start is the page\'s: pan-y lets the browser scroll it');
  assert.equal(intent(4, 8), 'scroll', 'the first version went live here, sent once, then lost the touch');
  assert.equal(intent(1, -5), 'scroll');
});

test('levelOfState: on with a brightness is a level, anything else is null', () => {
  assert.equal(levelOfState({ state: 'on', attributes: { brightness: 255 } }), 100);
  assert.equal(levelOfState({ state: 'on', attributes: { brightness: 1 } }), 1);
  assert.equal(levelOfState({ state: 'on', attributes: { brightness: Math.round(57 * 255 / 100) } }), 57);
  assert.equal(levelOfState({ state: 'off', attributes: {} }), null);
  assert.equal(levelOfState({ state: 'on', attributes: {} }), null);
  assert.equal(levelOfState(undefined), null);
  for (let p = 1; p <= 100; p++) assert.equal(levelOfState({ state: 'on', attributes: { brightness: Math.round(p * 255 / 100) } }), p, `round trip ${p}%`);
});

test('a new drag after a failure starts clean', async () => {
  const r = rig();
  r.c.begin(50); r.c.move(60); const d = r.c.end(); await r.answer(false); await d;
  r.c.begin(50); r.c.move(70); const d2 = r.c.end(); await r.answer(true);
  assert.deepEqual(await d2, { ok: true, value: 70 });
});

test('markup: the slider is a real slider, 44px to hit, pan-y, never transitioned', () => {
  const css = read('assets/styles.css');
  const rule = css.match(/^\.lvl\{position[^}]*\}/m)[0];
  assert.match(rule, /height:44px/);
  assert.match(rule, /touch-action:pan-y/);
  assert.match(rule, /user-select:none/);
  const block = css.slice(css.indexOf('.lvl{position'), css.indexOf('.lvl:focus-visible')).replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(block, /transition/, 'a transition on the fill or knob makes the thumb lag the finger');
  assert.match(css, /\.tile\[data-pct\]::after\{content:attr\(data-pct\)/, 'the live readout');
  const app = read('assets/app.js');
  assert.match(app, /role="slider" aria-label="Brightness" aria-valuemin="1" aria-valuemax="100"\s+aria-valuenow="\$\{lvl\}" aria-valuetext/);
  assert.match(app, /from '\.\/slider\.js\?v=110'/);
});

test('wiring: capture, no Home rebuild mid-drag, intent, the touch held, echoes, keys', () => {
  const app = read('assets/app.js');
  assert.match(app, /setPointerCapture/);
  assert.match(app, /some\(\(c\) => c\.dragging\)\) return;/, 'renderHome holds off while a slider is held');
  assert.match(app, /\.cancel\(\)/, 'pointercancel cancels instead of sending');
  assert.match(app, /intent\(ev\.clientX - slide\.x0, ev\.clientY - slide\.y0\)/, 'a slide must be mostly sideways');
  assert.match(app, /addEventListener\('touchmove', \(ev\) => \{ if \(slide\?\.live && ev\.cancelable\) ev\.preventDefault\(\); \}, \{ passive: false \}\)/,
    'a live drag keeps its touch: the browser cannot turn it into a scroll halfway');
  assert.match(app, /SLIDERS\.get\(s\.entity_id\)\?\.echo\(levelOfState\(s\)\)/, 'state pushes confirm a released slider');
  assert.match(app, /c\?\.active && c\.shown != null\) return c\.shown/, 'tiles painted during the settle window keep the optimistic level');
  for (const k of ['ArrowRight', 'ArrowLeft', 'PageUp', 'PageDown', 'Home', 'End']) assert.match(app, new RegExp(k));
  assert.doesNotMatch(app, /await act\(id, 'turn_on', \{ brightness_pct: lvl \}\);\n\s+setTimeout/, 'the old send-on-release-only path is gone');
});
