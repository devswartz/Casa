/*
 * Kitchen's Add recipe page in a real browser (headless Chromium) against a mocked API: one box, one photo or
 * file, one submit, for every way in; a failure keeps what was entered; the heading button and the tabs fit a phone.
 * Needs a browser: see browser.mjs.
 */
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join } from 'node:path';
import { browserTest, pw } from './browser.mjs';
const WEB = new URL('../web/', import.meta.url).pathname;
const mime = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html' };
const LINK = 'https://recipes.example/stew', TEXT = '2 lb beef, 3 carrots. Brown the beef and simmer it for two hours.';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

async function boot() {
  const st = { sent: [], fail: null, hold: null };
  const summary = { recipes: 2, new: 2, existing: 0, duplicate: 0, failed: 0, with_photo: 0 };
  const srv = createServer(async (q, s) => {
    const [u, qs] = q.url.split('?');
    const j = (o, c = 200) => { s.writeHead(c, { 'content-type': 'application/json' }); s.end(JSON.stringify(o)); };
    if (u === '/api/v1/me') return j({ user: 'someone', name: 'Someone', role: 'admin', surfaces: [], kitchen: true });
    if (u === '/api/v1/rooms') return j({ rooms: [] });
    if (u === '/api/v1/kitchen/recipes') return j({ recipes: [], tags: [] });
    if (u.startsWith('/api/v1/kitchen/import/')) {
      const parts = []; for await (const c of q) parts.push(c);
      const raw = Buffer.concat(parts), what = u.slice('/api/v1/kitchen/import/'.length), type = q.headers['content-type'] || '';
      if (q.method === 'DELETE') return j({});
      let body = null;
      if (type.startsWith('multipart/')) {
        const f = await new Response(raw, { headers: { 'content-type': type } }).formData();
        body = { text: f.get('text'), url: f.get('url'), name: f.get('file').name, type: f.get('file').type };
      } else if (type.startsWith('application/json')) body = JSON.parse(raw);
      st.sent.push([what, body ?? qs]);
      if (st.hold) await st.hold;
      if (st.fail) return j(st.fail, st.fail.status);
      if (what === 'crouton') return j({ session: 's1', rebuild_available: false, summary, items: [] });
      if (what === 'crouton/s1/commit') return j({ imported: 2, existing: 0, duplicate: 0, failed: [], warnings: [], ids: [1, 2] });
      return j({ draft: { title: 'Stew', ingredients: [], steps: [], tags: [] }, via: 'claude-text', warnings: [], attempts: [], duplicates: [] });
    }
    if (u.startsWith('/api/')) return j({}, 404);
    let f = join(WEB, u === '/' ? 'index.html' : u);
    if (!existsSync(f) || u.includes('..')) f = join(WEB, 'index.html');
    s.writeHead(200, { 'content-type': mime[extname(f)] || 'text/plain' }); s.end(readFileSync(f));
  });
  await new Promise((r) => srv.listen(0, r));
  const browser = await pw.chromium.launch();
  const url = `http://localhost:${srv.address().port}/`;
  const open = async (hash, width = 402) => {
    const page = await browser.newPage({ viewport: { width, height: 874 }, hasTouch: true, isMobile: true });
    page.setDefaultTimeout(10_000);
    await page.routeWebSocket(/\/api\/v1\/stream/, () => {});
    await page.goto(`${url}#${hash}`); await page.locator('#view-kitchen .kwrap').waitFor();
    return { page, box: page.locator('[data-add-in] textarea'), pick: page.locator('[data-add-file]'), go: page.locator('[data-add-in] [type=submit]'),
      editor: () => page.locator('[data-edit]').waitFor(), card: page.locator('.kaddr') };
  };
  return { st, open, close: async () => { await browser.close(); srv.close(); } };
}

