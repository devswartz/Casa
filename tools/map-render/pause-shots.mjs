// Renders PAUSE SHARING on the Map tab against a mocked API, at phone and desktop widths:
// the household's view of a paused person (row, pin, card), your own card with the
// duration menu open, and the resume button.
//   node tools/map-render/pause-shots.mjs [outdir]   needs `playwright` resolvable (or PLAYWRIGHT=/path/to/playwright/index.mjs)
const { chromium, devices } = await import(process.env.PLAYWRIGHT || 'playwright');
const { startMock } = await import('../movies-render/mock.mjs');

const out = process.argv[2] || '/tmp/map-pause-shots';
const NOW = Date.now();
const LAT = 41.5, LON = -90.5, MLAT = 111_194.9;
const home = { id: 'home', name: 'Home', lat: LAT, lon: LON, radius_m: 100, icon: 'home', ha_zone: 'zone.home' };
const work = { id: 'work', name: 'Work', lat: LAT + 0.02, lon: LON - 0.03, radius_m: 150, icon: 'work', ha_zone: null };
const person = (key, name, o = {}) => ({ key, name, kind: 'person', locate: true, state: 'away', place_id: null, place_name: null,
  since_ms: NOW - 3_600_000, lat: LAT, lon: LON, accuracy: 6, distance_m: 0, bearing: 'N', battery: 76, battery_state: 'not_charging',
  geocode: null, last_ms: NOW - 40_000, speed_mps: null, speed_src: null, stale: false, gap: false, source: 'casa:ios', is_me: false,
  icon: null, ring: null, can_icon: true, can_pause: false, paused: null, ...o });
// "Paused until 3:40 PM" style: an hour and a bit from now, on the minute.
const UNTIL = Math.ceil((NOW + 75 * 60_000) / 60_000) * 60_000;
const scenario = { who: 'me', pause: { devon: null, vida: null } };
const peopleNow = () => {
  const me = scenario.who;
  const devon = person('devon', 'Devon Swartz', { is_me: me === 'devon', can_pause: me === 'devon', lat: LAT + 0.012, lon: LON + 0.02, distance_m: 2100,
    last_ms: NOW - 50 * 60_000, paused: scenario.pause.devon, icon: { id: 'fox', emoji: '🦊', label: 'Fox' }, ring: { key: 'coral', hue: '8 82%' } });
  const vida = person('vida', 'Vida Swartz', { is_me: me === 'vida', can_pause: me === 'vida', place_id: 'home', place_name: 'Home', state: 'home',
    lat: LAT, lon: LON, last_ms: NOW - 3 * 60_000, paused: scenario.pause.vida, icon: { id: 'unicorn', emoji: '🦄', label: 'Unicorn' }, ring: { key: 'violet', hue: '268 70%' } });
  return [devon, vida];
};
const writes = [];
const T = await startMock('web', { surfaces: ['people'], extra: async ({ req, res, p, B, json }) => {
  if (p === '/api/v1/people') { json(res, 200, { people: peopleNow(), asof_ms: NOW, stale_sec: 2700, refused: null, presence_fault: null }); return true; }
  const m = /^\/api\/v1\/people\/([^/]+)\/pause$/.exec(p);
  if (m) {
    writes.push({ key: m[1], method: req.method, ...(B || {}) });
    if (req.method === 'POST') {
      const until = B.for === '1h' ? NOW + 3_600_000 : B.for === 'morning' ? UNTIL : null;
      scenario.pause[m[1]] = { since_ms: Date.now(), until_ms: until, by: m[1] };
      json(res, 200, { key: m[1], paused: scenario.pause[m[1]] });
    } else { scenario.pause[m[1]] = null; json(res, 200, { key: m[1], paused: null, was_paused: true }); }
    return true;
  }
  if (p === '/api/v1/places') { json(res, 200, { places: [home, work] }); return true; }
  if (/\/api\/v1\/people\/[^/]+\/timeline/.test(p)) { json(res, 200, { visits: [], track: [], truncated: false }); return true; }
  if (p.startsWith('/api/v1/tiles')) { res.writeHead(404); res.end(); return true; }
  return false;
} });

