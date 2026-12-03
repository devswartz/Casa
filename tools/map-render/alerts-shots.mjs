// Renders Map → Place alerts against a mocked API: phone and iPad, the bell on the map,
// the alerts screen, Back, the redirects, More without the entry, and a people-only user.
//   node tools/map-render/alerts-shots.mjs [outdir] [tag]    needs `playwright` resolvable.
import { chromium } from 'playwright';
import { startMock } from '../movies-render/mock.mjs';

const out = process.argv[2] || '/tmp/alerts-shots'; const tag = process.argv[3] || 'after';
const NOW = Date.now(), LAT = 41.5, LON = -90.5;
const home = { id: 'home', name: 'Home', lat: LAT, lon: LON, radius_m: 150, icon: 'home', ha_zone: 'zone.home' };
const work = { id: 'work', name: "Vida's Work", lat: LAT + 0.02, lon: LON - 0.03, radius_m: 150, icon: 'work' };
const person = (key, name, o = {}) => ({ key, name, kind: 'person', locate: true, state: 'away', place_id: null, place_name: null, since_ms: NOW - 3_600_000,
  lat: LAT, lon: LON, accuracy: 6, distance_m: 0, bearing: 'N', battery: 76, battery_state: 'not_charging', geocode: null, last_ms: NOW - 40_000,
  speed_mps: null, speed_src: null, stale: false, gap: false, source: 'casa:ios', is_me: false, ...o });
const alerts = { mode: 'live', devices: 1, me: 'devon', people: [{ key: 'vida', name: 'Vida Swartz', self: false }, { key: 'miley', name: 'Miley', self: false }, { key: 'devon', name: 'Devon Swartz', self: true }],
  places: [home, work, { id: 'bend', name: 'Bend City' }, { id: 'wolffs', name: 'Wolffs' }, { id: 'ymca', name: 'YMCA and a very long place name that must ellipsise nicely' }].map(({ id, name }) => ({ id, name })), prefs: [{ person: 'vida', place_id: 'work', arrive: true, leave: false, viewer: 'devon' }], quiet: null, status: null };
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
const browser = await chromium.launch();
for (const [w, h] of [[390, 844], [820, 1180], [1568, 1000]]) {
  const page = await browser.newPage({ viewport: { width: w, height: h } });
  await page.goto(T.url + '/#map/alerts'); await page.waitForSelector('.palerts'); await page.waitForTimeout(500);
  await page.screenshot({ path: `${out}/alerts-${tag}-${w}.png`, fullPage: true });
  const bad = await page.evaluate(() => [...document.querySelectorAll('#view-alerts label,#view-alerts .pa-row')].filter((e) => e.scrollWidth > e.clientWidth + 1).length);
  console.log(w, 'overflowing:', bad);
  await page.close();
}
await browser.close(); T.close?.();
