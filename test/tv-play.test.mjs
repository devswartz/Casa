/*
 * Play on TV (src/tv-play.ts + the /api/v1/movies/tv routes) against MOCKED
 * launcher, Home Assistant and Jellyfin. Nothing here reaches a real TV.
 *
 * What these pin down:
 *   - a busy TV box is said plainly and the TV is not touched;
 *   - a box without the endpoint, an unreachable box, a TV whose Jellyfin
 *     never appears: each a failed job with a reason, never a silent no-op;
 *   - PlayNow carries the PERSON's own resume point and the rest of the season;
 *   - when the TV is signed in as someone else, the person's place is written
 *     back into their own Jellyfin user; when it is them, casa leaves it alone;
 *   - the media gate, guests, ids and actions are checked before any call.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { Media, mediaConfigFromEnv } from '../dist/movies.js';
import { registerMoviesRoutes } from '../dist/movies-routes.js';
import { TvPlay, tvConfigFromEnv, playQueue, startTicks, findTvSession, pickStreams, TICKS } from '../dist/tv-play.js';

const DEVON = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const VIDA = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const MOVIE = 'cccccccccccccccccccccccccccccccc';
const SERIES = 'dddddddddddddddddddddddddddddddd';
const E = (n) => `e${String(n).padStart(31, '0')}`;
const SID = 'tv-session-1';

const env = {
  CASA_JELLYFIN_URL: 'http://jf.lan:8096',
  CASA_JELLYFIN_TOKEN: 'server-key',
  CASA_MEDIA_PEOPLE: `devon:${DEVON},vida:${VIDA}`,
  CASA_SIGNING_SECRET: 's',
  CASA_TV_LAUNCHER_URL: 'http://tv.lan:8765',
  CASA_TV_LAUNCHER_TOKEN: 'launcher-token',
  CASA_HA_URL: 'http://ha.lan',
  CASA_HA_TOKEN: 'ha-token',
};

const json = (b, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });

const tvSession = (over = {}) => ({
  Id: SID, DeviceName: 'tvbox', Client: 'Jellyfin Desktop', UserId: DEVON, UserName: 'devswartz',
  SupportsRemoteControl: true, SupportedCommands: ['VolumeUp', 'VolumeDown', 'ToggleMute'], LastActivityDate: '2026-12-03T20:00:00Z', ...over,
});

/**
 * A house: launcher, HA and Jellyfin in one fake fetch. `sessionsAfter` = how
 * many /Sessions polls answer with no TV before it appears (Infinity: never).
 */
function house(o = {}) {
  const calls = [];
  const st = {
    prepare: o.prepare ?? (() => json({ ok: true, state: 'starting' }, 202)),
    sessionsAfter: o.sessionsAfter ?? 0,
    polls: 0,
    session: o.session ?? tvSession(),
    others: [{ Id: 'x', DeviceName: 'devon\'s iPhone', SupportsRemoteControl: true }, { Id: 'y', DeviceName: 'tvbox', SupportsRemoteControl: false }],
  };
  const items = {
    [MOVIE]: { Id: MOVIE, Name: 'Arrival', Type: 'Movie', RunTimeTicks: 6960 * TICKS, MediaSources: o.sources, UserData: { PlaybackPositionTicks: (o.moviePos ?? 1234) * TICKS } },
    [E(2)]: { Id: E(2), Name: 'Two', Type: 'Episode', SeriesId: SERIES, SeriesName: 'Show', ParentIndexNumber: 1, IndexNumber: 2, RunTimeTicks: 3000 * TICKS, UserData: {} },
    [SERIES]: { Id: SERIES, Name: 'Show', Type: 'Series', UserData: {} },
    [E(3)]: { Id: E(3), Name: 'Three', Type: 'Episode', SeriesId: SERIES, SeriesName: 'Show', ParentIndexNumber: 1, IndexNumber: 3, RunTimeTicks: 3000 * TICKS, UserData: {} },
  };
  const episodes = [1, 2, 3, 4].map((n) => ({ Id: E(n), Name: `Ep ${n}`, Type: 'Episode', SeriesId: SERIES, ParentIndexNumber: 1, IndexNumber: n }))
    .concat([{ Id: E(9), Name: 'S2E1', Type: 'Episode', SeriesId: SERIES, ParentIndexNumber: 2, IndexNumber: 1 }]);
  const f = async (url, init = {}) => {
    const u = String(url);
    const method = init.method ?? 'GET';
    calls.push({ method, url: u, headers: init.headers ?? {}, body: init.body && init.body !== '{}' ? JSON.parse(init.body) : undefined });
    if (o.throwFor?.test(u)) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    if (u === 'http://tv.lan:8765/v1/play/prepare') return st.prepare();
    if (u === 'http://tv.lan:8765/v1/home') return json({ ok: true, state: 'home', stopped: 'jellyfin' });
    if (u.startsWith('http://ha.lan/api/services/script/')) return o.ha ? o.ha(u, init) : json([]);
    // HA's reading of the TV: o.tvStates = answers in order (the last repeats); absent = HA can't say.
    if (u === 'http://ha.lan/api/states/media_player.living_room_living_room_tv') {
      if (!o.tvStates) return new Response('', { status: 404 });
      st.stateReads = (st.stateReads ?? 0) + 1;
      return json({ state: o.tvStates[Math.min(st.stateReads - 1, o.tvStates.length - 1)] });
    }
    if (u === 'http://jf.lan:8096/Sessions' && method === 'GET') {
      st.polls++;
      const tv = st.polls > st.sessionsAfter && st.session ? [st.session] : [];
      return json([...st.others, ...tv]);
    }
    let m = u.match(/\/Items\/([0-9a-z]+)\?/);
    if (m && method === 'GET') return items[m[1]] ? json(items[m[1]]) : new Response('', { status: 404 });
    if (/\/Shows\/[0-9a-z]+\/Episodes\?/.test(u)) return json({ Items: episodes });
    if (/\/UserItems\/Resume\?/.test(u)) return json({ Items: o.seriesResume ? [o.seriesResume] : [] });
    if (/\/Shows\/NextUp\?/.test(u)) return json({ Items: o.seriesNextUp ? [o.seriesNextUp] : [] });
    if (/\/Sessions\/[^/]+\/Playing\?/.test(u) && method === 'POST') {
      if (o.playNow) return o.playNow(u);
      // The TV client takes the command and (unless told otherwise) starts the first item.
      const first = new URL(u).searchParams.get('itemIds').split(',')[0];
      if (o.playStarts !== false && st.session) st.session = { ...st.session, NowPlayingItem: { Id: first }, PlayState: { PositionTicks: 0 } };
      return new Response(null, { status: 204 });
    }
    if (/\/Sessions\/[^/]+\/(Playing|Command)/.test(u) && method === 'POST') return new Response(null, { status: 204 });
    if (/\/UserItems\/[0-9a-z]+\/UserData\?/.test(u) && method === 'POST') return json({});
    return new Response('nope', { status: 404 });
  };
  let clock = 1_000_000;
  const media = new Media(mediaConfigFromEnv(env), f);
  const tv = new TvPlay(tvConfigFromEnv({ ...env, ...(o.env ?? {}) }), media, f, async (ms) => { clock += ms; }, () => clock, 0);
  return { tv, media, calls, st };
}

