/*
 * Regression check for "the Claude message box loses focus while typing" (desktop Chromium).
 *   npm i --no-save playwright@1.65.2 && npx playwright install chromium
 *   node tools/input-focus/regress.mjs web
 * Types while (a) frames flood in, (b) something blurs the box mid-sentence,
 * (c) the box is disabled for a moment by a state flip (session fault, then back).
 * Not part of `npm test` (Playwright is not a dependency).
 */
import { chromium } from 'playwright';
import { startMock } from '../composer-webkit/mock.mjs';
const T = await startMock(process.argv[2] || 'web');
const browser = await chromium.launch();
let fails = 0;
const check = (n, ok, d = '') => { if (!ok) fails++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  — ' + d : ''}`); };
const TA = '#cl-comp textarea[data-input]';
for (const [label, vp] of [['desktop 1400', { width: 1400, height: 900 }], ['narrow 390', { width: 390, height: 800 }]]) {
  const page = await (await browser.newContext({ viewport: vp })).newPage();
  page.on('pageerror', (e) => { fails++; console.log('PAGEERROR', e.message); });
  await page.goto(T.url + '/#claude/s1');
  await page.waitForSelector(TA); await page.waitForTimeout(400);
  await page.click(TA);
  const state = () => page.evaluate((sel) => ({ v: document.querySelector(sel).value, f: document.activeElement === document.querySelector(sel), c: document.querySelector(sel).selectionStart }), TA);
  let want = '';
  const type = async (t) => { want += t; await page.keyboard.type(t, { delay: 25 }); };
  const flood = setInterval(() => { T.overview(); T.meter(); }, 80);
  await type('alpha bravo ');
  await page.evaluate((sel) => document.querySelector(sel).blur(), TA);       // (b) a stray blur
  await page.waitForTimeout(80);
  check(`${label}: focus returned after a stray blur`, (await state()).f);
  await type('charlie ');
  T.setStatus('fault'); await page.waitForTimeout(120);                        // (c) disabled for a moment
  T.setStatus('idle'); await page.waitForTimeout(400);
  check(`${label}: focus returned after the box was disabled and re-enabled`, (await state()).f);
  await type('delta');
  clearInterval(flood);
  const r = await state();
  check(`${label}: every key landed, in order`, r.v === want, JSON.stringify(r.v));
  check(`${label}: caret at the end`, r.c === want.length, String(r.c));
  // A deliberate Tab away must NOT be undone.
  await page.keyboard.press('Tab'); await page.waitForTimeout(300);
  check(`${label}: Tab still leaves the box`, !(await state()).f);
  await page.close();
}
await browser.close(); T.close();
process.exit(fails);
