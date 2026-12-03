/*
 * Movies & TV web UI, the pure half (web/assets/movies-view.js). The promises
 * worth a test: an error is drawn with its reason and never as an empty list;
 * a play body names a track only when the person picked one; a request names
 * its seasons; the status chip and method badge say what the API said.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  METHOD, clock, discoverCard, emptyHtml, errorHtml, img, itemHtml, methodBadges, normError, playBody,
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
  assert.match(app, /UNDER_MEDIA = new Set\(\['media', 'books', 'movies'\]\)/);
  assert.doesNotMatch(app, /UNDER_MORE = new Set\(\[[^\]]*'movies'/, 'Movies & TV moved from More to Media');
  assert.match(app, /MOVIES\.show\(route\)/);
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.match(html, /id="view-movies"/);
  assert.match(html, /movies\.css\?v=/);
  const player = readFileSync(new URL('../web/assets/movies-player.js', import.meta.url), 'utf8');
  assert.match(player, /hls\.min\.js\?v=/);   // inside web/assets/*.js, so the Dockerfile's sed stamps it
});
