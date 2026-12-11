// A fake casa for rendering the Movies & TV tab: serves <webroot> and answers
// docs/movies-tv-api.md with canned data. Posters are generated SVGs. Video is
// whatever files `media` points at (a short WebM and an HLS folder from ffmpeg).
import http from 'node:http';
import http2 from 'node:http2';
import { readFile } from 'node:fs/promises';
import { join, extname } from 'node:path';

const hex = (n) => n.toString(16).padStart(32, '0');
const sig = '?exp=9999999999&sig=x';
const imgs = (id) => ({ poster: `/api/v1/s/movies/img/${id}/Primary/t${sig}`, backdrop: `/api/v1/s/movies/img/${id}/Backdrop/t${sig}`, thumb: `/api/v1/s/movies/img/${id}/Thumb/t${sig}` });
const NAMES = ['Blade Runner 2049', 'Arrival', 'The Matrix', 'Heat', 'Alien', 'Dune: Part Two', 'Sicario', 'Whiplash', 'Parasite', 'Interstellar', 'Ran', 'Paddington 2'];
const movie = (i, extra = {}) => ({ id: hex(i + 1), type: 'Movie', name: NAMES[i], series_id: null, series_name: null, season: null, episode: null, year: 1980 + i * 3,
  runtime_sec: i === 0 ? 40 : 6000 + i * 100, rating: 'R', community_rating: 7.4 + i / 20, overview: 'A long overview of the film, which wraps over several lines so the layout can be judged on a phone.', played: false, progress_pct: null,
  position_sec: null, unplayed_count: null, favorite: false, tmdb_id: String(100 + i), images: imgs(hex(i + 1)), ...extra });
const SERIES = hex(50);
const ep = (s, e, extra = {}) => ({ id: hex(100 + s * 10 + e), type: 'Episode', name: `Episode title ${e}`, series_id: SERIES, series_name: 'Severance', season: s, episode: e, year: 2022,
  runtime_sec: 2900, rating: null, community_rating: 8.1, overview: 'Mark is asked to do something at work that he would rather not, in a way that only this show can manage.', played: false, progress_pct: null, position_sec: null,
  unplayed_count: null, favorite: false, tmdb_id: null, images: imgs(hex(100 + s * 10 + e)), ...extra });
const series = { id: SERIES, type: 'Series', name: 'Severance', series_id: null, series_name: null, season: null, episode: null, year: 2022, runtime_sec: 2900, rating: 'TV-MA',
  community_rating: 8.7, overview: 'Mark leads a team of office workers whose memories have been surgically divided between their work and personal lives.', played: false, progress_pct: null, position_sec: null,
  unplayed_count: 7, favorite: false, tmdb_id: '95396', images: imgs(SERIES) };
const SEASONS = [1, 2].map((n) => ({ id: hex(70 + n), type: 'Season', name: `Season ${n}`, season: n, played: n === 1, images: imgs(hex(70 + n)) }));
const EPS = { [hex(71)]: [ep(1, 1, { played: true }), ep(1, 2, { played: true }), ep(1, 3, { played: true })], [hex(72)]: [ep(2, 1, { position_sec: 900, progress_pct: 31 }), ep(2, 2), ep(2, 3)] };
const track = (index, language, codec, o = {}) => ({ index, title: null, codec, language, default: false, forced: false, ...o });
const detail = (it) => ({ ...it, genres: ['Science Fiction', 'Drama'], tagline: it.type === 'Movie' ? 'A tagline goes here.' : '', status: null,
  people: [{ name: 'Ryan Gosling', role: 'K', kind: 'Actor' }, { name: 'Denis Villeneuve', role: '', kind: 'Director' }],
  media: it.type === 'Series' ? null : { source_id: it.id, container: 'mkv', size_bytes: 14.2e9, bitrate: 30e6, video: { codec: 'hevc', width: 3840, height: 2160, bit_depth: 10, range: 'HDR10' },
    audio: [track(1, 'eng', 'truehd', { default: true, channels: 8 }), track(2, 'eng', 'ac3', { channels: 6 }), track(3, 'fra', 'ac3', { channels: 6 })],
    subtitles: [track(4, 'eng', 'subrip', { default: true }), track(5, 'eng', 'pgs', { image: true }), track(6, 'spa', 'subrip')] } });
