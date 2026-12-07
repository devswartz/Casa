/*
 * The desktop sidebar's usage block opens the Usage details, from any tab.
 *
 * ROOT CAUSE it guards: <body> carries data-view (the current panel), so the
 * sidebar's `closest('[data-view]')` from inside the block matched <body>, not
 * a tab button, "switched" to the current tab and never reached the usage
 * branch. It only worked on the very first paint, before body had data-view.
 *
 * Part 1 pins the wiring in the source. Part 2 clicks for real in headless
 * Chromium against web/ with a mocked API (skipped, visibly, when playwright or
 * a browser is not on this machine).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { extname, join } from 'node:path';

const WEB = new URL('../web/', import.meta.url).pathname;
const app = readFileSync(join(WEB, 'assets/app.js'), 'utf8');

test('wiring: usage is tested before tabs, tabs are buttons only, and it uses the Details path', () => {
  const m = app.match(/\$\('tabs'\)\.onclick = \(ev\) => \{([\s\S]*?)\n  \};/);
  assert.ok(m, 'tabs click handler found');
  const body = m[1];
  assert.ok(body.indexOf('[data-usage]') >= 0 && body.indexOf('[data-usage]') < body.indexOf('data-view'), 'usage first');
  assert.match(body, /claudeGo\('claude\/usage'\)/, 'the same call the Details link makes (usageClick)');
  assert.doesNotMatch(body, /closest\('\[data-view\]'\)/, "bare [data-view] matches <body data-view>");
  assert.match(body, /closest\('button\[data-view\]'\)/);
  assert.match(app, /onkeydown = \(ev\) => \{ if \(\(ev\.key === 'Enter' \|\| ev\.key === ' '\) && ev\.target\.matches\?\.\('\[data-usage\]'\)\) \{ ev\.preventDefault\(\); claudeGo\('claude\/usage'\)/);
  assert.match(app, /function usageClick\(t\) \{\n  if \(t\.closest\('\[data-usage\]'\)\) \{ claudeGo\('claude\/usage'\)/, 'Details link path unchanged');
});

let pw = null;
try { pw = createRequire('/home/agent/x32-simulator/package.json')('playwright'); } catch { /* none */ }
const HAVE = pw && existsSync(pw.chromium.executablePath());

test('real click: the sidebar block opens #claude/usage from home, claude, lab and a session', { skip: !HAVE && 'playwright/chromium not available' }, async () => {
  const now = Date.now();
  const ov = { accounts: [{ name: 'personal', online: true, as_of: now, limits: { five_hour: { util: 0.3, resets_at: now + 3e6 }, seven_day: { util: 0.5, resets_at: now + 3e8 } }, problems: [] }], sessions: [], runners: [], projects: [], needs: [] };
  const mime = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html' };
  const srv = createServer((q, s) => {
    const u = q.url.split('?')[0];
    const j = (o, c = 200) => { s.writeHead(c, { 'content-type': 'application/json' }); s.end(JSON.stringify(o)); };
    if (u === '/api/v1/me') return j({ name: 'D', surfaces: [{ name: 'claude' }, { name: 'metrics' }], library: true });
    if (u === '/api/v1/rooms') return j({ rooms: [] });
    if (u === '/api/v1/claude') return j(ov);
    if (u.startsWith('/api/')) return j({}, 404);
    let f = join(WEB, u === '/' ? 'index.html' : u);
    if (!existsSync(f) || u.includes('..')) f = join(WEB, 'index.html');
    s.writeHead(200, { 'content-type': mime[extname(f)] || 'text/plain' }); s.end(readFileSync(f));
  });
  await new Promise((r) => srv.listen(0, r));
  const browser = await pw.chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    for (const start of ['#home', '#claude', '#lab', '#claude/usage', '#claude/abc']) {
      for (const how of ['click', 'Enter', ' ']) {
        await page.goto(`http://localhost:${srv.address().port}/${start}`);
        await page.reload();
        await page.waitForSelector('.sidehub');
        await page.waitForTimeout(400);
        if (how === 'click') await page.locator('.sidehub h4').click();
        else { await page.locator('.sidehub').focus(); await page.keyboard.press(how === ' ' ? 'Space' : how); }
        await page.waitForSelector('#cl-usage', { timeout: 3000 });
        assert.equal(await page.evaluate(() => location.hash), '#claude/usage', `${start} via ${JSON.stringify(how)}`);
      }
    }
  } finally { await browser.close(); srv.close(); }
});