browserTest('add recipe: link, text, photo, PDF, text file, and a file with text each go out once, to the editor', { timeout: 90000 }, async () => {
  const { st, open, close } = await boot();
  const photo = { name: 'card.png', mimeType: 'image/png', buffer: PNG };
  const doc = { name: 'stew.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4') };
  const txt = { name: 'stew.txt', mimeType: 'text/plain', buffer: Buffer.from(TEXT) };
  const cases = [
    [LINK, null, ['url', { url: LINK }]],
    [TEXT, null, ['text', { text: TEXT }]],
    [`${LINK}\n\n${TEXT}`, null, ['text', { text: TEXT, url: LINK }]],
    ['', photo, ['file', { text: null, url: null, name: 'card.png', type: 'image/png' }]],
    ['', doc, ['file', { text: null, url: null, name: 'stew.pdf', type: 'application/pdf' }]],
    ['', txt, ['file', { text: null, url: null, name: 'stew.txt', type: 'text/plain' }]],
    [`for 6 ${LINK}`, photo, ['file', { text: 'for 6', url: LINK, name: 'card.png', type: 'image/png' }]],
  ];
  try {
    await Promise.all(cases.map(async ([text, file, want]) => {
      const { page, box, pick, go, editor } = await open('kitchen/add');
      await box.fill(text);
      if (file) { await pick.setInputFiles(file); await page.locator(`.kfile:has-text("${file.name}")`).waitFor(); assert.equal(await box.inputValue(), text, 'attaching keeps the text'); }
      await go.tap(); await editor();
      assert.equal(st.sent.filter((x) => JSON.stringify(x) === JSON.stringify(want)).length, 1, JSON.stringify([want, st.sent]));
    }));
    assert.equal(st.sent.length, cases.length);
  } finally { await close(); }
});

browserTest('add recipe: nothing entered, busy, failure keeps the input, remove, fill in by hand and back', { timeout: 90000 }, async () => {
  const { st, open, close } = await boot();
  try {
    const { page, box, pick, go, editor, card } = await open('kitchen/add');
    assert.equal(await page.locator('#view-kitchen :text("Type it in")').count(), 0);
    await go.tap(); await page.locator('.kerr:has-text("Paste a link or the recipe text")').waitFor(); assert.equal(st.sent.length, 0);
    await box.fill('for 6 people'); await pick.setInputFiles({ name: 'card.png', mimeType: 'image/png', buffer: PNG });
    let release; st.hold = new Promise((r) => { release = r; }); st.fail = { status: 422, error: 'No recipe found in that photo: it shows a cat.' };
    await go.tap(); await page.locator('[role=status]:has-text("Reading the photo")').waitFor();
    assert.ok(await go.isDisabled()); assert.ok(await pick.isDisabled());
    release(); st.hold = null;
    await page.locator('.kerr:has-text("it shows a cat")').waitFor();
    assert.equal(await box.inputValue(), 'for 6 people'); assert.equal(await page.locator('.kfile img').count(), 1);
    await page.locator('[data-add-self]').tap(); await editor();
    assert.equal(await page.locator('[data-edit] [name=notes]').inputValue(), 'for 6 people');
    await page.locator('[data-cancel]').tap(); await card.waitFor();
    assert.equal(await box.inputValue(), 'for 6 people'); assert.equal(await page.locator('.kfile').count(), 1, 'Cancel brings it all back');
    await page.locator('[data-add-remove]').tap(); assert.equal(await page.locator('.kfile').count(), 0);
    // A refused link leaves room under it for the page's text.
    st.fail = { status: 502, error: 'Could not fetch the page.', manual: ['text', 'photo'], attempts: [] };
    await box.fill(LINK); await go.tap(); await page.locator('.kerr a[href="' + LINK + '"]').waitFor();
    assert.equal(await box.inputValue(), `${LINK}\n\n`);
    st.fail = null; await box.fill(`${LINK}\n\n${TEXT}`); await go.tap(); await editor();
    assert.deepEqual(st.sent.at(-1), ['text', { text: TEXT, url: LINK }]);
    // Refused before it is sent: two photos at once.
    const b = await open('kitchen/add'); const n = st.sent.length;
    await b.pick.setInputFiles(['a', 'b'].map((x) => ({ name: `${x}.png`, mimeType: 'image/png', buffer: PNG })));
    await b.page.locator('.kerr:has-text("one photo or file at a time")').waitFor(); assert.equal(st.sent.length, n);
    // Pasting a screenshot attaches it.
    await b.page.evaluate(() => { const d = new DataTransfer(); d.items.add(new File(['x'], 'shot.png', { type: 'image/png' })); document.querySelector('[data-add-in] textarea').dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true })); });
    await b.page.locator('.kfile:has-text("shot.png")').waitFor(); assert.equal(st.sent.length, n);
  } finally { await close(); }
});

