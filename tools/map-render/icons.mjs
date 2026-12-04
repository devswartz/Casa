// Renders the Map tab's person icons and the icon chooser against a mocked API,
// at phone and desktop widths, with fake street and satellite tiles.
//   node tools/map-render/icons.mjs [outdir]     needs `playwright` resolvable (or PLAYWRIGHT=/path/to/playwright/index.mjs)
// Markers: floating glyphs (no disc/ring), states stale / selected / paused /
// pet / driving / initials. Chooser: for yourself, and for the dog (Suggested =
// dogs first), with the person switcher. The card's "Change icon". People & icons.
const { chromium, devices } = await import(process.env.PLAYWRIGHT || 'playwright');
const { startMock } = await import('../movies-render/mock.mjs');

const out = process.argv[2] || '/tmp/map-icons-shots';
const NOW = Date.now();
const LAT = 41.5, LON = -90.5, MLAT = 111_194.9;
const home = { id: 'home', name: 'Home', lat: LAT, lon: LON, radius_m: 150, icon: 'home', ha_zone: 'zone.home' };
const work = { id: 'work', name: 'Work', lat: LAT + 0.02, lon: LON - 0.03, radius_m: 150, icon: 'work', ha_zone: null };
const { catalog } = await import('../../dist/person-icons.js');
const C = catalog();
const ic = (id) => { const i = C.icons.find((x) => x.id === id); return { id: i.id, emoji: i.emoji, label: i.label }; };
const rg = (key) => { const r = C.rings.find((x) => x.key === key); return { key: r.key, hue: r.hue }; };
const person = (key, name, o = {}) => ({ key, name, kind: 'person', locate: true, state: 'away', place_id: null, place_name: null,
  since_ms: NOW - 3_600_000, lat: LAT, lon: LON, accuracy: 6, distance_m: 0, bearing: 'N', battery: 76, battery_state: 'not_charging',
  geocode: null, last_ms: NOW - 40_000, speed_mps: null, speed_src: null, stale: false, gap: false, source: 'casa:ios', is_me: false,
  icon: null, ring: null, can_icon: true, can_pause: true, paused: null, ...o });
const ICONS0 = () => ({ devon: { icon: ic('fox'), ring: rg('coral') }, vida: { icon: ic('unicorn'), ring: rg('violet') },
  miley: { icon: ic('dog'), ring: rg('amber') }, sam: { icon: ic('rocket'), ring: null }, nana: { icon: null, ring: rg('teal') } });
let icons = ICONS0();
const peopleNow = () => [
  person('devon', 'Devon Swartz', { is_me: true, lat: LAT + 2600 / MLAT, lon: LON + 0.004, distance_m: 2600, speed_mps: 24.6, speed_src: 'reported', last_ms: NOW - 20_000, ...icons.devon }),
  person('vida', 'Vida Swartz', { place_id: 'home', place_name: 'Home', state: 'home', last_ms: NOW - 4 * 60_000, ...icons.vida }),
  person('miley', 'Miley', { kind: 'tracker', locate: false, can_pause: false, place_id: 'home', place_name: 'Home', state: 'home',
    lat: LAT + 0.00004, lon: LON + 0.00003, last_ms: NOW - 9 * 60_000, battery: 64, ...icons.miley }),
  person('nana', 'Nana', { lat: LAT - 0.011, lon: LON - 0.016, distance_m: 1800, stale: true, last_ms: NOW - 5 * 3_600_000, ...icons.nana }),
  person('sam', 'Sam', { lat: LAT - 0.004, lon: LON + 0.019, distance_m: 1700, paused: { since_ms: NOW - 1_800_000, until_ms: null, by: 'sam' },
    last_ms: NOW - 1_800_000, ...icons.sam }),
];

/* Fake tiles: a pale street map and a dark "satellite", as SVG, so the shots
   show the markers on both kinds of background without any network. */
const street = (x, y) => `<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256"><rect width="256" height="256" fill="#ece8e0"/>
  <rect x="${(x * 37) % 140}" y="${(y * 53) % 140}" width="90" height="70" fill="#cfe7c4"/>
  <path d="M0 ${60 + (x % 3) * 30}H256M${70 + (y % 4) * 30} 0V256" stroke="#fff" stroke-width="9"/>
  <path d="M0 200L256 ${120 + (x % 2) * 60}" stroke="#f6e7b5" stroke-width="11"/></svg>`;
const sat = (x, y) => `<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256"><rect width="256" height="256" fill="#2c3a24"/>
  <rect x="${(x * 31) % 150}" y="${(y * 47) % 150}" width="110" height="90" fill="#3e5230"/><rect x="${(y * 29) % 120}" y="${(x * 41) % 130}" width="80" height="70" fill="#4a4636"/>
  <path d="M0 ${70 + (x % 3) * 30}H256M${80 + (y % 4) * 25} 0V256" stroke="#8a8676" stroke-width="5"/></svg>`;