const ST = {
  available: (id) => ({ state: 'available', label: 'Available', percent: null, eta: null, request: null, library_item_id: id }),
  downloading: { state: 'downloading', label: 'Downloading 42%', percent: 42, eta: '23 min', request: { id: 1, state: 'approved', by: 'Devon', mine: true }, library_item_id: null },
  requested: { state: 'requested', label: 'Requested', percent: null, eta: null, request: { id: 2, state: 'pending', by: 'Vida', mine: false }, library_item_id: null },
  none: { state: 'not_available', label: 'Not available yet', percent: null, eta: null, request: null, library_item_id: null },
};
const DNAMES = [['movie', 'Project Hail Mary', ST.none], ['movie', 'Dune: Part Two', ST.available(hex(6))], ['tv', 'Andor', ST.downloading], ['movie', 'Anora', ST.requested], ['tv', 'Slow Horses', ST.none],
  ['movie', 'The Brutalist', ST.none], ['tv', 'Shogun', ST.available(hex(50))], ['movie', 'Sinners', ST.none], ['tv', 'The Bear', ST.none]];
const dt = (i) => ({ type: DNAMES[i][0], tmdb_id: String(900 + i), title: DNAMES[i][1], year: 2024, overview: 'A story that this person might want to watch, summarised in two sentences. The second one is here.',
  poster: `/tmdb/${i}.svg`, backdrop: `/tmdb/b${i}.svg`, vote: 7.8, status: DNAMES[i][2] });
