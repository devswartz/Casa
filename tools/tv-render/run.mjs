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

// A 1x1 PNG, served as the icon of the "slice" game only; the others 404 and fall back to a letter tile.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const T = { posts: [], job: null, jobPolls: 0, launcherDown: false, navFail: null, navStatus: 501, volume: true, activity: { kind: 'game', id: 'slice' } };
const nowText = () => (T.activity.kind === 'launcher' ? 'Home screen' : T.activity.kind === 'game' ? 'Playing Slice' : 'Jellyfin');
const status = () => ({
  name: 'Living Room TV',
  configured: { launcher: true, power: true, input: true, volume: T.volume, nav: true, text: true },
  launcher: T.launcherDown ? { ok: false, error: 'TV box not reachable: EHOSTUNREACH. Is it switched on?', status: null } : { ok: true, error: null, status: {} },
  now: T.launcherDown ? null : nowText(), activity: { ...T.activity, ready: true },
  games: T.launcherDown ? [] : [{ id: 'slice', title: 'Slice', icon: '/api/v1/tv/games/slice/icon' }, { id: 'beat-blade', title: 'Beat Blade', icon: '/api/v1/tv/games/beat-blade/icon' }, { id: 'slice-python', title: 'Slice Python', icon: null }],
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
  if (p === '/api/v1/tv/games/slice/icon') { res.writeHead(200, { 'content-type': 'image/png' }); return res.end(PNG); }
  if (p.startsWith('/api/v1/tv/games/')) return json(res, 404, { error: 'not_found', service: 'tv', reason: 'That game has no icon.' });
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
    const REASON = { 501: ['endpoint_missing', 'The TV box does not support this yet (/v1/nav is not implemented).'], 409: ['launcher_busy', "The TV box can't do that on this screen."], 429: ['launcher_rate_limited', 'Too fast: easing off.'], 503: ['launcher_unavailable', 'The TV box has no input device.'] };
    if (p === '/api/v1/tv/nav' && T.navFail) { const [error, reason] = REASON[T.navStatus]; return json(res, T.navStatus, { error, service: 'tv', reason }); }
    if (p === '/api/v1/tv/text' && T.activity.kind === 'launcher') return json(res, 409, { error: 'launcher_busy', service: 'tv', reason: 'Open an app and focus a text field first.' });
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
check('holding right repeats (more than once, at most 5 a second)', held >= 3 && held <= 8, String(held));
check('game tile with an icon shows it; one without shows its letter', await page.locator('[data-game="slice"] img').count() === 1 && await page.locator('[data-game="slice-python"] .tv-ic b').innerText() === 'S');
check('a failed icon falls back to the letter tile', await page.locator('[data-game="beat-blade"] img').count() === 0 && await page.locator('[data-game="beat-blade"] .tv-ic b').innerText() === 'B');
check('Now names the game', /Playing Slice/.test(await text()));
await page.waitForTimeout(500);
check('release stops the repeat', T.posts.filter((x) => x.p.endsWith('/nav') && x.body.key === 'right').length <= held + 1);
await page.click('[data-game="slice"]'); await page.waitForTimeout(300);
check('game launches', T.posts.at(-1).p === '/api/v1/tv/launch' && T.posts.at(-1).body.game === 'slice');
await page.click('[data-tile="jellyfin"]'); await page.waitForTimeout(300);
check('Jellyfin tile launches', T.posts.at(-1).body.tile === 'jellyfin');
await page.click('[data-vol="up"]'); await page.waitForTimeout(300);
check('volume up posts', T.posts.at(-1).p === '/api/v1/tv/volume');
await page.locator('#view-tv .tv-pad').scrollIntoViewIfNeeded(); await shot('06-remote');

// nav refusals, in plain words
T.navFail = true;
for (const [status, re, name] of [[501, /does not support this yet/, 'old box'], [409, /can't do that on this screen/, '409'], [429, /Too fast: easing off/, '429'], [503, /no input device/, '503']]) {
  T.navStatus = status;
  await page.waitForTimeout(450);
  await page.tap('[data-key="ok"]'); await page.waitForTimeout(400);
  const t = await text();
  check(`nav ${name} is said plainly`, re.test(t) && !/\b(409|429|503|501)\b|launcher_/.test(t));
  if (status === 409) await shot('07-nav-refused');
  if (status === 429) await shot('07b-nav-too-fast');
}
T.navFail = false;

// at the home screen: Now says so, the text box is off with its reason
T.activity = { kind: 'launcher', id: null };
await page.reload(); await page.waitForSelector('#view-tv .tv-tiles');
check('Now says Home screen', /Home screen/.test(await page.locator('.tv-now').innerText()));
check('text box is disabled at home, with the reason', await page.locator('[data-text] input').isDisabled() && /Open an app and focus a text field first/.test(await text()));
await page.locator('[data-sec="text"]').scrollIntoViewIfNeeded(); await shot('07c-home-text-off');
T.activity = { kind: 'app', id: 'jellyfin' };
await page.reload(); await page.waitForSelector('#view-tv .tv-tiles');
check('in an app: Now says Jellyfin and the text box is on', /Jellyfin/.test(await page.locator('.tv-now').innerText()) && !(await page.locator('[data-text] input').isDisabled()));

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
