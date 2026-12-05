// Renders Lab -> Library (Lab card, project grid, project page, every viewer,
// share page, loading and empty states) against the REAL store, thumbnailer
// and routes (dist/library*.js: real STEP conversion, real thumbnails) behind a
// mocked casa shell, at 390x844@2x and 1280x860, then a contact sheet.
//   npm run build && node tools/library-render/shots.mjs [outdir]   needs `playwright` resolvable.
import { chromium } from 'playwright';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import sharp from 'sharp';
import { startMock } from '../movies-render/mock.mjs';
import { Library } from '../../dist/library.js';
import { registerLibraryRoutes } from '../../dist/library-routes.js';
import { bracketStl, gearStl, pdf, photo, planDxf } from './samples.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const out = process.argv[2] || '/home/agent/shots-library-ui';
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });

const DAY = 86_400_000; let clock = Date.now() - 40 * DAY;
const lib = new Library({ dataDir: mkdtempSync(join(tmpdir(), 'lib-shots-')), now: () => clock });
const empty = new Library({ dataDir: mkdtempSync(join(tmpdir(), 'lib-empty-')) });
const put = async (daysAgo, buf, meta) => { clock = Date.now() - daysAgo * DAY; return lib.save(Readable.from([Buffer.from(buf)]), { saved_by: 'manager 3e1704af', ...meta }); };
const STEP = readFileSync(join(here, '../../test/fixtures/library/rounded-cube.step'));
// Kitchen: photos, a manual, a parts list
await put(30, await photo('kitchen'), { filename: 'kitchen-before.jpg', project: 'Kitchen refit', title: 'Before', note: 'The old units, for reference.' });
await put(26, await pdf(browser, 'Worktop quote', [['Oak worktop 3 m', '£420'], ['Cut-outs (sink, hob)', '£90'], ['Fitting', '£180'], ['Total', '£690']], '#7a4a2a'), { filename: 'worktop-quote.pdf', project: 'Kitchen refit', title: 'Worktop quote' });
await put(21, await photo('tile'), { filename: 'tiles.jpg', project: 'Kitchen refit', title: 'Splashback tile', tags: ['tiles'] });
await put(9, await photo('paint'), { filename: 'paint.jpg', project: 'Kitchen refit', title: 'Paint swatches', note: 'Going with S414 for the lower units.' });
await put(8, 'PK fake docx', { filename: 'appliances.docx', project: 'Kitchen refit', title: 'Appliance list' });
// Shed: plan, quote, site photo
await put(14, planDxf(), { filename: 'shed-plan.dxf', project: 'Shed', title: 'Floor plan', note: 'From the builder, March.', tags: ['plan'] });
await put(12, await pdf(browser, 'Builder quote', [['Timber frame 4 × 3 m', '£2,150'], ['Felt roof', '£380'], ['Base and slab', '£640'], ['Labour (3 days)', '£900']]), { filename: 'builder-quote.pdf', project: 'Shed', title: 'Builder quote' });
await put(11, await photo('shed'), { filename: 'site.jpg', project: 'Shed', title: 'The site' });
// Garage shelf: CAD, prints, a photo (newest project)
await put(5, await photo('garage'), { filename: 'wall.jpg', project: 'Garage shelf', title: 'The wall today' });
await put(4, gearStl(), { filename: 'spool-gear.stl', project: 'Garage shelf', title: 'Spool holder gear', tags: ['3dprint'] });
await put(3, STEP, { filename: 'bracket-v1.step', project: 'Garage shelf', title: 'Wall bracket', note: 'First try, 3 mm wall cracked.' });
await put(2, bracketStl(), { filename: 'shelf-bracket.stl', project: 'Garage shelf', title: 'Shelf bracket', note: 'Printed in PETG, 40% infill. Holds 12 kg without flex.', tags: ['3dprint', 'shelf'] });
const step = await put(1, STEP, { filename: 'rounded-cube.step', project: 'Garage shelf', title: 'Wall bracket', note: 'Final print version: 4 mm wall, M5 holes. Printed in PETG.', tags: ['3dprint', 'shelf'] });
await put(0.02, 'not really a step', { filename: 'broken.step', project: 'Garage shelf', title: 'Cup holder (broken export)', note: 'Exported from Fusion; conversion fails on purpose.' });
clock = Date.now();
const share = lib.share(step.item.id, { days: 7, by: 'devon' });
const ids = Object.fromEntries(lib.list().map((i) => [i.title, i.id]));
for (const it of lib.list()) if (it.head.thumb !== 'ok' && it.head.thumb !== undefined) console.log('no thumbnail:', it.title, it.head.thumb);

