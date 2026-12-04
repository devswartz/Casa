// Renders PHOTO AVATARS on the Map against a mocked API: photo pins (the
// supplied art as it is: no CSS ring or border), the tight stack at one spot, a driving pin with its
// badge and speed, a stale (grey) pin, a photo that fails to load falling back
// to the emoji, the rows, and the chooser's Photo row (pick, upload, remove).
//
//   PLAYWRIGHT=/path/to/playwright/index.mjs node tools/map-render/avatars-shots.mjs <portraits dir> [outdir]
//
// <portraits dir> holds devon.jpg, vida.jpg, miley.jpg (NEVER the repo: it is
// public). They go through the real processing (dist/avatars.js, so run
// `npm run build` first) and the mock serves the results.
const { chromium, devices } = await import(process.env.PLAYWRIGHT || 'playwright');
const { startMock } = await import('../movies-render/mock.mjs');
const { processPhoto } = await import('../../dist/avatars.js');
const { readFileSync, mkdirSync } = await import('node:fs');
const { join } = await import('node:path');

const src = process.argv[2];
const out = process.argv[3] || '/tmp/map-avatars-shots';
if (!src) { console.error('usage: avatars-shots.mjs <portraits dir> [outdir]'); process.exit(2); }
mkdirSync(out, { recursive: true });
const files = {};
for (const k of ['devon', 'vida', 'miley']) {
  const r = await processPhoto(readFileSync(join(src, `${k}.jpg`)));
  files[k] = { map: r.map, full: r.full, v: 1 };
}
const originals = { ...files };
const row = (k) => (files[k] ? { v: files[k].v, on: true, map: `/api/v1/people/${k}/photo?size=map&v=${files[k].v}`, full: `/api/v1/people/${k}/photo?size=full&v=${files[k].v}` } : null);

const NOW = Date.parse('2026-12-04T15:10:00-06:00');
const LAT = 41.5, LON = -90.5;
const places = [{ id: 'home', name: 'Home', lat: LAT, lon: LON, radius_m: 100, icon: 'home', ha_zone: 'zone.home', badge: 'home' },
  { id: 'work', name: 'Work', lat: LAT + 0.02, lon: LON - 0.03, radius_m: 150, icon: 'work', badge: 'work' }];
const person = (key, name, o = {}) => ({ key, name, kind: 'person', locate: true, state: 'home', place_id: 'home', place_name: 'Home',
  since_ms: NOW - 3_600_000, lat: LAT, lon: LON, accuracy: 6, distance_m: 0, bearing: 'N', battery: 76, battery_state: 'not_charging',
  geocode: null, last_ms: NOW - 40_000, speed_mps: null, speed_src: null, stale: false, gap: false, source: 'casa:ios', is_me: false,
  icon: null, ring: null, can_icon: true, can_pause: true, paused: null, can_status: false, can_clear_status: true,
  fun: { status: null, auto: null, streaks: [], homecoming: null }, photo: row(key), ...o });
