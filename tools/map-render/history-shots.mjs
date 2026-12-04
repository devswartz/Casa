// Renders Map → History against a mocked API, on an iPhone and a desktop window:
// a full day (trail, arrows, start/end pins, stops, list, stats), a trip tapped,
// the replay scrubbed, an empty day and a failed load (which must draw NO trail).
// The day is built from test/fixtures/trips.mjs and segmented by the real
// dist/trips.js, so what is drawn is what the server would send.
//   npm run build && node tools/map-render/history-shots.mjs [outdir]   needs `playwright` resolvable.
import { chromium, devices } from 'playwright';
import { startMock } from '../movies-render/mock.mjs';
import { segmentTrips } from '../../dist/trips.js';
import { at, parked, drive, PLACES, home, work, LAT, LON } from '../../test/fixtures/trips.mjs';

const out = process.argv[2] || '/tmp/history-shots';
const NOW = Date.now();
const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const yest = new Date(dayStart.getTime() - 43_200_000); const DAY = ymd(yest);   // yesterday: a whole day
const store = { id: 'store', name: 'Hy-Vee', lat: LAT + 0.03, lon: LON + 0.12, radius_m: 120, icon: 'shopping_cart', ha_zone: null };
const places = [...PLACES, store];
// 7:00 home → 7:40 drive to work (20 km east) → work till 16:50 → curvy drive north-east to the store → 17:30 home.
const H = 3600;
const pts = [
  ...parked(7 * H, 40, 0, 0),
  ...drive(7 * H + 40 * 60, 0, 20_000, 24, 10).map((p, i) => ({ ...p, lat: p.lat + Math.sin(i / 6) * 0.004, speed: 20 + (i % 9) })),
  ...parked(7 * H + 55 * 60, 535, 20_000, 0).filter((_, i) => i % 10 === 0),
  ...drive(16 * H + 50 * 60, 20_000, 10_000, 15, 15, 3_300),
  ...parked(17 * H + 2 * 60, 20, 10_000, 3_300),
  ...drive(17 * H + 22 * 60, 10_000, 0, 18, 15, 1_000),
  ...parked(17 * H + 32 * 60, 120, 0, 0).filter((_, i) => i % 5 === 0),
].map((p) => ({ ...p, ts: dayStart.getTime() - 86_400_000 + (p.ts - at(0, 0, 0).ts) }));
pts.sort((a, b) => a.ts - b.ts);
const segments = segmentTrips(pts, places, dayStart.getTime()).map(({ path, ...s }) => (s.kind === 'stop' ? { ...s, open: false } : s));   // as src/history.ts: a past day has no 'now'
const totals = segments.filter((s) => s.kind === 'drive').reduce((t, s) => ({ drives: t.drives + 1, distance_m: t.distance_m + s.distance_m, drive_ms: t.drive_ms + s.duration_ms,
  top_mps: Math.max(t.top_mps ?? 0, s.top_mps ?? 0) }), { drives: 0, distance_m: 0, drive_ms: 0, top_mps: null });
const person = (key, name, o = {}) => ({ key, name, kind: 'person', locate: true, state: 'home', place_id: 'home', place_name: 'Home', since_ms: NOW - 3_600_000,
  lat: LAT, lon: LON, accuracy: 6, distance_m: 0, bearing: 'N', battery: 76, battery_state: 'not_charging', geocode: null, last_ms: NOW - 40_000,
  speed_mps: null, speed_src: null, stale: false, gap: false, source: 'casa:ios', is_me: false, ...o });
const pref = { mode: 'live', quiet: { start: '22:00', end: '07:00' }, people: [{ key: 'devon', name: 'Devon Swartz', self: true, on: false }, { key: 'vida', name: 'Vida Swartz', self: false, on: false }] };

const T = await startMock('web', { surfaces: ['people'], extra: async ({ res, u, p, B, json }) => {
  if (p === '/api/v1/people') { json(res, 200, { people: [person('devon', 'Devon Swartz', { is_me: true }), person('vida', 'Vida Swartz')], asof_ms: NOW, stale_sec: 2700, refused: null }); return true; }
  if (p === '/api/v1/places') { json(res, 200, { places: [home, work, store] }); return true; }
  if (p === '/api/v1/drive-summaries') {
    if (B && B.person) pref.people = pref.people.map((x) => (x.key === B.person ? { ...x, on: !!B.on } : x));
    json(res, 200, pref); return true;
  }
  const m = /^\/api\/v1\/people\/(\w+)\/history$/.exec(p);
  if (m) {
    const day = u.searchParams.get('day');
    if (m[1] === 'devon') { json(res, 503, { error: 'database is locked' }); return true; }
    if (day !== DAY) { json(res, 200, { person: m[1], day, tz: 'America/Chicago', today: ymd(new Date()), keep_days: 0, track: [], segments: [], truncated: false, totals: { drives: 0, distance_m: 0, drive_ms: 0, top_mps: null } }); return true; }
    json(res, 200, { person: m[1], day, tz: 'America/Chicago', today: ymd(new Date()), keep_days: 0, track: pts.map(({ ts, lat, lon, accuracy, speed }) => ({ ts, lat, lon, accuracy, speed })), segments, truncated: false, totals });
    return true;
  }
  if (p.startsWith('/api/v1/tiles')) { res.writeHead(404); res.end(); return true; }
  return false;
} });

