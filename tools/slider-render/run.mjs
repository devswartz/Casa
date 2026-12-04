// Drives the Home tab's brightness slider against mock.mjs and checks what a finger would feel.
//   node tools/slider-render/run.mjs [--web web] [--browser chromium|webkit] [--out dir] [--latency ms] [--baseline]
// Chromium gets REAL touch (CDP Input.dispatchTouchEvent: touch-action, scroll-vs-drag and
// pointercancel are the browser's own). WebKit has no touch injection in Playwright, so it is
// driven with the mouse (same pointer events, pointerType "mouse") and for layout screenshots.
// --baseline just measures and prints (the old slider is expected to fail checks).
import { chromium, webkit, devices } from 'playwright';
import { startMock } from './mock.mjs';

const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i < 0 ? d : (process.argv[i + 1] ?? true); };
const webroot = arg('web', 'web'), kind = arg('browser', 'chromium'), out = arg('out', '/tmp/slider-shots'), latency = Number(arg('latency', 60));
const baseline = process.argv.includes('--baseline');
const desktop = process.argv.includes('--desktop');
const M = await startMock(webroot, { latency });
const br = await (kind === 'webkit' ? webkit : chromium).launch();
const dev = devices[kind === 'webkit' ? 'iPhone 14' : 'iPhone 14'];
const ctx = await br.newContext(desktop ? { viewport: { width: 1280, height: 860 } } : { ...dev, defaultBrowserType: undefined });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
let fails = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const check = (n, ok, d = '') => { if (!ok && !baseline) fails++; console.log(`${ok ? 'PASS' : baseline && !ok ? 'MISS' : 'FAIL'}  ${n}${d ? '  — ' + d : ''}`); };
import { mkdirSync } from 'node:fs'; mkdirSync(out, { recursive: true });

await page.goto(M.url + '/'); await page.waitForSelector('#app:not([hidden]) .tile .lvl', { timeout: 8000 }); await sleep(300);
const sel = (id) => `.tile[data-entity="${id}"] .lvl`;
// scrolled into the middle of the viewport first: a touch outside it goes nowhere
const box = async (id) => { await page.evaluate((s) => { const r = document.querySelector(s).getBoundingClientRect(); scrollBy(0, r.top - innerHeight / 2); }, sel(id)); await sleep(60); return page.locator(sel(id)).boundingBox(); };
const val = (id) => page.locator(sel(id)).getAttribute('aria-valuenow').then(Number);
// the thumb's centre, read the way a user sees it
const thumb = (id) => page.evaluate((s) => { const r = document.querySelector(s + ' u').getBoundingClientRect(); return r.left + r.width / 2; }, sel(id));
const frame = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

// ---- input drivers
let cdp = null;
if (kind === 'chromium' && !desktop) cdp = await ctx.newCDPSession(page);
const touch = (type, x, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y, id: 1 }] });
const down = (x, y) => (cdp ? touch('touchStart', x, y) : page.mouse.move(x, y).then(() => page.mouse.down()));
const move = (x, y) => (cdp ? touch('touchMove', x, y) : page.mouse.move(x, y));
const up = (x, y) => (cdp ? touch('touchEnd', x, y) : page.mouse.up());
// a drag from xs[0] to the last x in steps of ~16ms, like a finger
const drag = async (id, from, to, { steps = 40, hold = false, dy = 0 } = {}) => {
  const b = await box(id); const y = b.y + b.height / 2;
  const x = (f) => b.x + b.width * f;
  await down(x(from), y); const t0 = Date.now();
  for (let i = 1; i <= steps; i++) { await move(x(from + (to - from) * i / steps), y + dy * i / steps); await sleep(16); }
  const dur = Date.now() - t0;
  if (!hold) await up(x(to), y + dy);
  return { b, y, x, dur };
};
const acts = () => M.actions.filter((a) => a.data?.brightness_pct != null);
const reset = async () => { M.actions.length = 0; M.fail = false; M.maxInflight = 0; await sleep(50); };

console.log(`# ${kind}${desktop ? ' desktop' : ' phone'}${cdp ? ' (real touch via CDP)' : ' (mouse)'}  web=${webroot}  latency=${latency}ms`);
await page.screenshot({ path: `${out}/${kind}-${desktop ? 'desktop' : 'phone'}-home.png` });

