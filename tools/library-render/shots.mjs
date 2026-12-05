// Renders Lab -> Library and an open share link against the REAL store and
// routes (dist/library*.js, real STEP conversion) behind a mocked casa shell.
//   npm run build && node tools/library-render/shots.mjs [outdir] [extra.step]   needs `playwright` resolvable.
import { chromium } from 'playwright';
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import { startMock } from '../movies-render/mock.mjs';
import { Library } from '../../dist/library.js';
import { registerLibraryRoutes } from '../../dist/library-routes.js';

const here = dirname(fileURLToPath(import.meta.url));
const out = process.argv[2] || '/home/agent/shots-library';
mkdirSync(out, { recursive: true });
const lib = new Library({ dataDir: mkdtempSync(join(tmpdir(), 'lib-shots-')) });
const put = (buf, meta) => lib.save(Readable.from([Buffer.from(buf)]), meta);
await put(readFileSync(join(here, '../../test/fixtures/library/rounded-cube.step')), { filename: 'bracket-v1.step', project: 'Garage shelf', title: 'Wall bracket', note: 'First try, 3 mm wall cracked.', saved_by: 'manager 3e1704af' }).catch(() => {});
const step = await put(readFileSync(process.argv[3] || join(here, '../../test/fixtures/library/rounded-cube.step')),
  { filename: basename(process.argv[3] || 'rounded-cube.step'), project: 'Garage shelf', title: 'Wall bracket', note: 'Final print version: 4 mm wall, M5 holes. Printed in PETG.', tags: ['3dprint', 'shelf'], saved_by: 'manager 3e1704af' });
const dxf = ['0', 'SECTION', '2', 'ENTITIES'];
const line = (a, b, c, d) => dxf.push('0', 'LINE', '8', '0', '10', a, '20', b, '11', c, '21', d);
line(0, 0, 4000, 0); line(4000, 0, 4000, 3000); line(4000, 3000, 0, 3000); line(0, 3000, 0, 0); line(2500, 0, 2500, 3000); line(0, 1800, 2500, 1800);
dxf.push('0', 'CIRCLE', '8', '0', '62', '1', '10', 3300, '20', 600, '40', 300, '0', 'ARC', '8', '0', '10', 2500, '20', 900, '40', 800, '50', 90, '51', 180,
  '0', 'TEXT', '8', '0', '10', 600, '20', 2300, '40', 180, '1', 'Workshop', '0', 'TEXT', '8', '0', '10', 2800, '20', 2300, '40', 180, '1', 'Store', '0', 'ENDSEC', '0', 'EOF');
await put(dxf.join('\n'), { filename: 'shed-plan.dxf', project: 'Shed', title: 'Floor plan', note: 'From the builder, March.', tags: ['plan'], saved_by: 'manager' });
await put('%PDF-1.4 fake', { filename: 'quote.pdf', project: 'Shed', title: 'Builder quote', saved_by: 'manager' });
await put('not really a step', { filename: 'broken.step', project: 'Car', title: 'Cup holder (broken export)', note: 'Exported from Fusion; conversion fails on purpose.', saved_by: 'manager' });
await put('PK fake docx', { filename: 'parts list.docx', project: 'Car', title: 'Parts list', tags: ['brakes'], saved_by: 'manager' });
const share = lib.share(step.item.id, { days: 7, by: 'devon' });

const f = Fastify();
f.addHook('preHandler', async (req) => { req.principal = { user: 'devon', role: 'admin' }; });
registerLibraryRoutes(f, { library: lib, audit: { log() {} }, publicBase: '', assetVersion: async () => null, canView: () => true });
await f.ready();
const extra = async ({ req, res, u, p, B, json }) => {
  if (p === '/api/v1/lab') { json(res, 200, { panels: [], actions: [], links: [{ key: 'maintenance', label: 'Maintenance' }, { key: 'docs', label: 'Docs' }, { key: 'library', label: 'Library' }], generated: Date.now() }); return true; }
  if (!p.startsWith('/api/v1/library') && !p.startsWith('/s/')) return false;
  const r = await f.inject({ method: req.method, url: u.pathname + u.search, headers: { 'content-type': 'application/json' }, payload: req.method === 'GET' ? undefined : JSON.stringify(B || {}) });
  res.writeHead(r.statusCode, r.headers); res.end(r.rawPayload);
  return true;
};
const T = await startMock('web', { surfaces: ['metrics', 'apps', 'media'], extra });
const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
const shot = async (page, name, wait = 600) => { await page.waitForTimeout(wait); await page.screenshot({ path: `${out}/${name}.png` }); };
const phone = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
const page = await (await browser.newContext(phone)).newPage();
page.on('pageerror', (e) => console.log('PAGEERROR', e.message));
page.on('console', (m) => { if (m.type() === 'error') console.log('CONSOLE', m.text()); });
await page.goto(T.url + '/#lab'); await page.waitForSelector('.plinks a[href="#library"]');
await page.click('.plinks a[href="#library"]'); await page.waitForSelector('.librow');
await shot(page, '1-library-list');
await page.click('[data-cat="cad"]'); await shot(page, '2-chip-cad');
await page.click('[data-cat="all"]'); await page.fill('[data-q]', '#plan'); await shot(page, '3-search-tag');
await page.goto(T.url + `/#library/${step.item.id}`); await page.waitForSelector('.lib3d canvas', { timeout: 20000 });
await shot(page, '4-item-step-3d', 1500);
await page.click('[data-sharebox]'); await page.selectOption('[data-exp]', '7'); await page.click('[data-mklink]'); await page.waitForSelector('.liblink');
await page.evaluate(() => document.querySelector('[data-sharepanel]').scrollIntoView()); await shot(page, '5-share-panel');
await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)); await shot(page, '6-links-revisions');
const ids = Object.fromEntries(lib.list().map((i) => [i.title, i.id]));
await page.goto(T.url + `/#library/${ids['Floor plan']}`); await page.waitForSelector('.libpz img'); await shot(page, '7-dxf-drawing', 1000);
await page.goto(T.url + `/#library/${ids['Cup holder (broken export)']}`); await page.waitForSelector('.liberr'); await shot(page, '8-conversion-failed');
await page.goto(T.url + `/#library/${ids['Parts list']}`); await page.waitForSelector('.libnote'); await shot(page, '9-office-download');
const sp = await (await browser.newContext(phone)).newPage();
sp.on('pageerror', (e) => console.log('SHARE PAGEERROR', e.message));
await sp.goto(T.url + `/s/${share.token}`); await sp.waitForSelector('.lib3d canvas', { timeout: 20000 }); await shot(sp, '10-share-page-3d', 1500);
// rotate a bit by dragging, to prove the controls respond
const box = await sp.locator('.lib3d canvas').boundingBox();
await sp.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await sp.mouse.down(); await sp.mouse.move(box.x + box.width / 2 + 120, box.y + box.height / 2 + 40, { steps: 8 }); await sp.mouse.up();
await shot(sp, '11-share-page-rotated', 600);
await sp.goto(T.url + `/s/${'x'.repeat(32)}`); await shot(sp, '12-share-dead', 200);
await browser.close(); T.close?.();
console.log('done', out);