const settle = async (tv) => { await Promise.all([...tv.running.values()]); };
const playCall = (calls) => calls.find((c) => c.method === 'POST' && /\/Sessions\/[^/]+\/Playing\?/.test(c.url));

// ------------------------------------------------------------------ pure ---

test('queue: a movie is itself; an episode brings the rest of ITS season only', () => {
  const eps = [1, 2, 3].map((n) => ({ id: E(n), season: 1, episode: n })).concat([{ id: E(9), season: 2, episode: 1 }]);
  assert.deepEqual(playQueue({ id: MOVIE, type: 'Movie', season: null }, eps), [MOVIE]);
  assert.deepEqual(playQueue({ id: E(2), type: 'Episode', season: 1 }, eps), [E(2), E(3)]);
  assert.deepEqual(playQueue({ id: E(7), type: 'Episode', season: 1 }, eps), [E(7)], 'not in the list: just itself');
});

test('start ticks: the resume point, or 0 from the start', () => {
  assert.equal(startTicks(1234, false), 1234 * TICKS);
  assert.equal(startTicks(1234, true), 0);
  assert.equal(startTicks(null, false), 0);
});

test('the TV session is the controllable one with the configured device name', () => {
  const s = findTvSession([{ Id: 'a', DeviceName: 'tvbox', SupportsRemoteControl: false }, { Id: 'b', DeviceName: 'TVBOX', SupportsRemoteControl: true }], 'tvbox');
  assert.equal(s.Id, 'b');
  assert.equal(findTvSession([{ Id: 'c', DeviceName: 'iPhone', SupportsRemoteControl: true }], 'tvbox'), null);
});

test('config: off without a launcher URL and token; defaults match the TV box', () => {
  const c = tvConfigFromEnv({});
  assert.equal(c.launcherUrl, '');
  assert.equal(c.name, 'Living Room TV');
  assert.equal(c.jellyfinDevice, 'tvbox');
  assert.equal(c.haPowerScript, 'script.tv_power_on_safe');
  assert.equal(c.haInput, 'HDMI 2');
  const { media } = house();
  assert.equal(new TvPlay(c, media).enabled(), false);
});

// ------------------------------------------------------------------ flow ---

test('happy path: prepare, TV on, input, wait for the session, PlayNow at the resume point', async () => {
  const { tv, calls } = house({ sessionsAfter: 3 });
  const { job } = tv.start('devon', MOVIE);
  assert.equal(job.state, 'running');
  await settle(tv);
  assert.equal(job.state, 'done', job.message);
  assert.equal(job.message, 'Playing on Living Room TV');
  assert.equal(job.item_name, 'Arrival');
  assert.equal(job.start_sec, 1234);
  const order = calls.map((c) => c.url).filter((u) => /prepare|services\/script|Playing\?/.test(u));
  assert.match(order[0], /\/v1\/play\/prepare$/, 'prepare comes first, before the TV is touched');
  assert.match(order[1], /script\/tv_power_on_safe$/);
  assert.match(order[2], /script\/tv_select_input$/);
  assert.match(order[3], new RegExp(`/Sessions/${SID}/Playing\\?`));
  assert.deepEqual(calls.find((c) => /tv_select_input/.test(c.url)).body, { source: 'HDMI 2' });
  assert.equal(calls.find((c) => /prepare/.test(c.url)).headers.Authorization, 'Bearer launcher-token');
  const q = new URL(playCall(calls).url).searchParams;
  assert.equal(q.get('playCommand'), 'PlayNow');
  assert.equal(q.get('itemIds'), MOVIE);
  assert.equal(q.get('startPositionTicks'), String(1234 * TICKS));
});

test('an episode is sent with the rest of its season queued', async () => {
  const { tv, calls } = house();
  const { job } = tv.start('devon', E(2));
  await settle(tv);
  assert.equal(job.state, 'done', job.message);
  assert.equal(job.queued, 2);
  assert.equal(new URL(playCall(calls).url).searchParams.get('itemIds'), [E(2), E(3), E(4)].join(','));
  assert.equal(new URL(playCall(calls).url).searchParams.get('startPositionTicks'), null, 'no resume point: from the start');
});

