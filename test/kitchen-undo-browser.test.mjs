/*
 * "Added as … Not the same? Keep as typed" on the shopping list, in a real browser at phone width and against the
 * real Kitchen routes: the button puts the typed words back and forgets Claude's alias. Needs a browser: see browser.mjs.
 */
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join } from 'node:path';
import Fastify from 'fastify';
import { tmpDir } from './tmp.mjs';
import { browserTest, pw } from './browser.mjs';
import { Kitchen } from '../dist/kitchen.js';
import { KitchenCatalog } from '../dist/kitchen-catalog.js';
import { registerKitchenRoutes } from '../dist/kitchen-routes.js';

const WEB = new URL('../web/', import.meta.url).pathname;
const mime = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html' };

browserTest('a row added in other words says so, and "Keep as typed" really undoes the match', { timeout: 60000 }, async () => {
  const kitchen = new Kitchen({ dataDir: tmpDir('casa-kundo-') });
  const cat = new KitchenCatalog(kitchen.db);
  const api = Fastify();
  api.addHook('preHandler', async (req) => { req.principal = { user: 'someone', role: 'admin', device: 'test' }; });
  registerKitchenRoutes(api, { kitchen, audit: { log: () => {} }, surfaceAllowed: () => true, llm: () => null, catalog: cat, after: { added: () => {}, changed: () => {} }, normalize: null, mirror: null });
  await api.ready();

  for (const name of ['green onions', 'chicken breasts', 'eggs', 'milk']) cat.createItem({ name }, 'someone');
  kitchen.addToShopping([{ name: 'organic scallions', qty: 2, unit: 'bunch' }, { name: 'boneless skinless chicken breasts', qty: 2, unit: 'lb' }, { name: 'large eggs', qty: 12, unit: null },
    { name: 'milk', qty: 1, unit: 'gal' }, { name: 'small trash bags', qty: 1, unit: 'package' }, { name: 'large trash bags', qty: 1, unit: 'package' }], 'someone');
  cat.afterAdd('ui', 'someone');
  for (const r of cat.pendingMatches()) {
    const scallions = /scallion/.test(r.name);
    cat.applyLlm(r.id, { item_id: scallions ? cat.resolve('green onions').item_id : null, new_name: scallions ? null : r.name, category: null, dimension: null, confidence: 0.95, brand: null, reason: '' }, 'casa');
  }
  const row = kitchen.shopping().find((i) => i.name === 'green onions');
  assert.ok(row && cat.resolve('scallions').state === 'exact', 'Claude matched it');

  const srv = createServer(async (q, s) => {
    const u = q.url.split('?')[0];
    const j = (o, c = 200) => { s.writeHead(c, { 'content-type': 'application/json' }); s.end(JSON.stringify(o)); };
    if (u === '/api/v1/me') return j({ user: 'someone', name: 'Someone', role: 'admin', surfaces: [], kitchen: true });
    if (u === '/api/v1/rooms') return j({ rooms: [] });
    if (u.startsWith('/api/v1/kitchen/')) {
      const parts = []; for await (const c of q) parts.push(c);
      const r = await api.inject({ method: q.method, url: q.url, payload: parts.length ? Buffer.concat(parts) : undefined, headers: q.headers['content-type'] ? { 'content-type': q.headers['content-type'] } : {} });
      s.writeHead(r.statusCode, { 'content-type': r.headers['content-type'] ?? 'application/json' }); return s.end(r.rawPayload);
    }
    if (u.startsWith('/api/')) return j({}, 404);
    let f = join(WEB, u === '/' ? 'index.html' : u);
    if (!existsSync(f) || u.includes('..')) f = join(WEB, 'index.html');
    s.writeHead(200, { 'content-type': mime[extname(f)] || 'text/plain' }); s.end(readFileSync(f));
  });
  await new Promise((r) => srv.listen(0, r));
  const browser = await pw.chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 402, height: 874 }, hasTouch: true, isMobile: true });
    page.setDefaultTimeout(10_000);
    await page.routeWebSocket(/\/api\/v1\/stream/, () => {});
    await page.goto(`http://localhost:${srv.address().port}/#kitchen/shop`);
    const item = page.locator(`[data-item="${row.id}"]`);
    await item.waitFor();
    assert.match(await item.innerText(), /Green onions \(organic\)/);
    for (const size of ['Small', 'Large']) assert.equal(await page.locator(`.kitem-t:has-text("${size} trash bags")`).count(), 1);
    /* SHOT list */
    await item.tap();
    const line = page.locator('.kitem-more p', { hasText: 'Added as' });
    await line.waitFor();
    assert.match(await line.innerText(), /^Added as “organic scallions”\.\s+Not the same\? Keep as typed$/);
    const fits = await line.evaluate((p) => { const b = p.querySelector('button').getBoundingClientRect(); return b.left >= 0 && b.right <= innerWidth && document.documentElement.scrollWidth <= innerWidth; });
    assert.ok(fits, 'the line fits a phone');
    /* SHOT open */
    await line.locator('button').tap();
    await page.locator(`[data-item="${row.id}"]:has-text("Organic scallions")`).waitFor();
    await line.waitFor({ state: 'detached' });
    const now = kitchen.shopping().find((i) => i.id === row.id);
    assert.deepEqual([now.name, now.item_id, now.match_state, now.qty, now.unit], ['organic scallions', null, 'free', 2, 'bunch']);
    assert.equal(cat.resolve('scallions').state, 'unmatched', 'the words are not taken again');
    /* SHOT undone */
  } finally { await browser.close(); srv.close(); await api.close(); }
});
