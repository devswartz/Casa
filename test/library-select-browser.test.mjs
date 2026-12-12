/*
 * Library multi-select in a real browser (headless Chromium, phone and desktop) against a mocked API:
 * Select mode (button, press-and-hold), tapping toggles instead of opening, select all, the count and bar,
 * "Share link" -> expiry -> ONE bundle request -> link with Copy and the share sheet; normal taps still open
 * an item; the Upload input is untouched; the landing page lists bundle links with Revoke.
 * Skipped, visibly, when playwright or a browser is not on this machine.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { extname, join } from 'node:path';

let pw = null;
try { pw = createRequire('/home/agent/x32-simulator/package.json')('playwright'); } catch { /* none */ }
const HAVE = pw && existsSync(pw.chromium.executablePath());
const WEB = new URL('../web/', import.meta.url).pathname;
const mime = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html' };

async function boot() {
  const now = Date.now();
  const mkItem = (i, title) => { const id = String(i).repeat(16); return { id, project: 'Garage', title, created_at: now - i, updated_at: now - i, revisions: 1, shared: 0,
    head: { id: String(i + 3).repeat(16), item_id: id, n: 1, filename: `${title}.txt`, ext: '.txt', category: 'other', view: 'none', mime: 'text/plain', size: 10, tags: [], note: '', saved_at: now, thumb: null } }; };
  const items = [mkItem(1, 'Alpha'), mkItem(2, 'Beta'), mkItem(3, 'Gamma')];
  const bundles = []; const posts = []; const deletes = [];
  const srv = createServer((q, s) => {
    const [u] = q.url.split('?');
    const j = (o, c = 200) => { s.writeHead(c, { 'content-type': 'application/json' }); s.end(JSON.stringify(o)); };
    if (u === '/api/v1/me') return j({ user: 'devon', name: 'Devon', role: 'admin', surfaces: [], library: true });
    if (u === '/api/v1/rooms') return j({ rooms: [] });
    if (u === '/api/v1/library' && q.method === 'GET') return j({ items, limits: { upload_bytes: 1e8 }, usage: { used_bytes: 0, limit_bytes: 4e9, file_limit_bytes: 5e8, min_free_bytes: 0, free_bytes: 1e12, files: 3 } });
    if (u === '/api/v1/library/bundles') return j({ bundles });
    if (u === '/api/v1/library/bundle' && q.method === 'POST') {
      const c = []; q.on('data', (d) => c.push(d)); q.on('end', () => {
        const b = JSON.parse(Buffer.concat(c).toString()); posts.push(b);
        const token = 'T'.repeat(32);
        const out = { token, url: `https://home.example/s/${token}`, created_at: Date.now(), expires_at: Date.now() + b.days * 864e5, revoked_at: null, views: 0, zip_problem: null,
          files: b.items.map((x) => { const it = items.find((i) => i.id === x.id); return { item_id: it.id, title: it.title, filename: it.head.filename, size: 10, rev_id: x.rev }; }) };
        bundles.unshift(out); j(out, 201);
      });
      return;
    }
    if (u.startsWith('/api/v1/library/shares/') && q.method === 'DELETE') { deletes.push(u.split('/').pop()); bundles[0].revoked_at = Date.now(); return j(bundles[0]); }
    if (u.startsWith('/api/')) return j({}, 404);
    let f = join(WEB, u === '/' ? 'index.html' : u);
    if (!existsSync(f) || u.includes('..')) f = join(WEB, 'index.html');
    s.writeHead(200, { 'content-type': mime[extname(f)] || 'text/plain' }); s.end(readFileSync(f));
  });
  await new Promise((r) => srv.listen(0, r));
  return { srv, items, posts, deletes, url: `http://localhost:${srv.address().port}/` };
}