const routesFor = async (l) => {
  const f = Fastify();
  f.addHook('preHandler', async (req) => { req.principal = { user: 'devon', role: 'admin' }; });
  registerLibraryRoutes(f, { library: l, audit: { log() {} }, publicBase: 'https://home.example', assetVersion: async () => '60', canView: () => true });
  await f.ready(); return f;
};
const F = { full: await routesFor(lib), empty: await routesFor(empty) };
let which = 'full'; let delayList = 0;
const PANELS = [
  { key: 'cpu', title: 'CT117 CPU', icon: 'speed', value: '12', unit: '%', sub: 'casa, frigate, ollama', state: 'ok', spark: [3, 5, 4, 8, 6, 12, 9, 11, 7, 12] },
  { key: 'disk', title: 'Disk', icon: 'storage', value: '61', unit: '% used', sub: '9.1 GB free on CT117', state: 'ok' },
];
const extra = async ({ req, res, u, p, B, json }) => {
  if (p === '/api/v1/lab') { json(res, 200, { panels: PANELS, actions: [], links: [{ key: 'maintenance', label: 'Maintenance' }, { key: 'docs', label: 'Docs' }, { key: 'library', label: 'Library' }], generated: Date.now() }); return true; }
  if (!p.startsWith('/api/v1/library') && !p.startsWith('/s/')) return false;
  if (p === '/api/v1/library' && delayList) await new Promise((r) => setTimeout(r, delayList));
  const r = await F[which].inject({ method: req.method, url: u.pathname + u.search, headers: { 'content-type': 'application/json' }, payload: req.method === 'GET' ? undefined : JSON.stringify(B || {}) });
  res.writeHead(r.statusCode, r.headers); res.end(r.rawPayload);
  return true;
};
const T = await startMock('web', { surfaces: ['metrics', 'apps', 'media'], extra });
const shot = async (page, name, wait = 700) => { await page.waitForTimeout(wait); await page.screenshot({ path: `${out}/${name}.png` }); };
const settle = (page) => page.waitForFunction(() => [...document.querySelectorAll('.view.on img.libtimg')].every((i) => i.complete), null, { timeout: 15000 }).catch(() => {});
const open = async (page, hash, sel) => { await page.evaluate((h) => { location.hash = h; }, hash); await page.waitForSelector(sel, { timeout: 20000 }); await settle(page); };

