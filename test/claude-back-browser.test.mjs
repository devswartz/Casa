/*
 * Back from a chat reaches the Claude list, also when the chat was opened from
 * a push or a casa:// link.
 *
 * ROOT CAUSE it guards: the iOS shell (WebShellView.navigate) opens a push as a
 * NEW document at /claude/<id>. Its history entry sat straight on top of the
 * page Devon was on — usually #apps, the More tab — so the edge swipe
 * (WKWebView history, which never sees the in-page back control) went to More.
 * start() now puts #claude underneath (claude-nav.js landOn).
 *
 * Headless Chromium against web/ with a mocked API (skipped, visibly, when
 * playwright or a browser is not on this machine).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { extname, join } from 'node:path';

const WEB = new URL('../web/', import.meta.url).pathname;
let pw = null;
try { pw = createRequire('/home/agent/x32-simulator/package.json')('playwright'); } catch { /* none */ }
const HAVE = pw && existsSync(pw.chromium.executablePath());

test('phone: More -> a push opens a chat -> back is the Claude list -> back is More', { skip: !HAVE && 'playwright/chromium not available' }, async () => {
  const now = Date.now();
  const sess = { id: 'abc', title: 'Chat one', project: 'casa', runner: 'ct105', status: 'idle', updated_at: now, created_at: now };
  const ov = { accounts: [], sessions: [sess], runners: [{ name: 'ct105', online: true }], projects: [], needs: [] };
  const mime = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html' };
  const srv = createServer((q, s) => {
    const u = q.url.split('?')[0];
    const j = (o, c = 200) => { s.writeHead(c, { 'content-type': 'application/json' }); s.end(JSON.stringify(o)); };
    if (u === '/api/v1/me') return j({ name: 'D', surfaces: [{ name: 'claude' }, { name: 'apps' }], library: true });
    if (u === '/api/v1/rooms') return j({ rooms: [] });
    if (u === '/api/v1/claude') return j(ov);
    // The chat itself (a 404 here reads as 'session gone' and swaps to the list).
    if (u === '/api/v1/claude/sessions/abc') return j({ session: sess, events: [] });
    if (u.startsWith('/api/')) return j({}, 404);
    let f = join(WEB, u === '/' ? 'index.html' : u);
    if (!existsSync(f) || u.includes('..')) f = join(WEB, 'index.html');
    s.writeHead(200, { 'content-type': mime[extname(f)] || 'text/plain' }); s.end(readFileSync(f));
  });
  await new Promise((r) => srv.listen(0, r));
  const base = `http://localhost:${srv.address().port}`;
  const browser = await pw.chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const where = () => page.evaluate(() => ({ hash: location.hash, view: document.body.dataset.view }));
    await page.goto(`${base}/`);
    await page.waitForSelector('#tabs button[data-view="apps"]');
    await page.click('#tabs button[data-view="apps"]');
    await page.waitForFunction(() => location.hash === '#apps');
    // What WebShellView.navigate does with casa://claude/abc: a new document.
    await page.goto(`${base}/claude/abc`);
    await page.waitForFunction(() => location.hash === '#claude/abc' && document.body.dataset.view === 'claude');
    await page.goBack(); // the edge swipe
    await page.waitForFunction(() => location.hash !== '#claude/abc' && document.body.dataset.view !== undefined, null, { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(200);
    assert.deepEqual(await where(), { hash: '#claude', view: 'claude' }, 'back from the chat is the Claude list');
    // The list -> chat -> back path (unchanged) on the same stack.
    await page.locator('#view-claude [data-sid="abc"]').first().click();
    await page.waitForFunction(() => location.hash === '#claude/abc');
    await page.goBack();
    await page.waitForFunction(() => location.hash === '#claude');
    // Back from the list leaves for where Devon was, as before.
    await page.goBack(); // a different document: polling waits do not survive it, so wait for the load
    await page.waitForLoadState('load');
    assert.equal(await page.evaluate(() => location.hash), '#apps');
    // A reload of the chat does not stack a second list entry.
    await page.goto(`${base}/#apps`);
    await page.goto(`${base}/claude/abc`);
    await page.waitForFunction(() => location.hash === '#claude/abc');
    const len = await page.evaluate(() => history.length);
    await page.reload();
    await page.waitForSelector('#view-claude [data-back]');
    assert.equal(await page.evaluate(() => history.length), len, 'reload adds no entry');
    assert.equal(await page.evaluate(() => location.hash), '#claude/abc', 'still the chat');
    // The in-page back control is the same step as the swipe: the list.
    await page.click('#view-claude [data-back]');
    await page.waitForFunction(() => location.hash === '#claude');
    assert.equal(await page.evaluate(() => history.length), len, 'back control went back, it did not push');
  } finally { await browser.close(); srv.close(); }
});
