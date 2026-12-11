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
  await page.click('#mvtv .mvtv-x');

  for (const f of ['busy', 'endpoint_missing', 'no_session']) {
    reset(['preparing', f]);
    await page.click('[data-tv]');
    await page.waitForSelector('.mvtv .mv-err', { timeout: 6000 }); await page.waitForTimeout(300);
    check(`${label}: ${f} shown with its reason`, (await page.locator('.mvtv .mv-err').innerText()).length > 20);
    await shot(`04-fail-${f}`);
    await page.click('#mvtv .mvtv-x');
  }

  // success -> toast -> remote
  reset(['preparing', 'tv_on', 'starting_jellyfin', 'sending', 'playing']);
  await page.click('[data-tv]');
  await page.waitForSelector('.mvtv-toast', { timeout: 10000 });
  check(`${label}: toast says Playing on Living Room TV`, /Playing on Living Room TV/.test(await page.locator('.mvtv-toast').innerText()));
  await page.waitForSelector('#mvtv .mvtv-remote'); await page.waitForTimeout(400);
  await shot('05-remote');
  await page.waitForTimeout(3200);
  await page.click('#mvtv [data-tvc="seek"][data-s="30"]');
  await page.waitForTimeout(300);
  check(`${label}: +30 sends seek 30`, JSON.stringify(T.tv.posts.at(-1)) === JSON.stringify({ action: 'seek', seconds: 30 }));
  await page.click('#mvtv [data-tvc="playpause"]'); await page.waitForTimeout(1200);
  check(`${label}: pause shows Paused`, /Paused/.test(await page.locator('.mvtv').innerText()));
  await shot('06-remote-paused');
  // the fuller remote: seek bar, ±10, mute, volume, audio, subtitles
  check(`${label}: seek bar shows position and duration`, /42:\d\d/.test(await page.locator('.mvtv [data-tvtime]').innerText()) && /2:44:00/.test(await page.locator('#mvtv .mvtv-pos').innerText()));
  await page.click('#mvtv [data-tvc="seek"][data-s="-10"]'); await page.waitForTimeout(300);
  check(`${label}: -10 sends seek -10`, JSON.stringify(T.tv.posts.at(-1)) === JSON.stringify({ action: 'seek', seconds: -10 }));
  await page.waitForTimeout(3300);
  await page.locator('#mvtv .mvtv-seek').evaluate((r) => { r.value = '3000'; r.dispatchEvent(new Event('input', { bubbles: true })); r.dispatchEvent(new Event('change', { bubbles: true })); });
  await page.waitForTimeout(300);
  check(`${label}: dragging the bar sends seek_to`, JSON.stringify(T.tv.posts.at(-1)) === JSON.stringify({ action: 'seek_to', seconds: 3000 }), JSON.stringify(T.tv.posts.at(-1)));
  await page.waitForTimeout(1200);
  check(`${label}: the bar shows the new position after the next poll`, /50:\d\d/.test(await page.locator('.mvtv [data-tvtime]').innerText()));
  await page.selectOption('#mvtv select[data-tvaudio]', '3'); await page.waitForTimeout(300);
  check(`${label}: audio track change sends set_audio`, JSON.stringify(T.tv.posts.at(-1)) === JSON.stringify({ action: 'set_audio', value: 3 }));
  await page.selectOption('#mvtv select[data-tvsub]', '4'); await page.waitForTimeout(300);
  check(`${label}: subtitle change sends set_subtitle`, JSON.stringify(T.tv.posts.at(-1)) === JSON.stringify({ action: 'set_subtitle', value: 4 }));
  await page.click('#mvtv [data-tvc="mute"]'); await page.waitForTimeout(1200);
  check(`${label}: mute toggles to Unmute`, /Unmute/.test(await page.locator('#mvtv .mvtv-row').innerText()));
  await shot('07-remote-full');
  // a refused press is said, in words
  T.tv.failControl = 'Jellyfin refused it (HTTP 500).';
  await page.click('#mvtv [data-tvc="seek"][data-s="10"]'); await page.waitForTimeout(500);
  check(`${label}: a failed press shows its reason`, /Jellyfin refused it/.test(await page.locator('.mvtv').innerText()));
  T.tv.failControl = null;
  await page.waitForTimeout(3400);

  // close the sheet: the mini bar stays, with title and progress
  await page.click('#mvtv .mvtv-x'); await page.waitForTimeout(500);
  check(`${label}: mini bar stays after closing the sheet`, await page.locator('#mvtvb').isVisible() && /Blade Runner 2049/.test(await page.locator('#mvtvb').innerText()));
  await shot('08-mini-bar');
  await page.click('#mvtvb [data-tvc="playpause"]'); await page.waitForTimeout(1500);   // it was paused above: play again
  const t0 = await page.locator('#mvtvb [data-tvtime]').innerText(); await page.waitForTimeout(2200);
  check(`${label}: mini bar progress moves live`, t0 !== await page.locator('#mvtvb [data-tvtime]').innerText());
  await page.click('#mvtvb [data-tvc="playpause"]'); await page.waitForTimeout(1500);
  check(`${label}: mini bar pause works`, /Paused on Living Room TV/.test(await page.locator('#mvtvb').innerText()));
  await go('movies', '#view-movies .mv-rail');
  check(`${label}: mini bar stays across screens`, await page.locator('#mvtvb').isVisible());
  await go('movies/item/' + hex(1), '.mv-hero'); await page.waitForTimeout(3300);
  check(`${label}: the playing title's page has the remote inline`, await page.locator('#mvtvi .mvtv-seek').isVisible() && /Playing on Living Room TV/.test(await page.locator('#mvtvi').innerText()));
  await shot('09-inline');
  await go('movies/item/' + hex(2), '.mv-hero');
  check(`${label}: another title's page has no inline remote`, (await page.locator('#mvtvi').count()) === 0);
  await page.click('#mvtvb [data-tvopen]'); await page.waitForSelector('#mvtv .mvtv-remote');
  check(`${label}: tapping the bar opens the full remote`, await page.locator('#mvtv .mvtv-seek').isVisible());
  await page.click('#mvtv .mvtv-x'); await page.waitForTimeout(300);
  // Stop: bar goes away
  await page.click('#mvtvb [data-tvc="stop"]'); await page.waitForTimeout(1500);
  check(`${label}: stop removes the bar`, (await page.locator('#mvtvb').count()) === 0);
  // the TV goes off / session ends while the sheet is open: a plain message
  T.tv.session = T.tv.mkSession(); T.tv.tvOn = false;
  await page.click('[data-tv]'); await page.waitForSelector('.mvtv-steps', { timeout: 4000 }).catch(() => {});
  await page.waitForSelector('.mvtv-remote', { timeout: 12000 }); await page.click('#mvtv .mvtv-x');
  T.tv.session = null;
  await page.waitForTimeout(100);
  await page.evaluate(() => { location.hash = 'movies'; });
  T.tv.session = T.tv.mkSession({ other: true, now_playing: null, position_sec: null });
  await page.waitForTimeout(100);
  // unresponsive TV warns
  T.tv.session = T.tv.mkSession({ unresponsive: true, quiet_sec: 400 });
  await page.reload(); await page.waitForSelector('#mvtvb', { timeout: 8000 });
  check(`${label}: a quiet TV is flagged on the bar`, /isn't answering/.test(await page.locator('#mvtvb').innerText()));
  await page.click('#mvtvb [data-tvopen]'); await page.waitForSelector('.mvtv .mv-note[role=alert]');
  check(`${label}: a quiet TV is explained in the remote`, /7 minutes/.test(await page.locator('.mvtv').innerText()));
  await shot('10-quiet');
  T.tv.session = T.tv.mkSession({ other: true, now_playing: null, position_sec: null });
  await page.waitForTimeout(3400);
  check(`${label}: someone else's playback is not shown or controllable`, /Someone else is watching/.test(await page.locator('.mvtv').innerText()) && (await page.locator('.mvtv [data-tvc]').count()) === 0);
  T.tv.session = null; T.tv.tvOn = false;
  await page.waitForTimeout(3400);
  check(`${label}: TV off / session ended is said plainly`, /TV looks switched off/.test(await page.locator('.mvtv').innerText()));
  await shot('11-tv-off');
  await page.click('#mvtv .mvtv-x'); await page.waitForTimeout(300);
  T.tv.session = T.tv.mkSession(); T.tv.tvOn = null;
  await page.reload(); await page.waitForSelector('#mvtvb', { timeout: 8000 });
  await page.click('#mvtvb [data-tvopen]'); await page.waitForSelector('#mvtv [data-tvhome]');
  await page.click('#mvtv [data-tvhome]'); await page.waitForTimeout(400);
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
