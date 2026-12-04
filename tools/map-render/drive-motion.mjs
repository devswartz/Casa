// Live tracking render check (docs/live-tracking.md): a simulated drive with a
// fix every 12 s, served the way /api/v1/people serves it (live_fixes), and the
// Map's moving pin sampled on every animation frame. Asserts smooth motion: a
// bounded per-frame step, no backward motion along the route, no teleport, and
// that the pin really moves between fixes (not stop-and-jump).
//   node tools/map-render/drive-motion.mjs [outdir] [seconds]   needs `playwright` resolvable.
// Synthetic coordinates only. Writes frames.json and screenshots to outdir.
import fs from 'node:fs';
import { startMock } from '../movies-render/mock.mjs';

const { chromium } = await import('playwright').catch(() => import('/home/agent/wt-movies-frontend/node_modules/playwright/index.mjs'));
const out = process.argv[2] || '/home/agent/shots-live';
const SECS = Number(process.argv[3] || 75);
const FIX_MS = 12_000;
const V = 15; // m/s, about 34 mph
fs.mkdirSync(out, { recursive: true });

const LAT = 41.5236, LON = -90.5776;
const M_LAT = 1 / 111195, M_LON = 1 / (111195 * Math.cos((LAT * Math.PI) / 180));
const START = Date.now() - 3 * FIX_MS;
/* The route: east for 600 m, then north. Position at `s` metres along it. */
const along = (s) => (s <= 600 ? { lat: LAT, lon: LON + s * M_LON } : { lat: LAT + (s - 600) * M_LAT, lon: LON + 600 * M_LON });
const courseAt = (s) => (s <= 600 ? 90 : 0);
const fixesUpTo = (now) => {
  const out = [];
  for (let ts = START; ts <= now; ts += FIX_MS) {
    const s = (V * (ts - START)) / 1000;
    out.push({ ts, ...along(s), accuracy: 4, speed: V, course: courseAt(s) });
  }
  return out;
};
const places = [{ id: 'home', name: 'Home', lat: LAT - 0.01, lon: LON - 0.01, radius_m: 100, icon: 'home', ha_zone: 'zone.home' }];
const person = (key, name, o) => ({ key, name, kind: 'person', locate: true, state: 'away', place_id: null, place_name: null, since_ms: START,
  accuracy: 4, distance_m: 1500, bearing: 'N', battery: 70, battery_state: null, geocode: null, speed_mps: null, speed_src: null, stale: false,
  gap: false, source: 'casa:ios', is_me: false, icon: null, ring: null, can_look: false, can_pause: false, paused: null, held: false, held_by: null,
  fun: { status: null, auto: null, streaks: [], homecoming: null }, live_fixes: [], heading_deg: null, ...o });
const peopleNow = () => {
  const now = Date.now();
  const all = fixesUpTo(now);
  const live = all.filter((f) => all[all.length - 1].ts - f.ts <= 120_000);
  const last = all[all.length - 1];
  return [
    person('devon', 'Devon Swartz', { is_me: true, place_id: 'home', place_name: 'Home', state: 'home', lat: places[0].lat, lon: places[0].lon, last_ms: now - 600_000, held: true, held_by: 'place' }),
    person('vida', 'Vida Swartz', { lat: last.lat, lon: last.lon, last_ms: last.ts, speed_mps: V, speed_src: 'reported', live_fixes: live, heading_deg: last.course }),
  ];
};
let polls = 0;
const T = await startMock('web', { surfaces: ['people'], extra: async ({ res, p, json }) => {
  if (p === '/api/v1/me') { json(res, 200, { name: 'Devon', surfaces: [{ name: 'people' }] }); return true; }
  if (p === '/api/v1/people') { polls++; json(res, 200, { people: peopleNow(), asof_ms: Date.now(), stale_sec: 2700, refused: null, presence_fault: null, fun_prefs: { celebrate: false } }); return true; }
  if (p === '/api/v1/places') { json(res, 200, { places }); return true; }
  if (/\/api\/v1\/people\/[^/]+\/timeline/.test(p)) { json(res, 200, { visits: [], track: [], truncated: false }); return true; }
  if (/\/api\/v1\/people\/[^/]+\/notes/.test(p) || /\/api\/v1\/notes/.test(p)) { json(res, 200, { notes: [] }); return true; }
  if (p.startsWith('/api/v1/tiles')) { res.writeHead(404); res.end(); return true; }
  return false;
} });