const puts = [];
const T = await startMock('web', { surfaces: ['people'], extra: async ({ req, res, p, B, json }) => {
  if (p === '/api/v1/people') { json(res, 200, { people: peopleNow(), asof_ms: NOW, stale_sec: 2700, refused: null }); return true; }
  if (p === '/api/v1/people/icons') { json(res, 200, C); return true; }
  const m = /^\/api\/v1\/people\/([^/]+)\/icon$/.exec(p);
  if (m && req.method === 'PUT') {
    puts.push({ key: m[1], ...B });
    const i = B.icon ? ic(B.icon) : null;
    const r = B.ring === undefined ? icons[m[1]].ring : B.ring ? rg(B.ring) : null;
    icons[m[1]] = { icon: i, ring: r };
    json(res, 200, { key: m[1], ...icons[m[1]] }); return true;
  }
  if (p === '/api/v1/places') { json(res, 200, { places: [home, work] }); return true; }
  if (/\/api\/v1\/people\/[^/]+\/timeline/.test(p)) { json(res, 200, { visits: [], track: [], truncated: false }); return true; }
  const t = /^\/api\/v1\/tiles\/(sat\/)?\d+\/(\d+)\/(\d+)\./.exec(p);
  if (t) { res.writeHead(200, { 'content-type': 'image/svg+xml' }); res.end((t[1] ? sat : street)(+t[2], +t[3])); return true; }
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
  icons = ICONS0();
  const ctx = await browser.newContext(ctxOpts);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  const shot = async (n) => { const f = `${out}/map-icons-${label}-${n}.png`; await page.screenshot({ path: f }); shots.push(f); };
  const open = async () => { await page.goto(T.url + '/#map'); await page.waitForSelector('.map-rows', { timeout: 8000 }); await page.waitForTimeout(900); };
  const fit = async () => { await page.$eval('[data-map-fit]', (b) => b.click()); await page.waitForTimeout(500); };

  await open();
  await fit();
  check(`${label}: five markers`, (await page.locator('.people-mk').count()) === 5);
  const paint = await page.$$eval('.people-mk', (els) => els.map((e) => {
    const cs = getComputedStyle(e);
    const r = e.getBoundingClientRect();
    return { bg: cs.backgroundColor, img: cs.backgroundImage, radius: cs.borderRadius, shadow: cs.boxShadow, w: Math.round(r.width), h: Math.round(r.height) };
  }));
  check(`${label}: no marker paints a disc or ring`, paint.every((x) => x.bg === 'rgba(0, 0, 0, 0)' && x.img === 'none' && x.radius === '0px' && x.shadow === 'none'), JSON.stringify(paint[0]));
  check(`${label}: every marker has a >=44 px hit box`, paint.every((x) => x.w >= 44 && x.h >= 44), paint.map((x) => `${x.w}x${x.h}`).join(' '));
  check(`${label}: states present (old, paused, pet, driving, initials)`,
    (await page.locator('.people-mk.old').count()) >= 1 && (await page.locator('.people-mk.paused .mk-badge.pause').count()) === 1
    && (await page.locator('.people-mk.pet .mk-badge.pet').count()) === 1 && (await page.locator('.people-mk.fun-drive').count()) === 1
    && (await page.locator('.people-mk b.ini').count()) === 1);
  check(`${label}: label carries name and speed`, /Devon\s*55 mph · /.test(await page.locator('.map-cuff.go').first().innerText().catch(() => '')));
  const xs = await page.$$eval('.people-mk', (els) => els.map((e) => Math.round(e.getBoundingClientRect().left)));
  check(`${label}: all markers at distinct x (Vida and Miley fanned out)`, new Set(xs).size === 5, xs.join(','));
  await shot('01-map-street');
  await page.$eval('[data-map-layer]', (b) => b.click()); await page.waitForTimeout(700);
  check(`${label}: satellite toggle intact`, (await page.getAttribute('#map-layer', 'aria-pressed')) === 'true');
  await shot('02-map-satellite');
  await page.$eval('[data-map-layer]', (b) => b.click()); await page.waitForTimeout(300);

  // Vida's card: selected marker (lift + glow) and Change icon.
  await page.click('[data-map-person="vida"]'); await page.waitForSelector('.map-head'); await page.waitForTimeout(700);
  check(`${label}: Vida's marker is selected`, (await page.locator('.people-mk.sel').count()) === 1);
  check(`${label}: admin sees Change icon on Vida's card`, (await page.locator('[data-map-iconfor="vida"]').count()) === 1);
  await shot('03-card-change-icon');

  // The chooser for yourself, from the corner button.
  await page.click('#map-myicon'); await page.waitForSelector('.mi-sheet'); await page.waitForTimeout(350);
  check(`${label}: title`, (await page.locator('#mi-title').innerText()) === 'Icon for Devon');
  check(`${label}: switcher lists the five`, (await page.locator('[data-mi-person]').count()) === 5);
  check(`${label}: Suggested first and on`, (await page.locator('.mi-chip').first().getAttribute('data-mi-cat')) === 'suggested'
    && (await page.locator('.mi-chip.on').getAttribute('data-mi-cat')) === 'suggested');
  const cell = await page.locator('.mi-ic').first().boundingBox();
  check(`${label}: grid cells >= 48 px`, cell.width >= 48 && cell.height >= 48, `${Math.round(cell.width)}x${Math.round(cell.height)}`);
  check(`${label}: preview on light and dark tiles`, (await page.locator('#mi-preview .mi-tile .people-mk').count()) === 2);
  await shot('04-chooser-self');
  // Scroll to the end of All: Save is still on screen.
  await page.click('[data-mi-cat="all"]'); await page.waitForTimeout(150);
  await page.$eval('#mi-body', (b) => { b.scrollTop = b.scrollHeight; });
  await page.waitForTimeout(150);
  const vp = page.viewportSize();
  const save = await page.locator('[data-mi-save]').boundingBox();
  check(`${label}: Save visible with the grid scrolled to the end`, save && save.y + save.height <= vp.height && save.y >= 0, JSON.stringify(save));
  const last = await page.locator('.mi-ic').last().boundingBox();
  const body = await page.locator('#mi-body').boundingBox();
  check(`${label}: last row not clipped`, last.y + last.height <= body.y + body.height + 1, `${last.y + last.height} vs ${body.y + body.height}`);
  await shot('05-chooser-self-all-scrolled');
  // Search, then keyboard: Enter in search goes to the grid, an arrow picks the next.
  await page.fill('#mi-q', 'rock'); await page.waitForTimeout(150);
  check(`${label}: search filters`, (await page.locator('[data-mi-icon]').count()) === 1);
  await page.fill('#mi-q', 'dog'); await page.waitForTimeout(150);
  await page.press('#mi-q', 'Enter'); await page.keyboard.press('ArrowRight'); await page.waitForTimeout(100);
  const picked = await page.locator('.mi-ic.on').getAttribute('data-mi-icon').catch(() => null);
  check(`${label}: arrow keys pick`, !!picked && picked !== 'fox', String(picked));
  check(`${label}: preview follows`, (await page.locator('#mi-preview').innerHTML()).includes(C.icons.find((i) => i.id === picked)?.emoji ?? '!'));
  await page.keyboard.press('Escape'); await page.waitForTimeout(200);
  check(`${label}: Esc closes`, (await page.locator('.mi-sheet').count()) === 0);
  check(`${label}: nothing saved on Esc`, !puts.some((x) => x.key === 'devon'));

  // The dog, from her card.
  await page.click('[data-map-person="miley"]').catch(async () => { await page.click('[data-map-back]').catch(() => {}); });
  await page.waitForTimeout(300);
  if (!(await page.locator('[data-map-iconfor="miley"]').count())) {
    await page.goto(T.url + '/#map'); await page.waitForSelector('.map-rows'); await page.waitForTimeout(600);
    await page.click('[data-map-person="miley"]'); await page.waitForTimeout(600);
  }
  check(`${label}: Change icon on the dog's card`, (await page.locator('[data-map-iconfor="miley"]').count()) === 1);
  await page.click('[data-map-iconfor="miley"]'); await page.waitForSelector('.mi-sheet'); await page.waitForTimeout(350);
  check(`${label}: chooser for Miley`, (await page.locator('#mi-title').innerText()) === 'Icon for Miley');
  const firstFour = await page.$$eval('#mi-grid [data-mi-icon]', (els) => els.slice(0, 4).map((e) => e.dataset.miIcon));
  check(`${label}: pet suggestions start with dogs`, firstFour.join() === 'dog,hound,poodle,guidedog', firstFour.join());
  await page.click('[data-mi-icon="hound"]'); await page.waitForTimeout(150);
  await shot('06-chooser-miley');
  await page.click('[data-mi-save]'); await page.waitForTimeout(700);
  check(`${label}: saved Miley's via PUT`, puts.some((x) => x.key === 'miley' && x.icon === 'hound'));
  check(`${label}: her marker is now the hound`, (await page.locator('.people-mk.pet').innerText()).includes('🐕'));

  // People & icons in Map settings.
  await page.goto(T.url + '/#map'); await page.waitForSelector('.map-rows'); await page.waitForTimeout(600);
  await page.click('[data-map-places]'); await page.waitForTimeout(300);
  check(`${label}: People & icons lists everyone`, (await page.locator('.mi-people [data-map-iconfor]').count()) === 5);
  await shot('07-people-and-icons');

  check(`${label}: no page errors`, errors.length === 0, errors.join('; '));
  await ctx.close();
}
await browser.close(); T.close?.();
console.log(shots.join('\n'));
process.exit(fails ? 1 : 0);
