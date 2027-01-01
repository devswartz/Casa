/*
 * Share on a recipe, in a real browser (headless Chromium) against a mocked API, with navigator.share stubbed:
 * one tap hands over the PDF file; cancel, a refusal, a slow or failed PDF, a left-out photo, and no file
 * sharing at all each end in something visible. What an iPhone's own sheet does is not covered here.
 * Needs a browser: see browser.mjs.
 */
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join } from 'node:path';
import { browserTest, pw } from './browser.mjs';
const WEB = new URL('../web/', import.meta.url).pathname;
const mime = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html' };

async function boot() {
  const ing = (qty, unit, name, note = null) => ({ raw: name, qty, qty_max: null, unit, name, note, grp: null, shown: { unit, name, note } });
  const recipe = (id, title) => ({ id, title, servings: 4, prep_min: 20, cook_min: 65, tags: ['dinner'], fav: false, created_by: 'someone', updated_by: 'someone', photo: null, updated_at: 1,
    steps: [{ text: 'Bake.', grp: null }], ingredients: [ing(1.5, 'lb', 'chicken', 'diced'), ing(2, 'cup', 'stock')] });
  const st = { gets: [], fail: null, left: '', delay: 0, body: '%PDF-1.4 test' };
  const srv = createServer((q, s) => {
    const [u] = q.url.split('?');
    const j = (o, c = 200) => { s.writeHead(c, { 'content-type': 'application/json' }); s.end(JSON.stringify(o)); };
    if (u === '/api/v1/me') return j({ user: 'someone', name: 'Someone', role: 'admin', surfaces: [], kitchen: true });
    if (u === '/api/v1/rooms') return j({ rooms: [] });
    if (u === '/api/v1/kitchen/recipes/7') return j({ recipe: recipe(7, 'Chicken Casserole') });
    if (u === '/api/v1/kitchen/recipes/8') return j({ recipe: recipe(8, 'Pie') });
    if (/^\/api\/v1\/kitchen\/recipes\/\d\/pdf$/.test(u)) {
      st.gets.push(q.url.replace('/api/v1/kitchen/recipes/', ''));
      const { fail, left, body } = st;
      setTimeout(() => {
        if (fail) return j({ error: fail }, 500);
        s.writeHead(200, { 'content-type': 'application/pdf', 'x-casa-left-out': left, 'content-disposition': `attachment; filename="recipe.pdf"; filename*=UTF-8''${encodeURIComponent('Crème Casserole.pdf')}` }); s.end(body);
      }, st.delay);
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

/** `share`: 'files' (an iPhone), 'none' (a desktop without it), 'hub' (the app without it). */
async function open(browser, url, share) {
  const page = await browser.newPage({ viewport: { width: 402, height: 874 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
  page.setDefaultTimeout(10_000);
  await page.routeWebSocket(/\/api\/v1\/stream/, () => {});
  await page.addInitScript((mode) => {
    window.shared = []; window.refuse = null;
    const set = (k, value) => Object.defineProperty(navigator, k, { value, configurable: true });
    set('canShare', mode === 'files' ? (d) => d.files?.every((f) => f instanceof File && f.type === 'application/pdf') : undefined);
    set('share', mode === 'files' ? async (d) => {
      if (window.refuse) { const n = window.refuse; window.refuse = null; throw new DOMException('no', n); }
      const f = d.files[0]; window.shared.push({ keys: Object.keys(d), name: f.name, type: f.type, text: await f.text() });
    } : undefined);
    if (mode === 'hub') window.webkit = { messageHandlers: {} };
  }, share);
  await page.goto(`${url}#kitchen/r/7`);
  const btn = page.locator('[data-share]');
  await btn.waitFor();
  return { page, btn, note: page.locator('.kshare .knote'), shared: () => page.evaluate(() => window.shared),
    label: (t) => page.locator(`[data-share]:has-text("${t}")`).waitFor(), refuse: (n) => page.evaluate((x) => { window.refuse = x; }, n),
    settle: () => page.waitForTimeout(800), // a second tap sooner is taken as a double tap
    until: async (n) => page.waitForFunction((x) => window.shared.length === x, n) };
}
const fetched = async (st, n) => { for (let i = 0; i < 100 && st.gets.length < n; i++) await new Promise((r) => setTimeout(r, 50)); assert.equal(st.gets.length, n); };
const shot = (page, name) => process.env.CASA_SHOT && page.screenshot({ path: `${process.env.CASA_SHOT}-${name}.png` });

browserTest('share a recipe: one tap shares the PDF file itself; cancel, refusal, servings', { timeout: 90000 }, async () => {
  const browser = await pw.chromium.launch();
  const { srv, st, url } = await boot();
  try {
    const { page, btn, note, shared, label, refuse, settle, until } = await open(browser, url, 'files');
    const box = await btn.boundingBox();
    assert.ok(box.height >= 44 && box.y + box.height < 874, 'a thumb target, on screen without scrolling');
    await shot(page, 'button');
    await fetched(st, 1); await page.waitForTimeout(150);
    await page.locator('input[name="date"]').fill('2027-02-03');
    await btn.tap(); await until(1);
    assert.deepEqual(await shared(), [{ keys: ['files'], name: 'Crème Casserole.pdf', type: 'application/pdf', text: '%PDF-1.4 test' }]);
    assert.equal(st.gets.length, 1, 'fetched ahead, not again'); assert.equal(await note.count(), 0);
    assert.equal(await page.locator('input[name="date"]').inputValue(), '2027-02-03', 'the rest of the page is not redrawn');

    // Cancelled: nothing to say, and it can be shared again.
    await settle(); await refuse('AbortError'); await btn.tap(); await page.waitForTimeout(150);
    assert.equal(await note.count(), 0); await label('Share');
    // Refused for want of a fresh tap: the button says what to do.
    await settle(); await refuse('NotAllowedError'); await btn.tap(); await label('PDF ready, tap to share');
    await shot(page, 'ready');
    await settle(); await btn.tap(); await until(2); await label('Share');
    // Anything else is said.
    await settle(); await refuse('DataError'); await btn.tap();
    await page.locator('.kshare .knote.bad:has-text("could not be shared")').waitFor();

    // Other servings: another PDF, once they settle.
    await page.locator('[data-serv="1"]').tap(); await page.locator('[data-serv="1"]').tap();
    await fetched(st, 2); assert.equal(st.gets[1], '7/pdf?servings=6'); assert.equal(await note.count(), 0);
  } finally { await browser.close(); srv.close(); }
});

browserTest('share a recipe: slow, failed, left-out photo, and leaving meanwhile', { timeout: 90000 }, async () => {
  const browser = await pw.chromium.launch();
  const { srv, st, url } = await boot();
  try {
    st.delay = 1500;
    const { page, btn, note, shared, label, settle, until } = await open(browser, url, 'files');
    await btn.tap(); await label('Making the PDF…'); await shot(page, 'making');
    await btn.tap(); await until(1); await label('Share');
    assert.equal(st.gets.length, 1, 'taps while it is made do not ask again');

    // Left the recipe before it was ready: no sheet over another page.
    await page.locator('[data-serv="1"]').tap(); await btn.tap(); await settle(); await btn.tap(); await label('Making the PDF…');
    await page.evaluate(() => { location.hash = '#kitchen/r/8'; });
    await page.locator('h3:has-text("Pie")').waitFor(); await page.waitForTimeout(2300);
    assert.equal((await shared()).length, 1); assert.equal(await note.count(), 0);

    // A PDF that cannot be made says why; the next tap tries again.
    st.delay = 0; st.fail = 'The font is missing.';
    await page.evaluate(() => { location.hash = '#kitchen/r/7'; }); await page.locator('h3:has-text("Casserole")').waitFor();
    await page.waitForTimeout(900); assert.equal(await note.count(), 0, 'getting ready early fails quietly');
    await btn.tap(); await page.locator('.kshare .knote.bad:has-text("could not be made: The font is missing.")').waitFor(); await shot(page, 'failed');
    st.fail = null; st.body = '<html>a login page'; await btn.tap(); await page.locator('.knote.bad:has-text("did not answer with a PDF")').waitFor();
    st.body = '%PDF-1.4 test'; st.left = 'photo';
    // Without its photo: said first, sent on the second tap.
    await btn.tap(); await label('PDF ready, tap to share'); assert.match(await note.textContent(), /photo could not be read/); await shot(page, 'left-out');
    assert.equal((await shared()).length, 1); await btn.tap(); await until(2);
  } finally { await browser.close(); srv.close(); }
});

browserTest('share a recipe: no file sharing: a download in a browser, a plain reason in the app', { timeout: 90000 }, async () => {
  const browser = await pw.chromium.launch();
  const { srv, st, url } = await boot();
  try {
    const a = await open(browser, url, 'none');
    await a.page.waitForTimeout(900); assert.equal(st.gets.length, 0, 'not made unless asked');
    const dl = a.page.waitForEvent('download'); await a.btn.tap();
    assert.equal((await dl).suggestedFilename(), 'Crème Casserole.pdf');
    await a.page.locator('.kshare .knote:has-text("Downloaded “Crème Casserole.pdf”")').waitFor(); await shot(a.page, 'downloaded');
    const b = await open(browser, url, 'hub');
    await b.btn.tap(); await b.page.locator('.kshare .knote.bad:has-text("Open casa in Safari")').waitFor();
  } finally { await browser.close(); srv.close(); }
});
