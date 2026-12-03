// Renders Map → Place alerts against a mocked API: phone and iPad, the bell on the map,
// the alerts screen, Back, the redirects, More without the entry, and a people-only user.
//   node tools/map-render/alerts.mjs [outdir]    needs `playwright` resolvable.
import { chromium, devices } from 'playwright';
import { startMock } from '../movies-render/mock.mjs';

const out = process.argv[2] || '/home/agent/movies-tv/survey/screens';
const NOW = Date.now(), LAT = 41.5, LON = -90.5;
const home = { id: 'home', name: 'Home', lat: LAT, lon: LON, radius_m: 150, icon: 'home', ha_zone: 'zone.home' };
const work = { id: 'work', name: "Vida's Work", lat: LAT + 0.02, lon: LON - 0.03, radius_m: 150, icon: 'work' };
const person = (key, name, o = {}) => ({ key, name, kind: 'person', locate: true, state: 'away', place_id: null, place_name: null, since_ms: NOW - 3_600_000,
  lat: LAT, lon: LON, accuracy: 6, distance_m: 0, bearing: 'N', battery: 76, battery_state: 'not_charging', geocode: null, last_ms: NOW - 40_000,
  speed_mps: null, speed_src: null, stale: false, gap: false, source: 'casa:ios', is_me: false, ...o });
const alerts = { mode: 'live', devices: 1, me: 'devon', people: [{ key: 'vida', name: 'Vida Swartz', self: false }, { key: 'devon', name: 'Devon Swartz', self: true }],
  places: [home, work].map(({ id, name }) => ({ id, name })), prefs: [{ person: 'vida', place_id: 'work', arrive: true, leave: false, viewer: 'devon' }], quiet: null, status: null };
