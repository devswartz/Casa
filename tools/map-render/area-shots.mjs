// Renders area names for unsaved spots (docs/area-names.md) against a mocked
// API on a 390 px phone: History with unsaved stops named by area ("Work ->
// Near Milan, IL"), and the Map hero for a partner resting at an unsaved stop
// ("Here since 2:06 PM" / "Near Milan, IL"). The day is the made-up fixture
// from test/fixtures/trips.mjs, segmented by the real dist/trips.js, and the
// areas come from the real dist/area-names.js, so what is drawn is what the
// server would send. Nobody's real coordinates.
//   npm run build && node tools/map-render/area-shots.mjs [outdir]   needs `playwright` resolvable.
import { chromium } from 'playwright';
import { startMock } from '../movies-render/mock.mjs';
import { segmentTrips } from '../../dist/trips.js';
import { areaOf } from '../../dist/area-names.js';
import { at, parked, drive, home, work, LAT, LON } from '../../test/fixtures/trips.mjs';

const out = process.argv[2] || '/tmp/area-shots';
const NOW = Date.now();
const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const DAY = ymd(new Date(dayStart.getTime() - 43_200_000));
const places = [home, work];
const H = 3600;
// 7:00 home -> work (20 km east) -> 16:50 drive north-east to an UNSAVED stop -> 18:00 another unsaved stop -> home.
const pts = [
  ...parked(7 * H, 40, 0, 0),
  ...drive(7 * H + 40 * 60, 0, 20_000, 24, 10).map((p) => ({ ...p, speed: 24 })),
  ...parked(7 * H + 55 * 60, 535, 20_000, 0).filter((_, i) => i % 10 === 0),
  ...drive(16 * H + 50 * 60, 20_000, 32_000, 20, 15, 9_000),
  ...parked(17 * H + 1 * 60, 50, 32_000, 9_000),
  ...drive(17 * H + 51 * 60, 32_000, -6_000, 25, 15, 4_000),
  ...parked(18 * H + 17 * 60, 40, -6_000, 4_000),
  ...drive(18 * H + 57 * 60, -6_000, 0, 15, 15, 500),
  ...parked(19 * H + 4 * 60, 120, 0, 0).filter((_, i) => i % 5 === 0),
].map((p) => ({ ...p, ts: dayStart.getTime() - 86_400_000 + (p.ts - at(0, 0, 0).ts) }));
pts.sort((a, b) => a.ts - b.ts);
const segments = segmentTrips(pts, places, dayStart.getTime()).map(({ path, ...s }) => (s.kind === 'stop' ? { ...s, open: false } : s));
const totals = segments.filter((s) => s.kind === 'drive').reduce((t, s) => ({ drives: t.drives + 1, distance_m: t.distance_m + s.distance_m, drive_ms: t.drive_ms + s.duration_ms,
  top_mps: Math.max(t.top_mps ?? 0, s.top_mps ?? 0) }), { drives: 0, distance_m: 0, drive_ms: 0, top_mps: null });

const spot = { lat: LAT + 0.08, lon: LON + 0.38 };
const area = areaOf(spot.lat, spot.lon);
const person = (key, name, o = {}) => ({ key, name, kind: 'person', locate: true, state: 'home', place_id: 'home', place_name: 'Home', since_ms: NOW - 3_600_000,
  lat: LAT, lon: LON, accuracy: 6, distance_m: 0, bearing: 'N', battery: 76, battery_state: 'not_charging', geocode: null, area: null, last_ms: NOW - 40_000,
  speed_mps: null, speed_src: null, stale: false, held: false, held_by: null, rest_since_ms: null, gap: false, source: 'casa:ios', is_me: false, paused: null, ...o });
const vida = person('vida', 'Vida Swartz', { state: 'away', place_id: null, place_name: null, ...spot, area, distance_m: 33_000, held: true, held_by: 'departure',
  rest_since_ms: NOW - 41 * 60_000, since_ms: NOW - 80 * 60_000, last_ms: NOW - 3 * 60_000 });

const T = await startMock('web', { surfaces: ['people'], extra: async ({ res, u, p, json }) => {
  if (p === '/api/v1/people') { json(res, 200, { people: [person('devon', 'Devon Swartz', { is_me: true }), vida], asof_ms: NOW, stale_sec: 2700, refused: null }); return true; }
  if (p === '/api/v1/places') { json(res, 200, { places }); return true; }
  if (p === '/api/v1/drive-summaries') { json(res, 200, { mode: 'live', quiet: null, people: [] }); return true; }
  const m = /^\/api\/v1\/people\/(\w+)\/history$/.exec(p);
  if (m) {
    const day = u.searchParams.get('day');
    const empty = { person: m[1], day, tz: 'America/Chicago', today: ymd(new Date()), keep_days: 0, track: [], segments: [], truncated: false, totals: { drives: 0, distance_m: 0, drive_ms: 0, top_mps: null } };
    if (day !== DAY) { json(res, 200, empty); return true; }
    json(res, 200, { ...empty, track: pts.map(({ ts, lat, lon, accuracy, speed }) => ({ ts, lat, lon, accuracy, speed })), segments, totals });
    return true;
  }
  if (/^\/api\/v1\/people\/\w+\/timeline/.test(p)) { json(res, 200, { visits: [], track: [], truncated: false }); return true; }
  if (p.startsWith('/api/v1/tiles')) { res.writeHead(404); res.end(); return true; }
  return false;
} });

const browser = await chromium.launch();
let fails = 0;
const check = (n, ok, d = '') => { if (!ok) fails++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  — ' + d : ''}`); };
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));

await page.goto(T.url + `/#map/history/vida/${DAY}`);
await page.waitForSelector('.hseg', { timeout: 8000 }); await page.waitForTimeout(800);
const list = await page.locator('.hist-segs').innerText();
check('History names unsaved stops by area', !/Somewhere/.test(list) && /, IL/.test(list), list.replace(/\n/g, ' | ').slice(0, 300));
check('History: a drive from Work to an area', /Work → (Near )?[A-Z][\w .'-]+, IL/.test(list));
await page.screenshot({ path: `${out}/history-areas-390.png` });
await page.locator('.hist-segs').scrollIntoViewIfNeeded();
await page.screenshot({ path: `${out}/history-areas-390-list.png`, fullPage: true });

await page.goto(T.url + '/#map'); await page.waitForSelector('[data-map-more]', { timeout: 8000 }); await page.waitForTimeout(900);
const body = await page.locator('body').innerText();
check('Map hero: Here since … and the area', /Here since/.test(body) && body.includes(area.label), area.label);
await page.screenshot({ path: `${out}/map-hero-area-390.png` });
check('no page errors', errors.length === 0, errors.join('; '));
await browser.close(); T.close?.();
console.log(`area: ${area.label}; shots in ${out}`);
process.exit(fails ? 1 : 0);
