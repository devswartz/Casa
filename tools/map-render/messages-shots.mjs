// Renders NOTES BETWEEN PEOPLE on the Map ("Thinking of you") against a mocked API, phone
// and iPad: the card's one-tap send, More (heart picker, a short note, check-in, mute), a
// sent burst, the visible no-device error, the dog's card (no button), a deep-linked
// check-in answered with "I'm okay", and Vida's own view (member: Home/Media/Map only).
//   PLAYWRIGHT=/path/to/playwright/index.mjs node tools/map-render/messages-shots.mjs [outdir]
const pw = await import(process.env.PLAYWRIGHT || 'playwright');
const { devices } = pw; const chromium = process.env.WEBKIT ? pw.webkit : pw.chromium;
const { startMock } = await import('../movies-render/mock.mjs');
const { mkdirSync } = await import('node:fs');

const out = process.argv[2] || '/tmp/map-messages-shots';
mkdirSync(out, { recursive: true });
const NOW = Date.now(), LAT = 41.5, LON = -90.5;
const home = { id: 'home', name: 'Home', lat: LAT, lon: LON, radius_m: 100, icon: 'home', ha_zone: 'zone.home' };
const person = (key, name, o = {}) => ({ key, name, kind: 'person', locate: true, state: 'away', place_id: null, place_name: null,
  since_ms: NOW - 3_600_000, lat: LAT, lon: LON, accuracy: 6, distance_m: 0, bearing: 'N', battery: 76, battery_state: 'not_charging',
  geocode: null, last_ms: NOW - 40_000, speed_mps: null, speed_src: null, stale: false, gap: false, source: 'casa:ios', is_me: false,
  ring: null, can_look: false, can_pause: false, paused: null, ...o });

const S = { me: 'devon', devices: true, posts: [], replies: [] };
const peopleNow = () => [
  // No emoji icons any more (map-look.js): initials pins with an accent ring, and the
  // "Photo & colour" chooser offered where `can_look` (yourself; anybody for an admin).
  person('devon', 'Devon Swartz', { is_me: S.me === 'devon', can_look: S.me === 'devon', lat: LAT + 0.012, lon: LON + 0.02, distance_m: 2100, ring: { key: 'coral', hue: '8 82%' } }),
  person('vida', 'Vida Swartz', { is_me: S.me === 'vida', can_look: true, place_id: 'home', place_name: 'Home', state: 'home', last_ms: NOW - 3 * 60_000, ring: { key: 'violet', hue: '268 70%' } }),
  person('miley', 'Miley', { kind: 'tracker', locate: false, lat: LAT - 0.001, lon: LON + 0.001 }),
];
const EMOJI = ['💕', '🥰', '😘', '🫶', '✨', '🌹', '🤗', '😍', '💌', '🧸', '🌙', '❤️', '💖', '💗', '🌸', '☀️'];
const meta = () => ({ emoji: EMOJI, max_len: 140, per_hour: 10, peers: [
  ...(S.me === 'devon' ? [{ key: 'vida', can: true, why: null, devices: S.devices, muted: false }] : [{ key: 'devon', can: true, why: null, devices: true, muted: false }]),
  { key: 'miley', can: false, why: 'Miley can’t read messages.', devices: false, muted: false },
] });
const note = { id: 7, ts: NOW - 120_000, from: 'vida', from_name: 'Vida Swartz', to: 'devon', kind: 'checkin', text: 'Vida would love a quick check-in. Tap to say you’re okay.', mine: false, answered_ms: null, result: 'sent' };