const browser = await chromium.launch();
let fails = 0;
const check = (n, ok, d = '') => { if (!ok) fails++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  — ' + d : ''}`); };
const shots = [];
for (const [label, opts] of [['phone', { ...devices['iPhone 14'], browserName: undefined, defaultBrowserType: undefined }], ['desktop', { viewport: { width: 1440, height: 900 } }]]) {
  const ctx = await browser.newContext(opts);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  const shot = async (n) => { const f = `${out}/history-${label}-${n}.png`; await page.screenshot({ path: f }); shots.push(f); };
  const lines = () => page.evaluate(() => { const s = document.querySelector('#hist-stage .leaflet-overlay-pane > svg'); const n = s ? s.querySelectorAll('path').length : 0;
    return n && s.getBoundingClientRect().width > 100 ? n : 0; });

  await page.goto(T.url + '/#map'); await page.waitForSelector('[data-map-more]', { timeout: 8000 });
  await page.click('[data-map-more]'); await page.waitForTimeout(200);
  check(`${label}: History in the map's More sheet`, await page.locator('#map-more [data-map-history]').isVisible());
  await page.goto(T.url + `/#map/history/vida/${DAY}`);
  await page.waitForSelector('.hseg', { timeout: 8000 }); await page.waitForTimeout(800);
  check(`${label}: trail drawn`, (await lines()) > 0, String(await lines()));
  check(`${label}: start, end, stop markers`, (await page.locator('.hist-pin.start').count()) === 1 && (await page.locator('.hist-pin.end').count()) === 1 && (await page.locator('.hist-stop').count()) >= 3);
  check(`${label}: direction arrows`, (await page.locator('.hist-arrow').count()) > 3);
  const list = await page.locator('.hist-segs').innerText();
  check(`${label}: list names places and Somewhere-or-saved, with stats`, /Home → Work/.test(list) && /Hy-Vee/.test(list) && /\d+\.\d mi/.test(list) && /top \d+ mph/.test(list), list.replace(/\n/g, ' | ').slice(0, 200));
  await shot('01-day');
  await page.locator('.hseg.drive').first().click(); await page.waitForTimeout(700);
  check(`${label}: tapping a trip focuses it`, (await page.locator('.hseg.on').count()) === 1);
  await shot('02-trip-focused');
  const before = await page.locator('[data-htime]').innerText();
  await page.locator('[data-hscrub]').fill('600'); await page.waitForTimeout(200);
  const after = await page.locator('[data-htime]').innerText();
  check(`${label}: scrubbing moves the time`, before !== after, `${before} → ${after}`);
  await page.click('[data-hplay]'); await page.waitForTimeout(900);
  check(`${label}: replay runs`, (await page.locator('[data-htime]').innerText()) !== after);
  await shot('03-replay');
  await page.click('[data-hplay]');
  check(`${label}: no settings checkbox above the content; a link to Alerts at the foot`, (await page.locator('input[data-hpref]').count()) === 0 && /change in Alerts/.test(await page.locator('.hist-pref-link').innerText().catch(() => '')));
  const sl = await page.locator('.hist-stats').boundingBox();
  check(`${label}: totals are one line`, sl && sl.height < 40, JSON.stringify(sl));

  await page.click(`[data-hday]:not([disabled]) >> nth=1`); await page.waitForSelector('[data-hist-empty]', { timeout: 5000 });
  check(`${label}: empty day says so in words, draws nothing`, (await lines()) === 0, await page.locator('.hist-body').innerText());
  await shot('04-empty');
  await page.click('[data-hperson="devon"]'); await page.waitForSelector('[data-hist-err]', { timeout: 5000 });
  check(`${label}: failed load is visible with the reason and Retry; no trail`, /503|database is locked/.test(await page.locator('[data-hist-err]').innerText()) && (await lines()) === 0);
  await shot('05-error');
  await page.click('[data-hback]'); await page.waitForTimeout(400);
  check(`${label}: Back returns to the map`, (await page.evaluate(() => location.hash)) === '#map');
  check(`${label}: no page errors`, errors.length === 0, errors.join('; '));
  await ctx.close();
}
await browser.close(); T.close?.();
console.log(shots.join('\n'));
process.exit(fails ? 1 : 0);