for (const [label, viewport] of [['phone', { width: 390, height: 844 }], ['desktop', { width: 1400, height: 900 }]]) {
  test(`select + share as one link (${label})`, { skip: !HAVE && 'playwright/chromium not available', timeout: 90000 }, async () => {
    const browser = await pw.chromium.launch();
    const t = await boot();
    try {
      const page = await browser.newPage({ viewport, hasTouch: label === 'phone', isMobile: label === 'phone' });
      await page.addInitScript(() => { window.__shared = []; navigator.share = async (d) => { window.__shared.push(d); }; window.__copied = []; });
      await page.routeWebSocket(/\/api\/v1\/stream/, () => {});
      await page.goto(`${t.url}#library/p/Garage`);
      await page.waitForSelector('.libitemcard');
      const tap = (loc) => (label === 'phone' ? loc.tap() : loc.click());
      assert.equal(await page.locator('.libitemcard').count(), 3);
      assert.ok(await page.locator('[data-selbtn]').isVisible(), 'Select button on a project page');
      assert.ok(await page.locator('.libtop [data-upinput]').count() === 1, 'the Upload input is still there');
      assert.equal(await page.locator('[data-selbar]').isVisible(), false);
      assert.ok(!(await page.locator('.libchk').first().isVisible()), 'no checkboxes outside select mode');

      // 1. A normal tap still opens the item.
      await tap(page.locator('.libitemcard').first());
      await page.waitForFunction(() => /^#library\/[0-9]{16}/.test(location.hash));
      await page.goBack(); await page.waitForSelector('.libitemcard');

      // 2. Select mode: taps toggle, nothing opens.
      const hash = await page.evaluate(() => location.hash);
      await tap(page.locator('[data-selbtn]'));
      await page.waitForSelector('[data-selbar]:not([hidden])');
      assert.ok(await page.locator('.libchk').first().isVisible());
      assert.match(await page.locator('.libselcount').innerText(), /Select files/);
      assert.ok(await page.locator('[data-selshare]').isDisabled());
      await tap(page.locator('.libitemcard').nth(0));
      assert.equal(await page.evaluate(() => location.hash), hash, 'tapping in select mode does not open the item');
      assert.match(await page.locator('.libselcount').innerText(), /1 selected/);
      await tap(page.locator('[data-selall]'));
      assert.match(await page.locator('.libselcount').innerText(), /3 selected/);
      await tap(page.locator('[data-selall]'));
      assert.match(await page.locator('.libselcount').innerText(), /Select files/, 'select none');
      await tap(page.locator('.libitemcard').nth(2)); await tap(page.locator('.libitemcard').nth(1));
      assert.match(await page.locator('.libselcount').innerText(), /2 selected/);
      assert.equal(await page.locator('.libitemcard.sel').count(), 2);

      // 3. Share link: expiry, one request, then the link with Copy and the share sheet.
      await tap(page.locator('[data-selshare]'));
      await page.waitForSelector('[data-sharedlg]:not([hidden])');
      assert.match(await page.locator('[data-dlgbody]').innerText(), /One link for 2 files/);
      await page.locator('[data-bexp]').selectOption('30');
      await tap(page.locator('[data-bmk]'));
      await page.waitForSelector('[data-dlgbody] .liblink');
      assert.equal(t.posts.length, 1);
      assert.equal(t.posts[0].days, 30);
      assert.deepEqual(t.posts[0].items.map((x) => x.id).sort(), [t.items[1].id, t.items[2].id].sort());
      assert.ok(t.posts[0].items.every((x) => t.items.some((i) => i.head.id === x.rev)), 'pinned to the revision on screen');
      assert.match(await page.locator('.liblink').innerText(), /^https:\/\/home\.example\/s\/T{32}$/);
      assert.equal(await page.locator('[data-dlgbody] [data-copylink]').count(), 1);
      await tap(page.locator('[data-dlgbody] [data-sendlink]'));
      assert.deepEqual(await page.evaluate(() => window.__shared.map((d) => d.url)), [`https://home.example/s/${'T'.repeat(32)}`]);
      await tap(page.locator('[data-dlgbody] [data-dlgclose]'));
      assert.equal(await page.locator('[data-selbar]').isVisible(), false, 'Done leaves select mode');
      assert.equal(await page.locator('.libitemcard.sel').count(), 0);

      // 4. Press-and-hold starts selecting, and the release does not open the item.
      const box = await page.locator('.libitemcard').first().boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await page.mouse.down();
      await page.waitForSelector('[data-selbar]:not([hidden])', { timeout: 3000 });
      await page.mouse.up();
      await page.waitForTimeout(100);
      assert.equal(await page.evaluate(() => location.hash), hash, 'the hold did not open it');
      assert.match(await page.locator('.libselcount').innerText(), /1 selected/);
      await tap(page.locator('[data-seldone]'));

      // 5. The landing page lists the bundle link; Revoke works.
      await page.goto(`${t.url}#library`);
      await page.waitForSelector('[data-bundlelist]');
      assert.match(await page.locator('[data-bundlelist]').innerText(), /2 files · Open link/);
      await tap(page.locator('[data-bundlelist] [data-revoke]'));
      await page.waitForFunction(() => /Revoked/.test(document.querySelector('[data-bundles]')?.textContent || ''), null, { timeout: 5000 });
      assert.deepEqual(t.deletes, ['T'.repeat(32)]);
    } finally { await browser.close(); t.srv.close(); }
  });
}
