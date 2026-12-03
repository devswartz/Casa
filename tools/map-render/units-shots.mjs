// Screenshots the Map fault bar (home drift, in feet) and the place sheet/editor. Based on run.mjs.
// Was: Renders the Map tab (household distance, live speed, trip speeds) against a mocked API
// on an iPhone viewport.   node tools/map-render/run.mjs [outdir]    needs `playwright` resolvable.
import { chromium, devices } from 'playwright';
import { homeDriftReason } from '../../dist/people.js';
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
  if (p === '/api/v1/people') { json(res, 200, { people: peopleNow(), asof_ms: NOW, stale_sec: 2700, refused: null, presence_fault: homeDriftReason(100, 100, 16) }); return true; }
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
await page.goto(T.url + '/#map'); await page.waitForSelector('.map-rows', { timeout: 8000 }); await page.waitForTimeout(900);
await page.screenshot({ path: `${out}/units-01-fault-bar.png` });
const txt = await page.locator('body').innerText();
console.log(/Home differs from zone\.home: centres 52 ft apart/.test(txt) ? 'PASS fault bar in feet' : 'FAIL fault bar: ' + txt.slice(0, 300));
const btn = page.locator('[data-map-places]').first();
if (await btn.count()) { await btn.click(); await page.waitForTimeout(500); await page.screenshot({ path: `${out}/units-02-places-sheet.png` }); const row = page.locator('[data-map-place]').first(); if (await row.count()) { await row.click(); await page.waitForTimeout(500); await page.screenshot({ path: `${out}/units-03-place-editor.png` }); } }
console.log('errors:', errors.join('; ') || 'none');
await browser.close(); T.close?.();