let scene = 'stack';
const broken = new Set();
const peopleNow = () => {
  const devon = person('devon', 'Devon Swartz', { is_me: true, can_status: true, icon: { id: 'cool', emoji: '😎', label: 'Cool' }, ring: { key: 'sky', hue: '200 85%' }, photo: row('devon') });
  const vida = person('vida', 'Vida Swartz', { icon: { id: 'unicorn', emoji: '🦄', label: 'Unicorn' }, ring: { key: 'pink', hue: '322 60%' }, photo: row('vida') });
  const miley = person('miley', 'Miley', { kind: 'tracker', locate: false, can_pause: false, icon: { id: 'dog', emoji: '🐶', label: 'Dog' }, ring: { key: 'amber', hue: '42 92%' }, photo: row('miley') });
  if (scene === 'apart') {
    Object.assign(devon, { state: 'away', place_id: null, place_name: null, lat: LAT + 0.012, lon: LON - 0.02, speed_mps: 24, speed_src: 'gps',
      fun: { status: null, auto: { emoji: '🚗', text: 'Driving', auto: true }, streaks: [], homecoming: null } });
    Object.assign(vida, { place_id: 'work', place_name: 'Work', state: 'away', lat: LAT + 0.02, lon: LON - 0.03 });
    Object.assign(miley, { last_ms: NOW - 3 * 3_600_000, stale: true });
  }
  for (const p of [devon, vida, miley]) if (broken.has(p.key) && p.photo) p.photo = { ...p.photo, map: p.photo.map.replace('photo?', 'photo-missing?') };
  return [devon, vida, miley];
};
const writes = [];
const T = await startMock('web', { surfaces: ['people', 'apps', 'media'], extra: async ({ req, res, p, u, B, json }) => {
  if (p === '/api/v1/people') { json(res, 200, { people: peopleNow(), asof_ms: NOW, stale_sec: 2700, refused: null, presence_fault: null }); return true; }
  if (p === '/api/v1/places') { json(res, 200, { places }); return true; }
  if (p === '/api/v1/people/icons') { const { catalog } = await import('../../dist/person-icons.js'); json(res, 200, catalog()); return true; }
  const m = /^\/api\/v1\/people\/([^/]+)\/(photo|photo-missing|icon)$/.exec(p);
  if (m) {
    const [, k, what] = m;
    if (what === 'photo-missing') { res.writeHead(404); res.end(); return true; }
    if (what === 'photo' && req.method === 'GET') {
      const f = files[k]; if (!f) { res.writeHead(404); res.end(); return true; }
      res.writeHead(200, { 'content-type': 'image/webp', 'cache-control': 'private, no-cache' }); res.end(u.searchParams.get('size') === 'full' ? f.full : f.map); return true;
    }
    writes.push({ method: req.method, url: p, ...B });
    if (what === 'photo' && req.method === 'PUT') { files[k] = { ...originals[k], v: (files[k]?.v || 1) + 1 }; json(res, 200, { key: k, photo: row(k) }); return true; }
    if (what === 'photo' && req.method === 'DELETE') { delete files[k]; json(res, 200, { key: k, photo: null, had: true }); return true; }
    if (what === 'icon') { json(res, 200, { key: k, icon: B.icon ? { id: B.icon, emoji: '🦊', label: 'x' } : null, ring: null, photo: row(k) && { ...row(k), on: B.photo !== false } }); return true; }
  }
  if (/\/api\/v1\/people\/[^/]+\/timeline/.test(p)) { json(res, 200, { visits: [], track: [], truncated: false }); return true; }
  if (p === '/api/v1/fun') { json(res, 200, { mode: 'off' }); return true; }
  if (p.startsWith('/api/v1/tiles')) { res.writeHead(404); res.end(); return true; }
  return false;
} });

