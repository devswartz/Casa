// Play on TV: renders the button, the progress sheet, failures and the mini
// remote against mock.mjs (no TV, no casa, no Jellyfin), at phone and desktop
// sizes, and checks what the page sends.
//   PW=<path to playwright's index.mjs> node tools/movies-render/tv.mjs [outdir]
import { mkdir } from 'node:fs/promises';
import { startMock } from './mock.mjs';

const { chromium, devices } = await import(process.env.PW || 'playwright');
const out = process.argv[2] || '/home/agent/movies-tv/survey/screens/tv';
await mkdir(out, { recursive: true });
const T = await startMock('web');
const browser = await chromium.launch();
let fails = 0;
const check = (n, ok, d = '') => { if (!ok) fails++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  — ' + d : ''}`); };
const hex = (n) => n.toString(16).padStart(32, '0');

for (const [label, opts] of [['phone', { ...devices['iPhone 14'] }], ['desktop', { viewport: { width: 1280, height: 860 } }]]) {
  delete opts.defaultBrowserType;
  const ctx = await browser.newContext(opts);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  const shot = (n) => page.screenshot({ path: `${out}/${label}-${n}.png` });
  const go = async (hash, wait) => { await page.evaluate((h) => { location.hash = h; }, hash); await page.waitForSelector(wait); await page.waitForTimeout(500); };
  const reset = (steps) => { T.tv.steps = steps; T.tv.session = null; T.tv.enabled = true; };

  reset(['preparing', 'tv_on', 'starting_jellyfin', 'sending', 'playing']);
  await page.goto(T.url + '/#movies'); await page.waitForSelector('#view-movies .mv-rail', { timeout: 8000 }); await page.waitForTimeout(600);
  check(`${label}: Continue watching has TV buttons`, (await page.locator('.mv-cw .mv-tvchip').count()) === 2);
  await shot('01-home');

  await go('movies/item/' + hex(1), '.mv-hero');
  check(`${label}: detail has Play on TV`, await page.locator('[data-tv]').isVisible());
  await shot('02-item');

  // progress: freeze on "Turning on the TV"
  reset(['preparing', 'tv_on']);
  await page.click('[data-tv]');
  await page.waitForSelector('.mvtv-steps li.now'); await page.waitForTimeout(1800);
  check(`${label}: progress shows the step`, /Turning on the TV/.test(await page.locator('.mvtv').innerText()));
  check(`${label}: POST carries only the item id`, JSON.stringify(T.tv.posts.at(-1)) === JSON.stringify({ item_id: hex(1) }), JSON.stringify(T.tv.posts.at(-1)));
  await shot('03-progress');
  await page.click('.mvtv-x');

  for (const f of ['busy', 'endpoint_missing', 'no_session']) {
    reset(['preparing', f]);
    await page.click('[data-tv]');
    await page.waitForSelector('.mvtv .mv-err', { timeout: 6000 }); await page.waitForTimeout(300);
    check(`${label}: ${f} shown with its reason`, (await page.locator('.mvtv .mv-err').innerText()).length > 20);
    await shot(`04-fail-${f}`);
    await page.click('.mvtv-x');
  }

  // success -> toast -> remote
  reset(['preparing', 'tv_on', 'starting_jellyfin', 'sending', 'playing']);
  await page.click('[data-tv]');
  await page.waitForSelector('.mvtv-toast', { timeout: 10000 });
  check(`${label}: toast says Playing on Living Room TV`, /Playing on Living Room TV/.test(await page.locator('.mvtv-toast').innerText()));
  await page.waitForSelector('.mvtv-remote'); await page.waitForTimeout(400);
  await shot('05-remote');
  await page.waitForTimeout(3200);
  await page.click('[data-tvc="seek"][data-s="30"]');
  await page.waitForTimeout(300);
  check(`${label}: +30 sends seek 30`, JSON.stringify(T.tv.posts.at(-1)) === JSON.stringify({ action: 'seek', seconds: 30 }));
  await page.click('[data-tvc="playpause"]'); await page.waitForTimeout(1200);
  check(`${label}: pause shows Paused`, /Paused/.test(await page.locator('.mvtv').innerText()));
  await shot('06-remote-paused');
  await page.click('[data-tvhome]'); await page.waitForTimeout(400);
  check(`${label}: Done watching closes the sheet`, (await page.locator('#mvtv').count()) === 0 && T.tv.posts.at(-1).home === true);

  // not configured: no buttons anywhere
  T.tv.enabled = false;
  await page.goto(T.url + '/#movies'); await page.reload(); await page.waitForSelector('#view-movies .mv-rail'); await page.waitForTimeout(500);
  check(`${label}: no TV buttons when Play on TV is off`, (await page.locator('[data-tv]').count()) === 0);
  check(`${label}: no page errors`, errors.length === 0, errors.join(' | '));
  await ctx.close();
}
await browser.close(); T.close();
console.log(fails ? `${fails} FAILED` : 'all passed', '→', out);
process.exit(fails ? 1 : 0);
