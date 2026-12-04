// Renders CASA WRAPPED with the REAL server aggregation (dist/wrapped.js) over a
// seeded year of fixture history in a temp sqlite file (a house, a job, a gym, a
// cafe, weekend trips, three road trips with hotel nights, Miley's evening walks),
// served through the mock harness. Phone (390px) and desktop; story cards, the
// summary, the heat-map (both zooms), the month view, Together, a thin answer
// and a failed request with Retry. Also: it is reached from Map -> Fun, every
// control is >= 44px, nothing overflows horizontally, the canvas actually
// painted, and no page errors.
//   npm run build && node tools/map-render/wrapped-shots.mjs [outdir]
//   needs playwright resolvable (or PLAYWRIGHT=/path/to/playwright/index.mjs)
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

const { chromium, devices } = await import(process.env.PLAYWRIGHT || 'playwright');
const { startMock } = await import('../movies-render/mock.mjs');
const { Wrapped } = await import('../../dist/wrapped.js');
const { dayRange } = await import('../../dist/people.js');

const out = process.argv[2] || '/home/agent/shots-wrapped';
const TZ = 'America/Chicago';
const NOW = Date.parse('2026-12-03T18:00:00Z');
const MIN = 60_000, HOUR = 3_600_000;
const M = 1 / 111_195;
const LON_M = 1 / (111_195 * Math.cos(41.5 * Math.PI / 180));
const P = (id, name, n, e, icon = null, r = 120) => ({ id, name, lat: 41.5 + n * M, lon: -93.6 + e * LON_M, radius_m: r, icon, ha_zone: id === 'home' ? 'zone.home' : null });
const PLACES = [P('home', 'Home', 0, 0, 'home', 100), P('work', 'Work', 9000, -2500, 'work'), P('ymca', 'YMCA', -3000, 2200),
  P('cafe', 'Corner Cafe', 2500, 4500), P('costco', 'Costco', -6000, -5000), P('park', 'Riverside Park', 3500, -3800), P('grandma', "Grandma's", 24000, 14000, 'family'),
  P('church', 'St. Mark', -2000, -2800, 'church'), P('lake', 'Lake House', 38000, -22000), P('taqueria', 'La Taqueria', 4800, 1200),
  P('library', 'Library', -1500, 5200), P('trail', 'Cedar Trail', 6500, 9000)];
const LIST = [
  { key: 'devon', name: 'Devon Swartz', visible_to: ['admin', 'member'], ha_person: 'person.devon' },
  { key: 'vida', name: 'Vida Swartz', visible_to: ['admin', 'member'], ha_person: 'person.vida' },
  { key: 'miley', name: 'Miley', visible_to: ['admin', 'member'], ha_person: null },
];

// ------------------------------------------------------------- the fixture --
let seed = 7;
const rnd = () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };
const dir = mkdtempSync(join(tmpdir(), 'casa-wrapped-shots-'));
const db = new Database(join(dir, 'casa.db'));
db.exec(`CREATE TABLE location_points (id INTEGER PRIMARY KEY, person TEXT NOT NULL, ts INTEGER NOT NULL, lat REAL NOT NULL, lon REAL NOT NULL, accuracy REAL, speed REAL, course REAL, battery INTEGER, place_id TEXT, source TEXT NOT NULL, trigger TEXT, burst INTEGER, UNIQUE(person, ts, source));
  CREATE TABLE place_visits (id INTEGER PRIMARY KEY, person TEXT NOT NULL, place_id TEXT, arrived_ms INTEGER NOT NULL, left_ms INTEGER, lat REAL, lon REAL, source TEXT NOT NULL, gap INTEGER NOT NULL DEFAULT 0, last_place TEXT);
  CREATE INDEX place_visits_person_arrived ON place_visits(person, arrived_ms DESC);`);
