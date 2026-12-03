// Renders the Map tab with per-person icons and the icon chooser against a mocked API,
// at phone and desktop widths.
//   node tools/map-render/icons.mjs [outdir]     needs `playwright` resolvable (or PLAYWRIGHT=/path/to/playwright/index.mjs)
const { chromium, devices } = await import(process.env.PLAYWRIGHT || 'playwright');
const { startMock } = await import('../movies-render/mock.mjs');

const out = process.argv[2] || '/tmp/map-icons-shots';
const NOW = Date.now();
const LAT = 41.5, LON = -90.5, MLAT = 111_194.9;
const home = { id: 'home', name: 'Home', lat: LAT, lon: LON, radius_m: 150, icon: 'home', ha_zone: 'zone.home' };
const work = { id: 'work', name: 'Work', lat: LAT + 0.02, lon: LON - 0.03, radius_m: 150, icon: 'work', ha_zone: null };
const CAT = {
  fox: { id: 'fox', emoji: '🦊', label: 'Fox' }, unicorn: { id: 'unicorn', emoji: '🦄', label: 'Unicorn' },
  dog: { id: 'dog', emoji: '🐶', label: 'Dog' }, rocket: { id: 'rocket', emoji: '🚀', label: 'Rocket' },
};
const RING = { coral: { key: 'coral', hue: '8 82%' }, violet: { key: 'violet', hue: '268 70%' }, mint: { key: 'mint', hue: '150 52%' }, blue: { key: 'blue', hue: '225 80%' } };
const person = (key, name, o = {}) => ({ key, name, kind: 'person', locate: true, state: 'away', place_id: null, place_name: null,
  since_ms: NOW - 3_600_000, lat: LAT, lon: LON, accuracy: 6, distance_m: 0, bearing: 'N', battery: 76, battery_state: 'not_charging',
  geocode: null, last_ms: NOW - 40_000, speed_mps: null, speed_src: null, stale: false, gap: false, source: 'casa:ios', is_me: false,
  icon: null, ring: null, can_icon: true, ...o });
const icons = { devon: { icon: CAT.fox, ring: RING.coral }, vida: { icon: CAT.unicorn, ring: RING.violet }, miley: { icon: CAT.dog, ring: RING.mint } };
const scenario = { mode: 'normal' };
const peopleNow = () => {
  const devon = person('devon', 'Devon Swartz', { is_me: true, lat: LAT + 6800 / MLAT, lon: LON, distance_m: 6800, speed_mps: 24.6, speed_src: 'reported', last_ms: NOW - 20_000, ...icons.devon });
  const vida = person('vida', 'Vida Swartz', { place_id: 'home', place_name: 'Home', state: 'home', lat: LAT, lon: LON, last_ms: NOW - 4 * 60_000, ...icons.vida });
  const miley = person('miley', 'Miley', { kind: 'tracker', locate: false, place_id: 'home', place_name: 'Home', state: 'home', lat: LAT + 0.00004, lon: LON + 0.00003, last_ms: NOW - 9 * 60_000, battery: 64, ...icons.miley });
  if (scenario.mode === 'stale') Object.assign(vida, { stale: true, last_ms: NOW - 5 * 3_600_000 });
  if (scenario.mode === 'plain') { for (const p of [devon, vida, miley]) Object.assign(p, { icon: null, ring: null }); }
  return [devon, vida, miley];
};