browserTest('add recipe: Crouton files open their preview here, one session, and the text waits', { timeout: 90000 }, async () => {
  const { st, open, close } = await boot();
  try {
    const { page, box, pick, go } = await open('kitchen/add');
    await box.fill(TEXT);
    await pick.setInputFiles(['a', 'b'].map((n) => ({ name: `${n}.crumb`, mimeType: 'application/octet-stream', buffer: Buffer.from('{}') })));
    await page.locator('.kfile:has-text("2 Crouton files")').waitFor(); await go.tap();
    await page.locator('.kcrouton:has-text("2 recipes: 2 new")').waitFor();
    assert.deepEqual(st.sent, [['crouton', 'name=a.crumb'], ['crouton', 'name=b.crumb&session=s1']]);
    await page.locator('[data-crouton-go]').tap(); await page.locator('.kcrouton:has-text("Imported 2 new recipes")').waitFor();
    await page.locator('[data-crouton-close]').tap(); assert.equal(await box.inputValue(), TEXT);
  } finally { await close(); }
});

browserTest('kitchen heading: Add recipe beside it on Recipes only, no More link, tabs fit every phone, strip under the clock', { timeout: 90000 }, async () => {
  const { open, close } = await boot();
  try {
    await Promise.all([320, 375, 402, 430].map(async (w) => {
      const { page } = await open('kitchen', w);
      const add = page.locator('#view-kitchen .khd [data-go="kitchen/add"]');
      const [b, h] = [await add.boundingBox(), await page.locator('#view-kitchen h2').evaluate((e) => { const r = document.createRange(); r.selectNodeContents(e); const x = r.getBoundingClientRect(); return { right: x.right, mid: x.top + x.height / 2 }; })];
      assert.ok(b.height >= 44 && b.x > h.right + 8 && b.x + b.width <= w && Math.abs(b.y + b.height / 2 - h.mid) < 4, `${w}: ${JSON.stringify([b, h])}`);
      assert.equal(await page.locator('#view-kitchen [data-back]').count(), 0);
      assert.match(await page.locator('#view-kitchen .kcard .empty').textContent(), /Tap Add recipe/);
      for (const hash of ['kitchen', 'kitchen/add', 'kitchen/shop', 'kitchen/plan', 'kitchen/receipts']) {
        await page.evaluate((x) => { location.hash = `#${x}`; }, hash);
        await page.waitForFunction((x) => (document.querySelector('#view-kitchen .kt.on')?.dataset.go === (x === 'kitchen/add' ? 'kitchen' : x)) && !!document.querySelector('[data-add-in]') === (x === 'kitchen/add'), hash);
        assert.equal(await add.count(), hash === 'kitchen' ? 1 : 0, hash);
        const wide = await page.evaluate(() => ({ doc: document.documentElement.scrollWidth, tabs: [...document.querySelectorAll('.kt')].filter((t) => t.scrollWidth > t.clientWidth).length, acts: [...document.querySelectorAll('.kadd-acts .kbtn')].filter((t) => t.scrollWidth > t.clientWidth || t.getBoundingClientRect().right > t.closest('form').getBoundingClientRect().right - 10).length }));
        assert.deepEqual(wide, { doc: w, tabs: 0, acts: 0 }, `${w} ${hash}`);
      }
      const back = page.locator('#view-kitchen [data-back]');
      await page.evaluate(() => { location.hash = '#kitchen/add'; }); await back.tap(); await add.waitFor();
    }));
    const { page } = await open('kitchen');
    const on = () => page.locator('#sbar').evaluate((e) => e.classList.contains('on'));
    assert.equal(await on(), false);
    await page.evaluate(() => { document.querySelector('.kwrap').style.minHeight = '3000px'; scrollTo(0, 200); });
    await page.locator('#sbar.on').waitFor({ state: 'attached' });
    await page.evaluate(() => scrollTo(0, 0)); await page.waitForFunction(() => !document.querySelector('#sbar').classList.contains('on'));
  } finally { await close(); }
});