const browser = await chromium.launch();
let fails = 0;
const check = (n, ok, d = '') => { if (!ok) fails++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  — ' + d : ''}`); };

for (const [label, ctxOpts] of [
  ['phone', { ...devices['iPhone 14'], browserName: undefined, defaultBrowserType: undefined }],
  ['desktop', { viewport: { width: 1440, height: 900 } }],
]) {
  scene = 'stack'; broken.clear();
  const ctx = await browser.newContext({ ...ctxOpts, timezoneId: 'America/Chicago' });
  const page = await ctx.newPage();
  await page.clock.setFixedTime(NOW);
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  const shot = (n) => page.screenshot({ path: `${out}/avatars-${label}-${n}.png` });
  const pinShot = async (n) => {
    const box = await page.locator('.people-mk').first().boundingBox();
    if (box) await page.screenshot({ path: `${out}/avatars-${label}-${n}-zoom.png`, clip: { x: Math.max(0, box.x - 90), y: Math.max(0, box.y - 50), width: 260, height: 140 } });
  };
  await page.goto(T.url + '/#map'); await page.waitForSelector('.map-rows', { timeout: 8000 }); await page.waitForTimeout(900);
  const loaded = () => page.evaluate(() => [...document.querySelectorAll('.people-mk b.pho img')].map((i) => i.complete && i.naturalWidth));
  check(`${label}: three photo pins, every image loaded`, (await loaded()).filter(Boolean).length === 3, JSON.stringify(await loaded()));
  const deco = await page.evaluate(() => [...document.querySelectorAll('.people-mk b.pho')].map((b) => { const c = getComputedStyle(b); return `${c.borderTopWidth}/${c.borderRadius}/${getComputedStyle(b.querySelector('img')).objectFit}`; }));
  check(`${label}: no CSS ring or clipping on the photo, drawn whole`, deco.length === 3 && deco.every((d) => d === '0px/0px/contain'), deco.join(' '));
  const xs = await page.evaluate(() => [...document.querySelectorAll('.leaflet-marker-icon .people-mk')].map((e) => Math.round(e.getBoundingClientRect().left)).sort((a, b) => a - b));
  check(`${label}: all three at Home stack tightly (16 px apart)`, xs.length === 3 && xs[1] - xs[0] === 16 && xs[2] - xs[1] === 16, xs.join(','));
  check(`${label}: rows draw the photos`, (await page.locator('.map-row .people-av.pho img').count()) === 3);
  await shot('01-stack-at-home'); await pinShot('01-stack');

  scene = 'apart';
  await page.reload(); await page.waitForSelector('.map-rows'); await page.waitForTimeout(900);
  check(`${label}: Devon's photo pin drives (badge + speed in the label)`, (await page.locator('.people-mk.pho.fun-drive').count()) === 1
    && /mph/.test(await page.locator('.map-cuff.go').first().innerText().catch(() => '')));
  check(`${label}: Miley's stale photo pin is grey`, (await page.locator('.people-mk.pho.old').count()) === 1);
  check(`${label}: the pet keeps its paw badge on a photo`, (await page.locator('.people-mk.pho.pet .mk-badge.pet').count()) === 1);
  await shot('02-apart-driving-stale');

  broken.add('vida');
  await page.reload(); await page.waitForSelector('.map-rows'); await page.waitForTimeout(1200);
  const vidaPin = await page.evaluate(() => [...document.querySelectorAll('.leaflet-marker-icon')].map((e) => e.innerHTML).find((h) => /🦄/.test(h)) || '');
  check(`${label}: a photo that fails falls back to the emoji`, /class="people-mk[^"]*\bemo\b/.test(vidaPin) && !/<img/.test(vidaPin), vidaPin.slice(0, 120));
  check(`${label}: no broken-image box anywhere`, (await page.evaluate(() => [...document.querySelectorAll('img[data-pho]')].filter((i) => i.complete && !i.naturalWidth).length)) === 0);
  await shot('03-broken-photo-fallback');
  broken.clear();

  // The chooser.
  scene = 'stack';
  await page.reload(); await page.waitForSelector('.map-rows'); await page.waitForTimeout(800);
  await page.click('[data-map-person="devon"]'); await page.waitForTimeout(400);
  await page.click('[data-map-iconfor="devon"]'); await page.waitForSelector('.mi-sheet'); await page.waitForTimeout(500);
  check(`${label}: chooser opens with the Photo row first, photo on`, (await page.locator('.mi-body > .mi-photo').count()) === 1 && (await page.locator('.mi-phtile.on img').count()) === 1);
  check(`${label}: preview shows the photo pin`, (await page.locator('#mi-preview .people-mk.pho img').count()) === 2);
  await shot('04-chooser-photo-on');
  await page.click('.mi-ic >> nth=0'); await page.waitForTimeout(200);
  check(`${label}: picking an icon turns the photo off in the preview`, (await page.locator('#mi-preview .people-mk.pho').count()) === 0 && (await page.locator('.mi-phtile.on').count()) === 0);
  await shot('05-chooser-icon-picked');
  await page.click('[data-mi-photo]'); await page.waitForTimeout(200);
  await page.click('[data-mi-save]'); await page.waitForTimeout(400);
  const w = writes.filter((x) => /icon$/.test(x.url)).at(-1);
  check(`${label}: Save sends photo:true`, w && w.photo === true, JSON.stringify(w));
  // Upload through the file input.
  await page.click('[data-map-iconfor="devon"]').catch(async () => { await page.click('[data-map-person="devon"]'); await page.click('[data-map-iconfor="devon"]'); });
  await page.waitForSelector('.mi-sheet');
  await page.setInputFiles('[data-mi-upload]', join(src, 'devon.jpg')); await page.waitForTimeout(1200);
  const up = writes.filter((x) => x.method === 'PUT' && /photo$/.test(x.url)).at(-1);
  check(`${label}: upload shrinks to JPEG and PUTs the bytes`, up && up.type === 'image/jpeg' && up.bytes > 1000 && up.bytes < 1_500_000, JSON.stringify(up));
  await page.click('[data-mi-photodel]'); await page.waitForTimeout(500);
  check(`${label}: Remove deletes it and the row offers Add photo`, writes.some((x) => x.method === 'DELETE') && /Add photo/.test(await page.locator('.mi-photo').innerText()));
  await shot('06-chooser-no-photo');
  check(`${label}: no page errors`, errors.length === 0, errors.join('; '));
  Object.assign(files, originals);  // the next context starts from the same three
  await ctx.close();
}
await browser.close();
T.close?.();
console.log(fails ? `${fails} FAILED` : 'all passed', '→', out);
process.exit(fails ? 1 : 0);
