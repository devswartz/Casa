// The two-person Map (docs/map-review.md §2.5, A1–A11): partner hero, Miley, me;
// the two-button rail and its More sheet; framing that keeps the partner clear of
// the rail and the dock; Home as one grouped marker; Vida's own (restricted) view.
// Phone 390 px, iPad and desktop.
//   node tools/map-render/two-person.mjs [outdir] [tag]     needs `playwright` resolvable.
// Tiles come from MAP_TILE_CACHE (a folder of o-z-x-y.png files) when present,
// else 404 (grey map); set MAP_TILES=net to fetch OSM tiles into that cache.
import fs from 'node:fs';
import { startMock } from '../movies-render/mock.mjs';

const { chromium, devices } = await import('playwright').catch(() => import('/home/agent/wt-movies-frontend/node_modules/playwright/index.mjs'));
const out = process.argv[2] || '/home/agent/map-shots-ui/after';
const tag = process.argv[3] || '';
const CACHE = process.env.MAP_TILE_CACHE || '/tmp/fa-review/tilecache';
const NOW = Date.now();
const LAT = 41.5236, LON = -90.5776;
const P = (id, name, dlat, dlon, icon, r = 150) => ({ id, name, lat: LAT + dlat, lon: LON + dlon, radius_m: r, icon, ha_zone: id === 'home' ? 'zone.home' : null });
const places = [P('home', 'Home', 0, 0, 'home', 100), P('work', 'Work', 0.02, -0.03, 'work'), P('vwork', "Vida's Work", -0.015, 0.035, 'work'), P('park', 'Dog park', 0.006, 0.012, null)];
const person = (key, name, o = {}) => ({ key, name, kind: 'person', locate: true, state: 'away', place_id: null, place_name: null,
  since_ms: NOW - 3_600_000, lat: LAT, lon: LON, accuracy: 6, distance_m: 0, bearing: 'N', battery: 76, battery_state: 'not_charging',
  geocode: null, last_ms: NOW - 40_000, speed_mps: null, speed_src: null, stale: false, gap: false, source: 'casa:ios', is_me: false,
  icon: null, ring: null, can_icon: false, can_look: false, can_pause: false, paused: null, can_status: false, can_clear_status: false,
  fun: { status: null, auto: null, streaks: [], homecoming: null }, ...o });
