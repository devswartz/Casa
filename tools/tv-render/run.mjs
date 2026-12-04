// Renders More -> TV against a mock casa on an iPhone-sized viewport, saves screenshots and
// checks behaviour.   node tools/tv-render/run.mjs [outdir]
// Needs playwright: PLAYWRIGHT=/path/to/playwright/index.mjs (default: the movies worktree's).
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const { chromium, devices } = await import(process.env.PLAYWRIGHT || '/home/agent/wt-movies-frontend/node_modules/playwright/index.mjs');
const out = process.argv[2] || '/home/agent/shots-tv';
const web = join(dirname(fileURLToPath(import.meta.url)), '../../web');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webmanifest': 'application/json' };

const T = { posts: [], job: null, jobPolls: 0, launcherDown: false, navFail: null, volume: true };
const status = () => ({
  name: 'Living Room TV',
  configured: { launcher: true, power: true, input: true, volume: T.volume, nav: true, text: true },
  launcher: T.launcherDown ? { ok: false, error: 'TV box not reachable: EHOSTUNREACH. Is it switched on?', status: null } : { ok: true, error: null, status: {} },
  now: T.launcherDown ? null : 'Now: slice', games: T.launcherDown ? [] : [{ id: 'slice', title: 'Slice' }, { id: 'beat-blade', title: 'Beat Blade' }, { id: 'slice-python', title: 'Slice Python' }],
  games_error: null, power: T.job && T.job.state === 'running' ? T.job : null,
});
const json = (res, code, b) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); };
const srv = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x'); const p = u.pathname;
  const chunks = []; for await (const c of req) chunks.push(c);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString() || '{}') : {};
  if (p === '/api/v1/me') return json(res, 200, { name: 'Devon', surfaces: [{ name: 'media' }, { name: 'apps' }] });
  if (p === '/api/v1/rooms') return json(res, 200, { rooms: [] });
  if (p === '/api/v1/apps') return json(res, 200, { apps: [] });
  if (p === '/api/v1/tv/status') return json(res, 200, status());
  if (p === '/api/v1/tv/power' && req.method === 'POST') {
    T.posts.push({ p, body });
    T.job = { id: 'j1', kind: body.action, by: 'devon', state: 'running', step: 'turning_on', message: 'Turning the TV on…', error: null, signal_confirmed: false };
    T.jobPolls = 0;
    return json(res, 202, T.job);
  }
  if (p === '/api/v1/tv/power/j1') {
    T.jobPolls++;
    if (T.jobPolls === 1) T.job = { ...T.job, step: 'waiting', message: 'TV is starting up…' };
    else if (T.jobPolls === 2) T.job = { ...T.job, step: 'selecting_input', message: 'Selecting HDMI 2…' };
    else if (T.failJob) T.job = { ...T.job, state: 'failed', step: 'failed', error: { code: 'ha_error' }, message: "Couldn't switch the TV to HDMI 2: Home Assistant answered HTTP 500 (tv not found)." };
    else T.job = { ...T.job, state: 'done', step: 'done', message: 'Sent: on, HDMI 2. Signal not confirmed: check the picture on the TV.' };
    return json(res, 200, T.job);
  }
  if (p.startsWith('/api/v1/tv/') && req.method === 'POST') {
    T.posts.push({ p, body });
    if (p === '/api/v1/tv/nav' && T.navFail) return json(res, 501, { error: 'endpoint_missing', service: 'tv', reason: 'The TV box does not support this yet (/v1/nav answered 404).' });
    return json(res, 200, { ok: true });
  }
  if (p.startsWith('/api/')) return json(res, 200, {});
  try { const f = p === '/' ? 'index.html' : p.slice(1); const d = await readFile(join(web, f)); res.writeHead(200, { 'content-type': MIME[extname(f)] || 'application/octet-stream' }); res.end(d); }
  catch { res.writeHead(404); res.end(); }
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${srv.address().port}`;

const browser = await chromium.launch();
// A 390x844 phone: the full-height iPhone 14 screen the remote must fit in.
const ctx = await browser.newContext({ ...devices['iPhone 14'], viewport: { width: 390, height: 844 }, browserName: undefined, defaultBrowserType: undefined });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|WebSocket/.test(m.text())) errors.push('console: ' + m.text()); });
let fails = 0;
const check = (n, ok, d = '') => { if (!ok) fails++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  — ' + d : ''}`); };
const shot = (n) => page.screenshot({ path: `${out}/${n}.png`, fullPage: true });
const text = () => page.locator('#view-tv').innerText();