const T = await startMock('web', { surfaces: ['people', 'media'], extra: async ({ req, res, p, B, json }) => {
  if (p === '/api/v1/people') { json(res, 200, { people: peopleNow(), asof_ms: NOW, stale_sec: 2700, refused: null, presence_fault: null }); return true; }
  if (p === '/api/v1/places') { json(res, 200, { places: [home] }); return true; }
  if (p === '/api/v1/messages/meta') { json(res, 200, meta()); return true; }
  if (p === '/api/v1/messages') { json(res, 200, { messages: [{ id: 3, ts: NOW - 3_600_000, mine: true, text: 'Thought you’d want a smile 🌸✨', result: 'sent' }, { id: 4, ts: NOW - 3_500_000, mine: false, text: '🥰', result: 'sent' }] }); return true; }
  if (p === '/api/v1/messages/7') { json(res, 200, note); return true; }
  if (p === '/api/v1/messages/7/reply') { S.replies.push(B); json(res, 200, { ok: true, id: 8, kind: B.kind, text: 'Devon is okay · near Main St, just now', sent: 1 }); return true; }
  if (/^\/api\/v1\/people\/\w+\/message\/propose$/.test(p)) { const L = ['Miss you! 💕🥰', 'You’re my favourite person 🌹✨💖', 'Sending you a hug 🤗🌸', '💕🫶✨']; S.pi = ((S.pi ?? -1) + 1) % L.length; json(res, 200, { kind: 'love', text: L[S.pi] }); return true; }
  const m = /^\/api\/v1\/people\/(\w+)\/message$/.exec(p);
  if (m && req.method === 'POST') {
    S.posts.push({ to: m[1], ...B });
    if (!S.devices) { json(res, 409, { error: 'no_device', reason: 'Vida hasn’t enabled notifications in CasaHub.' }); return true; }
    const text = B.kind === 'love' ? B.text : B.kind === 'emoji' ? B.emoji : B.kind === 'text' ? B.text : 'check-in';
    json(res, 200, { ok: true, id: 20 + S.posts.length, kind: B.kind, text, sent: 2 }); return true;
  }
  if (p.startsWith('/api/v1/tiles')) { res.writeHead(404); res.end(); return true; }
  return false;
} });