let fails = 0;
const check = (n, ok, d = '') => { if (!ok) fails++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  — ' + d : ''}`); };
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1200, height: 900 } });
const page = await ctx.newPage();
const errs = []; page.on('pageerror', (e) => errs.push(e.message));
await page.goto(`${T.url}/#map`);
await page.waitForSelector('.people-icon [data-mk="vida"], .people-icon', { timeout: 15000 });
await page.waitForTimeout(1500);
await page.screenshot({ path: `${out}/01-start.png` });

/* Sample Vida's marker (its anchor = the icon box's bottom-centre) on every frame. */
const frames = await page.evaluate((secs) => new Promise((resolve) => {
  const out = [];
  const t0 = performance.now();
  const find = (re) => [...document.querySelectorAll('.leaflet-marker-icon.people-icon')].find((e) => re.test(e.textContent));
  /* Measured against a fixed reference (the map pane's own offset), so a
     re-frame of the map is not mistaken for the pin moving. */
  const pane = () => document.querySelector('.leaflet-map-pane');
  const step = () => {
    const el = find(/Vida/);
    const pr = pane()?.getBoundingClientRect();
    if (el && pr) { const r = el.getBoundingClientRect(); out.push({ t: Math.round(performance.now() - t0), x: r.left + r.width / 2 - pr.left, y: r.bottom - pr.top}); }
    if (performance.now() - t0 < secs * 1000) requestAnimationFrame(step); else resolve(out);
  };
  requestAnimationFrame(step);
}), SECS);
await page.screenshot({ path: `${out}/02-end.png` });
fs.writeFileSync(`${out}/frames.json`, JSON.stringify({ fix_ms: FIX_MS, speed_mps: V, polls, frames }));

let maxStep = 0, back = 0, still = 0, worst = null;
for (let i = 1; i < frames.length; i++) {
  const dx = frames[i].x - frames[i - 1].x, dy = frames[i].y - frames[i - 1].y;
  const d = Math.hypot(dx, dy);
  if (d > maxStep) { maxStep = d; worst = { i, t: frames[i].t, dx, dy }; }
  /* East then north on screen: x never decreases, y never increases. */
  if (dx < -0.25 || dy > 0.25) back++;
}
/* Leaflet places markers on whole pixels, so "still" is judged per second:
   a second in which the pin did not move at all, after the first fix window. */
const secs = new Map();
for (const f of frames) { const k = Math.floor(f.t / 1000); const a = secs.get(k) || [f, f]; a[1] = f; secs.set(k, a); }
const windows = [...secs.entries()].filter(([k]) => k >= 15);
for (const [, [a, b]] of windows) if (Math.hypot(b.x - a.x, b.y - a.y) < 0.5) still++;
const travelled = Math.hypot(frames.at(-1).x - frames[0].x, frames.at(-1).y - frames[0].y);
const pxPerFrame = travelled / frames.length;
console.log(`frames ${frames.length}, polls ${polls}, travelled ${travelled.toFixed(0)} px, mean ${pxPerFrame.toFixed(3)} px/frame, max step ${maxStep.toFixed(2)} px ${JSON.stringify(worst)}`);
check('the pin moved', travelled > 20, `${travelled.toFixed(1)} px`);
check('no teleport: max per-frame step ≤ max(2 px, 8× the mean step)', maxStep <= Math.max(2, 8 * pxPerFrame), `${maxStep.toFixed(2)} px`);
check('never moves backwards along the route', back === 0, `${back} frames`);
check('moves between fixes, not stop-and-jump (≤ 10% of seconds still)', still / windows.length <= 0.1, `${still} of ${windows.length} s still`);
check('no page errors', errs.length === 0, errs.join('; '));
await browser.close(); T.close?.();
console.log(fails ? `${fails} FAILED` : 'all PASS');
process.exit(fails ? 1 : 0);