for (const [tag, ctx] of [['phone', { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true }],
  ['desktop', { viewport: { width: 1280, height: 860 }, deviceScaleFactor: 1 }]]) {
  const page = await (await browser.newContext(ctx)).newPage();
  page.on('pageerror', (e) => console.log(tag, 'PAGEERROR', e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/404/.test(m.text())) console.log(tag, 'CONSOLE', m.text()); });
  await page.goto(T.url + '/#lab'); await page.waitForSelector('.labcard-lib .lcth img'); await settle(page);
  await shot(page, `${tag}-01-lab-card`);
  await page.click('.labcard-lib'); await page.waitForSelector('.libproj'); await settle(page);
  await shot(page, `${tag}-02-library-projects`);
  if (tag === 'phone') { await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)); await shot(page, `${tag}-03-library-foot`); }
  await page.click('.libproj'); await page.waitForSelector('.libitemcard'); await settle(page);
  await shot(page, `${tag}-04-project-garage`);
  await open(page, 'library/p/kitchen%20refit', '.libitemcard'); await shot(page, `${tag}-05-project-kitchen-chips`);
  await open(page, 'library', '.libproj');
  await page.click('[data-searchbtn]'); await page.fill('[data-q]', 'quote'); await settle(page); await shot(page, `${tag}-06-search`);
  await page.click('[data-searchbtn]');
  await open(page, `library/${step.item.id}`, '.lib3d canvas'); await shot(page, `${tag}-07-item-step-3d`, 1800);
  if (tag === 'phone') {
    await page.evaluate(() => window.scrollTo(0, 400)); await shot(page, `${tag}-08-item-step-below`);
    await page.click('[data-sharebox]'); await page.selectOption('[data-exp]', '7'); await page.click('[data-mklink]'); await page.waitForSelector('.liblink');
    await page.evaluate(() => document.querySelector('[data-sharepanel]').scrollIntoView({ block: 'center' })); await shot(page, `${tag}-09-share-panel`);
  }
  await open(page, `library/${ids['Shelf bracket']}`, '.lib3d canvas'); await shot(page, `${tag}-10-item-stl`, 1800);
  await open(page, `library/${ids['Paint swatches']}`, '.libimg'); await shot(page, `${tag}-11-item-photo`, 900);
  await open(page, `library/${ids['Floor plan']}`, '.libpz img'); await shot(page, `${tag}-12-item-dxf`, 900);
  await open(page, `library/${ids['Builder quote']}`, tag === 'phone' ? '.libpdfpage img' : '.libpdf'); await shot(page, `${tag}-13-item-pdf`, 1200);
  if (tag === 'phone') {
    await open(page, `library/${ids['Appliance list']}`, '.libnoview'); await shot(page, `${tag}-14-item-docx`);
    await open(page, `library/${ids['Cup holder (broken export)']}`, '.liberr'); await shot(page, `${tag}-15-item-failed`);
    // loading skeleton, then the empty Library
    delayList = 4000; await page.evaluate(() => { location.hash = 'lab'; }); await page.waitForTimeout(300);
    await page.evaluate(() => { location.hash = 'library/p/shed'; }); await page.waitForTimeout(50);
    await page.reload(); await page.waitForSelector('.libskel'); await shot(page, `${tag}-16-loading`, 300); delayList = 0;
    which = 'empty'; await page.goto(T.url + '/#library'); await page.waitForSelector('.libempty'); await shot(page, `${tag}-17-empty`); which = 'full';
  }
  await page.context().close();
}
for (const [tag, ctx] of [['phone', { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true }], ['desktop', { viewport: { width: 1280, height: 860 } }]]) {
  const sp = await (await browser.newContext(ctx)).newPage();
  sp.on('pageerror', (e) => console.log('SHARE PAGEERROR', e.message));
  await sp.goto(T.url + `/s/${share.token}`); await sp.waitForSelector('.lib3d canvas', { timeout: 20000 }); await shot(sp, `${tag}-18-share-page`, 1800);
  if (tag === 'phone') { await sp.goto(T.url + `/s/${'x'.repeat(32)}`); await shot(sp, `${tag}-19-share-dead`, 200); }
  await sp.context().close();
}
await browser.close(); T.close?.();

// Contact sheet: phone shots in rows of five, then the desktop ones.
const files = readdirSync(out).filter((f) => /^(phone|desktop)-\d+.*\.png$/.test(f)).sort();
const tiles = [];
const PW = 300, DW = 620, GAP = 24, LABEL = 30;
let x = GAP, y = GAP, rowH = 0;
for (const kind of ['phone', 'desktop']) {
  const list = files.filter((f) => f.startsWith(kind));
  const w = kind === 'phone' ? PW : DW; const perRow = kind === 'phone' ? 6 : 3;
  for (let i = 0; i < list.length; i++) {
    if (i && i % perRow === 0) { x = GAP; y += rowH + GAP; rowH = 0; }
    const img = await sharp(join(out, list[i])).resize({ width: w }).png().toBuffer();
    const h = (await sharp(img).metadata()).height;
    const label = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${LABEL}"><text x="2" y="20" font-family="Helvetica" font-size="15" fill="#a8aeb8">${list[i].replace('.png', '')}</text></svg>`);
    tiles.push({ input: label, left: x, top: y }, { input: img, left: x, top: y + LABEL });
    x += w + GAP; rowH = Math.max(rowH, h + LABEL);
  }
  x = GAP; y += rowH + GAP * 2; rowH = 0;
}
const W = Math.max(GAP + 6 * (PW + GAP), GAP + 3 * (DW + GAP));
await sharp({ create: { width: W, height: y, channels: 3, background: '#05070b' } }).composite(tiles).png().toFile(join(out, 'contact-sheet.png'));
console.log('done', out, files.length, 'shots');