await page.goto(url + '/#apps'); await page.waitForSelector('#view-apps .mlinks', { timeout: 8000 });
check('More lists a TV card', /TV/.test(await page.locator('#view-apps .mlinks').innerText()));
await shot('01-more');
await page.click('#view-apps [data-go="tv"]');
await page.waitForSelector('#view-tv .tv-tiles'); await page.waitForTimeout(300);
check('#tv opens with power row, tiles, remote, volume', /HDMI 2/.test(await text()) && /Jellyfin/.test(await text()) && /Slice Python/.test(await text()) && /Vol/.test(await text()));
check('More tab stays lit', /More/.test(await page.locator('#tabs .sel').innerText()));
const small = await page.$$eval('#view-tv button', (bs) => bs.filter((b) => b.offsetParent && (b.getBoundingClientRect().height < 44 || b.getBoundingClientRect().width < 44)).map((b) => b.textContent.trim() + ':' + Math.round(b.getBoundingClientRect().width) + 'x' + Math.round(b.getBoundingClientRect().height)));
check('every target is at least 44px', small.length === 0, small.join(', '));
const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
check('no sideways scroll at 390px', overflow <= 0, String(overflow));
await shot('02-tv');
{
  const bb = async (sel) => page.locator(sel).first().boundingBox();
  const pad = await bb('#view-tv .tv-pad'), vol = await bb('#view-tv .tv-vol'), apps = await bb('#view-tv .tv-apps'), pw = await bb('#view-tv .tv-power');
  const vh = 844;
  check('d-pad and volume sit fully inside the first 390x844 screen', pad.y >= 0 && pad.y + pad.height <= vh && vol.y + vol.height <= vh, `pad ${Math.round(pad.y)}..${Math.round(pad.y + pad.height)}, vol to ${Math.round(vol.y + vol.height)}`);
  check('power row is above the d-pad, d-pad above apps/games', pw.y < pad.y && pad.y + pad.height <= apps.y, `power ${Math.round(pw.y)} pad ${Math.round(pad.y)} apps ${Math.round(apps.y)}`);
  const rem = await page.$$eval('#view-tv [data-key]', (bs) => bs.map((b) => Math.round(b.getBoundingClientRect().bottom)));
  check('every remote key is above the fold', Math.max(...rem) <= vh, String(Math.max(...rem)));
}

// power: in progress, then done
await page.click('[data-power="on"]');
await page.waitForSelector('.tv-job.busy'); await shot('03-power-in-progress');
check('power on posts action on', T.posts.at(-1).body.action === 'on');
await page.waitForSelector('.tv-job.ok', { timeout: 9000 }); await page.waitForTimeout(200);
check('finish says signal not confirmed', /Signal not confirmed/.test(await text()));
await shot('04-power-done');

// power failure
T.failJob = true;
await page.click('[data-power="on"]');
await page.waitForSelector('.tv-job.bad', { timeout: 9000 });
check('a failed power job shows the reason', /Home Assistant answered HTTP 500/.test(await text()));
await shot('05-power-failed');

// remote
const before = T.posts.filter((x) => x.p.endsWith('/nav')).length;
await page.tap('[data-key="up"]'); await page.waitForTimeout(300);
check('tap sends one nav up', T.posts.filter((x) => x.p.endsWith('/nav')).length === before + 1 && T.posts.at(-1).body.key === 'up');
const box = await page.locator('[data-key="right"]').boundingBox();
await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await page.mouse.down(); await page.waitForTimeout(1300); await page.mouse.up();
const held = T.posts.filter((x) => x.p.endsWith('/nav') && x.body.key === 'right').length;
check('holding right repeats (more than once, not a storm)', held >= 3 && held <= 12, String(held));
await page.waitForTimeout(500);
check('release stops the repeat', T.posts.filter((x) => x.p.endsWith('/nav') && x.body.key === 'right').length <= held + 1);
await page.click('[data-game="slice"]'); await page.waitForTimeout(300);
check('game launches', T.posts.at(-1).p === '/api/v1/tv/launch' && T.posts.at(-1).body.game === 'slice');
await page.click('[data-tile="jellyfin"]'); await page.waitForTimeout(300);
check('Jellyfin tile launches', T.posts.at(-1).body.tile === 'jellyfin');
await page.click('[data-vol="up"]'); await page.waitForTimeout(300);
check('volume up posts', T.posts.at(-1).p === '/api/v1/tv/volume');
await page.locator('#view-tv .tv-pad').scrollIntoViewIfNeeded(); await shot('06-remote');

// nav unsupported by the box
T.navFail = true;
await page.tap('[data-key="down"]'); await page.waitForTimeout(400);
check('box without /v1/nav is said plainly', /does not support this yet/.test(await text()));
await shot('07-nav-missing');

// launcher down
T.launcherDown = true;
await page.reload(); await page.waitForSelector('#view-tv .tv-err', { timeout: 8000 });
check('unreachable box shows its reason', /TV box not reachable: EHOSTUNREACH/.test(await text()));
check('no remote when the box is down, power still there', !(await page.$('[data-key]')) && !!(await page.$('[data-power="on"]')));
await shot('08-error');

// volume not configured
T.launcherDown = false; T.volume = false;
await page.reload(); await page.waitForSelector('#view-tv .tv-tiles');
check('volume not configured is visible', /Volume isn't set up/.test(await text()));
await shot('09-volume-not-set-up');

check('no page errors', errors.length === 0, errors.join(' | '));
await browser.close(); srv.close();
console.log(fails ? `${fails} FAILED` : 'all passed');
process.exit(fails ? 1 : 0);
