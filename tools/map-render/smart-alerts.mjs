// Renders Map → Place alerts → Smart alerts against a mocked API, phone and desktop:
// the entry row on Place alerts, the screen, a switch and a picker saving through
// the API, Back to Place alerts, no row overflowing, and a people-only user (Vida).
//   node tools/map-render/smart-alerts.mjs [outdir]    needs `playwright` resolvable.
import { chromium, devices } from 'playwright';
import { startMock } from '../movies-render/mock.mjs';

const out = process.argv[2] || '/home/agent/movies-tv/survey/screens';
const NOW = Date.now(), LAT = 41.5, LON = -90.5;
const home = { id: 'home', name: 'Home', lat: LAT, lon: LON, radius_m: 150, icon: 'home', ha_zone: 'zone.home' };
const work = { id: 'work', name: "Vida's Work", lat: LAT + 0.02, lon: LON - 0.03, radius_m: 150, icon: 'work' };
const school = { id: 'school', name: 'Lincoln Elementary and a long name', lat: LAT - 0.01, lon: LON + 0.01, radius_m: 150, icon: 'school' };
const person = (key, name, o = {}) => ({ key, name, kind: 'person', locate: true, state: 'away', place_id: null, place_name: null, since_ms: NOW - 3_600_000,
  lat: LAT, lon: LON, accuracy: 6, distance_m: 0, bearing: 'N', battery: 76, battery_state: 'not_charging', geocode: null, last_ms: NOW - 40_000,
  speed_mps: null, speed_src: null, stale: false, gap: false, source: 'casa:ios', is_me: false, ...o });
const OPTIONS = { eta: { values: ['3', '5', '10'], dflt: '5' }, not_left: { values: ['t17:00', 't18:00', 't19:00', 't20:00', 'd2', 'd4', 'd8'], dflt: 't18:00' },
  new_place: { values: ['14', '30', '60'], dflt: '30' }, quiet: { values: ['60', '90', '120'], dflt: '60' }, late: { values: [], dflt: '22:00' } };
const mkSmart = (me, people) => ({ mode: 'live', devices: 1, me, people, places: [home, work, school].map(({ id, name }) => ({ id, name })), home: 'home',
  on: [], opts: {}, options: OPTIONS, quiet: { start: '22:00', end: '07:00' } });
const alerts = { mode: 'live', devices: 1, me: 'devon', people: [{ key: 'vida', name: 'Vida Swartz', self: false }, { key: 'devon', name: 'Devon Swartz', self: true }],
  places: [home, work].map(({ id, name }) => ({ id, name })), prefs: [], quiet: null, status: null };