const ip = db.prepare('INSERT OR IGNORE INTO location_points (person,ts,lat,lon,accuracy,source) VALUES (?,?,?,?,10,?)');
const iv = db.prepare('INSERT INTO place_visits (person,place_id,arrived_ms,left_ms,lat,lon,source,gap) VALUES (?,?,?,?,?,?,?,0)');
const at = (n, e) => ({ lat: 41.5 + n * M, lon: -93.6 + e * LON_M });
const pt = (p, ts, n, e) => { const c = at(n, e); ip.run(p, Math.round(ts), c.lat, c.lon, 'casa:ios'); };
const pl = (id) => { const x = PLACES.find((q) => q.id === id); return { n: (x.lat - 41.5) / M, e: (x.lon + 93.6) / LON_M }; };
const stay = (p, a, b, n, e, step = 30 * MIN) => { for (let t = a; t <= b; t += step) pt(p, t, n + (rnd() - 0.5) * 30, e + (rnd() - 0.5) * 30); };
const drive = (p, a, from, to, mins) => { const k = Math.max(4, Math.round(mins)); for (let i = 0; i <= k; i++) { const f = i / k; pt(p, a + i * MIN, from.n + (to.n - from.n) * f + Math.sin(f * 9) * 150, from.e + (to.e - from.e) * f + Math.cos(f * 7) * 150); } };
const visit = (p, id, a, b, n, e) => { const c = at(n, e); iv.run(p, id, Math.round(a), Math.round(b), c.lat, c.lon, 'casa:ios'); };
const HOME = pl('home');
function outing(p, start, id, dwellMin) {
  const t = pl(id); const mins = Math.max(6, Math.hypot(t.n, t.e) / 600);
  drive(p, start, HOME, t, mins);
  const arrive = start + mins * MIN + MIN;
  stay(p, arrive, arrive + dwellMin * MIN, t.n, t.e, 15 * MIN);
  visit(p, id, arrive, arrive + dwellMin * MIN, t.n, t.e);
  drive(p, arrive + dwellMin * MIN + MIN, t, HOME, mins);
  return arrive + dwellMin * MIN + 2 * MIN + mins * MIN;
}
const firstDay = dayRange('2026-01-03', TZ).start;
const ROADTRIPS = new Set(['2026-03-14', '2026-06-20', '2026-09-05']);
for (let d = firstDay; d < NOW; d += 24 * HOUR) {
  const iso = new Date(d + 12 * HOUR).toISOString().slice(0, 10);
  const s = dayRange(iso, TZ).start, dow = new Date(d + 12 * HOUR).getUTCDay();
  const weekday = dow >= 1 && dow <= 5;
  for (const p of ['devon', 'vida']) {
    if (p === 'vida' && rnd() < 0.05) continue;
    if (ROADTRIPS.has(iso) || ROADTRIPS.has(new Date(d - 24 * HOUR).toISOString().slice(0, 10)) && false) {
      // A weekend away: out the door at 8, a two-night stay at the lake house.
      visit(p, 'home', s, s + 8 * HOUR, HOME.n, HOME.e);
      stay(p, s + HOUR, s + 7 * HOUR, HOME.n, HOME.e, 60 * MIN);
      const lake = pl('lake'); drive(p, s + 8 * HOUR, HOME, lake, 95);
      for (let k = 0; k < 3; k++) {
        const a = s + 10 * HOUR + k * 24 * HOUR;
        const b = a + (k === 2 ? 14 : 22) * HOUR;
        stay(p, a, b, lake.n, lake.e, 60 * MIN);
        visit(p, k === 2 ? 'lake' : null, a, b, lake.n, lake.e);
      }
      continue;
    }
    if (iso >= '2026-03-15' && iso <= '2026-03-16' || iso >= '2026-06-21' && iso <= '2026-06-22' || iso >= '2026-09-06' && iso <= '2026-09-07') continue;   // the trip's other days: the hotel visit covers them
    let t = s;
    visit(p, 'home', s, s + 8 * HOUR, HOME.n, HOME.e);
    stay(p, s + HOUR, s + 7 * HOUR + 50 * MIN, HOME.n, HOME.e, 45 * MIN);
    t = s + 8 * HOUR;
    if (weekday && rnd() < 0.93) {
      const w = pl('work'); const mins = 22;
      drive(p, t, HOME, w, mins);
      stay(p, t + 23 * MIN, t + 8 * HOUR, w.n, w.e, 20 * MIN); visit(p, 'work', t + 23 * MIN, t + 8 * HOUR, w.n, w.e);
      drive(p, t + 8 * HOUR + 5 * MIN, w, HOME, mins);
      t = t + 8 * HOUR + 40 * MIN;
    }
    const extras = weekday ? ['ymca', 'costco', 'taqueria', 'library', 'cafe'] : ['grandma', 'park', 'cafe', 'costco', 'church', 'trail', 'taqueria', 'lake'];
    if (rnd() < (weekday ? 0.35 : 0.85)) t = Math.max(t, s + 17 * HOUR) , t = outing(p, weekday ? t : s + 10 * HOUR + rnd() * 3 * HOUR, extras[Math.floor(rnd() * extras.length)], 40 + rnd() * 80);
    visit(p, 'home', Math.min(t, s + 20 * HOUR), s + 24 * HOUR, HOME.n, HOME.e);
    stay(p, Math.min(t, s + 20 * HOUR) + 5 * MIN, Math.min(s + 23 * HOUR, s + 22 * HOUR), HOME.n, HOME.e, 45 * MIN);
  }
  // Miley's evening walk (most days): the collar and Devon or Vida go out together.
  if (rnd() < 0.55) {
    const st = s + 6 * HOUR + 20 * MIN, who = rnd() < 0.5 ? ['devon'] : rnd() < 0.5 ? ['vida'] : ['devon', 'vida'];
    const east = (rnd() - 0.5) * 1400, north = 1200 + rnd() * 600;
    for (const p of ['miley', ...who]) {
      for (let i = 0; i <= 26; i++) pt(p, st + i * MIN, Math.min(north, i * 55), east * Math.min(1, i / 26));
      for (let i = 27; i <= 40; i += 4) pt(p, st + i * MIN, north, east);
    }
  }
}
db.close();