const browser = await chromium.launch();
let fails = 0;
const check = (n, ok, d = '') => { if (!ok) fails++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  — ' + d : ''}`); };
const shots = [];

for (const [label, ctxOpts] of [
  ['phone', { ...devices['iPhone 14'], browserName: undefined, defaultBrowserType: undefined }],
  ['desktop', { viewport: { width: 1440, height: 900 } }],
]) {
  const ctx = await browser.newContext(ctxOpts);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  const shot = async (n) => { const f = `${out}/map-pause-${label}-${n}.png`; await page.screenshot({ path: f }); shots.push(f); };
  const open = async () => { await page.goto(T.url + '/#map'); await page.waitForSelector('.map-rows', { timeout: 8000 }); await page.waitForTimeout(800); };
  const dock = () => page.locator('#map-scroll').innerText();
  const handle = () => page.locator('#map-handle').innerText();

  // 1. Vida's view: Devon has paused until UNTIL.
  scenario.who = 'vida'; scenario.pause = { devon: { since_ms: NOW - 50 * 60_000, until_ms: UNTIL, by: 'devon' }, vida: null };
  await open();
  check(`${label}: list says Devon is paused until a time`, /Paused until \d/.test(await dock()), (await dock()).replace(/\n/g, ' | '));
  check(`${label}: no Ask and no fault bar for a pause`, !/\bAsk\b/.test(await dock()) && !/hasn’t reported/.test(await page.locator('body').innerText()));
  check(`${label}: Devon's pin says Paused`, /Paused/.test(await page.locator('.map-cuff.paused').first().innerText().catch(() => '')));
  await shot('01-household-list');
  await page.click('[data-map-person="devon"]'); await page.waitForSelector('.map-head'); await page.waitForTimeout(600);
  check(`${label}: Devon's card (seen by Vida) says paused, no Resume`, /Devon paused sharing/.test(await dock()) && (await page.locator('[data-map-resume]').count()) === 0);
  check(`${label}: card head says Paused until`, /Paused until/.test(await handle()));
  await shot('02-household-card');

  // 2. Devon's own card, not paused: Pause sharing → menu.
  scenario.who = 'devon'; scenario.pause = { devon: null, vida: null };
  await open();
  await page.click('[data-map-person="devon"]'); await page.waitForSelector('.map-head'); await page.waitForTimeout(500);
  check(`${label}: own card offers Pause sharing`, (await page.locator('[data-map-pause="devon"]').count()) === 1);
  await page.click('[data-map-pause="devon"]'); await page.waitForTimeout(200);
  check(`${label}: three durations`, (await page.locator('[data-map-pausefor="devon"]').count()) === 3);
  await shot('03-own-card-menu');
  await page.click('[data-map-pausefor="devon"][data-for="morning"]'); await page.waitForTimeout(900);
  check(`${label}: POSTed until tomorrow morning`, writes.some((w) => w.key === 'devon' && w.method === 'POST' && w.for === 'morning'));
  check(`${label}: own card now shows Resume`, (await page.locator('[data-map-resume="devon"]').count()) === 1);
  await shot('04-own-card-paused');
  await page.click('[data-map-resume="devon"]'); await page.waitForTimeout(900);
  check(`${label}: DELETE resumed`, writes.some((w) => w.key === 'devon' && w.method === 'DELETE'));
  check(`${label}: back to Pause sharing`, (await page.locator('[data-map-pause="devon"]').count()) === 1);
  await shot('05-own-card-resumed');

  check(`${label}: no page errors`, errors.length === 0, errors.join('; '));
  await ctx.close();
}
await browser.close(); T.close?.();
console.log(shots.join('\n'));
process.exit(fails ? 1 : 0);