const poster = (label, hue) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 300"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${hue} 55% 38%)"/><stop offset="1" stop-color="hsl(${(hue + 50) % 360} 60% 14%)"/></linearGradient></defs><rect width="200" height="300" fill="url(#g)"/><text x="100" y="150" fill="#fff" font-family="sans-serif" font-size="19" font-weight="700" text-anchor="middle">${label.replace(/&/g, '&amp;')}</text></svg>`;
const MIME = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.json': 'application/json', '.webmanifest': 'application/json', '.webm': 'video/webm', '.m3u8': 'application/vnd.apple.mpegurl', '.m4s': 'video/iso.segment', '.mp4': 'video/mp4' };

// `tls: { key, cert }` serves HTTPS with HTTP/2 (HTTP/1.1 still allowed), the
// way Cloudflare serves production; tools/map-engine/perf.mjs --h2 uses it.
export function startMock(webroot, { media = '/tmp/mv-media', surfaces = ['media', 'apps'], extra = null, tls = null } = {}) {
  const T = { reports: [], plays: [], requests: [], fail: {}, resume: { [hex(1)]: 6 }, state: {},
    // Play on TV: tv.enabled, tv.steps (job steps in order, one per poll; last decides), tv.session (GET /tv's session)
    tv: { enabled: true, steps: ['preparing', 'tv_on', 'starting_jellyfin', 'sending', 'playing'], session: null, jobs: {}, posts: [] } };
  const json = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  const err = (res, code, error, service, reason) => json(res, code, { error, service, reason });
  const movies = NAMES.map((_, i) => movie(i));
  const withResume = (it) => (T.resume[it.id] ? { ...it, position_sec: T.resume[it.id], progress_pct: Math.round(T.resume[it.id] / it.runtime_sec * 100) } : it);
  const MSG = { preparing: 'Getting the TV box ready…', tv_on: 'Turning on the TV…', starting_jellyfin: 'Starting Jellyfin…', sending: 'Sending to the Living Room TV…', playing: 'Playing on Living Room TV' };
  const FAIL = {
    busy: 'The TV box is busy (SuperTuxKart is running). Close it on the TV first.',
    endpoint_missing: "The TV box doesn't have the Play on TV endpoint yet (/v1/play/prepare answered 404).",
    no_session: "The TV isn't ready: Jellyfin didn't come up on it within 30 s. Open Jellyfin on the TV and try again.",
    launcher_unreachable: "Couldn't reach the TV box (EHOSTUNREACH). Is it switched on?",
  };
  // The TV's session as GET /tv answers it (src/tv-play.ts TvStatus.session).
  const tvSession = (o = {}) => ({ now_playing: { id: hex(1), name: 'Blade Runner 2049', series_name: null, series_id: null, season: null, episode: null, runtime_sec: 9840 },
    position_sec: 2523.0, paused: false, muted: false, volume: 60, can_seek: true, can_volume: true, can_set_volume: true, can_mute: true, can_audio: true, can_subtitles: true,
    device: 'tvbox', audio: [{ index: 1, label: 'English - TrueHD 7.1' }, { index: 2, label: 'English - AC3 5.1' }, { index: 3, label: 'French - AC3' }],
    subtitles: [{ index: 4, label: 'English - SRT' }, { index: 6, label: 'Spanish - SRT' }], audio_index: 1, subtitle_index: -1, has_queue: false, quiet_sec: 2, unresponsive: false,
    other: false, your_account: true, ...o });
  T.tv.mkSession = tvSession;
  const tvJob = (id) => {
    const j = T.tv.jobs[id]; const step = T.tv.steps[j.n];
    const failed = step in FAIL; const done = step === 'playing';
    if (done && !T.tv.session) T.tv.session = tvSession();
    return { id, user: 'devon', item_id: hex(1), item_name: j.item_name, state: failed ? 'failed' : done ? 'done' : 'running', step: failed ? 'failed' : step,
      message: failed ? FAIL[step] : MSG[step], error: failed ? { code: step, reason: FAIL[step] } : null, warnings: [], queued: 0, start_sec: 6, created: 0, updated: 0 };
  };
  const handler = async (req, res) => {
    const u = new URL(req.url, 'http://x'); const p = u.pathname;
    const chunks = []; for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks); const body = raw.toString('utf8');
    if (p.startsWith('/api/')) T.state.last = p;
    /* A non-JSON body (a photo upload) arrives as `{ bytes, type }`. */
    let B; try { B = body ? JSON.parse(body) : {}; } catch { B = { bytes: raw.length, type: req.headers['content-type'] || '' }; }
    if (p === '/api/v1/me') return json(res, 200, { name: 'Devon', surfaces: surfaces.map((name) => ({ name })) });
    if (p === '/api/v1/rooms') return json(res, 200, { rooms: [] });
    if (p === '/api/v1/apps') return json(res, 200, { apps: [] });
    if (p.startsWith('/tmdb/')) { const n = p.match(/(\d+)/)[1]; res.writeHead(200, { 'content-type': 'image/svg+xml' }); return res.end(poster(DNAMES[n][1], 30 + n * 37)); }
    if (p.startsWith('/api/v1/s/movies/img/')) { const id = p.split('/')[6]; const n = parseInt(id, 16); res.writeHead(200, { 'content-type': 'image/svg+xml' });
      return res.end(poster(n === 50 ? 'Severance' : movies[n - 1]?.name || `Ep ${n}`, (n * 47) % 360)); }
    if (p.startsWith('/media/')) { try { const d = await readFile(join(media, p.slice(7))); const type = MIME[extname(p)] || 'application/octet-stream';
      const rg = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
      if (rg) { const a = rg[1] ? +rg[1] : 0, b = rg[2] ? Math.min(+rg[2], d.length - 1) : d.length - 1; res.writeHead(206, { 'content-type': type, 'accept-ranges': 'bytes', 'content-range': `bytes ${a}-${b}/${d.length}`, 'content-length': b - a + 1 }); return res.end(d.subarray(a, b + 1)); }
      res.writeHead(200, { 'content-type': type, 'accept-ranges': 'bytes', 'content-length': d.length }); return res.end(d); } catch { res.writeHead(404); return res.end(); } }
    if (extra && await extra({ req, res, u, p, B, T, json, err })) return;   // tools/media-render adds Audiobooks here
    const m = p.match(/^\/api\/v1\/movies\/(.*)$/);
    if (m) {
      const r = m[1];
      if (T.fail.all) return err(res, 502, 'upstream_unreachable', 'jellyfin', 'Jellyfin at 192.168.12.150:8096 refused the connection (is the container running?).');
      if (r === 'home') return json(res, 200, { libraries: [{ id: hex(90), name: 'Movies', kind: 'movies' }, { id: hex(91), name: 'TV Shows', kind: 'tvshows' }],
        resume: [withResume(movies[0]), ep(2, 1, { position_sec: 900, progress_pct: 31 })], next_up: [ep(2, 2), ep(1, 1)], latest: movies.slice(3, 9) });
      if (r === 'tv') { const se = T.tv.session, now = Date.now(); if (se && se.now_playing && !se.paused && T.tv.last) se.position_sec += (now - T.tv.last) / 1000; T.tv.last = now; }
      if (r === 'tv') return json(res, 200, { enabled: T.tv.enabled, name: 'Living Room TV', session: T.tv.session, tv_on: T.tv.tvOn ?? null, ...(T.tv.statusError ? { error: T.tv.statusError } : {}),
        note: T.tv.session && !T.tv.session.your_account ? 'The TV is signed in to Jellyfin as devswartz, so what you watch there also shows in that account. casa saves your place in your own account when you stop.' : null });
      if (r === 'tv/play' && req.method === 'POST') {
        T.tv.posts.push(B);
        if (!T.tv.enabled) return err(res, 503, 'not_configured', 'tv', 'Play on TV is not set up on this casa.');
        const id = 'job' + T.tv.posts.length;
        const it = movies.find((x) => x.id === B.item_id) || Object.values(EPS).flat().find((x) => x.id === B.item_id);
        T.tv.jobs[id] = { n: 0, item_name: it ? (it.series_name ? `${it.series_name} · ${it.name}` : it.name) : '' };
        return json(res, 202, tvJob(id));
      }
      const tj = r.match(/^tv\/jobs\/(.+)$/);
      if (tj) { const j = T.tv.jobs[tj[1]]; if (!j) return err(res, 404, 'not_found', 'tv', 'no such Play on TV job'); j.n = Math.min(j.n + 1, T.tv.steps.length - 1); return json(res, 200, tvJob(tj[1])); }
      if (r === 'tv/control' && req.method === 'POST') { T.tv.posts.push(B); if (!T.tv.session) return err(res, 409, 'no_session', 'tv', "Nothing is open on the TV: Jellyfin isn't running there.");
        const se = T.tv.session;
        if (se.other) return err(res, 403, 'not_yours', 'tv', 'Someone else is watching on the TV, so casa will not control it for you.');
        if (T.tv.failControl) return err(res, 502, 'jellyfin_error', 'tv', T.tv.failControl);
        if (B.action === 'playpause') se.paused = !se.paused;
        if (B.action === 'seek') se.position_sec = Math.max(0, se.position_sec + B.seconds);
        if (B.action === 'seek_to') se.position_sec = B.seconds;
        if (B.action === 'mute') se.muted = !se.muted;
        if (B.action === 'set_volume') se.volume = B.value;
        if (B.action === 'set_audio') se.audio_index = B.value;
        if (B.action === 'set_subtitle') se.subtitle_index = B.value;
        if (B.action === 'stop') T.tv.session = { ...se, now_playing: null };
        return json(res, 200, { ok: true, action: B.action }); }
      if (r === 'tv/home' && req.method === 'POST') { T.tv.posts.push({ home: true }); T.tv.session = null; return json(res, 200, { ok: true, stopped: true }); }
      if (r === 'libraries') return json(res, 200, { libraries: [{ id: hex(90), name: 'Movies' }, { id: hex(91), name: 'TV Shows' }] });
      if (/^libraries\/.+\/items$/.test(r)) { const start = +u.searchParams.get('start') || 0; const limit = +u.searchParams.get('limit') || 60;
        const all = [...movies, ...movies.map((x, i) => ({ ...x, id: hex(200 + i), name: x.name + ' (2)', images: imgs(hex(i + 1)) })), series];
        return json(res, 200, { total: all.length, start, items: all.slice(start, start + limit) }); }
      if (r === 'search') { const q = (u.searchParams.get('q') || '').toLowerCase(); return json(res, 200, { items: movies.filter((x) => x.name.toLowerCase().includes(q)) }); }
      if (r === `items/${SERIES}`) return json(res, 200, detail(series));
      if (/^items\/[^/]+$/.test(r)) { const id = r.slice(6); const it = movies.find((x) => x.id === id) || Object.values(EPS).flat().find((x) => x.id === id);
        return it ? json(res, 200, detail(withResume(it))) : err(res, 404, 'not_found', 'jellyfin', 'Jellyfin has no item with that id.'); }
      if (r === `series/${SERIES}/seasons`) return json(res, 200, { items: SEASONS });
      if (r === `series/${SERIES}/episodes`) return json(res, 200, { items: EPS[u.searchParams.get('season_id')] || [] });
      if (r === 'next-up') return json(res, 200, { items: [ep(2, 1)] });
      if (/^items\/[^/]+\/play$/.test(r) && req.method === 'POST') {
        const id = r.split('/')[1]; T.plays.push({ id, body: B });
        if (T.fail.play) return err(res, 502, 'upstream_error', 'jellyfin', 'Jellyfin refused casa’s credential (HTTP 401). Ask Devon to re-issue the key.');
        const hls = id === hex(2) || T.fail.hls;
        const method = id === hex(3) ? 'audio_transcode' : id === hex(1) ? 'remux' : hls ? 'transcode' : 'direct';
        return json(res, 200, { item_id: id, play_session_id: 'ps-' + T.plays.length, media_source_id: id, method, video_transcoded: method === 'transcode', audio_transcoded: method === 'audio_transcode',
          burn_in: B.subtitle_index === 5, reasons: method === 'remux' ? ['Container MKV is not playable on iPhone; video copied into fMP4'] : method === 'audio_transcode' ? ['TrueHD audio is not supported; audio re-encoded to AAC'] : [],
          kind: hls ? 'hls' : 'file', url: hls ? '/media/hls/main.m3u8' : '/media/test.webm', alt_url: null, network: 'lan', max_bitrate: null, start_sec: B.start_sec || 0, runtime_sec: 40,
          audio: detail(movies[0]).media.audio, subtitles: detail(movies[0]).media.subtitles.map((t) => ({ ...t, delivery: 'Hls', url: null })), audio_index: B.audio_index ?? 1, subtitle_index: B.subtitle_index ?? null });
      }
      if (/^playback\/(playing|progress|stopped)$/.test(r)) { T.reports.push({ kind: r.split('/')[1], ...B }); return json(res, 200, { ok: true, session_reported: true, resume_kept_by: 'jellyfin', mode: 'own_token' }); }
      if (r === 'discover' || r === 'discover/search') { const q = (u.searchParams.get('q') || '').toLowerCase(); const page = +u.searchParams.get('page') || 1;
        const list = DNAMES.map((_, i) => dt(i)).filter((t) => !q || t.title.toLowerCase().includes(q));
        if (T.fail.seerr) return err(res, 503, 'not_configured', 'jellyseerr', 'Jellyseerr is not configured on this casa (CASA_SEERR_URL is empty).');
        return json(res, 200, { page, total_pages: 1, results: list }); }
      const t = r.match(/^discover\/(movie|tv)\/(\d+)$/);
      if (t) { const i = +t[2] - 900; const d = dt(i); return json(res, 200, { ...d, runtime_min: 126, genres: ['Drama', 'Thriller'],
        ...(d.type === 'tv' ? { seasons: [1, 2, 3].map((n) => ({ season: n, name: `Season ${n}`, episodes: 10, status: n === 1 && d.status.state === 'available' ? 'available' : 'not_available' })) } : {}), status: T.state['t' + i] || d.status }); }
      if (r === 'requests' && req.method === 'GET') return json(res, 200, { requests: [{ id: 1, type: 'tv', tmdb_id: '902', title: 'Andor', poster: '/tmdb/2.svg', requested_at: '2026-12-01T10:00:00Z', status: ST.downloading },
        { id: 2, type: 'movie', tmdb_id: '903', title: 'Anora', poster: '/tmdb/3.svg', requested_at: '2026-11-28T10:00:00Z', status: ST.requested }, { id: 3, type: 'movie', tmdb_id: '901', title: 'Dune: Part Two', poster: null, requested_at: '2026-11-20T10:00:00Z', status: ST.available(hex(6)) }] });
      if (r === 'requests' && req.method === 'POST') { T.requests.push(B); const i = +B.tmdb_id - 900; T.state['t' + i] = { ...ST.requested, request: { id: 9, state: 'approved', by: 'Devon', mine: true } };
        return json(res, 200, { id: 9, state: 'approved', status: T.state['t' + i] }); }
      return err(res, 404, 'not_found', 'casa', 'no such movies route');
    }
    if (p.startsWith('/api/')) return json(res, 200, {});
    try { const f = p === '/' ? 'index.html' : p.slice(1); const d = await readFile(join(webroot, f)); res.writeHead(200, { 'content-type': MIME[extname(f)] || 'application/octet-stream', 'cache-control': 'no-store' }); res.end(d); }
    catch { res.writeHead(404); res.end(); }
  };
  const srv = tls ? http2.createSecureServer({ ...tls, allowHTTP1: true }, handler) : http.createServer(handler);
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => { T.url = `${tls ? 'https' : 'http'}://127.0.0.1:${srv.address().port}`; T.close = () => srv.close(); resolve(T); }));
}
