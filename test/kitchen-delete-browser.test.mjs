/*
 * Deleting in a real browser that answers native dialogs the way the CasaHub web view does: it has no
 * dialog delegate, so window.confirm() shows nothing and returns false. (Playwright dismisses dialogs
 * by itself, which is the same.) Delete has to ask on casa's own sheet, and a refusal has to be seen.
 * The browser half is skipped, visibly, when playwright or a browser is not on this machine.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { extname, join } from 'node:path';

let pw = null;
try { pw = createRequire('/home/agent/x32-simulator/package.json')('playwright'); } catch { /* none */ }
const HAVE = pw && existsSync(pw.chromium.executablePath());
const WEB = new URL('../web/', import.meta.url).pathname;
const mime = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html' };

test('no view uses a native dialog (the iPhone app never shows one)', () => {
  for (const f of readdirSync(join(WEB, 'assets')).filter((n) => n.endsWith('.js'))) {
    const code = readFileSync(join(WEB, 'assets', f), 'utf8').replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');
    assert.doesNotMatch(code, /\b(window|globalThis)\.(confirm|alert|prompt)\b|(?<![.\w])(confirm|alert)\(/, f);
  }
});

async function boot() {
  const recipe = { id: 7, title: 'Cake', servings: 4, tags: [], fav: false, created_by: 'vida', updated_by: 'vida', photo: null,
    steps: Array.from({ length: 30 }, (_, i) => ({ text: `Step ${i}.`, grp: null })), ingredients: [] };
  const st = { deletes: 0, fail: null };
  const srv = createServer((q, s) => {
    const [u] = q.url.split('?');
    const j = (o, c = 200) => { s.writeHead(c, { 'content-type': 'application/json' }); s.end(JSON.stringify(o)); };
    if (u === '/api/v1/me') return j({ user: 'devon', name: 'Devon', role: 'admin', surfaces: [], kitchen: true });
    if (u === '/api/v1/rooms') return j({ rooms: [] });
    if (u === '/api/v1/kitchen/recipes/7' && q.method === 'DELETE') {
      st.deletes++;
      return st.fail ? j({ error: st.fail }, 500) : j({ ok: true });
    }
    if (u === '/api/v1/kitchen/recipes/7') return j({ recipe });
    if (u === '/api/v1/kitchen/recipes') return j({ recipes: [], tags: [] });
    if (u.startsWith('/api/')) return j({}, 404);
    let f = join(WEB, u === '/' ? 'index.html' : u);
    if (!existsSync(f) || u.includes('..')) f = join(WEB, 'index.html');
    s.writeHead(200, { 'content-type': mime[extname(f)] || 'text/plain' }); s.end(readFileSync(f));
  });
  await new Promise((r) => srv.listen(0, r));
  return { srv, st, url: `http://localhost:${srv.address().port}/` };
}

test('delete a recipe on a phone: asks on the sheet, shows a refusal, then deletes', { skip: !HAVE && 'playwright/chromium not available', timeout: 90000 }, async () => {
  const browser = await pw.chromium.launch();
  const { srv, st, url } = await boot();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    page.setDefaultTimeout(10_000);
    await page.routeWebSocket(/\/api\/v1\/stream/, () => {});
    await page.goto(`${url}#kitchen/r/7`);
    const sheet = page.locator('#sheet');

    await page.locator('[data-delete]').tap();
    await sheet.waitFor();
    assert.match(await sheet.textContent(), /Delete “Cake” for everyone\?/);
    await page.locator('#sheet-no').tap(); await sheet.waitFor({ state: 'hidden' });
    assert.equal(st.deletes, 0, 'Cancel deletes nothing');

    st.fail = 'database is locked';
    await page.locator('[data-delete]').tap(); await page.locator('#sheet-yes').tap();
    const note = page.locator('.knote.bad:has-text("Could not delete “Cake”: database is locked")');
    await note.waitFor();
    const box = await note.boundingBox();
    assert.ok(box.y >= 0 && box.y + box.height <= 844, `the reason is on screen (y=${box.y})`);
    assert.equal(await page.evaluate(() => location.hash), '#kitchen/r/7');

    st.fail = null;
    await page.locator('[data-delete]').tap(); await page.locator('#sheet-yes').tap();
    await page.locator('.knote:has-text("Deleted “Cake”.")').waitFor();
    assert.equal(await page.evaluate(() => location.hash), '#kitchen');
    assert.equal(st.deletes, 2);
  } finally { await browser.close(); srv.close(); }
});