const browser = await chromium.launch();
const errors = []; let fails = 0;
const check = (n, ok, d = '') => { if (!ok) fails++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  — ' + d : ''}`); };

for (const [name, dev] of [['phone', devices['iPhone 14']], ['ipad', devices['iPad (gen 7)']]]) {
  S.me = 'devon'; S.devices = true; S.posts = []; S.replies = [];
  const ctx = await browser.newContext({ ...dev, browserName: undefined, defaultBrowserType: undefined });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
  const shot = (n) => page.screenshot({ path: `${out}/msg-${name}-${n}.png` });
  const full = async () => { await page.evaluate(() => { const r = document.querySelector('#view-map'); if (r) r.dataset.detent = 'full'; }); await page.waitForTimeout(250); };

  await page.goto(T.url + '/#map/vida'); await page.waitForSelector('[data-msg-love="vida"]', { timeout: 8000 }); await page.waitForTimeout(500);
  check(`${name}: Vida's card offers Thinking of you`, await page.locator('[data-msg-love="vida"]').isVisible());
  check(`${name}: Thinking of you sits beside Photo & colour`, await page.locator('[data-map-lookfor="vida"]').isVisible());
  check(`${name}: no emoji icon markup left on the card`, (await page.locator('[data-map-iconfor], .mi-pillemo').count()) === 0);
  check(`${name}: nothing practical on the card`, !(await page.locator('#view-map').innerText()).match(/Where are you|Call me|Pick me up/));
  await shot('01-card');
  await page.click('[data-msg-open="vida"]'); await page.waitForSelector('.msg-more'); await page.waitForTimeout(300);
  await full();
  check(`${name}: More shows 16 hearts, a note box and check-in`, (await page.locator('[data-msg-emoji]').count()) === 16 && await page.locator('#msg-text').isVisible() && await page.locator('[data-msg-checkin]').isVisible());
  await page.fill('#msg-text', 'Can’t wait to see you tonight');
  await shot('02-more');
  await page.click('.msg-form button[type=submit]'); await page.waitForTimeout(200);
  check(`${name}: the note posts as kind text`, S.posts.at(-1)?.kind === 'text' && S.posts.at(-1)?.text === 'Can’t wait to see you tonight', JSON.stringify(S.posts.at(-1)));
  await page.click('[data-msg-emoji="🌙"]'); await page.waitForTimeout(150);
  check(`${name}: a picked heart posts as kind emoji`, S.posts.at(-1)?.kind === 'emoji' && S.posts.at(-1)?.emoji === '🌙');
  const shown = await page.locator('.msg-prev').innerText();
  await page.click('[data-msg-shuffle="vida"]'); await page.waitForTimeout(250);
  const shown2 = await page.locator('.msg-prev').innerText();
  check(`${name}: shuffle changes the previewed message`, shown && shown2 && shown !== shown2, `${shown} -> ${shown2}`);
  await shot('02b-preview');
  await page.click('[data-msg-love="vida"]'); await page.waitForTimeout(250);
  check(`${name}: one tap posts kind love with exactly the previewed text`, S.posts.at(-1)?.kind === 'love' && S.posts.at(-1)?.text === shown2, JSON.stringify(S.posts.at(-1)));
  check(`${name}: card says Sent: <text>`, (await page.locator('.msg-sent').innerText()).includes(shown2));
  check(`${name}: hearts float up`, (await page.locator('.msg-float').count()) > 0);
  await shot('03-sent');
  await page.waitForTimeout(1800);

  // Double tap on the card sends a heart.
  const n0 = S.posts.length;
  const box = await page.locator('[data-msg-card="vida"]').boundingBox();
  const x = box.x + box.width - 12, y = box.y + 12;
  await page.mouse.click(x, y); await page.waitForTimeout(80); await page.mouse.click(x, y); await page.waitForTimeout(250);
  check(`${name}: a double tap on the card sends a heart`, S.posts.length === n0 + 1 && S.posts.at(-1).kind === 'love', `${S.posts.length - n0} posts`);
  await page.waitForTimeout(1800);

  // No device: said on the card, not a quiet success.
  S.devices = false;
  await page.goto(T.url + '/#map'); await page.waitForTimeout(300);
  await page.goto(T.url + '/#map/vida'); await page.reload(); await page.waitForSelector('[data-msg-love="vida"]'); await page.waitForTimeout(400);
  check(`${name}: the card warns before sending`, (await page.locator('.msg-hint').innerText()).includes('hasn’t enabled notifications in CasaHub'));
  await page.click('[data-msg-love="vida"]'); await page.waitForTimeout(300);
  check(`${name}: a no-device send fails visibly`, (await page.locator('.msg-err').innerText()) === 'Vida hasn’t enabled notifications in CasaHub.');
  await shot('04-no-device');
  S.devices = true;

  // The dog: no button at all.
  await page.goto(T.url + '/#map/miley'); await page.waitForTimeout(700);
  check(`${name}: Miley's card has no Message`, (await page.locator('[data-msg-love]').count()) === 0 && (await page.locator('[data-msg-open]').count()) === 0);

  // A push deep link: casa://map/vida/msg/7 -> /map/vida/msg/7, which app.js boot rewrites to
  // #map/vida/msg/7 (the real server serves index.html there; this mock does not, so the hash form).
  await page.goto(T.url + '/#map'); await page.waitForTimeout(200);
  await page.goto(T.url + '/#map/vida/msg/7'); await page.reload(); await page.waitForSelector('.msg-in', { timeout: 8000 }); await page.waitForTimeout(400);
  check(`${name}: the deep link opens the Map on Vida with her note`, (await page.evaluate(() => location.hash)) === '#map/vida/msg/7' && (await page.locator('.msg-in q').innerText()).includes('check-in'));
  await shot('05-checkin');
  await page.click('[data-msg-reply="okay"]'); await page.waitForTimeout(300);
  check(`${name}: I'm okay posts the reply`, S.replies.at(-1)?.kind === 'okay' && (await page.locator('.msg-done').isVisible()));
  await shot('06-okay-sent');
  await ctx.close();
}

// Vida's own view: member, Home/Media/Map. She can send to Devon.
{
  S.me = 'vida';
  const ctx = await browser.newContext({ ...devices['iPhone 14'], browserName: undefined, defaultBrowserType: undefined });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`vida: ${e.message}`));
  await page.goto(T.url + '/#map/devon'); await page.waitForSelector('[data-msg-love="devon"]', { timeout: 8000 }); await page.waitForTimeout(400);
  await page.click('[data-msg-love="devon"]'); await page.waitForTimeout(250);
  check('vida: can send Devon a heart', S.posts.at(-1)?.to === 'devon' && S.posts.at(-1)?.kind === 'love');
  await page.screenshot({ path: `${out}/msg-vida-01-card.png` });
  await ctx.close();
}

check('no page errors', errors.length === 0, errors.join(' | '));
await browser.close(); T.close?.();
console.log(fails ? `${fails} FAILED` : 'all passed', '→', out);
process.exit(fails ? 1 : 0);