// 0. geometry
{ const b = await box('light.k_island'); const h = b.height; check('hit area is at least 44px tall', h >= 44, `${h}px tall, ${Math.round(b.width)}px wide`);
  const tile = await page.locator('.tile[data-entity="light.k_island"]').boundingBox(); console.log(`      tile ${Math.round(tile.width)}x${Math.round(tile.height)}`); }

// 1. drag across the track: bounded requests, one in flight, final value exact
await reset();
let r = await drag('light.k_island', 0.1, 0.9);
await sleep(latency * 2 + 300);
{ const n = acts().length; const lastv = acts().at(-1)?.data.brightness_pct;
  console.log(`      drag took ${r.dur}ms, requests=${n}, maxInflight=${M.maxInflight}, values=${acts().map((a) => a.data.brightness_pct).join(',')}`);
  check('a full-width drag sends a bounded number of requests (<= duration/100ms + 2)', n >= 1 && n <= Math.ceil(r.dur / 100) + 2, `${n} requests in ${r.dur}ms`);
  check('never more than one request in flight', M.maxInflight <= 1, `max ${M.maxInflight}`);
  const want = await page.evaluate(() => Number(document.querySelector('.tile[data-entity="light.k_island"] .lvl').getAttribute('aria-valuenow')));
  check('the last value sent is the final value shown', lastv === want, `sent ${lastv}, shown ${want}`);
  check('the final value is sent exactly once (no duplicate of the last)', acts().filter((a) => a.data.brightness_pct === lastv).length === 1); }

// 2. the thumb tracks the finger within a frame
await reset();
{ const b = await box('light.k_sink'); const y = b.y + b.height / 2; let worst = 0;
  await down(b.x + b.width * 0.3, y);
  for (let i = 1; i <= 20; i++) { const fx = b.x + b.width * (0.3 + 0.4 * i / 20); await move(fx, y); await frame(); const t = await thumb('light.k_sink'); if (i > 2) worst = Math.max(worst, Math.abs(t - fx)); await sleep(8); }
  await up(b.x + b.width * 0.7, y); await sleep(latency * 2 + 200);
  check('the thumb is under the finger within 3px one frame after each move', worst <= 3, `worst offset ${worst.toFixed(1)}px (1 level = ${(b.width / 100).toFixed(2)}px)`); }

// 3. a state push (from anywhere in the house) mid-drag must not move the thumb or replace the control
await reset();
{ const b = await box('light.l_lamp'); const y = b.y + b.height / 2;
  await page.evaluate(() => { const el = document.querySelector('.tile[data-entity="light.l_lamp"] .lvl'); el.dataset.probe = 'same'; });
  await down(b.x + b.width * 0.2, y);
  for (let i = 1; i <= 10; i++) { await move(b.x + b.width * (0.2 + 0.4 * i / 10), y); await sleep(16); }
  const before = await val('light.l_lamp'); const tb = await thumb('light.l_lamp');
  M.push('light.l_lamp', { brightness: 255 });            // the echo of something else changing it
  M.push('light.k_pend', { brightness: 30 });             // an unrelated light changing -> whole-Home re-render in the old code
  await sleep(400);
  const same = await page.evaluate(() => document.querySelector('.tile[data-entity="light.l_lamp"] .lvl')?.dataset.probe === 'same');
  check('mid-drag state push does not replace the slider element', same);
  check('mid-drag state push does not move the thumb', await val('light.l_lamp') === before && Math.abs(await thumb('light.l_lamp') - tb) < 1, `value ${before} -> ${await val('light.l_lamp')}`);
  for (let i = 1; i <= 5; i++) { await move(b.x + b.width * (0.6 + 0.1 * i / 5), y); await sleep(16); }
  await up(b.x + b.width * 0.7, y); await sleep(latency * 2 + 300);
  const fin = acts().at(-1)?.data.brightness_pct;
  check('release sends exactly the final value after a push', fin === await val('light.l_lamp'), `sent ${fin}, shown ${await val('light.l_lamp')}`); }
await sleep(1800);   // settle window ends; the server's value is shown
{ const b = await val('light.l_lamp'); const want = Math.round(M.states.get('light.l_lamp').attributes.brightness * 100 / 255);
  check('after the settle window the tile shows the server value', Math.abs(b - want) <= 1, `shown ${b}, server ${want}`); }

// 4. tap on the track sets that level
await reset();
{ const b = await box('light.b_a'); await down(b.x + b.width * 0.75, b.y + b.height / 2); await up(b.x + b.width * 0.75, b.y + b.height / 2); await sleep(latency + 250);
  check('tap on the track sets that level with one request', acts().length === 1 && Math.abs(acts()[0].data.brightness_pct - 75) <= 8, `${acts().map((a) => a.data.brightness_pct)}`); }
