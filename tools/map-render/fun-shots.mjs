// Renders the Map's FUN SET against a mocked API at phone and desktop widths:
// status bubbles and chips, marker moods (driving, zzz at Home late, arrival ring),
// place badges guessed from names, the homecoming burst, a person card with streaks,
// and Map → Fun (status form, week in review, the switches). Also: a status saves
// through the API, every Fun control is ≥ 44px, nothing overflows, and under
// prefers-reduced-motion nothing animates.
//   node tools/map-render/fun-shots.mjs [outdir]   needs `playwright` resolvable (or PLAYWRIGHT=/path/to/playwright/index.mjs)
const { chromium, devices } = await import(process.env.PLAYWRIGHT || 'playwright');
const { startMock } = await import('../movies-render/mock.mjs');

const out = process.argv[2] || '/tmp/map-fun-shots';
// Sunday 11:15 PM in Chicago: late enough for the zzz badge.
const NOW = Date.parse('2026-11-29T23:15:00-06:00');
const LAT = 41.5, LON = -90.5;
const P = (id, name, dlat, dlon, icon, badge, r = 150) => ({ id, name, lat: LAT + dlat, lon: LON + dlon, radius_m: r, icon, ha_zone: id === 'home' ? 'zone.home' : null, badge });
const places = [
  P('home', 'Home', 0, 0, 'home', 'home', 100), P('work', 'Work', 0.02, -0.03, 'work', 'work'), P('ymca', 'YMCA', -0.012, 0.018, null, 'gym'),
  P('grandma', "Grandma's", 0.03, 0.03, null, 'family'), P('costco', 'Costco', -0.025, -0.02, null, 'store'), P('lincoln', 'Lincoln Elementary', 0.008, 0.035, null, 'school'),
  P('church', 'St. Mark', -0.03, 0.04, 'church', 'church'), P('springfield', 'Springfield, IL', 0.045, -0.05, null, 'town', 900),
];
const person = (key, name, o = {}) => ({ key, name, kind: 'person', locate: true, state: 'away', place_id: null, place_name: null,
  since_ms: NOW - 3_600_000, lat: LAT, lon: LON, accuracy: 6, distance_m: 0, bearing: 'N', battery: 76, battery_state: 'not_charging',
  geocode: null, last_ms: NOW - 40_000, speed_mps: null, speed_src: null, stale: false, gap: false, source: 'casa:ios', is_me: false,
  icon: null, ring: null, can_icon: false, can_pause: false, paused: null, can_status: false, can_clear_status: false,
  fun: { status: null, auto: null, streaks: [], homecoming: null }, ...o });