const puts = [];
const mkExtra = (smart) => async ({ req, res, p, B, json }) => {
  if (p === '/api/v1/people') { json(res, 200, { people: [person('devon', 'Devon Swartz', { is_me: true }), person('vida', 'Vida Swartz')], asof_ms: NOW, stale_sec: 2700, refused: null }); return true; }
  if (p === '/api/v1/places') { json(res, 200, { places: [home, work, school] }); return true; }
  if (p === '/api/v1/place-alerts') { json(res, 200, alerts); return true; }
  if (p === '/api/v1/smart-alerts' && req.method === 'GET') { json(res, 200, smart); return true; }
  if (p === '/api/v1/smart-alerts' && req.method === 'PUT') {
    const d = B; puts.push(d);
    if (d.opt !== undefined) (smart.opts[d.person] ??= {})[d.kind] = d.opt;
    if (d.on !== undefined) {
      const pid = d.place_id ?? null;
      smart.on = smart.on.filter((r) => !(r.person === d.person && r.kind === d.kind && r.place_id === pid)).concat(d.on ? [{ person: d.person, kind: d.kind, place_id: pid }] : []);
    }
    json(res, 200, smart); return true;
  }
  if (p.startsWith('/api/v1/tiles')) { res.writeHead(404); res.end(); return true; }
  return false;
};
const seed = () => {
  const d = mkSmart('devon', [{ key: 'vida', name: 'Vida Swartz', self: false }, { key: 'miley', name: 'Miley', self: false }, { key: 'devon', name: 'Devon Swartz', self: true }]);
  d.on = [{ person: 'miley', kind: 'eta', place_id: 'home' }, { person: 'miley', kind: 'late', place_id: null }];
  d.opts = { miley: { eta: '10', late: '21:30' } };
  return d;
};
const devonSmart = seed();
const T = await startMock('web', { surfaces: ['people', 'apps', 'media'], extra: mkExtra(devonSmart) });
const T2 = await startMock('web', { surfaces: ['media', 'people'], extra: mkExtra(mkSmart('vida', [{ key: 'devon', name: 'Devon Swartz', self: false }, { key: 'vida', name: 'Vida Swartz', self: true }])) });
const browser = await chromium.launch();
const errors = []; let fails = 0;
const check = (n, ok, d = '') => { if (!ok) fails++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  — ' + d : ''}`); };
const hashOf = (page) => page.evaluate(() => location.hash);
const overflow = (page) => page.evaluate(() => [...document.querySelectorAll('#view-smart label,#view-smart .pa-row,#view-smart .sa-opts')].filter((e) => e.scrollWidth > e.clientWidth + 1).length);
const small = (page) => page.evaluate(() => [...document.querySelectorAll('#view-smart input,#view-smart select,#view-smart button:not(.back)')]  /* .back is the shared .chead button, as on Place alerts */
  .map((e) => (e.type === 'checkbox' ? e.closest('label') : e)).filter((e) => e.getBoundingClientRect().height < 44).map((e) => e.outerHTML.slice(0, 60)));

for (const [name, opts] of [['phone', { ...devices['iPhone 14'], browserName: undefined, defaultBrowserType: undefined }], ['desktop', { viewport: { width: 1440, height: 900 } }]]) {
  const ctx = await browser.newContext(opts);
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
  Object.assign(devonSmart, seed());
  await page.goto(T.url + '/#map/alerts'); await page.waitForSelector('.palerts', { timeout: 8000 }); await page.waitForTimeout(400);
  check(`${name}: Place alerts has a Smart alerts row`, await page.locator('#view-alerts [data-smart]').isVisible());
  await page.locator('#view-alerts [data-smart]').scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${out}/smart-alerts-${name}-01-entry.png` });
  await page.click('#view-alerts [data-smart]'); await page.waitForSelector('.sa-card'); await page.waitForTimeout(300);
  check(`${name}: opens #map/smart, Map tab lit`, (await hashOf(page)) === '#map/smart' && (await page.locator('#tabs button.sel').innerText()).trim() === 'Map', await hashOf(page));
  check(`${name}: stored switches show`, (await page.locator('#view-smart input[type=checkbox]:checked').count()) === 2);
  check(`${name}: nothing overflows`, (await overflow(page)) === 0, String(await overflow(page)));
  check(`${name}: every control is ≥ 44px tall`, (await small(page)).length === 0, (await small(page)).join(' | '));
  await page.screenshot({ path: `${out}/smart-alerts-${name}-02-screen.png`, fullPage: true });
  const n0 = puts.length;
  await page.click('[data-sa="vida"][data-kind="eta"][data-place="home"]'); await page.waitForTimeout(300);
  check(`${name}: a switch saves through the API`, puts.length === n0 + 1 && puts.at(-1).person === 'vida' && puts.at(-1).kind === 'eta' && puts.at(-1).place_id === 'home' && puts.at(-1).on === true, JSON.stringify(puts.at(-1)));
  await page.selectOption('select[data-sopt="quiet"][data-sa="vida"]', '120'); await page.waitForTimeout(300);
  check(`${name}: a picker saves through the API`, puts.at(-1).kind === 'quiet' && puts.at(-1).opt === '120', JSON.stringify(puts.at(-1)));
  check(`${name}: repainted from the answer`, await page.locator('select[data-sopt="quiet"][data-sa="vida"]').inputValue() === '120');
  await page.click('#view-smart [data-back]'); await page.waitForSelector('#view-alerts .palerts'); await page.waitForTimeout(200);
  check(`${name}: Back returns to Place alerts`, (await hashOf(page)) === '#map/alerts');
  await page.goto(T.url + '/#map/smart'); await page.waitForSelector('.sa-card'); await page.waitForTimeout(200);
  check(`${name}: deep link #map/smart works`, await page.locator('#view-smart').isVisible());
  await ctx.close();
}

{ // Vida: surfaces home, media, people only — still sees her own Map settings.
  const ctx = await browser.newContext({ ...devices['iPhone 14'], browserName: undefined, defaultBrowserType: undefined });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`vida: ${e.message}`));
  await page.goto(T2.url + '/#map/alerts'); await page.waitForSelector('.palerts', { timeout: 8000 });
  await page.click('#view-alerts [data-smart]'); await page.waitForSelector('.sa-card'); await page.waitForTimeout(300);
  const txt = await page.locator('#view-smart').innerText();
  check('vida: the screen opens and loads, You listed', /You/.test(txt) && !/Could not load/.test(txt));
  await page.screenshot({ path: `${out}/smart-alerts-vida-02-screen.png`, fullPage: true });
  await ctx.close();
}
check('no page errors', errors.length === 0, errors.join('; '));
await browser.close(); T.close?.(); T2.close?.();
process.exit(fails ? 1 : 0);