const people = { list: () => LIST, visibleTo: (r) => LIST.filter((p) => p.visible_to.includes(r)), places: () => PLACES, pauseWindows: () => [] };
const wrapped = new Wrapped({ dataDir: dir, tz: TZ, people, hidden: () => false, now: () => NOW });
const ctl = { fail: false, thin: false };
const funState = { mode: 'live', devices: 1, me: 'devon', status: null, person: { auto_drive: true, streaks: false, hide_stats: false, home_by: '22:00' }, viewer: { recap_push: false, recap_day: 0, recap_time: '18:00', celebrate: true, celebrate_push: false }, presets: [], status_for: ['1h', 'today', 'cleared'], weekdays: ['Sunday'], quiet: null };
const T = await startMock('web', { surfaces: ['people', 'apps', 'media'], extra: async ({ req, res, p, json }) => {
  if (p === '/api/v1/wrapped') {
    const u = new URL(req.url, 'http://x');
    if (ctl.fail) { json(res, 500, { error: 'Could not work out Wrapped: database is locked' }); return true; }
    const args = [u.searchParams.get('year') || undefined, u.searchParams.get('month') || undefined];
    const r = u.searchParams.get('scope') === 'together' ? await wrapped.together('devon', 'vida', 'admin', ...args) : await wrapped.forPerson('devon', 'admin', ...args);
    json(res, 200, r); return true;
  }
  if (p === '/api/v1/fun') { json(res, 200, funState); return true; }
  if (p === '/api/v1/fun/recap') { json(res, 200, { from_ms: NOW - 7 * 86_400_000, to_ms: NOW, people: [], household: { miles: 0, drives: 0, top_place: null }, superlatives: [] }); return true; }
  if (p === '/api/v1/people') { json(res, 200, { people: [], asof_ms: NOW, stale_sec: 2700, refused: null, presence_fault: null, fun_prefs: { celebrate: true } }); return true; }
  if (p === '/api/v1/places') { json(res, 200, { places: PLACES }); return true; }
  if (p.startsWith('/api/v1/tiles')) { res.writeHead(404); res.end(); return true; }
  return false;
} });

