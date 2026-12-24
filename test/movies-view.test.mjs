/*
 * Movies & TV web UI, the pure half (web/assets/movies-view.js). The promises
 * worth a test: an error is drawn with its reason and never as an empty list;
 * a play body names a track only when the person picked one; a request names
 * its seasons; the status chip and method badge say what the API said.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  METHOD, clock, discoverCard, emptyHtml, errorHtml, img, itemHtml, methodBadges, normError, playBody, removeHtml,
  reportBody, requestBody, resumable, runtime, statusChip, titleHtml, trackSelect,
} from '../web/assets/movies-view.js';
import { readFileSync } from 'node:fs';

test('errors render their service and reason, escaped, and never as an empty list', () => {
  const html = errorHtml({ error: 'upstream_unreachable', service: 'jellyfin', reason: 'Jellyfin refused the connection <b>' });
  assert.match(html, /Jellyfin problem/);
  assert.match(html, /refused the connection &lt;b&gt;/);
  assert.match(html, /role="alert"/);
  assert.doesNotMatch(html, /mv-empty/);
  assert.match(emptyHtml('Nothing here.'), /mv-empty/);
});

test('normError keeps the server body, and gives a reason for one that is not ours', () => {
  assert.deepEqual(normError(502, { error: 'upstream_error', service: 'jellyseerr', reason: 'x' }),
    { error: 'upstream_error', service: 'jellyseerr', status: 502, reason: 'x' });
  const odd = normError(500, '<html>');
  assert.equal(odd.service, 'casa');
  assert.match(odd.reason, /HTTP 500/);
});

test('playBody sends a track only when one was picked', () => {
  assert.deepEqual(playBody({}), {});
  assert.deepEqual(playBody({ audio: null, subtitle: null, start: 0 }), {});
  assert.deepEqual(playBody({ audio: '', subtitle: '' }), {});
  assert.deepEqual(playBody({ audio: '3', subtitle: '5', start: 1234.9 }), { audio_index: 3, subtitle_index: 5, start_sec: 1234 });
  assert.deepEqual(playBody({ audio: 0 }), { audio_index: 0 });
  assert.deepEqual(playBody({ subtitle: 'off' }), { subtitle_index: -1 });
  assert.deepEqual(playBody({ quality: 'auto', network: '' }), {});
  assert.deepEqual(playBody({ quality: 'original', network: 'away' }), { quality: 'original', network: 'away' });
});

test('track pickers start on Default and select only a chosen track', () => {
  const tracks = [{ index: 1, language: 'eng', codec: 'eac3', channels: 6, default: true }, { index: 4, title: 'Commentary', codec: 'aac', channels: 2 }];
  const none = trackSelect('audio', 'Audio', tracks, null);
  assert.match(none, /<option value="" selected>Default/);
  assert.equal((none.match(/ selected/g) || []).length, 1);
  assert.match(none, /ENG · EAC3 · 5\.1 \(default\)/);
  const picked = trackSelect('audio', 'Audio', tracks, 4);
  assert.match(picked, /<option value="4" selected>/);
  assert.doesNotMatch(picked, /<option value="" selected>/);
  assert.match(trackSelect('subtitle', 'Subtitles', [{ index: 7, codec: 'pgs', image: true }], null, { off: true }), /image, burned in/);
});

test('status chips say what the API said, with a bar only while downloading', () => {
  const dl = statusChip({ state: 'downloading', label: 'Downloading 42%', percent: 42 });
  assert.match(dl, /downloading/);
  assert.match(dl, /Downloading 42%/);
  assert.match(dl, /--p:42%/);
  assert.doesNotMatch(statusChip({ state: 'available', label: 'Available', percent: null }), /mv-bar/);
  assert.match(statusChip({ state: 'not_available', label: 'Not available yet' }), /Not available yet/);
  assert.equal(statusChip(null), '');
});

test('method badges: the five names, and burn-in on top', () => {
  assert.deepEqual(METHOD, { direct: 'Direct', remux: 'Remux', audio_transcode: 'Audio transcode', transcode: 'Transcode' });
  assert.match(methodBadges({ method: 'audio_transcode', reasons: ['TrueHD'], burn_in: true }), /Audio transcode[\s\S]*Burn-in/);
  assert.doesNotMatch(methodBadges({ method: 'direct', burn_in: false }), /Burn-in/);
  assert.match(methodBadges({ method: 'remux', reasons: ['MKV container'] }), /title="MKV container"/);
});

test('reports carry the session, position and chosen tracks', () => {
  const b = reportBody({ item_id: 'i', play_session_id: 'p', media_source_id: 'm', audio_index: 1, subtitle_index: null, method: 'remux' },
    { currentTime: 61.234, paused: true });
  assert.deepEqual(b, { item_id: 'i', play_session_id: 'p', media_source_id: 'm', position_sec: 61.2, paused: true, audio_index: 1, subtitle_index: null, method: 'remux' });
});

test('requests: a movie names no seasons; a show sends "all" or the ticked ones, in order', () => {
  assert.deepEqual(requestBody({ type: 'movie', tmdb_id: '603' }, 'all'), { type: 'movie', tmdb_id: '603' });
  assert.deepEqual(requestBody({ type: 'tv', tmdb_id: '1' }, 'all'), { type: 'tv', tmdb_id: '1', seasons: 'all' });
  assert.deepEqual(requestBody({ type: 'tv', tmdb_id: '1' }, new Set([3, 1])), { type: 'tv', tmdb_id: '1', seasons: [1, 3] });
});

test('title page: Request for a missing show lists its seasons; an available movie plays and cannot be requested', () => {
  const show = { type: 'tv', tmdb_id: '1', title: 'Show', poster: null, backdrop: null, overview: '', genres: [],
    status: { state: 'not_available', label: 'Not available yet', percent: null, eta: null, request: null, library_item_id: null },
    seasons: [{ season: 1, name: 'Season 1', episodes: 8, status: 'available' }, { season: 2, name: 'Season 2', episodes: 8, status: 'not_available' }] };
  const html = titleHtml(show, 'all');
  assert.match(html, /data-request/);
  assert.match(html, /data-season-n="1"[^>]*disabled/);
  assert.match(html, /data-season-n="2"(?![^>]*disabled)/);
  const movie = { type: 'movie', tmdb_id: '9', title: 'M', genres: [], status: { state: 'available', label: 'Available', library_item_id: 'abc' } };
  const m = titleHtml(movie);
  assert.match(m, /data-playlib="abc"/);
  assert.doesNotMatch(m, /data-request/);
  assert.match(titleHtml(show, new Set()), /data-request="1" disabled/);
});

test('item page: Resume only for a part-watched item; pickers only when there is a choice', () => {
  const base = { id: 'a', type: 'Movie', name: 'N', images: {}, genres: [], people: [], played: false,
    media: { container: 'mkv', size_bytes: 3e9, video: { codec: 'hevc', width: 3840, height: 2160, range: 'HDR10' }, audio: [{ index: 1 }, { index: 2 }], subtitles: [{ index: 3 }] } };
  const fresh = itemHtml({ ...base, position_sec: 0 });
  assert.doesNotMatch(fresh, /data-play="resume"/);
  assert.match(fresh, /data-pick="audio"/);
  assert.match(fresh, /data-pick="subtitle"/);
  const part = itemHtml({ ...base, position_sec: 754, progress_pct: 20 });
  assert.match(part, /Resume 12:34/);
  assert.match(part, /Start over/);
  assert.equal(resumable({ position_sec: 754, progress_pct: 95 }), false);
  const single = itemHtml({ ...base, media: { ...base.media, audio: [{ index: 1 }], subtitles: [] } });
  assert.doesNotMatch(single, /data-pick/);
  assert.doesNotMatch(itemHtml({ ...base, type: 'Series' }), /data-play=/);
});

test('helpers: image widths, runtimes and clocks', () => {
  assert.equal(img('/api/v1/s/movies/img/x/Primary/t?exp=1&sig=2', 480), '/api/v1/s/movies/img/x/Primary/t?exp=1&sig=2&w=480');
  assert.equal(img('https://image.tmdb.org/a.jpg'), 'https://image.tmdb.org/a.jpg');
  assert.equal(img(null), '');
  assert.equal(runtime(5040), '1h 24m');
  assert.equal(clock(3725), '1:02:05');
  assert.equal(clock(754), '12:34');
  assert.match(discoverCard({ type: 'tv', tmdb_id: '5', title: 'T', poster: 'https://x/p.jpg', status: { state: 'requested', label: 'Requested' } }), /#movies\/title\/tv\/5/);
});

test('wiring: casa reaches Movies & TV through the Media tab, gated on the media surface, and the build stamps its files', () => {
  const app = readFileSync(new URL('../web/assets/app.js', import.meta.url), 'utf8');
  assert.match(app, /\['media', 'Media', 'headphones'\]/);
  assert.match(app, /k === 'media' && allowed\.has\('media'\)/);
  assert.match(app, /UNDER_MEDIA = new Set\(\['media', 'books', 'movies', 'music'\]\)/);
  assert.doesNotMatch(app, /UNDER_MORE = new Set\(\[[^\]]*'movies'/, 'Movies & TV moved from More to Media');
  assert.match(app, /MOVIES\.show\(route\)/);
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.match(html, /id="view-movies"/);
  assert.match(html, /movies\.css\?v=/);
  const player = readFileSync(new URL('../web/assets/movies-player.js', import.meta.url), 'utf8');
  assert.match(player, /hls\.min\.js\?v=/);   // inside web/assets/*.js, so the Dockerfile's sed stamps it
});

// ---------------------------------------------------------- play on TV ---
import { libraryHomeHtml, tvPlayBody, tvSheetHtml } from '../web/assets/movies-view.js';

const tvItem = { id: 'c'.repeat(32), type: 'Movie', name: 'Arrival', images: {}, position_sec: null, played: false, media: null };

test('Play on TV: the button appears only when the server says the TV is set up', () => {
  assert.doesNotMatch(itemHtml(tvItem), /data-tv=/);
  assert.match(itemHtml(tvItem, {}, { tv: true }), /data-tv="c{32}"[^>]*>.*Play on TV/s);
  assert.doesNotMatch(itemHtml({ ...tvItem, type: 'Series' }, {}, { tv: true }), /data-tv=/, 'a series is not playable as itself');
  const h = { libraries: [], resume: [tvItem], next_up: [], latest: [] };
  assert.doesNotMatch(libraryHomeHtml(h), /data-tv=/);
  assert.match(libraryHomeHtml(h, { tv: true }), /class="mv-cw"><a class="mv-card wide"[\s\S]*<\/a><button type="button" class="mv-tvchip" data-tv=/,
    'the TV button is beside the card link, never inside it');
});

test('Play on TV: body, progress, failure with reason, remote', () => {
  assert.deepEqual(tvPlayBody('x'), { item_id: 'x' });
  assert.deepEqual(tvPlayBody('x', true), { item_id: 'x', from_start: true });
  const running = tvSheetHtml({ job: { state: 'running', step: 'tv_on', message: 'Turning on the TV…', item_name: 'Arrival' } });
  assert.match(running, /<li class="done">Getting the TV box ready<\/li>\s*<li class="now">Turning on the TV…<\/li>/);
  const failed = tvSheetHtml({ job: { state: 'failed', step: 'failed', message: 'The TV box is busy (SuperTuxKart is running). <b>', error: { code: 'busy' }, item_name: 'Arrival' } });
  assert.match(failed, /The TV box is busy<\/b>/);
  assert.match(failed, /role="alert"/);
  assert.match(failed, /SuperTuxKart is running\)\. &lt;b&gt;/);
  const err = tvSheetHtml({ err: { error: 'not_configured', service: 'tv', reason: 'Play on TV is not set up on this casa.' } });
  assert.match(err, /TV problem/);
  const playing = tvSheetHtml({ status: { name: 'Living Room TV', note: 'The TV is signed in to Jellyfin as devswartz', session: {
    now_playing: { id: 'c', name: 'Arrival', series_name: null, runtime_sec: 6960 }, position_sec: 1200, paused: true, can_volume: false } } });
  assert.match(playing, /Playing on Living Room TV/);
  assert.match(playing, /20:00<\/span><span>Paused<\/span><span>1:56:00/);
  assert.match(playing, /data-tvc="seek" data-s="-30"/);
  assert.doesNotMatch(playing, /volume_up/, 'no volume buttons when the client cannot do volume');
  assert.match(playing, /signed in to Jellyfin as devswartz/);
  assert.match(tvSheetHtml({ status: { session: null } }), /Jellyfin isn't open on the TV/);
});

// ------------------------------------------------- the remote everywhere ---
import { tvInlineHtml, tvMiniHtml, tvRemoteHtml } from '../web/assets/movies-view.js';
const SES = (o = {}) => ({ now_playing: { id: 'm1', name: 'Arrival', series_name: null, series_id: null, runtime_sec: 6960 }, position_sec: 600, paused: false,
  muted: false, volume: 40, can_seek: true, can_volume: true, can_set_volume: true, can_mute: true, can_audio: true, can_subtitles: true, device: 'tvbox',
  audio: [{ index: 1, label: 'English TrueHD' }, { index: 3, label: 'French' }], subtitles: [{ index: 4, label: 'English' }], audio_index: 1, subtitle_index: -1,
  has_queue: false, quiet_sec: 3, unresponsive: false, other: false, your_account: true, ...o });

test('remote: seek bar, ±10/±30, stop, mute, volume, audio and subtitle pickers', () => {
  const h = tvRemoteHtml(SES());
  assert.match(h, /type="range" class="mvtv-seek"[^>]*max="6960"[^>]*value="600"/);
  for (const n of ['-30', '-10', '10', '30']) assert.match(h, new RegExp(`data-tvc="seek" data-s="${n}"`));
  assert.match(h, /data-tvc="stop"/);
  assert.match(h, /data-tvc="mute"[^>]*>Mute</);
  assert.match(h, /data-tvvol/);
  assert.match(h, /<select data-tvaudio="1"[\s\S]*<option value="1" selected>English TrueHD/);
  assert.match(h, /<select data-tvsub="1"[\s\S]*<option value="-1" selected>Off/);
  assert.doesNotMatch(h, /data-tvc="next"|data-tvc="previous"/, 'a movie has no next/previous');
  assert.match(tvRemoteHtml(SES({ has_queue: true })), /data-tvc="previous"[\s\S]*data-tvc="next"/);
});

test('remote: only what the TV supports is offered; a quiet TV says so', () => {
  const h = tvRemoteHtml(SES({ can_volume: false, can_set_volume: false, can_mute: false, can_audio: false, can_subtitles: false, can_seek: false }));
  assert.doesNotMatch(h, /data-tvc="mute"|volume_|data-tvvol|<select/);
  assert.match(h, /class="mvtv-seek"[^>]*disabled/);
  assert.match(tvRemoteHtml(SES({ unresponsive: true, quiet_sec: 400 })), /role="alert">The TV hasn't reported in for 7 minutes/);
});

test('inline panel shows only for the title that is playing (or its series), never someone else\'s', () => {
  const st = (o) => ({ name: 'Living Room TV', session: SES(o) });
  assert.match(tvInlineHtml(st(), 'm1', null, 'Living Room TV'), /Playing on Living Room TV/);
  assert.equal(tvInlineHtml(st(), 'zzz'), '');
  const ep = st({ now_playing: { id: 'e1', name: 'Two', series_name: 'Show', series_id: 's1', runtime_sec: 3000 } });
  assert.match(tvInlineHtml(ep, 's1', 's1', 'TV'), /Show · Two/);
  assert.equal(tvInlineHtml(st({ other: true, now_playing: null }), 'm1'), '');
  assert.equal(tvInlineHtml({ session: null }, 'm1'), '');
});

test('mini bar: title, progress, play/pause and stop; nothing when idle or someone else\'s', () => {
  const h = tvMiniHtml({ name: 'Living Room TV', session: SES({ paused: true }) });
  assert.match(h, /Arrival/);
  assert.match(h, /Paused on Living Room TV/);
  assert.match(h, /data-tvc="playpause" aria-label="Play"/);
  assert.match(h, /data-tvc="stop"/);
  assert.match(h, /data-tvopen/);
  assert.equal(tvMiniHtml({ session: null }), '');
  assert.equal(tvMiniHtml({ session: SES({ other: true, now_playing: null }) }), '');
});

test('gone states are plain words: TV off, Jellyfin closed, Jellyfin unreachable', () => {
  assert.match(tvSheetHtml({ status: { name: 'Living Room TV', session: null, tv_on: false } }), /TV looks switched off/);
  assert.match(tvSheetHtml({ status: { session: null, tv_on: true } }), /Playback may have ended/);
  assert.match(tvSheetHtml({ status: { session: null, error: 'Jellyfin is unreachable (ECONNREFUSED)' } }), /role="alert"[^>]*>\s*<p>Couldn't reach Jellyfin[^<]*ECONNREFUSED/);
  assert.match(tvSheetHtml({ status: { session: SES({ other: true, now_playing: null }) } }), /Someone else is watching/);
});

// ------------------------------------------- Play on TV: 415 and series ---
import { episodeRow, nextEpisodeHtml } from '../web/assets/movies-view.js';
import { apiHeaders } from '../web/assets/api-headers.js';

test('apiHeaders: a caller\'s lowercase content-type is not doubled (the Play on TV 415)', () => {
  const h = apiHeaders('POST', { headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(h.get('content-type'), 'application/json', 'one value, never "application/json, application/json"');
  assert.equal(h.get('x-casa'), '1');
  assert.equal(apiHeaders('POST', { body: '{}' }).get('content-type'), 'application/json', 'JSON by default');
  assert.equal(apiHeaders('PUT', { headers: { 'Content-Type': 'image/jpeg' }, body: 'x' }).get('content-type'), 'image/jpeg', 'a photo keeps its type');
  const g = apiHeaders('GET', {});
  assert.equal(g.get('x-casa'), null);
  assert.equal(g.get('content-type'), null);
});

test('callers of api() no longer pass their own JSON content-type', () => {
  const tab = readFileSync(new URL('../web/assets/movies-tab.js', import.meta.url), 'utf8');
  assert.doesNotMatch(tab, /'content-type'/i);
  const app = readFileSync(new URL('../web/assets/app.js', import.meta.url), 'utf8');
  assert.match(app, /headers: apiHeaders\(method, opts\)/);
});

test('normError: a framework refusal reads as a casa bug, not a cryptic code', () => {
  const e = normError(415, { statusCode: 415, code: 'FST_ERR_CTP_INVALID_MEDIA_TYPE', error: 'Unsupported Media Type', message: 'Unsupported Media Type' });
  assert.equal(e.service, 'casa');
  assert.equal(e.status, 415);
  assert.match(e.reason, /^Casa couldn't handle that request \(HTTP 415: Unsupported Media Type\)\. This is a casa bug/);
  assert.equal(normError(409, { error: 'busy', service: 'tv', reason: 'The TV box is busy.' }).reason, 'The TV box is busy.');
});

const ep = { id: 'e'.repeat(32), type: 'Episode', name: 'Pilot', season: 1, episode: 1, images: {}, position_sec: null, played: false };

test('episode rows get a Play on TV button beside (never inside) the row, only when the TV is set up', () => {
  assert.doesNotMatch(episodeRow(ep), /data-tv=/);
  const h = episodeRow(ep, { tv: true });
  assert.match(h, /^<div class="mv-epw"><button type="button" class="mv-ep" data-ep="e{32}">[\s\S]*<\/button><button type="button" class="mv-tvchip" data-tv="e{32}"/);
  assert.match(h, /aria-label="Play S1 · E1 · Pilot on TV"/);
});

test('Up next: resume or play the person\'s episode, on the phone or the TV', () => {
  assert.equal(nextEpisodeHtml(null), '');
  const fresh = nextEpisodeHtml(ep, { tv: true });
  assert.match(fresh, /Up next[\s\S]*S1 · E1 · Pilot[\s\S]*data-ep="e{32}"[^>]*>[\s\S]*Play<\/button>[\s\S]*data-tv="e{32}"/);
  const part = nextEpisodeHtml({ ...ep, position_sec: 754, progress_pct: 30 }, { tv: false });
  assert.match(part, /Continue[\s\S]*Resume 12:34/);
  assert.doesNotMatch(part, /data-tv=/);
});

// ---------------------------------------------- library filter + default sort ---
import { filterByTitle, libraryHeadHtml } from '../web/assets/movies-view.js';
test('library: title filter is case-insensitive substring; head has the box and Recently added selected', () => {
  const items = [{ name: 'The Holiday' }, { name: 'Arrival' }, { name: 'Holiday Inn' }];
  assert.deepEqual(filterByTitle(items, '  HOLI ').map((i) => i.name), ['The Holiday', 'Holiday Inn']);
  assert.equal(filterByTitle(items, '').length, 3);
  assert.equal(filterByTitle(items, 'zzz').length, 0);
  const h = libraryHeadHtml('Movies', 'added', false, 'ho"');
  assert.match(h, /<option value="added" selected>Recently added/);
  assert.match(h, /data-lfilter="1"[^>]*value="ho&quot;"/);
});

test('movies tab: library defaults to Recently added; mini bar only on Media', async () => {
  const { readFileSync } = await import('node:fs');
  const tab = readFileSync(new URL('../web/assets/movies-tab.js', import.meta.url), 'utf8');
  assert.doesNotMatch(tab, /sort: 'name'/);
  assert.match(tab, /shown && tvActive\(\) && !player && !TV\.open/);
  const app = readFileSync(new URL('../web/assets/app.js', import.meta.url), 'utf8');
  assert.match(app, /MOVIES\.setVisible\(Boolean\(sec\)\)/);
});

test('Remove: only on a removable item, one confirm, and a failure keeps its reason', () => {
  const d = { id: 'x', type: 'Video', name: 'A clip', images: {} };
  assert.doesNotMatch(itemHtml(d), /data-remove/);
  assert.match(itemHtml({ ...d, removable: true }), /data-remove="ask"/);
  assert.doesNotMatch(removeHtml(), /data-remove="yes"/);
  const c = removeHtml({ confirm: true });
  assert.match(c, /data-remove="yes"/);
  assert.match(c, /data-remove="no"/);
  assert.match(removeHtml({ confirm: true, busy: true }), /disabled>.*Removing/s);
  const f = removeHtml({ confirm: true, error: { service: 'jellyfin', reason: 'disk is read-only' } });
  assert.match(f, /disk is read-only/);
  assert.match(f, /data-remove="yes"/);
  assert.doesNotMatch(f, /data-retry/);
});
