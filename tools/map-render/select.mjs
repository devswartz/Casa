// The person card: tap opens a peek, others stay on the map, swipe down closes and the map goes back.
//   node tools/map-render/select.mjs [outdir]     needs `playwright` resolvable (WebKit, iPhone 14).
import { webkit, devices } from 'playwright';
import { startMock } from '../movies-render/mock.mjs';

const out = process.argv[2] || '/tmp';
const NOW = Date.now(), LAT = 41.5, LON = -90.5, M = 111_194.9;
const home = { id: 'home', name: 'Home', lat: LAT, lon: LON, radius_m: 150, icon: 'home', ha_zone: 'zone.home' };
const person = (key, name, o = {}) => ({ key, name, kind: 'person', locate: true, state: 'away', place_id: null, place_name: null,
  since_ms: NOW - 3_600_000, lat: LAT, lon: LON, accuracy: 6, distance_m: 0, bearing: 'N', battery: 76, battery_state: 'not_charging',
  geocode: null, last_ms: NOW - 40_000, speed_mps: null, speed_src: null, stale: false, gap: false, source: 'casa:ios', is_me: false, ...o });
const people = () => [
  person('devon', 'Devon Swartz', { is_me: true, lat: LAT + 350 / M, lon: LON + 0.0015, distance_m: 400 }),
  person('vida', 'Vida Swartz', { place_id: 'work', place_name: "Vida's Work", lat: LAT + 520 / M, lon: LON - 0.004, distance_m: 600, battery: 18, speed_mps: 15 }),
  person('miley', 'Miley', { kind: 'pet', locate: false, lat: LAT + 330 / M, lon: LON - 0.0012, distance_m: 300, source: 'tractive' }),
];
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4/5/hPwAIAgL/4d1j8wAAAABJRU5ErkJggg==', 'base64');
const T = await startMock('web', { surfaces: ['people'], extra: async ({ res, p, json }) => {
  if (p === '/api/v1/people') { json(res, 200, { people: people(), asof_ms: NOW, stale_sec: 2700, refused: null }); return true; }
  if (p === '/api/v1/places') { json(res, 200, { places: [home] }); return true; }
  if (/^\/api\/v1\/people\/[^/]+\/timeline/.test(p)) { json(res, 200, { visits: [], track: [], truncated: false }); return true; }
  if (p.startsWith('/api/v1/tiles')) { res.writeHead(200, { 'content-type': 'image/png' }); res.end(PNG); return true; }
  return false;
} });
const browser = await webkit.launch();
const ctx = await browser.newContext({ ...devices['iPhone 14'] });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => { errors.push(e.message); console.log('pageerror', e.message); });
page.on('console', (m) => { if (m.type() === 'error') console.log('console', m.text()); });
let fails = 0;
const check = (n, ok, d = '') => { if (!ok) fails++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  — ' + d : ''}`); };
const shot = (n) => page.screenshot({ path: `${out}/map-card-${n}.png` });
const pos = async (key) => page.evaluate((key) => {
  const r = [...document.querySelectorAll('.leaflet-marker-icon')].find((e) => e.querySelector(`.people-mk`) && e.innerText.includes(key))?.getBoundingClientRect();
  return r ? { x: Math.round(r.x), y: Math.round(r.y) } : null;
}, key);
const same = (a, b) => a && b && Math.abs(a.x - b.x) < 4 && Math.abs(a.y - b.y) < 4;
const swipe = async (dy, steps = 8) => {
  const h = await page.locator('#map-handle .map-grab').boundingBox();
  if (!h) { console.log('NOGRAB', await page.evaluate(() => ({hash: location.hash, html: document.querySelector('#map-handle')?.innerHTML.slice(0, 200), dock: document.querySelector('#map-dock').getBoundingClientRect().toJSON()}))); await page.screenshot({ path: out + '/nograb.png' }); }
  const x = h.x + h.width / 2, y = h.y + h.height / 2;
  await page.mouse.move(x, y); await page.mouse.down();
  for (let i = 1; i <= steps; i++) { await page.mouse.move(x, y + (dy * i) / steps); await page.waitForTimeout(40); }
  await page.mouse.up(); await page.waitForTimeout(700);
};
const tapMarker = async (name) => {
  const el = page.locator('.leaflet-marker-icon', { hasText: name }).first();
  const b = await el.boundingBox();
  await page.mouse.click(b.x + 22, b.y + 20);
  await page.waitForTimeout(1100);
};

await page.goto(T.url + '/#map');
await page.waitForSelector('.map-dock', { timeout: 8000 }); await page.waitForTimeout(4500);
const before = { d: await pos('Devon'), v: await pos('Vida'), m: await pos('Miley') };
await shot('01-list');

await tapMarker('Vida');
check('tap a pin opens the card', (await page.locator('#map-handle .map-head').innerText()).includes('Vida'));
check('no Following bar', (await page.locator('.map-follow, [data-map-unfollow]').count()) === 0);
check('other people stay on the map', (await pos('Devon')) && (await pos('Miley')));
check('exactly one selected pin', (await page.locator('.people-mk.sel').count()) === 1);
const dockBox = await page.locator('#map-dock').boundingBox(), vp = page.viewportSize();
const vv = await pos('Vida');
check('pin sits above the sheet', vv && vv.y + 44 < dockBox.y, JSON.stringify({ vv, dockY: dockBox.y }));
check('peek: shows name, place, age, battery, speed', /Vida/.test(await page.locator('.map-head').innerText()) && /18%/.test(await page.locator('.map-head').innerText()) && /mph/.test(await page.locator('.map-head').innerText()), (await page.locator('.map-head').innerText()).replace(/\n/g, ' | '));
check('Close button is at least 44px', (await page.locator('.map-cardclose').boundingBox()).height >= 44);
await shot('02-peek');

await swipe(-120);
check('swipe up shows the full card', (await page.locator('#map-dock').boundingBox()).height > 200 && await page.evaluate(() => document.querySelector('.mapui').dataset.card) === 'full');
await shot('03-full');
await swipe(60);
check('short swipe down from full steps to peek', await page.evaluate(() => document.querySelector('.mapui').dataset.card) === 'peek');

await tapMarker('Miley');
check('tapping another person switches without closing', (await page.locator('.map-head').innerText()).includes('Miley') && (await page.locator('.mapui[data-card]').count()) === 1);
await shot('04-miley');

await swipe(140);
await page.waitForTimeout(600);
check('swipe down dismisses (list is back)', !(await page.locator('.map-head').count()));
const after = { d: await pos('Devon'), v: await pos('Vida'), m: await pos('Miley') };
check('map restored to how it was', same(before.d, after.d) && same(before.v, after.v), JSON.stringify({ before, after }));
await shot('05-restored');

await tapMarker('Vida');
const prePan = await pos('Devon');
await page.mouse.move(200, 250); await page.mouse.down(); await page.mouse.move(120, 300, { steps: 6 }); await page.mouse.up();
await page.waitForTimeout(500);
await page.waitForTimeout(1500); const panned = await pos('Devon'); 
await page.click('.map-cardclose'); await page.waitForTimeout(900);
check('Close after panning leaves the map where you put it', same(panned, await pos('Devon')) && !same(before.d, await pos('Devon')), JSON.stringify({ before: before.d, panned, now: await pos('Devon') }));

await page.click('[data-map-person="vida"]'); await page.waitForTimeout(1100);
check('a list row opens the same card', (await page.locator('.map-head').innerText()).includes('Vida'));
await page.mouse.click(30, 250); await page.waitForTimeout(900);
check('tap on the bare map closes the card', !(await page.locator('.map-head').count()));
await page.click('[data-map-person="vida"]'); await page.waitForTimeout(1100);
await tapMarker('Vida');
await page.waitForTimeout(500);
check('tapping the same person again closes it', !(await page.locator('.map-head').count()));
check('no page errors', errors.length === 0, errors.join('; '));
await browser.close(); T.close?.();
process.exit(fails ? 1 : 0);
