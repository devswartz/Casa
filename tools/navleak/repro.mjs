/*
 * Leaving the Claude tab must leave nothing of it behind (Devon, 2026-12-02:
 * "When I go to claude and then navigate to another tab, it inserts the
 * claude elements inside that page"), the window title must be plain text,
 * and the Claude header's machine pill must not crowd the + button.
 *
 *   npm i --no-save playwright@1.65.2 && npx playwright install chromium webkit   # once
 *   node tools/navleak/repro.mjs web
 *
 * Runs the real web client against tools/composer-webkit/mock.mjs, in desktop
 * Chromium (1400×830, the PWA in the report) and WebKit iPhone emulation.
 * Against origin/main at 1c16ecf: desktop fails every "Claude hidden" check
 * and the title check. Exit status is the number of failures.
 * Not part of `npm test`: Playwright is not a dependency of this repo
 * (test/view-css.test.mjs is the browser-free half of the leak check).
 */
import { chromium, webkit, devices } from 'playwright';
import { startMock } from '../composer-webkit/mock.mjs';

const webroot = process.argv[2] || 'web';
const ent = (entity_id, name, domain, state, attributes = {}) => ({ entity_id, name, domain, state, attributes });
const rooms = [
  { area: 'Living Room', entities: [ent('light.lamp', 'Living Room Lamp', 'light', 'on'), ent('light.tv', 'Living Room TV Light', 'light', 'off')] },
  { area: 'Outside', entities: [ent('lock.front', 'Outside Front Door', 'lock', 'locked'), ent('cover.garage', 'Outside Garage', 'cover', 'closed'), ent('climate.t', 'Thermostat', 'climate', 'heat', { current_temperature: 67 })] },
];
const homepc = { id: 'homepc', machine: 'homepc', online: false, wake: { state: 'idle' }, account: 'personal', commands: [], models: [], features: [] };
const T = await startMock(webroot, {
  surfaces: ['claude', 'apps', 'cameras', 'metrics', 'finance', 'people'],
  rooms, runners: [homepc],
  api: { '/api/v1/apps': { apps: [], at: Date.now() }, '/api/v1/cameras': [] },  // Money's fake is {}: its page errors are the fake's, not the app's
});
const TABS = ['home', 'map', 'cameras', 'lab', 'money', 'apps'];
let fails = 0;
const check = (name, ok, detail = '') => { if (!ok) fails++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`); };

/** Is any of the Claude page on screen? Visible box of #view-claude, or of its list/heading. */
const claudeShown = (page) => page.evaluate(() => {
  const vis = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden'; };
  const v = document.getElementById('view-claude');
  return vis(v) || [...v.querySelectorAll('.hhead, .cpick, #cl-side')].some(vis);
});
const tab = async (page, k) => { await page.click(`#tabs [data-view="${k}"]`); await page.waitForTimeout(250); };

for (const [name, type, opts] of [
  ['desktop chromium', chromium, { viewport: { width: 1400, height: 830 } }],
  ['iPhone webkit', webkit, { ...devices['iPhone 15'] }],
]) {
  console.log(`\n== ${name}`);
  const browser = await type.launch();
  const page = await (await browser.newContext(opts)).newPage();
  page.on('pageerror', (e) => console.log('  PAGEERROR', e.message));
  await page.goto(T.url + '/#claude');
  await page.waitForSelector('#view-claude .hhead');
  await page.waitForTimeout(300);

  // The header: pill and + side by side, neither overlapping nor clipped.
  const hb = await page.evaluate(() => {
    const box = (s) => { const r = document.querySelector(s)?.getBoundingClientRect(); return r && { l: r.left, r: r.right, t: r.top, b: r.bottom }; };
    return { pill: box('.hhead .hverdict'), plus: box('.hhead .hplus'), head: box('.hhead'), side: box('#cl-side') || box('#view-claude') };
  });
  check('header: pill shown', !!hb.pill);
  check('header: pill and + do not overlap', hb.pill && hb.plus && hb.pill.r <= hb.plus.l - 4, JSON.stringify(hb));
  check('header: + not clipped by its column', hb.plus && hb.plus.t >= hb.side.t && hb.plus.r <= hb.side.r + 0.5, JSON.stringify(hb));
  // A computer's home column scrolls on its own: the header stays whole at its top.
  if (await page.$('#cl-side')) {
    for (let i = 0; i < 12; i++) T.frame({ type: 'session', session: { ...T.session, id: 'x' + i, title: 'Project ' + i, status: 'idle', last_activity: Date.now() - i * 6e5 } });
    await page.waitForTimeout(300);
    const sc = await page.evaluate(() => {
      const side = document.getElementById('cl-side'); side.scrollTop = 40;
      const p = side.querySelector('.hplus').getBoundingClientRect(), s = side.getBoundingClientRect();
      const hit = document.elementFromPoint(p.left + p.width / 2, p.top + 4);
      return { scrolled: side.scrollTop, plusTop: p.top, sideTop: s.top, onTop: !!hit?.closest('.hplus') };
    });
    check('header: + whole and tappable with the column scrolled', sc.scrolled > 0 && sc.plusTop >= sc.sideTop && sc.onTop, JSON.stringify(sc));
    await page.evaluate(() => { document.getElementById('cl-side').scrollTop = 0; });
  }

  for (const k of TABS) {
    if (!(await page.$(`#tabs [data-view="${k}"]`))) { check(`${k}: tab present`, false); continue; }
    await tab(page, 'claude');
    await page.waitForSelector('#view-claude .hhead');
    check(`${k}: Claude shown on its own tab`, await claudeShown(page));
    await tab(page, k);
    check(`claude → ${k}: Claude hidden`, !(await claudeShown(page)));
    // Live updates while away: nothing of Claude reappears, and nothing is fetched for it.
    const before = T.hits.length;
    await page.evaluate(() => { window.__muts = 0; window.__mo?.disconnect(); window.__mo = new MutationObserver((l) => { window.__muts += l.length; }); window.__mo.observe(document.getElementById('view-claude'), { childList: true, subtree: true, characterData: true }); });
    T.session = { ...T.session, title: `Renamed on ${k}` };
    T.overview(); T.setStatus('idle'); T.meter();
    await page.waitForTimeout(400);
    check(`${k}: still hidden after live frames`, !(await claudeShown(page)));
    const fetched = T.hits.slice(before).filter((p) => p.startsWith('/api/v1/claude'));
    check(`${k}: no Claude fetches while away`, fetched.length === 0, fetched.join(' '));
    check(`${k}: nothing painted into Claude while away`, (await page.evaluate(() => { window.__mo.disconnect(); return window.__muts; })) === 0);
    // Back: Claude resumes with what arrived while away.
    await tab(page, 'claude');
    await page.waitForSelector('#view-claude .hhead');
    check(`${k} → claude: up to date`, (await page.textContent('#view-claude')).includes(`Renamed on ${k}`));
    await tab(page, k);
    check(`claude → ${k} → claude → ${k}: hidden`, !(await claudeShown(page)));
  }
  // A session open, then away.
  await page.goto(T.url + '/#claude/s1');
  await page.waitForSelector('#cl-comp textarea[data-input]');
  await page.evaluate(() => { location.hash = 'apps'; });  // a phone's chat hides the tab bar; a hash route is the same show_()
  await page.waitForTimeout(250);
  check('open session → apps: Claude hidden', !(await claudeShown(page)));
  check('open session → apps: composer gone', !(await page.evaluate(() => { const c = document.querySelector('.ccomp'); return !!c && c.getBoundingClientRect().height > 0; })));

  await tab(page, 'home');
  const title = await page.title();
  check('title is plain text', !/[<>]/.test(title) && /1 on/.test(title), JSON.stringify(title));
  await browser.close();
}
T.close();
console.log(`\n${fails ? fails + ' FAILED' : 'all passed'}`);
process.exit(fails);