const puts = [];
const extra = async ({ req, res, p, B, json }) => {
  if (p === '/api/v1/people') { json(res, 200, { people: [person('devon', 'Devon Swartz', { is_me: true }), person('vida', 'Vida Swartz', { place_id: 'work', place_name: "Vida's Work", lat: LAT + 0.02, lon: LON - 0.03 })], asof_ms: NOW, stale_sec: 2700, refused: null }); return true; }
  if (p === '/api/v1/places') { json(res, 200, { places: [home, work] }); return true; }
  if (p === '/api/v1/place-alerts') { json(res, 200, alerts); return true; }
  if (p === '/api/v1/place-alerts/prefs' && req.method === 'PUT') {
    const d = B; puts.push(d);
    alerts.prefs = alerts.prefs.filter((r) => !(r.person === d.person && r.place_id === d.place_id)).concat(d.arrive || d.leave ? [{ ...d, viewer: 'devon' }] : []);
    json(res, 200, alerts); return true;
  }
  if (p.startsWith('/api/v1/tiles')) { res.writeHead(404); res.end(); return true; }
  return false;
};
const T = await startMock('web', { surfaces: ['people', 'apps', 'media'], extra });
const T2 = await startMock('web', { surfaces: ['media', 'people'], extra });   // Vida: home, media, people only
const browser = await chromium.launch();
const errors = []; let fails = 0;
const check = (n, ok, d = '') => { if (!ok) fails++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  — ' + d : ''}`); };
const hashOf = (page) => page.evaluate(() => location.hash);
const tabs = (page) => page.locator('#tabs button').allInnerTexts().then((a) => a.map((t) => t.trim()));

for (const [name, dev] of [['phone', devices['iPhone 14']], ['ipad', devices['iPad (gen 7)']]]) {
  const ctx = await browser.newContext({ ...dev, browserName: undefined, defaultBrowserType: undefined });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
  const shot = (n) => page.screenshot({ path: `${out}/alerts-map-${name}-${n}.png` });
  await page.goto(T.url + '/#map'); await page.waitForSelector('.map-rows', { timeout: 8000 }); await page.waitForTimeout(600);
  check(`${name}: bell on the map`, await page.locator('.map-acts [data-map-alerts]').isVisible());
  await shot('01-map-bell');
  await page.click('.map-acts [data-map-alerts]'); await page.waitForSelector('.palerts'); await page.waitForTimeout(300);
  check(`${name}: bell opens #map/alerts, Map tab lit`, (await hashOf(page)) === '#map/alerts' && (await page.locator('#tabs button.sel').innerText()).trim() === 'Map', await hashOf(page));
  check(`${name}: map hidden, alerts shown`, await page.locator('#view-alerts').isVisible() && !(await page.locator('#view-map').isVisible()));
  const n0 = puts.length;
  await page.click('[data-place="home"][data-kind="leave"]'); await page.waitForTimeout(300);
  check(`${name}: a toggle saves through the API`, puts.length === n0 + 1 && puts.at(-1).person === 'vida' && puts.at(-1).place_id === 'home', JSON.stringify(puts.at(-1)));
  await shot('02-alerts');
  await page.click('#view-alerts [data-back]'); await page.waitForSelector('.map-rows'); await page.waitForTimeout(300);
  check(`${name}: Back returns to the map`, (await hashOf(page)) === '#map' && await page.locator('#view-map').isVisible());
  await page.click('[data-map-places]'); await page.waitForSelector('.map-set'); await page.waitForTimeout(300);
  check(`${name}: Places sheet has a Place alerts row`, await page.locator('.map-set [data-map-alerts]').isVisible());
  await shot('03-places-sheet');
  await page.click('.map-set [data-map-alerts]'); await page.waitForSelector('.palerts'); await page.waitForTimeout(200);
  check(`${name}: the row opens it too`, (await hashOf(page)) === '#map/alerts');
  await page.goto(T.url + '/#alerts'); await page.waitForSelector('.palerts'); await page.waitForTimeout(300);
  check(`${name}: old #alerts lands in the Map section`, (await hashOf(page)) === '#map/alerts' && (await page.locator('#tabs button.sel').innerText()).trim() === 'Map', await hashOf(page));
  await page.click('#view-alerts [data-back]'); await page.waitForSelector('.map-rows');
  check(`${name}: Back from a deep link still reaches the map`, (await hashOf(page)) === '#map');
  await page.goto(T.url + '/#map'); await page.waitForSelector('.map-rows');   // the arrival push: casa://map
  check(`${name}: casa://map (arrival push) lands on the map`, (await hashOf(page)) === '#map' && await page.locator('#view-map').isVisible());
  await page.click('#tabs [data-view="apps"]'); await page.waitForTimeout(500);
  const more = await page.locator('#view-apps').innerText();
  check(`${name}: More has no Place alerts entry`, !/place alerts/i.test(more), more.replace(/\n/g, ' | ').slice(0, 120));
  await shot('04-more');
  await ctx.close();
}

{ // Vida: surfaces home, media, people only
  const ctx = await browser.newContext({ ...devices['iPhone 14'], browserName: undefined, defaultBrowserType: undefined });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`vida: ${e.message}`));
  await page.goto(T2.url + '/#map'); await page.waitForSelector('.map-rows', { timeout: 8000 }); await page.waitForTimeout(500);
  const t = await tabs(page);
  check('vida: tabs are Home, Map, Media only (no More)', t.join(',') === 'Home,Map,Media', t.join(','));
  await page.click('.map-acts [data-map-alerts]'); await page.waitForSelector('.palerts'); await page.waitForTimeout(300);
  check('vida: the screen opens and loads', (await page.locator('.palerts').count()) > 0 && !/Could not load/.test(await page.locator('#view-alerts').innerText()));
  await page.screenshot({ path: `${out}/alerts-map-vida-02-alerts.png` });
  await page.click('#view-alerts [data-back]'); await page.waitForSelector('.map-rows');
  check('vida: Back returns to the map', (await hashOf(page)) === '#map');
  await ctx.close();
}
check('no page errors', errors.length === 0, errors.join('; '));
await browser.close(); T.close?.(); T2.close?.();
process.exit(fails ? 1 : 0);