test('from_start ignores the resume point', async () => {
  const { tv, calls } = house();
  tv.start('devon', MOVIE, { fromStart: true });
  await settle(tv);
  assert.equal(new URL(playCall(calls).url).searchParams.get('startPositionTicks'), null);
});

test('the resume point is the PRESSING person\'s, read as them', async () => {
  const { tv, calls } = house();
  tv.start('vida', MOVIE);
  await settle(tv);
  const read = calls.find((c) => c.method === 'GET' && c.url.includes(`/Items/${MOVIE}?`));
  assert.match(read.url, new RegExp(`userId=${VIDA}`));
});

test('busy box (a game): said plainly, the TV is not touched, nothing played', async () => {
  const { tv, calls } = house({ prepare: () => json({ ok: false, state: 'busy', reason: 'SuperTuxKart is running' }, 409) });
  const { job } = tv.start('devon', MOVIE);
  await settle(tv);
  assert.equal(job.state, 'failed');
  assert.equal(job.error.code, 'busy');
  assert.match(job.message, /busy \(SuperTuxKart is running\)/);
  assert.equal(calls.filter((c) => /ha\.lan|\/Sessions/.test(c.url)).length, 0);
});

test('a box without the endpoint yet: "not available yet", not a generic failure', async () => {
  const { tv } = house({ prepare: () => json({ ok: false, error: 'no route POST /v1/play/prepare' }, 404) });
  const { job } = tv.start('devon', MOVIE);
  await settle(tv);
  assert.equal(job.error.code, 'endpoint_missing');
  assert.match(job.message, /doesn't have the Play on TV endpoint yet/);
});

test('a missing Jellyfin tile (404 with a reason) is a launcher error with that reason', async () => {
  const { tv } = house({ prepare: () => json({ ok: false, error: "no tile 'jellyfin'" }, 404) });
  const { job } = tv.start('devon', MOVIE);
  await settle(tv);
  assert.equal(job.error.code, 'launcher_error');
  assert.match(job.message, /no tile 'jellyfin'/);
});

test('an unreachable box and a refused token each fail with a reason', async () => {
  const a = house({ throwFor: /tv\.lan/ });
  const j1 = a.tv.start('devon', MOVIE).job;
  await settle(a.tv);
  assert.equal(j1.error.code, 'launcher_unreachable');
  assert.match(j1.message, /Couldn't reach the TV box \(ECONNREFUSED\)/);
  const b = house({ prepare: () => json({ ok: false, error: 'unauthorized' }, 401) });
  const j2 = b.tv.start('devon', MOVIE).job;
  await settle(b.tv);
  assert.equal(j2.error.code, 'launcher_refused');
});

test('an HA script failure stops the job with the reason', async () => {
  const { tv, calls } = house({ ha: (u) => (/select_input/.test(u) ? new Response('script error: unknown TV source', { status: 500 }) : json([])) });
  const { job } = tv.start('devon', MOVIE);
  await settle(tv);
  assert.equal(job.error.code, 'tv_input_failed');
  assert.match(job.message, /Couldn't switch the TV to HDMI 2.*HTTP 500/);
  assert.equal(playCall(calls), undefined);
});

test('no session in time: "the TV isn\'t ready", after ~30 s of polling', async () => {
  const { tv, calls, st } = house({ sessionsAfter: Infinity });
  const { job } = tv.start('devon', MOVIE);
  await settle(tv);
  assert.equal(job.error.code, 'no_session');
  assert.match(job.message, /The TV isn't ready.*45 s/);
  assert.ok(st.polls >= 25 && st.polls <= 35, `polled ${st.polls} times`);
  assert.equal(playCall(calls), undefined);
});

test('TV off: says so, turns it on, waits for HA to report it on, then switches input and plays', async () => {
  // before the power script: off; after: off once more, then on
  const { tv, calls } = house({ tvStates: ['off', 'off', 'on'] });
  const { job } = tv.start('devon', MOVIE);
  await settle(tv);
  assert.equal(job.state, 'done', job.message);
  const order = calls.map((c) => c.url).filter((u) => /prepare|services\/script|api\/states|Playing\?/.test(u));
  assert.match(order[0], /prepare$/);
  assert.match(order[1], /api\/states/, 'reads the TV first');
  assert.match(order[2], /tv_power_on_safe$/);
  assert.ok(order.findIndex((u) => /tv_select_input/.test(u)) > order.findIndex((u, i) => i > 2 && /api\/states/.test(u)), 'input only after HA says on');
  assert.equal(job.tv_turned_on, true);
});

test('TV already on: no waiting for it, no settle delay, input still selected', async () => {
  const { tv, calls } = house({ tvStates: ['on'] });
  const { job } = tv.start('devon', MOVIE);
  await settle(tv);
  assert.equal(job.state, 'done', job.message);
  assert.equal(job.tv_turned_on, false);
  assert.equal(calls.filter((c) => /api\/states/.test(c.url)).length, 1);
  assert.ok(calls.some((c) => /tv_select_input/.test(c.url)));
});

test('a power command the sleeping TV drops is retried once', async () => {
  let n = 0;
  const { tv, calls } = house({ tvStates: ['off', 'on'], ha: (u) => (/power_on_safe/.test(u) && ++n === 1 ? new Response('boom', { status: 500 }) : json([])) });
  const { job } = tv.start('devon', MOVIE);
  await settle(tv);
  assert.equal(job.state, 'done', job.message);
  assert.equal(calls.filter((c) => /power_on_safe/.test(c.url)).length, 2);
});

test('a power command that fails twice: tv_on_failed with the reason, nothing played', async () => {
  const { tv, calls } = house({ tvStates: ['off'], ha: (u) => (/power_on_safe/.test(u) ? new Response('TV did not turn on', { status: 500 }) : json([])) });
  const { job } = tv.start('devon', MOVIE);
  await settle(tv);
  assert.equal(job.error.code, 'tv_on_failed');
  assert.match(job.message, /Couldn't turn on the TV.*HTTP 500/);
  assert.equal(calls.filter((c) => /power_on_safe/.test(c.url)).length, 2);
  assert.equal(playCall(calls), undefined);
});

test('HA keeps saying the TV is off after the script "succeeded": fails plainly, never plays', async () => {
  const { tv, calls } = house({ tvStates: ['off'] });
  const { job } = tv.start('devon', MOVIE);
  await settle(tv);
  assert.equal(job.error.code, 'tv_on_failed');
  assert.match(job.message, /still reports off/);
  assert.equal(playCall(calls), undefined);
});

test('Jellyfin never appears: the box is asked to open it again halfway, and the failure says the TV is on', async () => {
  const { tv, calls } = house({ tvStates: ['off', 'on'], sessionsAfter: Infinity });
  const { job } = tv.start('devon', MOVIE);
  await settle(tv);
  assert.equal(job.error.code, 'no_session');
  assert.equal(calls.filter((c) => /play\/prepare$/.test(c.url)).length, 2, 'prepare again');
  assert.match(job.message, /The TV is on\.$/);
});

test('the second launch rescues a Jellyfin that the first one lost', async () => {
  let prepares = 0;
  let h;
  h = house({ tvStates: ['off', 'on'], sessionsAfter: Infinity, prepare: () => { if (++prepares >= 2) h.st.sessionsAfter = 0; return json({ ok: true, state: 'starting' }, 202); } });
  const { job } = h.tv.start('devon', MOVIE);
  await settle(h.tv);
  assert.equal(job.state, 'done', job.message);
  assert.equal(prepares, 2);
});

test('without HA the job still plays, with a visible warning', async () => {
  const { tv, calls } = house({ env: { CASA_HA_URL: '' } });
  const { job } = tv.start('devon', MOVIE);
  await settle(tv);
  assert.equal(job.state, 'done');
  assert.match(job.warnings[0], /can't switch the TV on/);
  assert.equal(calls.filter((c) => /ha\.lan/.test(c.url)).length, 0);
});

test('one start at a time: the same person gets their job back, another is told', async () => {
  const { tv } = house();
  const a = tv.start('devon', MOVIE);
  const b = tv.start('devon', MOVIE);
  assert.equal(b.reused, true);
  assert.equal(b.job.id, a.job.id);
  assert.throws(() => tv.start('vida', MOVIE), (e) => e.code === 'busy' && /devon/.test(e.reason));
  await settle(tv);
});

test('an unmapped person is refused before anything is called', () => {
  const { tv, calls } = house();
  assert.throws(() => tv.start('guest1', MOVIE), /no Jellyfin user mapped/);
  assert.equal(calls.length, 0);
});

test('a SERIES plays the person\'s episode in progress, at its resume point, read as them', async () => {
  const { tv, calls } = house({ seriesResume: { Id: E(3), Name: 'Three', Type: 'Episode', SeriesId: SERIES, ParentIndexNumber: 1, IndexNumber: 3 } });
  const { job } = tv.start('vida', SERIES);
  await settle(tv);
  assert.equal(job.state, 'done', job.message);
  assert.equal(job.item_name, 'Show · Three');
  assert.equal(new URL(playCall(calls).url).searchParams.get('itemIds'), [E(3), E(4)].join(','));
  const resume = calls.find((c) => /\/UserItems\/Resume\?/.test(c.url));
  assert.equal(new URL(resume.url).searchParams.get('parentId'), SERIES);
  assert.equal(new URL(resume.url).searchParams.get('userId'), VIDA, 'Vida\'s own place, not the TV account\'s');
});

test('a SERIES with nothing in progress plays next up; all watched says so', async () => {
  const a = house({ seriesNextUp: { Id: E(2), Name: 'Two', Type: 'Episode', SeriesId: SERIES, ParentIndexNumber: 1, IndexNumber: 2 } });
  const j1 = a.tv.start('devon', SERIES).job;
  await settle(a.tv);
  assert.equal(j1.state, 'done', j1.message);
  assert.equal(new URL(playCall(a.calls).url).searchParams.get('itemIds').split(',')[0], E(2));
  const b = house();
  const j2 = b.tv.start('devon', SERIES).job;
  await settle(b.tv);
  assert.equal(j2.error.code, 'nothing_to_play');
  assert.match(j2.message, /watched every episode of Show/);
  assert.equal(playCall(b.calls), undefined);
});

test('the TV never starts the file: a failed job that says the TV may not play it', async () => {
  const { tv } = house({ playStarts: false });
  const { job } = tv.start('devon', MOVIE);
  await settle(tv);
  assert.equal(job.state, 'failed');
  assert.equal(job.error.code, 'not_started');
  assert.match(job.message, /The TV didn't start playing it within 45 s\. It may not be able to play this file/);
});

test('Jellyfin refusing PlayNow is said in plain words with its reason', async () => {
  const { tv } = house({ playNow: () => new Response('Unsupported Media Type', { status: 415 }) });
  const { job } = tv.start('devon', MOVIE);
  await settle(tv);
  assert.equal(job.error.code, 'play_refused');
  assert.match(job.message, /^Jellyfin wouldn't send it to the TV \(jellyfin answered HTTP 415/);
});

// --------------------------------------------------- per-person resume ---

test('TV signed in as Devon, Vida plays: her place goes into HER account on stop', async () => {
  const { tv, calls, st } = house();
  const { job } = tv.start('vida', MOVIE);
  await settle(tv);
  assert.equal(job.state, 'done');
  assert.equal(tv.watching().user, 'vida');
  st.session = tvSession({ NowPlayingItem: { Id: MOVIE, Name: 'Arrival', RunTimeTicks: 6960 * TICKS }, PlayState: { PositionTicks: 3000 * TICKS } });
  await tv.tick();
  await tv.control('vida', 'stop');
  const w = calls.filter((c) => c.method === 'POST' && /\/UserData\?/.test(c.url));
  assert.equal(w.length, 1);
  assert.match(w[0].url, new RegExp(`/UserItems/${MOVIE}/UserData\\?userId=${VIDA}`));
  assert.equal(w[0].body.PlaybackPositionTicks, 3000 * TICKS);
  assert.equal(tv.watching(), null);
});

test('an episode that moved on is marked watched for the person; the TV closing saves the last place', async () => {
  const { tv, calls, st } = house();
  tv.start('vida', E(2));
  await settle(tv);
  st.session = tvSession({ NowPlayingItem: { Id: E(2) }, PlayState: { PositionTicks: 2900 * TICKS } });
  await tv.tick();
  st.session = tvSession({ NowPlayingItem: { Id: E(3) }, PlayState: { PositionTicks: 600 * TICKS } });
  await tv.tick();
  st.session = null; // Jellyfin closed on the TV
  await tv.tick();
  await new Promise((r) => setImmediate(r));
  const w = calls.filter((c) => c.method === 'POST' && /\/UserData\?/.test(c.url));
  assert.equal(w.length, 2);
  assert.ok(w.every((c) => c.url.includes(`userId=${VIDA}`)));
  const ep2 = w.find((c) => c.url.includes(E(2)));
  assert.equal(ep2.body.Played, true);
  const ep3 = w.find((c) => c.url.includes(E(3)));
  assert.equal(ep3.body.PlaybackPositionTicks, 600 * TICKS);
});

test('TV signed in as the same person: casa writes nothing (Jellyfin keeps it)', async () => {
  const { tv, calls } = house();
  tv.start('devon', MOVIE);
  await settle(tv);
  assert.equal(tv.watching(), null);
  await tv.control('devon', 'stop');
  assert.equal(calls.filter((c) => /\/UserData\?/.test(c.url)).length, 0);
});

// ---------------------------------------------------------------- remote ---

test('remote: seek is relative to the TV\'s position and clamped; volume uses general commands', async () => {
  const { tv, calls, st } = house();
  st.session = tvSession({ NowPlayingItem: { Id: MOVIE, RunTimeTicks: 100 * TICKS }, PlayState: { PositionTicks: 80 * TICKS } });
  await tv.control('devon', 'seek', 30);
  await tv.control('devon', 'seek', -30);
  await tv.control('devon', 'volume_up');
  await tv.control('devon', 'playpause');
  const posts = calls.filter((c) => c.method === 'POST').map((c) => c.url.replace('http://jf.lan:8096', ''));
  assert.deepEqual(posts, [
    `/Sessions/${SID}/Playing/Seek?seekPositionTicks=${100 * TICKS}`,
    `/Sessions/${SID}/Playing/Seek?seekPositionTicks=${50 * TICKS}`,
    `/Sessions/${SID}/Command/VolumeUp`,
    `/Sessions/${SID}/Playing/PlayPause`,
  ]);
});

test('remote with Jellyfin closed on the TV: a clear no_session, nothing sent', async () => {
  const { tv, calls } = house({ sessionsAfter: Infinity });
  await assert.rejects(tv.control('devon', 'pause'), (e) => e.code === 'no_session');
  assert.equal(calls.filter((c) => c.method === 'POST').length, 0);
});

test('status says whose account the TV is in', async () => {
  const { tv, st } = house();
  st.session = tvSession({ NowPlayingItem: { Id: MOVIE, Name: 'Arrival', RunTimeTicks: 6960 * TICKS }, PlayState: { PositionTicks: 60 * TICKS, IsPaused: true } });
  const d = await tv.status('devon');
  assert.equal(d.session.your_account, true);
  assert.equal(d.note, null);
  assert.equal(d.session.paused, true);
  assert.equal(d.session.position_sec, 60);
  assert.equal(d.session.can_volume, true);
  // Vida did not start this: she sees that the TV is in use, never the title.
  const v = await tv.status('vida');
  assert.equal(v.session.your_account, false);
  assert.equal(v.session.other, true);
  assert.equal(v.session.now_playing, null);
  assert.equal(v.session.position_sec, null);
});

test('what Vida started through casa is hers to see and control, while the TV is on Devon\'s account', async () => {
  const { tv, calls, st } = house();
  await tv.start('vida', MOVIE); await settle(tv);
  st.session = { ...st.session, NowPlayingItem: { Id: MOVIE, Name: 'Arrival', RunTimeTicks: 6960 * TICKS }, PlayState: { PositionTicks: 90 * TICKS } };
  const v = await tv.status('vida');
  assert.equal(v.session.other, false);
  assert.equal(v.session.now_playing.name, 'Arrival');
  assert.match(v.note, /signed in to Jellyfin as devswartz/);
  await tv.control('vida', 'pause');
  // Devon owns the TV's account, so it is his too.
  assert.equal((await tv.status('devon')).session.other, false);
  // But something else playing there is not Vida's.
  st.session = { ...st.session, NowPlayingItem: { Id: E(2), Name: 'Two' } };
  assert.equal((await tv.status('vida')).session.other, true);
  const before = calls.filter((c) => c.method === 'POST').length;
  await assert.rejects(tv.control('vida', 'stop'), (e) => e.code === 'not_yours');
  await assert.rejects(tv.home('vida'), (e) => e.code === 'not_yours');
  assert.equal(calls.filter((c) => c.method === 'POST').length, before, 'nothing reached Jellyfin or the box');
});

test('status: tracks, selected indexes, capabilities, queue and quiet TV', async () => {
  const { tv, st } = house();
  st.session = tvSession({
    SupportedCommands: ['VolumeUp', 'VolumeDown', 'ToggleMute', 'SetVolume', 'SetAudioStreamIndex', 'SetSubtitleStreamIndex'],
    LastActivityDate: new Date(1_000_000 - 400_000).toISOString(),
    NowPlayingItem: { Id: MOVIE, Name: 'Arrival', RunTimeTicks: 6960 * TICKS, MediaStreams: [
      { Index: 0, Type: 'Video' }, { Index: 1, Type: 'Audio', DisplayTitle: 'English - TrueHD 7.1' }, { Index: 2, Type: 'Audio', DisplayTitle: 'French - AC3' },
      { Index: 3, Type: 'Subtitle', DisplayTitle: 'English - SRT' }] },
    PlayState: { PositionTicks: 60 * TICKS, VolumeLevel: 35, AudioStreamIndex: 2, SubtitleStreamIndex: 3 },
    NowPlayingQueue: [{ Id: MOVIE }, { Id: E(2) }],
  });
  const s = (await tv.status('devon')).session;
  assert.deepEqual(s.audio, [{ index: 1, label: 'English - TrueHD 7.1' }, { index: 2, label: 'French - AC3' }]);
  assert.deepEqual(s.subtitles, [{ index: 3, label: 'English - SRT' }]);
  assert.equal(s.audio_index, 2); assert.equal(s.subtitle_index, 3); assert.equal(s.volume, 35);
  assert.equal(s.can_set_volume && s.can_mute && s.can_audio && s.can_subtitles && s.has_queue, true);
  assert.equal(s.device, 'tvbox');
  assert.equal(s.unresponsive, true);
  assert.equal(s.quiet_sec, 400);
});

test('status: no session says whether HA thinks the TV is off; Jellyfin down is an error with its reason', async () => {
  const off = house({ sessionsAfter: Infinity, tvStates: ['off'] });
  const a = await off.tv.status('devon');
  assert.equal(a.session, null); assert.equal(a.tv_on, false);
  const down = house({ throwFor: /\/Sessions$/ });
  const b = await down.tv.status('devon');
  assert.equal(b.session, null); assert.match(b.error, /./);
});

test('remote: absolute seek, volume level, audio and subtitle go to Jellyfin the right way', async () => {
  const { tv, calls, st } = house();
  st.session = tvSession({ SupportedCommands: ['SetVolume', 'SetAudioStreamIndex', 'SetSubtitleStreamIndex'],
    NowPlayingItem: { Id: MOVIE, RunTimeTicks: 100 * TICKS }, PlayState: { PositionTicks: 10 * TICKS } });
  await tv.control('devon', 'seek_to', { seconds: 42 });
  await tv.control('devon', 'seek_to', { seconds: 9999 });
  await tv.control('devon', 'set_volume', { value: 55 });
  await tv.control('devon', 'set_audio', { value: 2 });
  await tv.control('devon', 'set_subtitle', { value: -1 });
  const posts = calls.filter((c) => c.method === 'POST');
  assert.equal(posts[0].url, `http://jf.lan:8096/Sessions/${SID}/Playing/Seek?seekPositionTicks=${42 * TICKS}`);
  assert.equal(posts[1].url, `http://jf.lan:8096/Sessions/${SID}/Playing/Seek?seekPositionTicks=${98 * TICKS}`, 'never to the very end');
  assert.deepEqual(posts[2].body, { Name: 'SetVolume', Arguments: { Volume: '55' } });
  assert.deepEqual(posts[3].body, { Name: 'SetAudioStreamIndex', Arguments: { Index: '2' } });
  assert.deepEqual(posts[4].body, { Name: 'SetSubtitleStreamIndex', Arguments: { Index: '-1' } });
});

test('remote: a command the TV client does not list is refused plainly, not sent', async () => {
  const { tv, calls, st } = house();
  st.session = tvSession({ NowPlayingItem: { Id: MOVIE }, PlayState: {} });
  await assert.rejects(tv.control('devon', 'set_audio', { value: 2 }), (e) => e.code === 'unsupported' && /audio track/.test(e.reason));
  assert.equal(calls.filter((c) => c.method === 'POST').length, 0);
});

test('routes: control validates its numbers; someone else\'s playback is a 403 with a reason', async () => {
  const h = house();
  h.st.session = tvSession({ SupportedCommands: ['SetVolume'], NowPlayingItem: { Id: MOVIE, RunTimeTicks: 100 * TICKS }, PlayState: { PositionTicks: 5 * TICKS } });
  const { a, calls } = await app(h);
  const post = (payload, user = 'devon') => a.inject({ method: 'POST', url: '/api/v1/movies/tv/control', headers: { 'x-user': user }, payload });
  for (const bad of [{ action: 'seek_to', seconds: -1 }, { action: 'set_volume', value: 101 }, { action: 'set_volume' }, { action: 'set_audio', value: -1 },
    { action: 'set_subtitle', value: 1.5 }, { action: 'seek', seconds: 0 }, { action: 'nope' }]) {
    assert.equal((await post(bad)).statusCode, 400, JSON.stringify(bad));
  }
  assert.equal(calls.filter((c) => c.method === 'POST').length, 0);
  assert.equal((await post({ action: 'set_volume', value: 30 })).statusCode, 200);
  assert.equal((await post({ action: 'seek_to', seconds: 20 })).statusCode, 200);
  const r = await post({ action: 'pause' }, 'vida');
  assert.equal(r.statusCode, 403);
  assert.equal(r.json().error, 'not_yours');
  assert.match(r.json().reason, /Someone else/);
  assert.equal((await post({ action: 'set_audio', value: 1 })).statusCode, 409, 'unsupported by this client');
});

test('home: stops, then closes Jellyfin on the box', async () => {
  const { tv, calls, st } = house();
  st.session = tvSession({ NowPlayingItem: { Id: MOVIE } });
  assert.deepEqual(await tv.home('devon'), { stopped: true });
  const posts = calls.filter((c) => c.method === 'POST').map((c) => c.url);
  assert.match(posts[0], /Playing\/Stop$/);
  assert.equal(posts[1], 'http://tv.lan:8765/v1/home');
});

// ---------------------------------------------------------------- routes ---

async function app(h = house(), role = 'member') {
  const a = Fastify();
  a.decorateRequest('principal', null);
  a.addHook('preHandler', async (req) => { req.principal = { sub: 's', user: req.headers['x-user'] ?? 'devon', role: req.headers['x-role'] ?? role, device: null }; });
  const audited = [];
  registerMoviesRoutes(a, {
    media: h.media, tv: h.tv, audit: { log: (e) => audited.push(e) }, signingSecret: 's',
    gate: (req, reply) => (req.headers['x-deny'] ? (reply.code(404).send({ error: 'not_found' }), null) : req.principal),
  });
  return { a, audited, ...h };
}

test('routes: POST play answers 202 with a job; the job is pollable by its owner only', async () => {
  const { a, tv, audited } = await app();
  const r = await a.inject({ method: 'POST', url: '/api/v1/movies/tv/play', headers: { 'x-user': 'vida' }, payload: { item_id: MOVIE } });
  assert.equal(r.statusCode, 202);
  const id = r.json().id;
  await settle(tv);
  const g = await a.inject({ url: `/api/v1/movies/tv/jobs/${id}`, headers: { 'x-user': 'vida' } });
  assert.equal(g.json().state, 'done');
  assert.equal((await a.inject({ url: `/api/v1/movies/tv/jobs/${id}`, headers: { 'x-user': 'devon' } })).statusCode, 404);
  assert.equal(audited[0].user, 'vida');
  assert.equal(audited[0].target, MOVIE);
});

test('routes: GET /series/:id/next is the person\'s own episode (null when all watched)', async () => {
  const { a } = await app(house({ seriesNextUp: { Id: E(2), Name: 'Two', Type: 'Episode', SeriesId: SERIES, ParentIndexNumber: 1, IndexNumber: 2 } }));
  const r = await a.inject({ url: `/api/v1/movies/series/${SERIES}/next`, headers: { 'x-user': 'vida' } });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().item.id, E(2));
  const { a: b } = await app();
  assert.equal((await b.inject({ url: `/api/v1/movies/series/${SERIES}/next` })).json().item, null);
  assert.equal((await b.inject({ url: '/api/v1/movies/series/..%2Fx/next' })).statusCode, 400);
});

test('routes: a JSON body with a lowercase content-type parses (the 415 was the client doubling it)', async () => {
  const { a, tv } = await app();
  const r = await a.inject({ method: 'POST', url: '/api/v1/movies/tv/play', headers: { 'content-type': 'application/json' }, payload: JSON.stringify({ item_id: MOVIE }) });
  assert.equal(r.statusCode, 202);
  await settle(tv);
  const twice = await a.inject({ method: 'POST', url: '/api/v1/movies/tv/play', headers: { 'content-type': 'application/json, application/json' }, payload: JSON.stringify({ item_id: MOVIE }) });
  assert.equal(twice.statusCode, 415, 'what the old app.js sent: Fastify refuses it before the route');
});

test('routes: the media gate, guests, bad ids and bad actions are refused before any call', async () => {
  const { a, calls } = await app();
  assert.equal((await a.inject({ method: 'POST', url: '/api/v1/movies/tv/play', headers: { 'x-deny': '1' }, payload: { item_id: MOVIE } })).statusCode, 404);
  assert.equal((await a.inject({ method: 'POST', url: '/api/v1/movies/tv/play', headers: { 'x-role': 'guest' }, payload: { item_id: MOVIE } })).statusCode, 403);
  assert.equal((await a.inject({ method: 'POST', url: '/api/v1/movies/tv/play', payload: { item_id: '../System' } })).statusCode, 400);
  assert.equal((await a.inject({ method: 'POST', url: '/api/v1/movies/tv/control', payload: { action: 'reboot' } })).statusCode, 400);
  assert.equal((await a.inject({ method: 'POST', url: '/api/v1/movies/tv/control', payload: { action: 'seek' } })).statusCode, 400);
  assert.equal(calls.length, 0);
});

test('routes: not configured is a 503 with a reason, and status says disabled', async () => {
  const h = house({ env: { CASA_TV_LAUNCHER_URL: '' } });
  const { a } = await app(h);
  const r = await a.inject({ method: 'POST', url: '/api/v1/movies/tv/play', payload: { item_id: MOVIE } });
  assert.equal(r.statusCode, 503);
  assert.equal(r.json().error, 'not_configured');
  assert.equal((await a.inject({ url: '/api/v1/movies/tv' })).json().enabled, false);
});

test('routes: a remote press with no TV session is a 409 with the reason', async () => {
  const { a } = await app(house({ sessionsAfter: Infinity }));
  const r = await a.inject({ method: 'POST', url: '/api/v1/movies/tv/control', payload: { action: 'pause' } });
  assert.equal(r.statusCode, 409);
  assert.equal(r.json().error, 'no_session');
});

test('routes: starts are rate limited per person', async () => {
  const { a, tv } = await app();
  for (let i = 0; i < 6; i++) {
    const r = await a.inject({ method: 'POST', url: '/api/v1/movies/tv/play', payload: { item_id: MOVIE } });
    assert.equal(r.statusCode, 202);
    await settle(tv);
  }
  const r = await a.inject({ method: 'POST', url: '/api/v1/movies/tv/play', payload: { item_id: MOVIE } });
  assert.equal(r.statusCode, 409);
  assert.match(r.json().reason, /Too many/);
});

test('status with Jellyfin unreachable: still enabled, with the reason (the button stays)', async () => {
  const { tv } = house({ throwFor: /jf\.lan/ });
  const s = await tv.status('devon');
  assert.equal(s.enabled, true);
  assert.equal(s.session, null);
  assert.match(s.error, /unreachable/);
});

test('a new start saves the previous person\'s place before replacing it', async () => {
  const { tv, calls, st } = house();
  tv.start('vida', MOVIE);
  await settle(tv);
  st.session = tvSession({ NowPlayingItem: { Id: MOVIE }, PlayState: { PositionTicks: 2000 * TICKS } });
  tv.start('vida', E(2));
  await settle(tv);
  const w = calls.filter((c) => c.method === 'POST' && /\/UserData\?/.test(c.url));
  assert.equal(w.length, 1);
  assert.match(w[0].url, new RegExp(`/UserItems/${MOVIE}/UserData\\?userId=${VIDA}`));
  assert.equal(w[0].body.PlaybackPositionTicks, 2000 * TICKS);
});

// ---- audio / subtitle picker ----
const A = (Index, o = {}) => ({ Index, Type: 'Audio', ...o });
const S = (Index, o = {}) => ({ Index, Type: 'Subtitle', ...o });
const src = (streams, o = {}) => [{ Id: 'src1', MediaStreams: [{ Index: 0, Type: 'Video' }, ...streams], ...o }];

test('picker: English beats a default-flagged Russian first track, no subtitles', () => {
  const p = pickStreams(src([A(1, { Language: 'rus', IsDefault: true, Channels: 6, Codec: 'ac3' }), A(2, { Language: 'eng', Channels: 6, Codec: 'ac3' })]));
  assert.deepEqual(p, { mediaSourceId: 'src1', audioIndex: 2, subtitleIndex: -1 });
});
test('picker: commentary is skipped even when it has more channels', () => {
  const p = pickStreams(src([
    A(1, { Language: 'eng', Title: 'Director Commentary', Channels: 6, IsDefault: true }),
    A(2, { Language: 'eng', Title: 'Stereo', Channels: 2, Codec: 'aac' }),
  ]));
  assert.equal(p.audioIndex, 2);
});
test('picker: main track = TrueHD/AC3 then channels then default flag', () => {
  assert.equal(pickStreams(src([A(1, { Language: 'eng', Channels: 8, Codec: 'dts' }), A(2, { Language: 'eng', Channels: 6, Codec: 'ac3' })])).audioIndex, 2);
  assert.equal(pickStreams(src([A(1, { Language: 'eng', Channels: 2, Codec: 'aac' }), A(2, { Language: 'eng', Channels: 6, Codec: 'dts' })])).audioIndex, 2);
  assert.equal(pickStreams(src([A(1, { Language: 'eng', Channels: 6, Codec: 'dts' }), A(2, { Language: 'eng', Channels: 6, Codec: 'dts', IsDefault: true })])).audioIndex, 2);
});
test('picker: no English falls back to the default track, then the first; English subtitle picked', () => {
  const p = pickStreams(src([A(1, { Language: 'fra' }), A(2, { Language: 'jpn', IsDefault: true }), S(3, { Language: 'eng', IsForced: true }), S(4, { Language: 'eng' }), S(5, { Language: 'fra' })]));
  assert.deepEqual(p, { mediaSourceId: 'src1', audioIndex: 2, subtitleIndex: 4 });
  assert.equal(pickStreams(src([A(1, { Language: 'fra' }), A(2, { Language: 'jpn' })])).audioIndex, 1);
  assert.equal(pickStreams(src([A(1, { Language: 'fra' })])).subtitleIndex, -1);
});
test('picker: nothing readable gives null; the source with audio is used', () => {
  assert.equal(pickStreams([]), null);
  assert.equal(pickStreams(src([])), null);
  const two = [{ Id: 'a', MediaStreams: [] }, { Id: 'b', MediaStreams: [A(3, { Language: 'eng' })] }];
  assert.equal(pickStreams(two).mediaSourceId, 'b');
});

test('PlayNow carries the picked audio track and no subtitles', async () => {
  const sources = [{ Id: 'ms1', MediaStreams: [{ Index: 1, Type: 'Audio', Language: 'rus', IsDefault: true }, { Index: 2, Type: 'Audio', Language: 'eng' }] }];
  const { tv, calls } = house({ sources });
  const { job } = tv.start('devon', MOVIE);
  await settle(tv);
  assert.equal(job.state, 'done', job.message);
  const q = new URL(playCall(calls).url).searchParams;
  assert.equal(q.get('audioStreamIndex'), '2');
  assert.equal(q.get('subtitleStreamIndex'), '-1');
  assert.equal(q.get('mediaSourceId'), 'ms1');
});

test('unreadable streams: still plays, without track parameters', async () => {
  const { tv, calls } = house();
  const { job } = tv.start('devon', MOVIE);
  await settle(tv);
  assert.equal(job.state, 'done', job.message);
  assert.equal(new URL(playCall(calls).url).searchParams.get('audioStreamIndex'), null);
});