const sc = { mode: 'normal', viewer: 'devon' };
const peopleNow = () => {
  const me = sc.viewer;
  const devon = person('devon', 'Devon Swartz', { place_id: 'work', place_name: 'Work', state: 'Work', lat: LAT + 0.0201, lon: LON - 0.0299, distance_m: 3400, since_ms: NOW - 5 * 3600_000, last_ms: NOW - 6 * 60_000, battery: 54 });
  const vida = person('vida', 'Vida Swartz', { lat: LAT - 0.006, lon: LON + 0.02, distance_m: 2100, speed_mps: 17, speed_src: 'reported', last_ms: NOW - 15_000, battery: 18,
    fun: { status: null, auto: { emoji: '🚗', text: 'Driving', auto: true }, streaks: [], homecoming: null } });
  const miley = person('miley', 'Miley', { kind: 'tracker', locate: false, place_id: 'home', place_name: 'Home', state: 'home', lat: LAT + 0.0002, lon: LON + 0.0001, last_ms: NOW - 6 * 3600_000, held: true, held_by: 'place', battery: 41, since_ms: NOW - 6 * 3600_000 });
  if (sc.mode === 'home') Object.assign(vida, { place_id: 'home', place_name: 'Home', lat: LAT - 0.0001, lon: LON - 0.0002, distance_m: 0, speed_mps: null, since_ms: NOW - 2 * 3600_000, fun: { status: null, auto: null, streaks: [], homecoming: null } });
  if (sc.mode === 'allhome') {
    Object.assign(vida, { place_id: 'home', place_name: 'Home', lat: LAT - 0.0001, lon: LON - 0.0002, distance_m: 0, speed_mps: null, since_ms: NOW - 2 * 3600_000, fun: { status: null, auto: null, streaks: [], homecoming: null } });
    Object.assign(devon, { place_id: 'home', place_name: 'Home', lat: LAT + 0.0001, lon: LON - 0.0001, distance_m: 0, since_ms: NOW - 40 * 60_000, last_ms: NOW - 3 * 60_000 });
  }
  if (sc.mode === 'stale') Object.assign(vida, { stale: true, speed_mps: null, place_id: null, place_name: null, distance_m: 900, last_ms: NOW - 5 * 3600_000, fun: { status: null, auto: null, streaks: [], homecoming: null } });
  /* Held at an UNSAVED stop (armed departure geofence): quiet for 6 hours, still drawn normally. */
  if (sc.mode === 'held') Object.assign(vida, { speed_mps: null, place_id: null, place_name: null, distance_m: 2100, since_ms: NOW - 105 * 60_000, last_ms: NOW - 6 * 3600_000, held: true, held_by: 'departure', rest_since_ms: NOW - 91 * 60_000, stale: false, fun: { status: null, auto: null, streaks: [], homecoming: null } });
  /* Disconnected on the server's evidence: the ONE place an age/since wording is allowed. */
  if (sc.mode === 'offline') Object.assign(vida, { speed_mps: null, last_ms: NOW - 6 * 3600_000, stale: true, connection: { offline: true, line: "Vida's phone is offline since 3:12 PM", since_ms: NOW - 6 * 3600_000 }, fun: { status: null, auto: null, streaks: [], homecoming: null } });
  if (sc.mode === 'paused') Object.assign(vida, { paused: { until_ms: NOW + 40 * 60_000 }, speed_mps: null, fun: { status: null, auto: null, streaks: [], homecoming: null } });
  for (const p of [devon, vida]) {
    p.is_me = p.key === me;
    /* Pause and status are your own; look is your own (Devon, an admin, may set others'). */
    p.can_pause = p.is_me; p.can_status = p.is_me; p.can_clear_status = p.is_me;
    p.can_look = p.is_me || me === 'devon';
  }
  miley.can_look = me === 'devon';
  if (me === 'devon') devon.fun = { status: { emoji: '🍕', text: 'Pizza night', until_ms: null, set_ms: NOW - 600_000 }, auto: null, streaks: [{ emoji: '🏠', text: 'Home by 10 PM · 9 days running' }], homecoming: null };
  return [devon, vida, miley];
};
const tile = async (url, file) => {
  if (fs.existsSync(file)) return fs.readFileSync(file);
  if (process.env.MAP_TILES !== 'net') return null;
  const r = await fetch(url, { headers: { 'User-Agent': 'casa-map-render/1.0' } });
  if (!r.ok) return null;
  const b = Buffer.from(await r.arrayBuffer()); fs.mkdirSync(CACHE, { recursive: true }); fs.writeFileSync(file, b); return b;
};
const vidaTrack = Array.from({ length: 30 }, (_, i) => ({ ts: NOW - (30 - i) * 15_000, lat: LAT - 0.015 + i * 0.0003, lon: LON + 0.035 - i * 0.0005, accuracy: 6, speed: 17 }));
const T = await startMock('web', { surfaces: ['people'], extra: async ({ res, p, json }) => {
  if (p === '/api/v1/me') { json(res, 200, { name: sc.viewer === 'vida' ? 'Vida' : 'Devon', surfaces: [{ name: 'people' }] }); return true; }
  if (p === '/api/v1/people') { json(res, 200, { people: peopleNow(), asof_ms: NOW, stale_sec: 2700, refused: null, presence_fault: null, fun_prefs: { celebrate: false } }); return true; }
  if (p === '/api/v1/places') { json(res, 200, { places }); return true; }
  if (/\/api\/v1\/people\/vida\/timeline/.test(p) && sc.mode === 'normal') {
    json(res, 200, { visits: [
      { id: 1, person: 'vida', place_id: 'vwork', place_name: "Vida's Work", arrived_ms: NOW - 9 * 3600_000, left_ms: vidaTrack[0].ts - 1000, minutes: 520, lat: LAT - 0.015, lon: LON + 0.035, gap: false, kind: 'stay' },
      { id: 2, person: 'vida', place_id: null, place_name: null, arrived_ms: vidaTrack[0].ts - 1000, left_ms: null, minutes: 8, lat: LAT - 0.006, lon: LON + 0.02, gap: false, kind: 'journey' },
    ], track: vidaTrack, truncated: false }); return true;
  }
  if (/\/api\/v1\/people\/[^/]+\/timeline/.test(p)) { json(res, 200, { visits: [], track: [], truncated: false }); return true; }
  if (/\/api\/v1\/people\/[^/]+\/notes/.test(p) || /\/api\/v1\/notes/.test(p)) { json(res, 200, { notes: [] }); return true; }
  const m = /^\/api\/v1\/tiles\/(\d+)\/(\d+)\/(\d+)\.png/.exec(p);
  if (m) { const b = await tile(`https://tile.openstreetmap.org/${m[1]}/${m[2]}/${m[3]}.png`, `${CACHE}/o-${m[1]}-${m[2]}-${m[3]}.png`); if (!b) { res.writeHead(404); res.end(); } else { res.writeHead(200, { 'content-type': 'image/png' }); res.end(b); } return true; }
  if (p.startsWith('/api/v1/tiles')) { res.writeHead(404); res.end(); return true; }
  return false;
} });