// The real catalog, from the build, so the chooser shows exactly what production serves.
const { catalog } = await import('../../dist/person-icons.js');
const puts = [];
const T = await startMock('web', { surfaces: ['people'], extra: async ({ req, res, p, B, json }) => {
  if (p === '/api/v1/people') { json(res, 200, { people: peopleNow(), asof_ms: NOW, stale_sec: 2700, refused: null }); return true; }
  if (p === '/api/v1/people/icons') { json(res, 200, catalog()); return true; }
  const m = /^\/api\/v1\/people\/([^/]+)\/icon$/.exec(p);
  if (m && req.method === 'PUT') {
    puts.push({ key: m[1], ...B });
    const c = catalog();
    const i = c.icons.find((x) => x.id === B.icon); const r = c.rings.find((x) => x.key === B.ring);
    icons[m[1]] = { icon: i ? { id: i.id, emoji: i.emoji, label: i.label } : null, ring: r ? { key: r.key, hue: r.hue } : null };
    json(res, 200, { key: m[1], ...icons[m[1]] }); return true;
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
  const shot = async (n) => { const f = `${out}/map-icons-${label}-${n}.png`; await page.screenshot({ path: f }); shots.push(f); };
  const open = async (mode) => { scenario.mode = mode; await page.goto(T.url + '/?m=' + mode + '#map'); await page.waitForSelector('.map-rows', { timeout: 8000 }); await page.waitForTimeout(800); };

  await open('normal');
  check(`${label}: markers carry emoji`, (await page.locator('.people-mk.emo').count()) === 3);
  check(`${label}: rows carry emoji`, (await page.locator('.map-row .people-av.emo').count()) === 3);
  check(`${label}: driving speed under Devon's pin`, /mph · now/.test(await page.locator('.map-cuff.go').first().innerText().catch(() => '')));
  const xs = await page.$$eval('.people-mk.emo', (els) => els.map((e) => Math.round(e.getBoundingClientRect().left)));
  check(`${label}: Vida and Miley at Home fan out (distinct x)`, new Set(xs).size === 3, xs.join(','));
  await shot('01-map-list');

  // Satellite toggle still flips.
  await page.click('[data-map-layer]'); await page.waitForTimeout(200);
  check(`${label}: satellite toggle intact`, (await page.getAttribute('#map-layer', 'aria-pressed')) === 'true');
  await page.click('[data-map-layer]');

  await page.click('#map-myicon'); await page.waitForSelector('.mi-sheet'); await page.waitForTimeout(300);
  check(`${label}: chooser lists 40+ icons`, (await page.locator('[data-mi-icon]').count()) >= 40);
  check(`${label}: current icon picked`, (await page.locator('.mi-ic.on').getAttribute('data-mi-icon')) === 'fox');
  await shot('02-chooser');

  await page.fill('#mi-q', 'rock'); await page.waitForTimeout(150);
  check(`${label}: search filters`, (await page.locator('[data-mi-icon]:not([hidden])').count()) === 1);
  await page.click('[data-mi-icon="rocket"]');
  await page.click('[data-mi-ring="blue"]'); await page.waitForTimeout(150);
  check(`${label}: live preview updates`, (await page.locator('#mi-preview').innerText()).includes('🚀'));
  await shot('03-chooser-search-preview');
  await page.fill('#mi-q', ''); await page.click('[data-mi-cat="space"]'); await page.waitForTimeout(150);
  await shot('04-chooser-space');
  await page.click('[data-mi-save]'); await page.waitForTimeout(700);
  check(`${label}: saved via PUT`, puts.some((x) => x.key === 'devon' && x.icon === 'rocket' && x.ring === 'blue'));
  check(`${label}: marker now a rocket`, (await page.locator('.people-mk.emo').allInnerTexts()).some((t) => t.includes('🚀')));
  await shot('05-after-save');
  icons.devon = { icon: CAT.fox, ring: RING.coral };

  await open('stale');
  await shot('06-stale-hollow');

  await open('normal');
  await page.click('[data-map-person="vida"]'); await page.waitForSelector('.map-head'); await page.waitForTimeout(600);
  check(`${label}: admin sees Change icon on Vida's card`, (await page.locator('[data-map-iconfor="vida"]').count()) === 1);
  await shot('07-vida-card');

  check(`${label}: no page errors`, errors.length === 0, errors.join('; '));
  await ctx.close();
}
await browser.close(); T.close?.();
console.log(shots.join('\n'));
process.exit(fails ? 1 : 0);
