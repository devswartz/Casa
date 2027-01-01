/*
 * "Add to shopping list" on a recipe, in a real browser (headless Chromium, phone and desktop) against a
 * mocked API: the button only opens the picker (nothing posted, nothing ticked), Cancel / Escape / outside
 * close it, what is on the list already says so without being ticked (or the sheet says it could not be read), Add selected (N) posts just the ticked lines, an error stays in the sheet with the ticks kept.
 * Needs a browser: see browser.mjs.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join } from 'node:path';
import { browserTest, pw } from './browser.mjs';
const WEB = new URL('../web/', import.meta.url).pathname;
const mime = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html' };

async function boot() {
  const ing = (raw, qty, unit, name, grp = null, note = null) => ({ raw, qty, qty_max: null, unit, name, note, grp, shown: { unit, name, note } });
  const recipe = { id: 7, title: 'Cake', servings: 4, tags: [], fav: false, created_by: 'devon', updated_by: 'devon', photo: null, steps: [{ text: 'Bake.', grp: null }],
    ingredients: [ing('2 cups flour', 2, 'cup', 'flour'), ing('2 eggs', 2, null, 'eggs', null, 'beaten'), ...Array.from({ length: 22 }, (_, i) => ing(`1 tsp <b>spice</b> ${i}`, 1, 'tsp', `<b>spice</b> ${i}`, 'Topping'))] };
  const st = { posts: [], fail: null, listFail: null };
  const srv = createServer((q, s) => {
    const [u] = q.url.split('?');
    const j = (o, c = 200) => { s.writeHead(c, { 'content-type': 'application/json' }); s.end(JSON.stringify(o)); };
    if (u === '/api/v1/me') return j({ user: 'devon', name: 'Devon', role: 'admin', surfaces: [], kitchen: true });
    if (u === '/api/v1/rooms') return j({ rooms: [] });
    if (u === '/api/v1/kitchen/recipes/7') return j({ recipe });
    if (u === '/api/v1/kitchen/recipes/7/on-list') return st.listFail ? j({ error: st.listFail }, 500) : j({ on_list: [
      { index: 0, raw: '2 cups flour', rows: [{ qty: 2, unit: 'lb', store: 'Costco' }, { qty: null, unit: null, store: '<i>Aldi</i>' }] },
      { index: 1, raw: '2 eggs', rows: [{ qty: null, unit: null, store: null }] },
      { index: 2, raw: 'an older text of this line', rows: [{ qty: 1, unit: 'tsp', store: null }] }] });
    if (u === '/api/v1/kitchen/shopping/from-recipe') {
      const c = []; q.on('data', (d) => c.push(d)); q.on('end', () => {
        const b = JSON.parse(Buffer.concat(c).toString()); st.posts.push(b);
        if (st.fail) return j({ error: st.fail }, 500);
        j({ items: [], added: b.ingredients.length, merged: 0 });
      });
      return;
    }
    if (u.startsWith('/api/')) return j({}, 404);
    let f = join(WEB, u === '/' ? 'index.html' : u);
    if (!existsSync(f) || u.includes('..')) f = join(WEB, 'index.html');
    s.writeHead(200, { 'content-type': mime[extname(f)] || 'text/plain' }); s.end(readFileSync(f));
  });
  await new Promise((r) => srv.listen(0, r));
  return { srv, st, url: `http://localhost:${srv.address().port}/` };
}

for (const [label, viewport] of [['phone', { width: 390, height: 844 }], ['desktop', { width: 1400, height: 900 }]]) {
  browserTest(`pick ingredients for the list (${label})`, { timeout: 90000 }, async () => {
    const browser = await pw.chromium.launch();
    const { srv, st, url } = await boot();
    try {
      const page = await browser.newPage({ viewport, hasTouch: label === 'phone', isMobile: label === 'phone' });
      page.setDefaultTimeout(10_000);
      await page.routeWebSocket(/\/api\/v1\/stream/, () => {});
      await page.goto(`${url}#kitchen/r/7`);
      const tap = (sel) => (label === 'phone' ? page.locator(sel).tap() : page.locator(sel).click());
      const sheet = page.locator('.kpick'), add = page.locator('[data-pick-add]'), ticked = page.locator('.kpick input:checked');
      const open = async () => { await tap('[data-to-list]'); await sheet.waitFor(); };

      // More servings first: the sheet shows (and sends) the servings on screen.
      await tap('[data-serv="1"]');
      await open();
      assert.equal(await page.locator('.kpick input').count(), 24);
      assert.equal(await ticked.count(), 0, 'nothing preselected');
      assert.equal(await add.textContent(), 'Add selected (0)'); assert.ok(await add.isDisabled());
      assert.match(await sheet.textContent(), /2 ½ cups flour/); assert.match(await sheet.textContent(), /<b>spice<\/b> 0/, 'escaped');
      // On the list already: said, not ticked; a line that reads differently by now is not marked.
      await page.locator('.kon:visible').first().waitFor();
      assert.deepEqual(await page.locator('.kon:visible').allTextContents(), ['On your list: 2 lb, Costco + <i>Aldi</i>', 'On your list']);
      assert.equal(await ticked.count(), 0, 'a mark ticks nothing');
      assert.ok(await page.locator('.kpick-note').isHidden());
      if (process.env.CASA_SHOT) await page.screenshot({ path: `${process.env.CASA_SHOT}-${label}.png` });

      // The long list scrolls inside; the buttons stay on screen and are big enough for a thumb.
      const f = await add.boundingBox(), l = await page.locator('.kpick label').first().boundingBox();
      assert.ok(f.y + f.height <= viewport.height && f.height >= 44 && l.height >= 44);
      assert.ok(await page.locator('.kpick ul').evaluate((e) => e.scrollHeight > e.clientHeight));

      // Every way out adds nothing.
      await tap('.kpick li:has-text("flour") label');
      await tap('[data-pick-cancel]'); await sheet.waitFor({ state: 'detached' });
      await open(); assert.equal(await ticked.count(), 0, 'a fresh start each time');
      await page.keyboard.press('Escape'); await sheet.waitFor({ state: 'detached' });
      assert.equal(await page.evaluate(() => location.hash), '#kitchen/r/7', 'Escape closes the sheet, it does not leave the recipe');
      await open(); await page.mouse.click(viewport.width / 2, 20); await sheet.waitFor({ state: 'detached' });
      await open(); await page.evaluate(() => { location.hash = '#kitchen'; }); await sheet.waitFor({ state: 'detached' });
      await page.evaluate(() => { location.hash = '#kitchen/r/7'; });
      assert.equal(st.posts.length, 0, 'nothing is added until confirmed');

      // The list cannot be read: no marks, and it says so; picking still works.
      st.listFail = 'The list is locked.';
      await open();
      await page.locator('.kpick-note:has-text("Could not check your shopping list, so nothing is marked as on it: The list is locked.")').waitFor();
      assert.equal(await page.locator('.kon:visible').count(), 0);

      // Select all / none.
      await tap('[data-pick-all]'); assert.equal(await add.textContent(), 'Add selected (24)');
      await tap('[data-pick-all]'); assert.equal(await ticked.count(), 0);

      // An error stays in the sheet, the ticks stay, and trying again works.
      await tap('.kpick li:has-text("eggs") label');
      assert.equal(await add.textContent(), 'Add selected (1)');
      st.fail = 'The list is broken.';
      await tap('[data-pick-add]');
      await page.locator('.kpick-err:has-text("The list is broken.")').waitFor();
      assert.equal(await ticked.count(), 1); assert.ok(await add.isEnabled());
      st.fail = null;
      await tap('[data-pick-add]'); await sheet.waitFor({ state: 'detached' });
      assert.deepEqual(st.posts.at(-1).ingredients, [{ index: 1, raw: '2 eggs' }]);
      assert.equal(st.posts.length, 2);
      await page.locator('.knote:has-text("Added to the shopping list: 1 new, 0 merged")').waitFor();
    } finally { await browser.close(); srv.close(); }
  });
}