await sleep(1800);

// 5. failure snaps back, visibly
await reset();
{ await sleep(1700); const before = await val('light.b_b'); M.fail = true;
  await drag('light.b_b', 0.1, 0.8, { steps: 10 }); await sleep(latency * 3 + 300);
  const banner = await page.locator('.banner').first().innerText().catch(() => '');
  check('a failed send shows a message', /did not work|unchanged/i.test(banner), JSON.stringify(banner));
  check('the thumb snaps back to the last value the server accepted', await val('light.b_b') === before, `before ${before}, now ${await val('light.b_b')}`);
  check('failure stops the flood (<= 1 request after failing)', acts().length <= 2, `${acts().length} requests`);
  M.fail = false; }

// 6. vertical scroll still works from the slider
await reset();
await sleep(1700);
if (cdp) {
  const b = await box('light.o_a'); const y0 = await page.evaluate(() => scrollY); const x = b.x + b.width / 2; const y = b.y + b.height / 2;
  const sendN = M.actions.length; const v0 = await val('light.o_a');
  await down(x, y); for (let i = 1; i <= 12; i++) { await move(x + (i % 2), y - i * 14); await sleep(16); } await up(x, y - 170); await sleep(500);
  const y1 = await page.evaluate(() => scrollY);
  check('a vertical drag starting on the slider scrolls the page', y1 - y0 > 60, `scrollY ${y0} -> ${y1}`);
  check('...and changes no light', M.actions.length === sendN && await val('light.o_a') === v0, `${M.actions.length - sendN} requests, value ${v0} -> ${await val('light.o_a')}`);
  // a vertical swipe from the card, off the slider
  await page.evaluate(() => scrollTo(0, 0)); const y2 = await page.evaluate(() => scrollY);
  const tb = await page.locator('.tile[data-entity="light.o_b"] .nm').boundingBox();
  await down(tb.x + 10, tb.y + 5); for (let i = 1; i <= 12; i++) { await move(tb.x + 10, tb.y + 5 - i * 14); await sleep(16); } await up(tb.x + 10, tb.y - 160); await sleep(400);
  check('a vertical drag from elsewhere on the tile scrolls the page', (await page.evaluate(() => scrollY)) - y2 > 60);
}

// 7. keyboard
await reset();
{ await page.focus(sel('light.s_a')); const v = await val('light.s_a'); await page.keyboard.press('ArrowRight'); await page.keyboard.press('ArrowRight'); await page.keyboard.press('ArrowRight'); await sleep(latency + 700);
  check('three ArrowRight presses move +15 and send once or twice', await val('light.s_a') === v + 15 && acts().length <= 2 && acts().at(-1)?.data.brightness_pct === v + 15, `${v} -> ${await val('light.s_a')}, sent ${acts().map((a) => a.data.brightness_pct)}`);
  const attrs = await page.locator(sel('light.s_a')).evaluate((e) => [e.getAttribute('role'), e.getAttribute('aria-valuemin'), e.getAttribute('aria-valuemax'), e.getAttribute('aria-valuenow'), e.getAttribute('aria-valuetext')]);
  check('role=slider with aria-valuenow/min/max/valuetext', attrs[0] === 'slider' && attrs[1] === '1' && attrs[2] === '100' && attrs[3] != null && /%$/.test(attrs[4] ?? ''), attrs.join('|')); }

// 8. screenshot mid-drag with the readout
await reset(); await sleep(1700);
{ const r2 = await drag('light.k_island', 0.1, 0.6, { steps: 12, hold: true }); await sleep(80);
  await page.screenshot({ path: `${out}/${kind}-${desktop ? 'desktop' : 'phone'}-dragging.png` });
  check('a readout shows the percentage while dragging', await page.locator('.tile[data-entity="light.k_island"]').evaluate((t) => t.dataset.pct) != null || baseline, '');
  await up(r2.x(0.6), r2.y); await sleep(latency + 300); }

console.log(errors.length ? errors.join('\n') : 'no page errors');
if (errors.length) fails++;
await br.close(); M.close();
console.log(baseline ? '(baseline: misses are the bugs)' : fails ? `${fails} FAILED` : 'ALL PASSED');
process.exit(fails ? 1 : 0);
