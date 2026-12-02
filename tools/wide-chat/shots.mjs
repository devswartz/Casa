/*
 * Devon, 2026-12-02, wide desktop: "Can we fix all the blank space to the left
 * of the projects? On larger screens we should let the chat use more space."
 *
 *   npm i --no-save playwright@1.65.2 && npx playwright install chromium   # once
 *   node tools/wide-chat/shots.mjs web <outdir> [prefix]
 *
 * Opens a chat holding a wide drawing and a long paragraph at 1400, 1920 and
 * 2560 px wide, screenshots each, and checks the geometry: the projects column
 * starts at the content edge (no centring gap), the chat fills the rest, the
 * image spans the chat, and the composer spans the chat. Exit status is the
 * number of failures. Not part of `npm test` (Playwright is not a dependency).
 */
import { chromium } from 'playwright';
import { startMock } from '../composer-webkit/mock.mjs';

const [webroot = 'web', out = '.', prefix = ''] = process.argv.slice(2);
const T = await startMock(webroot);
// A wide engineering-style drawing, 2400×1000.
const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="2400" height="1000" viewBox="0 0 2400 1000"><rect width="2400" height="1000" fill="#fff"/>
<rect x="20" y="20" width="2360" height="960" fill="none" stroke="#000" stroke-width="3"/>
<ellipse cx="500" cy="500" rx="300" ry="200" fill="none" stroke="#000" stroke-width="3"/>
<rect x="900" y="300" width="900" height="400" rx="200" fill="none" stroke="#000" stroke-width="3"/>
<circle cx="2100" cy="500" r="180" fill="none" stroke="#000" stroke-width="3"/>
<text x="1200" y="900" font-size="48" text-anchor="middle" font-family="sans-serif">INNER PLY · 2400 × 1000 TEST DRAWING</text></svg>`;
const prose = 'This paragraph is deliberately long so the text measure can be judged on a very wide screen. '.repeat(8);
const events = [
  { seq: 1, ts: Date.now(), e: { k: 'user', text: 'Show me the drawing after the fix' } },
  { seq: 2, ts: Date.now(), e: { k: 'text', text: prose } },
  { seq: 3, ts: Date.now(), e: { k: 'show', file: { url: '/drawing.svg', name: 'drawing.svg', mime: 'image/svg+xml', size: svg.length }, caption: 'Drawing after the fix' } },
  { seq: 4, ts: Date.now(), e: { k: 'text', text: 'Done.' } },
];
let fails = 0;
const check = (name, ok, detail = '') => { if (!ok) fails++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`); };
const browser = await chromium.launch();
for (const [width, height] of [[1400, 900], [1920, 1080], [2560, 1440]]) {
  const page = await (await browser.newContext({ viewport: { width, height } })).newPage();
  page.on('pageerror', (e) => { fails++; console.log('PAGEERROR', e.message); });
  await page.route('**/drawing.svg', (r) => r.fulfill({ contentType: 'image/svg+xml', body: svg }));
  await page.route(/\/api\/v1\/claude\/sessions\/s1(\?|$)/, (r) => r.fulfill({ contentType: 'application/json',
    body: JSON.stringify({ session: T.session, online: true, pending: [], team: null, events }) }));
  await page.goto(T.url + '/#claude/s1');
  await page.waitForSelector('#cl-comp textarea[data-input]');
  await page.waitForFunction(() => document.querySelector('.cmedia img')?.complete);
  await page.waitForTimeout(400);
  const g = await page.evaluate(() => {
    const b = (s) => { const r = document.querySelector(s)?.getBoundingClientRect(); return r ? { l: Math.round(r.left), r: Math.round(r.right), w: Math.round(r.width) } : null; };
    const side = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--side')) || 0;
    return { side, vw: innerWidth, cside: b('#cl-side'), cmain: b('#view-claude > .cmain'), img: b('.cmedia img'), comp: b('#cl-comp .ccomp') || b('#cl-comp'), text: b('.ctext') };
  });
  console.log(width, JSON.stringify(g));
  check(`${width}: projects start at the content edge`, g.cside && g.cside.l - g.side <= 48, `gap ${g.cside && g.cside.l - g.side}px`);
  check(`${width}: projects column 340–360 px`, g.cside && g.cside.w >= 330 && g.cside.w <= 362, `${g.cside?.w}px`);
  check(`${width}: chat reaches the right edge`, g.cmain && g.vw - g.cmain.r <= 48, `right gap ${g.cmain && g.vw - g.cmain.r}px`);
  check(`${width}: image spans the chat`, g.img && g.img.w >= g.cmain.w - 4, `img ${g.img?.w} / chat ${g.cmain?.w}`);
  check(`${width}: composer spans the chat`, g.comp && Math.abs(g.comp.w - g.cmain.w) <= 4, `comp ${g.comp?.w} / chat ${g.cmain?.w}`);
  await page.screenshot({ path: `${out}/${prefix}${width}.png` });
  await page.close();
}
await browser.close(); T.close();
console.log(fails ? `${fails} FAILED` : 'all passed');
process.exit(fails);
