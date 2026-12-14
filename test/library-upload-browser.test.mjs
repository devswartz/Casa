/*
 * Library upload in a real browser (headless Chromium, phone and desktop viewports)
 * against a mocked API: the Upload button IS a file input under the finger (CasaHub's
 * WKWebView ignored the old detached input, so nothing was ever sent), choosing a
 * file sends it at once, the panel keeps each file's status and a banner naming the
 * project, the list refreshes with the new item, and a failure shows the reason
 * with Retry. Skipped, visibly, when playwright or a browser is not on this machine.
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
  const items = [];
  const posts = [];
  const ctl = { fail: null };   // { status, body } answers the next POST with that
  const srv = createServer((q, s) => {
    const [u, qs] = q.url.split('?');
    const j = (o, c = 200) => { s.writeHead(c, { 'content-type': 'application/json' }); s.end(JSON.stringify(o)); };
    if (u === '/api/v1/me') return j({ user: 'devon', name: 'Devon', role: 'admin', surfaces: [], library: true });
    if (u === '/api/v1/rooms') return j({ rooms: [] });
    if (u === '/api/v1/library' && q.method === 'GET') return j({ items, limits: { upload_bytes: 500 * 1048576 }, usage: { used_bytes: 0, limit_bytes: 4 * 1073741824, file_limit_bytes: 500 * 1048576, min_free_bytes: 0, free_bytes: 1e12, files: items.length } });
    if (u === '/api/v1/library' && q.method === 'POST') {
      const chunks = []; q.on('data', (c) => chunks.push(c)); q.on('end', () => {
        const p = new URLSearchParams(qs);
        posts.push({ query: Object.fromEntries(p), headers: q.headers, body: Buffer.concat(chunks).toString() });
        if (ctl.fail) { const f = ctl.fail; ctl.fail = null; s.writeHead(f.status, { 'content-type': 'text/plain' }); s.end(f.body); return; }
        const now = Date.now(); const id = (items.length + 1).toString(16).padStart(16, 'a');
        const head = { id: id.replace(/a/g, 'b'), item_id: id, n: 1, filename: p.get('filename'), ext: '.txt', category: 'other', view: 'none', mime: 'text/plain', size: chunks.reduce((n, c) => n + c.length, 0), tags: [], note: '', saved_at: now, thumb: null };
        const item = { id, project: p.get('project'), title: p.get('title') || p.get('filename'), created_at: now, updated_at: now, head };
        items.unshift(item);
        j({ created: true, item, rev: head, link: `/#library/${id}` }, 201);
      });
      return;
    }
    if (u.startsWith('/api/')) return j({}, 404);
    let f = join(WEB, u === '/' ? 'index.html' : u);
    if (!existsSync(f) || u.includes('..')) f = join(WEB, 'index.html');
    s.writeHead(200, { 'content-type': mime[extname(f)] || 'text/plain' }); s.end(readFileSync(f));
  });
  await new Promise((r) => srv.listen(0, r));
  return { srv, items, posts, ctl, url: `http://localhost:${srv.address().port}/#library` };
}

for (const [label, viewport] of [['phone', { width: 390, height: 844 }], ['desktop', { width: 1400, height: 900 }]]) {
  test(`real upload (${label}): choose a file, it is sent at once, the status stays, the list shows it; a failure shows the reason and Retry works`,
    { skip: !HAVE && 'playwright/chromium not available', timeout: 90000 }, async () => {
      const browser = await pw.chromium.launch();
      const t = await boot();
      try {
        const page = await browser.newPage({ viewport, hasTouch: label === 'phone', isMobile: label === 'phone' });
        await page.routeWebSocket(/\/api\/v1\/stream/, () => {});
        await page.goto(t.url);
        const picker = page.locator('.libtop [data-upinput]');
        await picker.waitFor({ state: 'attached' });
        // The tap on "Upload" lands on the file input itself (what CasaHub's web view needs).
        const hit = await page.evaluate(() => {
          const lab = document.querySelector('.libtop .libpick'); const r = lab.getBoundingClientRect();
          const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          const inp = lab.querySelector('input');
          return { tag: at?.tagName, type: at?.type, display: getComputedStyle(inp).display, w: inp.getBoundingClientRect().width, text: lab.textContent.trim() };
        });
        assert.deepEqual(hit, { tag: 'INPUT', type: 'file', display: 'block', w: hit.w, text: 'Upload' });
        assert.ok(hit.w > 30, 'the input covers the button');

        // A real file chooser opened by tapping the button.
        const btn = page.locator('.libtop .libpick');
        const [chooser] = await Promise.all([page.waitForEvent('filechooser'), label === 'phone' ? btn.tap() : btn.click()]);
        await chooser.setFiles({ name: 'garage plan.txt', mimeType: 'text/plain', buffer: Buffer.from('hello library') });
        await page.waitForFunction(() => /Uploaded 1 file to “Uploads”/.test(document.querySelector('.libup-banner')?.textContent || ''), null, { timeout: 8000 });
        assert.equal(t.posts.length, 1, 'one request, with no second tap');
        const p = t.posts[0];
        assert.deepEqual([p.query.filename, p.query.project, p.query.title, p.body], ['garage plan.txt', 'Uploads', 'garage plan', 'hello library']);
        assert.equal(p.headers['x-casa'], '1'); assert.equal(p.headers['content-type'], 'application/octet-stream');
        assert.match(await page.locator('.libup-row.done').innerText(), /garage plan\.txt[\s\S]*Saved to “Uploads”[\s\S]*Open/);
        // The list refreshed: the new project is on the landing page.
        await page.waitForFunction(() => /Uploads/.test(document.querySelector('[data-llist]')?.textContent || ''), null, { timeout: 5000 });
        await page.waitForFunction((re) => new RegExp(re).test(document.querySelector('[data-sub]')?.textContent || ''), '1 project · 1 item', { timeout: 5000 });
        assert.match(await page.locator('[data-sub]').innerText(), /1 project · 1 item/);

        // An edge failure: the reason shows, stays, and Retry sends it again.
        t.ctl.fail = { status: 502, body: 'error code: 502' };
        await page.locator('.libup [data-upinput]').setInputFiles({ name: 'second.txt', mimeType: 'text/plain', buffer: Buffer.from('two') });
        await page.waitForSelector('.libup-row.error');
        assert.match(await page.locator('.libup-row.error').innerText(), /answered 502 \(error code: 502\): casa is down/);
        assert.match(await page.locator('.libup-banner').innerText(), /1 file not saved/);
        assert.equal(await page.locator('.libup-row.done').count(), 1, 'the earlier success is still listed');
        await page.locator('[data-upretry]').click();
        await page.waitForFunction(() => document.querySelectorAll('.libup-row.done').length === 2, null, { timeout: 8000 });
        assert.equal(t.posts.length, 3);
        assert.match(await page.locator('.libup-banner').innerText(), /Uploaded 2 files to “Uploads”/);
        await page.waitForFunction((re) => new RegExp(re).test(document.querySelector('[data-sub]')?.textContent || ''), '1 project · 2 items', { timeout: 5000 });
        assert.match(await page.locator('[data-sub]').innerText(), /1 project · 2 items/);
      } finally { await browser.close(); t.srv.close(); }
    });
}