let fails = 0;
const check = (n, ok, d = '') => { if (!ok) fails++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  — ' + d : ''}`); };
const browser = await chromium.launch();
const VIEWS = [
  ['phone', { ...devices['iPhone 14'], browserName: undefined, defaultBrowserType: undefined }],
  ['ipad', { viewport: { width: 820, height: 1180 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true }],
  ['desktop', { viewport: { width: 1440, height: 900 } }],
];
for (const [label, opts] of VIEWS) {
  const ctx = await browser.newContext(opts); const page = await ctx.newPage();
  const errs = []; page.on('pageerror', (e) => errs.push(e.message));
  const shot = (n) => page.screenshot({ path: `${out}/${tag}${label}-${n}.png` });
  const go = async (mode, viewer = 'devon') => {
    sc.mode = mode; sc.viewer = viewer;
    await page.goto(`${T.url}/?r=${mode}-${viewer}#map`);
    await page.waitForSelector('.map-rows, .map-hero', { timeout: 10000 }); await page.waitForTimeout(1800);
  };
  const dockText = () => page.locator('#map-scroll').innerText();
  /* Is a person's marker inside the part of the map nothing covers? */
  const clear = (key) => page.evaluate((k) => {
    const mk = [...document.querySelectorAll('.people-icon')].find((e) => e.querySelector(`[data-mk="${k}"]`))
      || [...document.querySelectorAll('.people-icon')].find((e) => [...e.querySelectorAll('.map-cuff b')].some((b) => b.textContent.toLowerCase() === k));
    if (!mk) return { ok: false, why: 'no marker' };
    const r = mk.getBoundingClientRect();
    const covers = ['.map-acts', '#map-dock', '.map-top'].map((s) => document.querySelector(s)).filter((e) => e && e.offsetParent !== null)
      .map((e) => e.getBoundingClientRect());
    const stage = document.querySelector('#map-stage').getBoundingClientRect();
    const hit = covers.find((c) => r.left < c.right && r.right > c.left && r.top < c.bottom && r.bottom > c.top);
    const inside = r.left >= stage.left && r.right <= stage.right && r.top >= stage.top && r.bottom <= stage.bottom;
    return { ok: !hit && inside, why: hit ? `under ${JSON.stringify(hit)}` : inside ? '' : 'off the map', r: [r.left, r.top, r.right, r.bottom].map(Math.round) };
  }, key);
  const smallTargets = () => page.evaluate(() => [...document.querySelectorAll('.map-acts button, .map-top button, .map-more button, .map-hero button, .map-mini button')]
    .filter((e) => e.offsetParent && !e.closest('[hidden]'))
    .map((e) => { const r = e.getBoundingClientRect(); return [e.getAttribute('aria-label') || e.textContent.trim().slice(0, 20), Math.round(r.width), Math.round(r.height)]; })
    .filter(([, w, h]) => w < 44 || h < 44));

  await go('normal');
  await shot('01-overview');
  const t = await dockText();
  check(`${label}: partner (Vida) comes first in the dock`, t.indexOf('Vida') >= 0 && t.indexOf('Vida') < t.indexOf('Miley') && (t.indexOf('Devon') < 0 || t.indexOf('Miley') < t.indexOf('Devon')), t.replace(/\n/g, ' | ').slice(0, 200));
  check(`${label}: hero says speed`, /\d+ mph/.test(t));
  const drv = ((await page.locator('#view-map').innerText()).match(/Driving/g) || []).length;
  check(`${label}: "Driving" said once (the hero), no auto bubble or chip`, drv <= 1 && (await page.locator('.fun-bub.auto, .fun-chip.auto').count()) === 0, `${drv}×`);
  check(`${label}: rail is two buttons`, (await page.locator('.map-acts button:visible').count()) === 2);
  check(`${label}: no magnifier on the rail`, (await page.locator('.map-acts [data-map-fit] .ic-search, .map-acts svg[data-ic="search"]').count()) === 0);
  const vc = await clear('vida');
  check(`${label}: Vida's pin is clear of rail, top bar and dock`, vc.ok, `${vc.why} ${JSON.stringify(vc.r)}`);
  const small = await smallTargets();
  check(`${label}: chrome tap targets >= 44 px`, small.length === 0, JSON.stringify(small));
  check(`${label}: Miley says the collar cadence`, /every 30 min/.test(t));

  /* The More sheet */
  if (await page.locator('[data-map-more]').count()) {
    await page.click('[data-map-more]'); await page.waitForTimeout(400);
    await shot('02-more');
    const mt = await page.locator('.map-more').innerText().catch(() => '');
    check(`${label}: More lists Places, Alerts, History, Fun, Map style`, ['Places', 'Alerts', 'History', 'Fun', 'Satellite'].every((w) => mt.includes(w)), mt.replace(/\n/g, ' | '));
    const small2 = await smallTargets();
    check(`${label}: More rows >= 44 px`, small2.length === 0, JSON.stringify(small2));
    await page.keyboard.press('Escape'); await page.waitForTimeout(200);
  } else check(`${label}: More button exists`, false);

  /* Partner card */
  await go('normal');
  await page.click('[data-map-person="vida"]', { timeout: 5000 }).catch(() => {}); await page.waitForTimeout(1500);
  await shot('03-vida-card');
  const vt = await page.locator('#map-dock').innerText();
  check(`${label}: no "Name this spot" on partner's card`, !/Name this spot/.test(vt));
  check(`${label}: card has no day scrubber`, (await page.locator('.people-scrub').count()) === 0);
  check(`${label}: card links to History`, /History/.test(vt));
  check(`${label}: partner card has no "Vida is … away" self-line`, !/Vida is .* away/.test(vt));

  /* Own card */
  await go('normal');
  await page.locator('[data-map-me], [data-map-person="devon"]').first().click({ timeout: 5000 }).catch(() => {}); await page.waitForTimeout(1200);
  await shot('04-own-card');
  check(`${label}: pause pill uses the SVG glyph, not ⏸`, !(await page.locator('#map-dock').innerText()).includes('⏸'));

  await go('home'); await shot('05-vida-miley-home');
  const homeLabels = await page.evaluate(() => [...document.querySelectorAll('.people-icon .map-cuff')].filter((e) => /Vida|Miley/.test(e.textContent)).length);
  check(`${label}: Home with Vida + Miley draws one label`, homeLabels <= 1, `${homeLabels} labels`);
  await go('allhome'); await shot('06-all-home');
  await go('stale'); await shot('07-stale');
  const st = await dockText();
  check(`${label}: stale partner says "last seen … · Ask"`, /last seen/i.test(st) && /Ask/.test(st), st.replace(/\n/g, ' | ').slice(0, 200));
  await go('held'); await shot('07b-held-unsaved-stop');
  const hd = await dockText();
  check(`${label}: held partner reads "Here since", not "last seen"`, /Here since/.test(hd) && !/last seen/i.test(hd), hd.replace(/\n/g, ' | ').slice(0, 200));
  /* Vida's own surfaces only: Devon's row legitimately says "6 min ago" (not held). */
  const heldText = (await page.locator('.map-hero, .map-mini:has([data-map-person="vida"]), [data-map-person="vida"]').allInnerTexts()).join(' | ');
  const heldPin = await page.locator('.people-icon .map-cuff:has-text("Vida")').allInnerTexts();
  check(`${label}: held 6 h at an unsaved stop shows no "ago" anywhere (hero, rows, pins)`, !/\bago\b/i.test(heldText) && !/\bago\b|\b\d+h\b/.test(heldPin.join(' ')) && !/last (seen|update)/i.test(heldText), heldText.replace(/\n/g, ' | ').slice(0, 300) + ' // pins: ' + heldPin.join(' / '));
  check(`${label}: held hero says "Here since"; Miley's collar row has no age`, /Here since/.test(heldText) && /every 30 min/.test(await page.locator('#view-map').innerText()));
  await page.click('[data-map-person="vida"]', { timeout: 5000 }).catch(() => {}); await page.waitForTimeout(1200);
  await shot('07c-held-card');
  check(`${label}: held person's card/handle has no "ago"`, !/\bago\b/i.test(await page.locator('#map-dock').innerText()));
  await go('held');
  check(`${label}: held partner's pin and card are not greyed`, (await page.locator('.map-hero.old, .map-mini.old, .people-icon.old').count()) === 0);
  await go('offline'); await shot('07d-offline');
  const off = await page.locator('#view-map').innerText();
  check(`${label}: offline look still shows the one plain line`, /Vida's phone is offline since 3:12 PM/.test(off), off.replace(/\n/g, ' | ').slice(0, 300));
  await go('paused'); await shot('08-paused');

  /* Vida's view: Devon is the partner; nothing to pause or name on his card. */
  await go('normal', 'vida'); await shot('09-vida-view');
  const vv = await dockText();
  check(`${label}: Vida's view leads with Devon`, vv.indexOf('Devon') >= 0 && vv.indexOf('Devon') < vv.indexOf('Miley'), vv.replace(/\n/g, ' | ').slice(0, 200));
  await page.click('[data-map-person="devon"]', { timeout: 5000 }).catch(() => {}); await page.waitForTimeout(1200);
  await shot('10-vida-view-devon-card');
  const dc = await page.locator('#map-dock').innerText();
  check(`${label}: Vida cannot pause Devon or name his spot`, !/Pause/.test(dc) && !/Name this spot/.test(dc));
  check(`${label}: no page errors`, errs.length === 0, errs.join('; '));
  await ctx.close();
}
await browser.close(); T.close?.();
console.log(fails ? `${fails} FAILED` : 'all PASS');
process.exit(fails ? 1 : 0);
