// Renders the Map tab (household distance, live speed, trip speeds) against a mocked API
// on an iPhone viewport.   node tools/map-render/run.mjs [outdir]    needs `playwright` resolvable.
import { chromium, devices } from 'playwright';
import { startMock } from '../movies-render/mock.mjs';

const out = process.argv[2] || '/home/agent/movies-tv/survey/screens';
const NOW = Date.now();
const LAT = 41.5, LON = -90.5, MLAT = 111_194.9;
const home = { id: 'home', name: 'Home', lat: LAT, lon: LON, radius_m: 150, icon: 'home', ha_zone: 'zone.home' };
const person = (key, name, o = {}) => ({ key, name, kind: 'person', locate: true, state: 'away', place_id: null, place_name: null,
  since_ms: NOW - 3_600_000, lat: LAT, lon: LON, accuracy: 6, distance_m: 0, bearing: 'N', battery: 76, battery_state: 'not_charging',
  geocode: null, last_ms: NOW - 40_000, speed_mps: null, speed_src: null, stale: false, gap: false, source: 'casa:ios', is_me: false, ...o });
const scenario = { mode: 'both' };
const peopleNow = () => {
  const devon = person('devon', 'Devon Swartz', { is_me: true, lat: LAT + 6800 / MLAT, lon: LON, distance_m: 6800, speed_mps: 24.6, speed_src: 'reported', last_ms: NOW - 20_000 });
  const vida = person('vida', 'Vida Swartz', { place_id: 'work', place_name: "Vida's Work", lat: LAT + 2500 / MLAT, lon: LON - 0.03, distance_m: 4100, last_ms: NOW - 4 * 60_000 });
  if (scenario.mode === 'stale') { Object.assign(vida, { stale: true, last_ms: NOW - 5 * 3_600_000 }); Object.assign(devon, { speed_mps: null }); }
  if (scenario.mode === 'parked') Object.assign(devon, { speed_mps: 0.3, place_id: 'home', place_name: 'Home', lat: LAT, lon: LON, distance_m: 0 });
  return [devon, vida];
};
// today's drive: 40 fixes, 15 s apart, ~22 m/s with a slow start
const track = Array.from({ length: 40 }, (_, i) => ({ ts: NOW - (40 - i) * 15_000, lat: LAT + (i * i * 4.2 + i * 150) / MLAT, lon: LON, accuracy: 6, speed: i < 3 ? 4 : 10 + Math.min(i, 24) }));
const t0 = track[0].ts;
const timeline = { visits: [
  { id: 1, person: 'devon', place_id: 'home', place_name: 'Home', arrived_ms: NOW - 9 * 3_600_000, left_ms: t0 - 1000, minutes: 480, lat: LAT, lon: LON, gap: false, kind: 'stay' },
  { id: 2, person: 'devon', place_id: null, place_name: null, arrived_ms: t0 - 1000, left_ms: null, minutes: 10, lat: LAT, lon: LON, gap: false, kind: 'journey' },
], track, truncated: false };

const T = await startMock('web', { surfaces: ['people'], extra: async ({ res, p, json }) => {
  if (p === '/api/v1/people') { json(res, 200, { people: peopleNow(), asof_ms: NOW, stale_sec: 2700, refused: null }); return true; }
  if (p === '/api/v1/places') { json(res, 200, { places: [home] }); return true; }
  if (/\/api\/v1\/people\/devon\/timeline/.test(p)) { json(res, 200, timeline); return true; }
  if (p.startsWith('/api/v1/tiles')) { res.writeHead(404); res.end(); return true; }
  return false;
} });

const browser = await chromium.launch();
const ctx = await browser.newContext({ ...devices['iPhone 14'], browserName: undefined, defaultBrowserType: undefined });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
let fails = 0;
const check = (n, ok, d = '') => { if (!ok) fails++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  — ' + d : ''}`); };
const shot = (n) => page.screenshot({ path: `${out}/map-speed-${n}.png` });
const open = async (mode) => { scenario.mode = mode; await page.goto(T.url + '/?m=' + mode + '#map'); await page.waitForSelector('.map-rows', { timeout: 8000 }); await page.waitForTimeout(700); };
const dock = () => page.locator('#map-scroll').innerText();

await open('both');
check('list: partner hero leads with Vida at her place', /^V\s*\nVida\s*\nAt Vida's Work since/.test(await dock()), (await dock()).replace(/\n/g, ' | '));
check('list: Devon driving shows mph', /\d+ mph/.test(await dock()));
await shot('01-list-both');

await open('stale');
check('list: stale Vida says Last seen, no distance', /Last seen/.test(await dock()) && !/ away| from you/.test(await dock()), (await dock()).replace(/\n/g, ' | '));
await shot('02-list-stale');

await open('parked');
check('list: parked shows no mph', !/mph/.test(await dock()));
await shot('03-list-parked');

await open('both');
await page.click('[data-map-person="devon"]'); await page.waitForSelector('.map-head'); await page.waitForTimeout(600);
check('card: head shows mph and distance to Vida', /mph/.test(await page.locator('#map-handle').innerText()) && /Vida is/.test(await page.locator('#map-handle').innerText()));
await shot('04-card-devon-driving');
const trip = page.locator('[data-map-trip]').first();
if (await trip.count()) { await trip.click(); await page.waitForTimeout(600); }
const card = await page.locator('#map-scroll').innerText();
check('trip card: avg and top beside distance', /avg \d+ mph · top \d+ mph/.test(card), card.replace(/\n/g, ' | '));
await shot('05-trip-card');

check('no page errors', errors.length === 0, errors.join('; '));
await browser.close(); T.close?.();
process.exit(fails ? 1 : 0);