const browser = await chromium.launch();
let fails = 0;
const check = (n, ok, d = '') => { if (!ok) fails++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  — ' + d : ''}`); };
const shots = [];
for (const [label, ctxOpts] of [
  ['phone', { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true }],
  ['desktop', { viewport: { width: 1280, height: 900 } }],
]) {
  const ctx = await browser.newContext({ ...ctxOpts, timezoneId: TZ });
  const page = await ctx.newPage();
  await page.clock.setFixedTime(NOW);
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/404|Failed to load resource|WebSocket connection/.test(m.text())) errors.push('console: ' + m.text()); });
  const shot = async (n, full = false) => { const f = `${out}/wrapped-${label}-${n}.png`; await page.screenshot({ path: f, fullPage: full }); shots.push(f); };
  ctl.fail = false;

  // Reached from Map -> Fun.
  await page.goto(T.url + '/#map/fun'); await page.waitForSelector('[data-wrapped-link]', { timeout: 8000 });
  await shot('00-fun-link');
  await page.click('[data-wrapped-link]'); await page.waitForSelector('.wr-card', { timeout: 15000 }); await page.waitForTimeout(500);
  check(`${label}: Map → Fun → Casa Wrapped opens the page`, (await page.evaluate(() => location.hash)).startsWith('#map/wrapped'));
  const n = await page.locator('.wr-card').count();
  check(`${label}: story cards drawn`, n >= 8, String(n));
  await shot('01-hero');

  const small = await page.evaluate(() => [...document.querySelectorAll('#view-wrapped button,#view-wrapped select')].filter((e) => e.getBoundingClientRect().height < 43.5 || e.getBoundingClientRect().width < 43.5).map((e) => e.outerHTML.slice(0, 80)));
  check(`${label}: every control is ≥ 44px`, small.length === 0, small.join(' | '));
  const over = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1 ? [`page ${document.documentElement.scrollWidth} > ${window.innerWidth}`] : []);
  check(`${label}: no horizontal overflow`, over.length === 0, over.join(' | '));

  // Walk through the cards with the Next button (a real swipe is the same scroll).
  const ids = await page.locator('.wr-card').evaluateAll((els) => els.map((e) => e.dataset.card));
  for (let i = 1; i < ids.length; i++) {
    await page.click('[data-wr-step="1"]'); await page.waitForTimeout(550);
    if (['miles', 'months', 'places', 'nights', 'heat', 'walks', 'together'].includes(ids[i]) || i === ids.length - 1) await shot(`${String(i + 1).padStart(2, '0')}-${ids[i]}`);
    if (ids[i] === 'heat') {
      const painted = await page.evaluate(() => { const c = document.querySelector('[data-wr-heat]'); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let lit = 0; for (let k = 0; k < d.length; k += 4 * 37) if (d[k] > 60 || d[k + 2] > 90) lit++; return lit; });
      check(`${label}: heat-map canvas painted dots`, painted > 40, String(painted));
      await page.click('[data-wr-zoom="all"]'); await page.waitForTimeout(250); await shot(`${String(i + 1).padStart(2, '0')}-heat-everywhere`);
      await page.click('[data-wr-zoom="town"]');
    }
  }
  const dotOn = await page.evaluate(() => [...document.querySelectorAll('[data-wr-dots] i')].findIndex((d) => d.classList.contains('on')));
  check(`${label}: the dots follow the swipe`, dotOn === ids.length - 1, `${dotOn}/${ids.length - 1}`);
  await page.evaluate(() => document.querySelector('.wr-summary').scrollIntoView());
  await page.waitForTimeout(200); await shot('20-summary');
  await page.screenshot({ path: `${out}/wrapped-${label}-21-full.png`, fullPage: true }); shots.push(`${out}/wrapped-${label}-21-full.png`);

  // Together.
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.click('[data-wr-scope="together"]'); await page.waitForSelector('.wr-card[data-card="together"]', { timeout: 15000 }); await page.waitForTimeout(500);
  const tcards = await page.locator('.wr-card').evaluateAll((els) => els.map((e) => e.dataset.card));
  check(`${label}: Together has its own cards and no solo-only ones`, tcards.includes('together') && !tcards.includes('busiest') && !tcards.includes('miles'), tcards.join(','));
  await shot('30-together-hero');
  await page.click('[data-wr-step="1"]'); await page.waitForTimeout(550); await shot('31-together-time');
  await page.evaluate(() => document.querySelector('.wr-summary').scrollIntoView()); await shot('32-together-summary');

  // Month view.
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.click('[data-wr-scope="me"]'); await page.waitForSelector('.wr-card', { timeout: 15000 });
  await page.selectOption('[data-wr-month]', '11'); await page.waitForFunction(() => /November 2026/.test(document.querySelector('#view-wrapped .chead-t s')?.textContent || ''), null, { timeout: 15000 });
  await page.waitForTimeout(400);
  check(`${label}: month view`, (await page.locator('.wr-chart').count()) >= 1 && /November 2026/.test(await page.locator('#view-wrapped .chead-t s').innerText()));
  await shot('40-month-november');
  await page.click('[data-wr-step="1"]'); await page.click('[data-wr-step="1"]'); await page.waitForTimeout(500); await shot('41-month-chart');

  // A year with no history is said in words.
  await page.goto(T.url + '/#map/wrapped/me/2025'); await page.waitForSelector('.wr-msg', { timeout: 15000 });
  const thin = await page.locator('.wr-msg').innerText();
  check(`${label}: thin data says so`, /Not enough history yet: \d+ days?/.test(thin) && (await page.locator('.wr-card').count()) === 0, thin.replace(/\s+/g, ' ').slice(0, 90));
  await shot('50-thin-december');

  // A failed request is a visible error with Retry, and Retry works.
  ctl.fail = true;
  await page.click('[data-wr-year="2026"]'); await page.waitForSelector('.wr-msg.bad', { timeout: 15000 });
  check(`${label}: a failed load shows the reason and Retry`, /database is locked/.test(await page.locator('.wr-msg.bad').innerText()) && (await page.locator('[data-wr-retry]').count()) === 1);
  await shot('51-error');
  ctl.fail = false; await page.click('[data-wr-retry]'); await page.waitForSelector('.wr-card', { timeout: 15000 });
  check(`${label}: Retry recovers`, (await page.locator('.wr-card').count()) >= 8);
  check(`${label}: no page errors`, errors.length === 0, errors.join('; '));
  await ctx.close();
}
{ // Reduced motion: the dots and scrolling do not animate.
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce', timezoneId: TZ });
  const page = await ctx.newPage(); await page.clock.setFixedTime(NOW);
  await page.goto(T.url + '/#map/wrapped'); await page.waitForSelector('.wr-card', { timeout: 15000 });
  const tr = await page.evaluate(() => getComputedStyle(document.querySelector('.wr-dots i')).transitionDuration);
  check('reduced motion: no transitions', /^0s/.test(tr), tr);
  await ctx.close();
}
await browser.close(); T.close?.(); wrapped.close(); rmSync(dir, { recursive: true, force: true });
console.log(shots.join('\n'));
process.exit(fails ? 1 : 0);
