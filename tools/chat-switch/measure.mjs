/*
 * How long switching chats takes, and whether the page goes blank meanwhile
 * (Devon, 2026-12-03: "switching between chats is laggy while the chat loads
 * in; on mobile a white screen flashes between chats").
 *
 *   npm i --no-save playwright@1.65.2 && npx playwright install chromium webkit   # once
 *   node tools/chat-switch/measure.mjs web                 # synthetic chats (3000 events each)
 *   REAL=/tmp/dir node tools/chat-switch/measure.mjs web   # real dumps <dir>/s1.json, s2.json (never committed)
 *   PW=/path/to/node_modules/playwright/index.mjs node tools/chat-switch/measure.mjs web
 *
 * Real web client against tools/chat-switch/mock.mjs over a simulated phone
 * link (80 ms + 1.5 MB/s), Chromium with a phone viewport and 4x CPU
 * throttle, then WebKit iPhone emulation (no throttle available there).
 * For each switch it samples every animation frame and reports:
 *   head    ms until the chat's title is in the head
 *   latest  ms until its newest event is painted in the log
 *   blank   frames in between where the log was empty (nothing to look at)
 *   jank    the longest frame (ms): a frozen page
 *   bytes   what the switch downloaded for the chat
 * It cannot show the native shell's colours (WKWebView/SwiftUI): see the report.
 * Exit status is the number of checks failed (none unless CHECK=1).
 */
import { startMock } from './mock.mjs';

const { chromium, webkit, devices } = await import(process.env.PW || 'playwright');
const webroot = process.argv[2] || 'web';
let fails = 0;

const SAMPLER = (sid) => {
  const t0 = performance.now();
  const r = { head: null, latest: null, blank: 0, frames: 0, jank: 0 };
  let last = t0;
  const tick = () => {
    const now = performance.now();
    r.jank = Math.max(r.jank, now - last); last = now;
    r.frames++;
    const head = document.querySelector('#cl-head')?.textContent || '';
    const log = document.getElementById('cl-log');
    if (r.head == null && /long chat|Short chat/.test(head) && location.hash.endsWith(sid)) r.head = now - t0;
    if (log && log.textContent.includes(`MARK-${sid}`)) { r.latest = now - t0; window.__r = r; return; }
    if (!log || !log.children.length) r.blank++;
    if (now - t0 > 20000) { window.__r = r; return; }
    requestAnimationFrame(tick);
  };
  window.__r = null;
  requestAnimationFrame(tick);
};

async function sw(page, T, route, sid) {
  const before = T.hits.length;
  await page.evaluate(SAMPLER, sid);
  await page.evaluate((r) => { location.hash = r; }, route);
  await page.waitForFunction(() => window.__r, null, { timeout: 25000 });
  const r = await page.evaluate(() => window.__r);
  const hits = T.hits.slice(before).filter((h) => h.includes('/sessions/'));
  await page.waitForTimeout(300);
  return { ...r, hits };
}

const fmt = (x) => (x == null ? '—' : `${Math.round(x)}`);
for (const [name, type, opts, cpu] of [
  ['phone chromium (4x CPU)', chromium, { ...devices['Pixel 7'] }, 4],
  ['iPhone webkit', webkit, { ...devices['iPhone 15'] }, 0],
]) {
  console.log(`\n== ${name}`);
  const T = await startMock(webroot, { real: process.env.REAL || null });
  const browser = await type.launch();
  const ctx = await browser.newContext(opts);
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.log('  PAGEERROR', e.message));
  if (cpu) { const cdp = await ctx.newCDPSession(page); await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpu }); }
  await page.goto(T.url + '/#claude');
  await page.waitForSelector('#view-claude .cside, #view-claude [data-sid], #view-claude section, #view-claude div', { timeout: 15000 });
  await page.waitForTimeout(1500);
  const steps = [
    ['list → s1 (first open)', '#claude/s1', 's1'],
    ['list → s2 (first open)', '#claude/s2', 's2'],
    ['list → s1 (again)', '#claude/s1', 's1'],
    ['s1 → s2 directly', '#claude/s2', 's2'],
    ['list → s3 (short)', '#claude/s3', 's3'],
  ];
  console.log('  switch                     head  latest  blank  jank  reads');
  for (const [label, route, sid] of steps) {
    if (!label.includes('directly')) { await page.evaluate(() => { location.hash = '#claude'; }); await page.waitForTimeout(600); }
    const r = await sw(page, T, route, sid);
    console.log(`  ${label.padEnd(26)} ${fmt(r.head).padStart(4)}  ${fmt(r.latest).padStart(6)}  ${String(r.blank).padStart(5)}  ${fmt(r.jank).padStart(4)}  ${r.hits.join(' ')}`);
    if (process.env.CHECK && (r.latest == null || r.latest > 3000)) { fails++; console.log('  FAIL: newest turn not shown within 3 s'); }
  }
  // A live event into a long open chat: how long does the page freeze for it?
  await page.evaluate(() => { location.hash = '#claude/s1'; });
  await page.waitForTimeout(1500);
  const jank = await page.evaluate(async () => {
    let worst = 0; let last = performance.now(); let stop = false;
    const tick = () => { const n = performance.now(); worst = Math.max(worst, n - last); last = n; if (!stop) requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
    await new Promise((r) => setTimeout(r, 50));
    window.__evMark = true;
    return new Promise((r) => setTimeout(() => { stop = true; r(worst); }, 1500));
  }).then(async (w) => w);
  for (let i = 0; i < 10; i++) T.add('s1', { k: 'text', text: `live ${i}` });
  const live = await page.evaluate(async () => {
    let worst = 0; let last = performance.now(); let stop = false;
    const tick = () => { const n = performance.now(); worst = Math.max(worst, n - last); last = n; if (!stop) requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
    return new Promise((r) => setTimeout(() => { stop = true; r({ worst, nodes: document.getElementById('cl-log')?.querySelectorAll('*').length }); }, 1500));
  });
  console.log(`  10 live events into s1: longest frame ${Math.round(live.worst)} ms (idle ${Math.round(jank)} ms); log DOM nodes ${live.nodes}`);
  await browser.close();
  T.close();
}
console.log(`\n${fails} failure(s)`);
process.exit(fails);