const state = { status: { emoji: '🍕', text: 'Pizza night', until_ms: NOW + 45 * 60_000, set_ms: NOW - 600_000 } };
const peopleNow = () => [
  person('devon', 'Devon Swartz', { is_me: true, can_icon: true, can_pause: true, can_status: true, can_clear_status: true, lat: LAT + 0.01, lon: LON - 0.012,
    speed_mps: 24, speed_src: 'reported', icon: { id: 'fox', emoji: '🦊', label: 'Fox' }, ring: { key: 'coral', hue: '8 82%' },
    fun: { status: state.status, auto: { emoji: '🚗', text: 'Driving', auto: true }, homecoming: null,
      streaks: [{ kind: 'gym', count: 4, emoji: '💪', text: '4 days in a row at YMCA' }, { kind: 'home_by', count: 9, emoji: '🏠', text: 'Home by 10 PM · 9 days running' }] } }),
  person('vida', 'Vida Swartz', { place_id: 'home', place_name: 'Home', state: 'home', since_ms: NOW - 2 * 60_000, last_ms: NOW - 60_000,
    icon: { id: 'unicorn', emoji: '🦄', label: 'Unicorn' }, ring: { key: 'violet', hue: '268 70%' },
    fun: { status: { emoji: '😴', text: 'Napping', until_ms: null, set_ms: NOW }, auto: null, streaks: [], homecoming: { at_ms: NOW - 2 * 60_000, away_ms: 5 * 3_600_000, miles: 132, big: true } } }),
  person('miley', 'Miley', { kind: 'tracker', locate: false, place_id: 'ymca', place_name: 'YMCA', lat: LAT - 0.012, lon: LON + 0.018, last_ms: NOW - 5 * 60_000,
    icon: { id: 'paw', emoji: '🐾', label: 'Paw prints' } }),
];
const funState = { mode: 'live', devices: 1, me: 'devon', status: state.status, person: { auto_drive: true, streaks: true, hide_stats: false, home_by: '22:00' },
  viewer: { recap_push: true, recap_day: 0, recap_time: '18:00', celebrate: true, celebrate_push: false },
  presets: [['🍕', 'Pizza night'], ['😴', 'Napping'], ['🏃', 'Out for a run'], ['📚', 'Studying'], ['🎮', 'Gaming'], ['🛒', 'Shopping'], ['🍽️', 'Dinner out'], ['💼', 'Busy at work'], ['🎬', 'Movie time'], ['🏖️', 'Chilling']].map(([emoji, text]) => ({ emoji, text })),
  status_for: ['1h', 'today', 'cleared'], weekdays: ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'], quiet: { start: '22:00', end: '07:00' } };
const recap = { from_ms: NOW - 7 * 86_400_000, to_ms: NOW,
  people: [
    { key: 'devon', name: 'Devon Swartz', miles: 214.3, drives: 17, longest_mi: 61.2, top_mph: 72, home_h: 88.5, places: [{ id: 'work', name: 'Work', visits: 5, dwell_ms: 1 }, { id: 'ymca', name: 'YMCA', visits: 4, dwell_ms: 1 }], titles: ['road_warrior', 'long_hauler', 'explorer'] },
    { key: 'vida', name: 'Vida Swartz', miles: 48.9, drives: 9, longest_mi: 12.4, top_mph: 58, home_h: 121.2, places: [{ id: 'costco', name: 'Costco', visits: 2, dwell_ms: 1 }], titles: ['homebody'] },
  ],
  household: { miles: 263.2, drives: 26, top_place: { name: 'Work', visits: 5 } },
  superlatives: [
    { key: 'road_warrior', emoji: '🛣️', title: 'Road warrior', why: 'most miles · 214 mi', person: 'devon', name: 'Devon Swartz' },
    { key: 'long_hauler', emoji: '🧭', title: 'Long hauler', why: 'longest drive · 61 mi', person: 'devon', name: 'Devon Swartz' },
    { key: 'homebody', emoji: '🛋️', title: 'Homebody of the week', why: 'most time at home · 121 h', person: 'vida', name: 'Vida Swartz' },
    { key: 'explorer', emoji: '🗺️', title: 'Explorer', why: 'most places visited · 2 places', person: 'devon', name: 'Devon Swartz' },
  ] };
const writes = [];
const T = await startMock('web', { surfaces: ['people', 'apps', 'media'], extra: async ({ req, res, p, B, json }) => {
  if (p === '/api/v1/people') { json(res, 200, { people: peopleNow(), asof_ms: NOW, stale_sec: 2700, refused: null, presence_fault: null, fun_prefs: { celebrate: true } }); return true; }
  if (p === '/api/v1/places') { json(res, 200, { places }); return true; }
  if (p === '/api/v1/fun' && req.method === 'GET') { json(res, 200, funState); return true; }
  if (p === '/api/v1/fun' && req.method === 'PUT') { writes.push({ url: p, ...B }); for (const s of ['person', 'viewer']) Object.assign(funState[s], B[s] || {}); json(res, 200, funState); return true; }
  if (p === '/api/v1/fun/recap') { json(res, 200, recap); return true; }
  const m = /^\/api\/v1\/people\/([^/]+)\/status$/.exec(p);
  if (m) {
    writes.push({ url: p, method: req.method, ...(B || {}) });
    if (req.method === 'PUT') { state.status = { emoji: B.emoji, text: B.text, until_ms: null, set_ms: NOW }; funState.status = state.status; json(res, 200, { key: m[1], status: state.status }); }
    else { state.status = null; funState.status = null; json(res, 200, { key: m[1], status: null }); }
    return true;
  }
  if (/\/api\/v1\/people\/[^/]+\/timeline/.test(p)) { json(res, 200, { visits: [], track: [], truncated: false }); return true; }
  if (p.startsWith('/api/v1/tiles')) { res.writeHead(404); res.end(); return true; }
  return false;
} });

const browser = await chromium.launch();
let fails = 0;
const check = (n, ok, d = '') => { if (!ok) fails++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  — ' + d : ''}`); };
const shots = [];

for (const [label, ctxOpts] of [
  ['phone', { ...devices['iPhone 14'], browserName: undefined, defaultBrowserType: undefined }],
  ['desktop', { viewport: { width: 1440, height: 900 } }],
]) {
  state.status = { emoji: '🍕', text: 'Pizza night', until_ms: NOW + 45 * 60_000, set_ms: NOW - 600_000 };
  Object.assign(funState, { status: state.status }); Object.assign(funState.viewer, { celebrate_push: false });
  const ctx = await browser.newContext({ ...ctxOpts, timezoneId: 'America/Chicago' });
  const page = await ctx.newPage();
  await page.clock.setFixedTime(NOW);
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  const shot = async (n, full = false) => { const f = `${out}/map-fun-${label}-${n}.png`; await page.screenshot({ path: f, fullPage: full }); shots.push(f); };
  await page.evaluate(() => { try { localStorage.removeItem('casa.fun.cheered'); } catch {} }).catch(() => {});
  await page.goto(T.url + '/#map'); await page.waitForSelector('.map-rows', { timeout: 8000 }); await page.waitForTimeout(700);

  check(`${label}: homecoming toast for Vida`, /Vida/.test(await page.locator('.fun-toast').first().innerText().catch(() => '')));
  check(`${label}: confetti drawn`, (await page.locator('.fun-confetti i').count()) === 18);
  await shot('01-map-homecoming');
  check(`${label}: Devon's pin drives and shows 🚗 Driving`, (await page.locator('.people-mk.fun-drive').count()) === 1 && /Driving/.test(await page.locator('.fun-bub.auto').first().innerText()));
  check(`${label}: Vida's pin has zzz and an arrival ring`, (await page.locator('.fun-z').count()) === 1 && (await page.locator('.fun-ring').count()) === 1);
  check(`${label}: Vida's status bubble`, /Napping/.test(await page.locator('.fun-bub:not(.auto)').first().innerText()));
  check(`${label}: row chips`, (await page.locator('.map-rows .fun-chip').count()) === 2);
  const glyphs = await page.locator('.people-pl .people-plg').count();
  check(`${label}: every place has a badge`, glyphs === places.length, String(glyphs));
  await page.waitForTimeout(3300);
  check(`${label}: the burst cleans itself up`, (await page.locator('.fun-burst').count()) === 0);
  await page.reload(); await page.waitForSelector('.map-rows'); await page.waitForTimeout(600);
  check(`${label}: cheered once per arrival, not again on reload`, (await page.locator('.fun-burst').count()) === 0);
  await shot('02-map-moods-badges');

  await page.click('[data-map-person="devon"]'); await page.waitForSelector('.fun-card'); await page.waitForTimeout(500);
  const card = await page.locator('.fun-card').innerText();
  check(`${label}: own card shows status, streaks, Change/Clear`, /Driving/.test(card) && /4 days in a row at YMCA/.test(card) && /Change status/.test(card) && /Clear status/.test(card), card.replace(/\n/g, ' | '));
  await shot('03-own-card-streaks');
  await page.click('[data-fun-open]'); await page.waitForSelector('#view-fun .fun-recap', { timeout: 8000 }); await page.waitForTimeout(400);
  check(`${label}: Set status opens Map → Fun`, (await page.evaluate(() => location.hash)).startsWith('#map/fun'));
  const small = await page.evaluate(() => [...document.querySelectorAll('#view-fun input,#view-fun select,#view-fun button:not(.back)')]
    .map((e) => (e.type === 'checkbox' ? e.closest('label') : e)).filter((e) => e.getBoundingClientRect().height < 44).map((e) => e.outerHTML.slice(0, 70)));
  check(`${label}: every Fun control is ≥ 44px tall`, small.length === 0, small.join(' | '));
  const over = await page.evaluate(() => [...document.querySelectorAll('#view-fun .pa-row,#view-fun .fun-form,#view-fun .fun-presets,#view-fun .sa-opts,#view-fun .fun-sup')].filter((e) => e.scrollWidth > e.clientWidth + 1).map((e) => e.className + ':' + e.textContent.slice(0, 30)));
  check(`${label}: nothing overflows`, over.length === 0, over.join(' | '));
  check(`${label}: recap superlatives`, (await page.locator('.fun-sup').count()) === 4);
  await page.evaluate(() => document.querySelector('#view-fun').scrollIntoView());
  await shot('04-fun-screen', true);
  await page.click('[data-fun-preset][data-text="Gaming"]');
  await page.click('form[data-form="fstatus"] button[type="submit"]'); await page.waitForTimeout(400);
  const w = writes.filter((x) => /status$/.test(x.url)).at(-1);
  check(`${label}: a preset status saves through the API`, w && w.method === 'PUT' && w.emoji === '🎮' && w.text === 'Gaming' && w.for === 'today', JSON.stringify(w));
  await page.click('[data-fun-key="celebrate_push"]'); await page.waitForTimeout(300);
  check(`${label}: a switch saves`, writes.at(-1).viewer?.celebrate_push === true, JSON.stringify(writes.at(-1)));
  await page.locator('.fun-recap').scrollIntoViewIfNeeded();
  await shot('05-week-in-review');
  check(`${label}: no page errors`, errors.length === 0, errors.join('; '));
  await ctx.close();
}

{ // Reduced motion: the moods and the burst stand still.
  const ctx = await browser.newContext({ viewport: { width: 1000, height: 800 }, reducedMotion: 'reduce', timezoneId: 'America/Chicago' });
  const page = await ctx.newPage();
  await page.clock.setFixedTime(NOW);
  await page.goto(T.url + '/#map'); await page.waitForSelector('.map-rows'); await page.waitForTimeout(600);
  const anim = await page.evaluate(() => [...document.querySelectorAll('.people-mk.fun-drive,.fun-z i,.fun-confetti i,.fun-ring')].map((e) => getComputedStyle(e).animationName));
  check('reduced motion: nothing animates', anim.length > 0 && anim.every((a) => a === 'none'), anim.join(','));
  check('reduced motion: the toast still says it', (await page.locator('.fun-toast').count()) === 1);
  await page.screenshot({ path: `${out}/map-fun-reduced-motion.png` }); shots.push(`${out}/map-fun-reduced-motion.png`);
  await ctx.close();
}
await browser.close(); T.close?.();
console.log(shots.join('\n'));
process.exit(fails ? 1 : 0);
