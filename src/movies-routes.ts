/**
 * Movies & TV routes. Contract: docs/movies-tv-api.md.
 *
 * Every route is behind the `media` surface (the same gate the old media tab
 * used), and every route acts as the signed-in casa person, never as a
 * shared account — see src/movies.ts.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Principal } from './auth.js';
import type { Audit } from './audit.js';
import { verify } from './sign.js';
import { proxyBytes } from './upstreams.js';
import { onLan } from './net.js';
import { IMAGE_TYPES, IMAGE_WIDTHS, Media, MediaError, type PlayRequest, type ProgressReport } from './movies.js';
import { DOWNLOAD_QUALITIES, readTicket, type DownloadQuality, type OfflineEvent, type Ticket } from './movies-offline.js';
import { TV_ACTIONS, TvError, toTvError, type TvAction, type TvPlay } from './tv-play.js';

export interface MoviesDeps {
  media: Media;
  audit: Audit;
  /** routes.ts's surface gate: replies 404/403 itself and returns null. */
  gate: (req: any, reply: any, surface: string) => Principal | null;
  signingSecret: string;
  /** Play on TV (src/tv-play.ts). Absent = the routes answer not_configured. */
  tv?: TvPlay;
}

const P = '/api/v1/movies';

/** Upstream failures become `{ error, service, reason }`, never an empty list. */
async function answer(reply: FastifyReply, fn: () => Promise<unknown>): Promise<unknown> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof MediaError) return reply.code(e.status).send(e.toJSON());
    throw e;
  }
}

const int = (v: unknown, d: number, min = 0, max = Number.MAX_SAFE_INTEGER) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(Math.max(Math.trunc(n), min), max) : d;
};
const optInt = (v: unknown): number | undefined =>
  v === undefined || v === null || v === '' || !Number.isInteger(Number(v)) ? undefined : Number(v);

/** Jellyfin ids are 32 hex characters (dashes optional). Refused early so
 *  nothing else is ever spliced into an upstream path. */
const ID = /^[0-9a-f]{32}$|^[0-9a-f-]{36}$/i;
const badId = (reply: FastifyReply) => reply.code(400).send({ error: 'bad_request', service: 'casa', reason: 'not a Jellyfin item id' });

/** At home or away: the request's address, unless the client says otherwise
 *  (`network=lan|away`, for the app that knows its Wi-Fi better than we do). */
function lanFor(req: any, hint: unknown): boolean {
  if (hint === 'lan') return true;
  if (hint === 'away') return false;
  return onLan(req.ip);
}

export function registerMoviesRoutes(app: FastifyInstance, deps: MoviesDeps): void {
  const { media, audit, gate } = deps;

  // ---------------------------------------------------- offline downloads ---
  // The page (signed in) agrees on a download and gets a ticket; the app then
  // works from the ticket alone, because its queue runs with no page alive.

  app.get<{ Params: { id: string }; Querystring: { audio_index?: string } }>(`${P}/items/:id/download`, async (req, reply) => {
    const p = gate(req, reply, 'media');
    if (!p) return;
    if (!ID.test(req.params.id)) return badId(reply);
    return answer(reply, () => media.downloadChoices(p.user, req.params.id, optInt(req.query.audio_index)));
  });

  app.post<{ Params: { id: string }; Body: { quality?: string; audio_index?: number; subtitle_index?: number } }>(`${P}/items/:id/download`, async (req, reply) => {
    const p = gate(req, reply, 'media');
    if (!p) return;
    if (!ID.test(req.params.id)) return badId(reply);
    const b = req.body ?? {};
    const quality = (b.quality ?? 'standard') as DownloadQuality;
    if (!DOWNLOAD_QUALITIES.includes(quality)) {
      return reply.code(400).send({ error: 'bad_request', service: 'casa', reason: `quality is one of ${DOWNLOAD_QUALITIES.join(', ')}` });
    }
    const r = { quality, audio_index: optInt(b.audio_index), subtitle_index: optInt(b.subtitle_index) };
    return answer(reply, async () => {
      const out = await media.downloadTicket(p.user, req.params.id, r);
      audit.log({
        user: p.user, role: p.role, device: p.device, source: 'ui',
        method: `POST ${P}/items/:id/download`, target: req.params.id,
        params: { ...r, title: out.item.name, estimated_bytes: out.estimated_bytes }, decision: 'allow',
      });
      return out;
    });
  });

  const S = '/api/v1/s/movies/download';
  const badTicket = (reply: FastifyReply) => reply.code(403).send({ error: 'bad_ticket', service: 'casa', reason: 'this download permission is not valid any more; delete it and download the title again' });
  const ticketAudit = (t: Ticket, route: string, params: Record<string, unknown>) => audit.log({
    user: t.user, role: 'ticket', device: null, source: 'ui', method: `POST ${route}`, target: t.item, params, decision: 'allow',
  });

  app.post<{ Body: { ticket?: string; phone?: string } }>(`${S}/start`, async (req, reply) => {
    const t = readTicket(deps.signingSecret, req.body?.ticket);
    if (!t) return badTicket(reply);
    const phone = String(req.body?.phone ?? '');
    if (!/^[\w-]{8,64}$/.test(phone)) return reply.code(400).send({ error: 'bad_request', service: 'casa', reason: 'phone is this app install\'s id' });
    return answer(reply, async () => {
      const out = await media.downloadStart(t, phone);
      ticketAudit(t, `${S}/start`, { title: out.item.name, quality: t.quality, method: out.method, estimated_bytes: out.estimated_bytes });
      return out;
    });
  });

  app.post<{ Body: { ticket?: string; download_id?: string } }>(`${S}/end`, async (req, reply) => {
    const t = readTicket(deps.signingSecret, req.body?.ticket);
    if (!t) return badTicket(reply);
    return answer(reply, async () => { await media.downloadEnd(String(req.body?.download_id ?? '')); return { ok: true }; });
  });

  app.post<{ Body: { events?: Array<Partial<OfflineEvent>> } }>(`${S}/progress`, async (req, reply) => {
    const raw = req.body?.events;
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > 100) {
      return reply.code(400).send({ error: 'bad_request', service: 'casa', reason: 'events is a list of 1 to 100' });
    }
    const good: Array<OfflineEvent & { to: Ticket }> = [];
    const refused: Array<{ event_id: string; result: 'rejected'; reason: string }> = [];
    for (const e of raw) {
      const event_id = String(e?.event_id ?? '');
      const to = readTicket(deps.signingSecret, e?.ticket);
      const sound = event_id !== '' && Number.isFinite(e?.position_sec) && e!.position_sec! >= 0 && Number.isFinite(Date.parse(String(e?.occurred_at)));
      if (!to || !sound) refused.push({ event_id, result: 'rejected', reason: to ? 'the event is incomplete' : 'its download permission is not valid any more' });
      else good.push({ event_id, ticket: '', position_sec: e.position_sec!, played: e.played === true, occurred_at: String(e.occurred_at), to });
    }
    return answer(reply, async () => {
      const results = await media.offlineProgress(good);
      for (const r of results) {
        const e = good.find((x) => x.event_id === r.event_id)!;
        if (r.result === 'applied') ticketAudit(e.to, `${S}/progress`, { position_sec: Math.round(e.position_sec), played: e.played, occurred_at: e.occurred_at });
      }
      return { results: [...results, ...refused] };
    });
  });

  // -------------------------------------------------------------- status ---
  app.get(`${P}/status`, async (req, reply) => {
    const p = gate(req, reply, 'media');
    if (!p) return;
    return { ...(await media.statusFor(p.user)), network: onLan(req.ip) ? 'lan' : 'away' };
  });

  // ------------------------------------------------------------- library ---
  app.get(`${P}/home`, async (req, reply) => {
    const p = gate(req, reply, 'media');
    if (!p) return;
    return answer(reply, async () => {
      const [libraries, resume, next_up, latest] = await Promise.all([
        media.libraries(p.user), media.resume(p.user, 20), media.nextUp(p.user, 20), media.latest(p.user, undefined, 20),
      ]);
      return { libraries, resume, next_up, latest, ...(media.sample ? { sample: true } : {}) };
    });
  });

  app.get(`${P}/libraries`, async (req, reply) => {
    const p = gate(req, reply, 'media');
    if (!p) return;
    return answer(reply, async () => ({ libraries: await media.libraries(p.user) }));
  });

  app.get<{ Querystring: { limit?: string } }>(`${P}/resume`, async (req, reply) => {
    const p = gate(req, reply, 'media');
    if (!p) return;
    return answer(reply, async () => ({ items: await media.resume(p.user, int(req.query.limit, 20, 1, 100)) }));
  });

  app.get<{ Querystring: { limit?: string; series_id?: string } }>(`${P}/next-up`, async (req, reply) => {
    const p = gate(req, reply, 'media');
    if (!p) return;
    const sid = req.query.series_id;
    if (sid && !ID.test(sid)) return badId(reply);
    return answer(reply, async () => ({ items: await media.nextUp(p.user, int(req.query.limit, 20, 1, 100), sid) }));
  });

  app.get<{ Querystring: { limit?: string; library_id?: string } }>(`${P}/latest`, async (req, reply) => {
    const p = gate(req, reply, 'media');
    if (!p) return;
    const lib = req.query.library_id;
    if (lib && !ID.test(lib)) return badId(reply);
    return answer(reply, async () => ({ items: await media.latest(p.user, lib, int(req.query.limit, 20, 1, 100)) }));
  });

  app.get<{ Params: { id: string }; Querystring: { start?: string; limit?: string; sort?: string; played?: string } }>(
    `${P}/libraries/:id/items`, async (req, reply) => {
      const p = gate(req, reply, 'media');
      if (!p) return;
      if (!ID.test(req.params.id)) return badId(reply);
      const played = req.query.played === 'true' ? true : req.query.played === 'false' ? false : undefined;
      return answer(reply, () => media.libraryItems(p.user, req.params.id, {
        start: int(req.query.start, 0), limit: int(req.query.limit, 60, 1, 200), sort: req.query.sort, played,
      }));
    });

  app.get<{ Querystring: { q?: string; limit?: string } }>(`${P}/search`, async (req, reply) => {
    const p = gate(req, reply, 'media');
    if (!p) return;
    const q = String(req.query.q ?? '').trim().slice(0, 100);
    if (!q) return reply.code(400).send({ error: 'bad_request', service: 'casa', reason: 'q is required' });
    return answer(reply, async () => ({ items: await media.search(p.user, q, int(req.query.limit, 30, 1, 100)) }));
  });

  app.get<{ Params: { id: string } }>(`${P}/items/:id`, async (req, reply) => {
    const p = gate(req, reply, 'media');
    if (!p) return;
    if (!ID.test(req.params.id)) return badId(reply);
    return answer(reply, async () => {
      const d = await media.itemDetail(p.user, req.params.id);
      return p.role === 'guest' ? { ...d, removable: false } : d;
    });
  });

  // Remove a downloaded YouTube video (the file itself). Never for guests.
  app.delete<{ Params: { id: string } }>(`${P}/items/:id`, async (req, reply) => {
    const p = gate(req, reply, 'media');
    if (!p) return;
    if (p.role === 'guest') return reply.code(403).send({ error: 'forbidden', service: 'casa', reason: 'guests cannot remove videos' });
    if (!ID.test(req.params.id)) return badId(reply);
    const log = (decision: 'allow' | 'deny', extra: Record<string, unknown>) => audit.log({
      user: p.user, role: p.role, device: p.device, source: 'ui',
      method: `DELETE ${P}/items/:id`, target: req.params.id, decision, ...extra,
    });
    return answer(reply, async () => {
      try {
        const r = await media.removeVideo(p.user, req.params.id);
        log('allow', { params: { name: r.name } });
        return { ok: true, ...r };
      } catch (e) {
        if (e instanceof MediaError) log('deny', { reason: e.reason });
        throw e;
      }
    });
  });

  app.get<{ Params: { id: string } }>(`${P}/series/:id/seasons`, async (req, reply) => {
    const p = gate(req, reply, 'media');
    if (!p) return;
    if (!ID.test(req.params.id)) return badId(reply);
    return answer(reply, async () => ({ items: await media.seasons(p.user, req.params.id) }));
  });

  // The episode "play" means for this person: partway through, else next up. item null = all watched.
  app.get<{ Params: { id: string } }>(`${P}/series/:id/next`, async (req, reply) => {
    const p = gate(req, reply, 'media');
    if (!p) return;
    if (!ID.test(req.params.id)) return badId(reply);
    return answer(reply, async () => ({ item: await media.seriesNext(p.user, req.params.id) }));
  });

  app.get<{ Params: { id: string }; Querystring: { season_id?: string } }>(`${P}/series/:id/episodes`, async (req, reply) => {
    const p = gate(req, reply, 'media');
    if (!p) return;
    const season = req.query.season_id;
    if (!ID.test(req.params.id) || (season && !ID.test(season))) return badId(reply);
    return answer(reply, async () => ({ items: await media.episodes(p.user, req.params.id, season) }));
  });

  /**
   * Posters and backdrops. Signed (an <img> cannot send a bearer), with the
   * expiry bucketed to the day and Jellyfin's image tag in the path, so the
   * URL is stable and the bytes behind it never change: cache forever.
   */
  app.get<{ Params: { id: string; type: string; tag: string }; Querystring: { exp?: string; sig?: string; w?: string } }>(
    '/api/v1/s/movies/img/:id/:type/:tag', async (req, reply) => {
      const { id, type, tag } = req.params;
      const path = `/api/v1/s/movies/img/${encodeURIComponent(id)}/${type}/${encodeURIComponent(tag)}`;
      if (!verify(deps.signingSecret, path, Number(req.query.exp ?? 0), String(req.query.sig ?? ''))) {
        return reply.code(403).send({ error: 'bad_or_expired_signature' });
      }
      if (!ID.test(id) || !IMAGE_TYPES.includes(type) || !/^[0-9a-f]{1,64}$/i.test(tag)) return reply.code(404).send({ error: 'not_found' });
      const want = int(req.query.w, 480);
      const w = IMAGE_WIDTHS.find((x) => x >= want) ?? IMAGE_WIDTHS[IMAGE_WIDTHS.length - 1]!;
      return answer(reply, async () => {
        let r;
        try {
          r = (await media.localImage(id, type, tag, w)) ?? await proxyBytes(media.imageUpstream(id, type, tag, w));
        } catch (e) {
          throw new MediaError(502, 'upstream_unreachable', 'jellyfin', `Jellyfin is unreachable (${(e as Error).message})`);
        }
        if (r.status >= 400) return reply.code(r.status === 404 ? 404 : 502).header('cache-control', 'no-store').send({ error: 'image_unavailable', service: 'jellyfin', reason: `Jellyfin answered HTTP ${r.status}` });
        return reply.code(200)
          .header('content-type', r.contentType)
          .header('cache-control', 'private, max-age=86400, immutable')
          .send(r.body);
      });
    });

  // ------------------------------------------------------------ playback ---
  app.post<{ Params: { id: string }; Body: PlayRequest & { network?: string } }>(`${P}/items/:id/play`, async (req, reply) => {
    const p = gate(req, reply, 'media');
    if (!p) return;
    if (!ID.test(req.params.id)) return badId(reply);
    const b = req.body ?? {};
    const pr: PlayRequest = {
      audio_index: optInt(b.audio_index),
      subtitle_index: optInt(b.subtitle_index),
      start_sec: b.start_sec !== undefined ? Math.max(0, Number(b.start_sec) || 0) : undefined,
      media_source_id: typeof b.media_source_id === 'string' && ID.test(b.media_source_id) ? b.media_source_id : undefined,
      quality: b.quality === 'original' ? 'original' : 'auto',
    };
    return answer(reply, async () => {
      const s = await media.play(p.user, req.params.id, pr, lanFor(req, b.network));
      audit.log({
        user: p.user, role: p.role, device: p.device, source: 'ui',
        method: `POST ${P}/items/:id/play`, target: req.params.id,
        params: { method: s.method, network: s.network }, decision: 'allow',
      });
      return s;
    });
  });

  const report = (kind: 'playing' | 'progress' | 'stopped') =>
    app.post<{ Body: Partial<ProgressReport> }>(`${P}/playback/${kind}`, async (req, reply) => {
      const p = gate(req, reply, 'media');
      if (!p) return;
      const b = req.body ?? {};
      const item = String(b.item_id ?? '');
      const session = String(b.play_session_id ?? '');
      if (!ID.test(item) || !/^[0-9a-zA-Z-]{1,64}$/.test(session) || !Number.isFinite(Number(b.position_sec))) {
        return reply.code(400).send({ error: 'bad_request', service: 'casa', reason: 'item_id, play_session_id and position_sec are required' });
      }
      const r: ProgressReport = {
        item_id: item,
        play_session_id: session,
        media_source_id: typeof b.media_source_id === 'string' && ID.test(b.media_source_id) ? b.media_source_id : undefined,
        position_sec: Math.max(0, Number(b.position_sec)),
        paused: Boolean(b.paused),
        audio_index: optInt(b.audio_index) ?? null,
        subtitle_index: optInt(b.subtitle_index) ?? null,
        method: b.method,
      };
      return answer(reply, async () => {
        if (kind === 'playing') return media.reportStart(p.user, r);
        if (kind === 'progress') return media.reportProgress(p.user, r);
        return media.reportStopped(p.user, r);
      });
    });
  report('playing');
  report('progress');
  report('stopped');

  // ---------------------------------------------------------- play on TV ---
  // src/tv-play.ts. Same `media` gate as everything else here (Vida's role has
  // it; guests do not), plus a mapped Jellyfin person: a guest is never mapped.
  const tvErr = (reply: FastifyReply, e: unknown) => {
    const t = toTvError(e);
    const status = t.code === 'not_configured' ? 503 : t.code === 'no_media_user' ? 403 : t.code === 'busy' ? 409
      : t.code === 'not_yours' ? 403 : t.code === 'unsupported' ? 409 : t.code === 'no_session' ? 409 : t.code === 'not_found' ? 404 : 502;
    return reply.code(status).send({ error: t.code, service: 'tv', reason: t.reason });
  };
  const tvGate = (req: any, reply: any): Principal | null => {
    const p = gate(req, reply, 'media');
    if (!p) return null;
    if (p.role === 'guest') { reply.code(403).send({ error: 'forbidden', service: 'tv', reason: 'guests cannot use the TV' }); return null; }
    return p;
  };
  const tvAudit = (p: Principal, method: string, target: string, params: Record<string, unknown>, ok: boolean, reason?: string) =>
    audit.log({ user: p.user, role: p.role, device: p.device, source: 'ui', method, target, params, decision: ok ? 'allow' : 'deny', ...(reason ? { reason } : {}) });

  app.get(`${P}/tv`, async (req, reply) => {
    const p = tvGate(req, reply);
    if (!p) return;
    if (!deps.tv) return { enabled: false, name: 'TV', session: null, note: null };
    try { return await deps.tv.status(p.user); } catch (e) { return tvErr(reply, e); }
  });

  app.post<{ Body: { item_id?: string; from_start?: boolean } }>(`${P}/tv/play`, async (req, reply) => {
    const p = tvGate(req, reply);
    if (!p) return;
    const item = String(req.body?.item_id ?? '');
    if (!ID.test(item)) return badId(reply);
    if (!deps.tv) return tvErr(reply, new TvError('not_configured', 'Play on TV is not set up on this casa.'));
    try {
      const { job, reused } = deps.tv.start(p.user, item, { fromStart: req.body?.from_start === true });
      if (!reused) tvAudit(p, `POST ${P}/tv/play`, item, { from_start: req.body?.from_start === true, job: job.id }, true);
      return reply.code(202).send(job);
    } catch (e) {
      tvAudit(p, `POST ${P}/tv/play`, item, { refused: toTvError(e).code }, false, toTvError(e).reason);
      return tvErr(reply, e);
    }
  });

  app.get<{ Params: { id: string } }>(`${P}/tv/jobs/:id`, async (req, reply) => {
    const p = tvGate(req, reply);
    if (!p) return;
    const j = deps.tv?.job(p.user, String(req.params.id));
    if (!j) return reply.code(404).send({ error: 'not_found', service: 'tv', reason: 'no such Play on TV job' });
    return j;
  });

  app.post<{ Body: { action?: string; seconds?: number; value?: number } }>(`${P}/tv/control`, async (req, reply) => {
    const p = tvGate(req, reply);
    if (!p) return;
    const action = String(req.body?.action ?? '') as TvAction;
    const seconds = Number(req.body?.seconds ?? 0);
    const value = Number(req.body?.value);
    const bad = (why: string) => reply.code(400).send({ error: 'bad_request', service: 'casa', reason: why });
    if (!TV_ACTIONS.includes(action)) return bad(`action is one of ${TV_ACTIONS.join(', ')}`);
    if (action === 'seek' && (!Number.isFinite(seconds) || seconds === 0 || Math.abs(seconds) > 3600)) return bad('seek needs seconds (±3600)');
    if (action === 'seek_to' && (!Number.isFinite(seconds) || seconds < 0 || seconds > 86_400)) return bad('seek_to needs seconds (0 to 86400)');
    if (action === 'set_volume' && !(Number.isFinite(value) && value >= 0 && value <= 100)) return bad('set_volume needs value 0 to 100');
    if ((action === 'set_audio' || action === 'set_subtitle') && !(Number.isInteger(value) && value >= (action === 'set_subtitle' ? -1 : 0) && value < 1000)) {
      return bad(`${action} needs value: a stream index${action === 'set_subtitle' ? ' (-1 = off)' : ''}`);
    }
    if (!deps.tv?.enabled()) return tvErr(reply, new TvError('not_configured', 'Play on TV is not set up on this casa.'));
    if (!deps.tv.allowControl(p.user)) return reply.code(429).send({ error: 'rate_limited', service: 'tv', reason: 'too many remote presses; slow down' });
    try {
      await deps.tv.control(p.user, action, { seconds, value });
      if (action === 'stop') tvAudit(p, `POST ${P}/tv/control`, 'stop', {}, true);
      return { ok: true, action };
    } catch (e) { return tvErr(reply, e); }
  });

  app.post(`${P}/tv/home`, async (req, reply) => {
    const p = tvGate(req, reply);
    if (!p) return;
    if (!deps.tv) return tvErr(reply, new TvError('not_configured', 'Play on TV is not set up on this casa.'));
    try {
      const r = await deps.tv.home(p.user);
      tvAudit(p, `POST ${P}/tv/home`, 'tv', r, true);
      return { ok: true, ...r };
    } catch (e) {
      tvAudit(p, `POST ${P}/tv/home`, 'tv', { error: toTvError(e).code }, false, toTvError(e).reason);
      return tvErr(reply, e);
    }
  });

  // ------------------------------------------------------------ discover ---
  app.get<{ Querystring: { kind?: string; page?: string } }>(`${P}/discover`, async (req, reply) => {
    const p = gate(req, reply, 'media');
    if (!p) return;
    return answer(reply, () => media.discover(p.user, req.query.kind ?? 'trending', int(req.query.page, 1, 1, 500)));
  });

  app.get<{ Querystring: { q?: string; page?: string } }>(`${P}/discover/search`, async (req, reply) => {
    const p = gate(req, reply, 'media');
    if (!p) return;
    const q = String(req.query.q ?? '').trim().slice(0, 100);
    if (!q) return reply.code(400).send({ error: 'bad_request', service: 'casa', reason: 'q is required' });
    return answer(reply, () => media.discoverSearch(p.user, q, int(req.query.page, 1, 1, 500)));
  });

  app.get<{ Params: { type: string; tmdb: string } }>(`${P}/discover/:type/:tmdb`, async (req, reply) => {
    const p = gate(req, reply, 'media');
    if (!p) return;
    const { type } = req.params;
    const tmdb = Number(req.params.tmdb);
    if ((type !== 'movie' && type !== 'tv') || !Number.isInteger(tmdb) || tmdb <= 0) {
      return reply.code(400).send({ error: 'bad_request', service: 'casa', reason: 'type must be movie or tv, and tmdb a TMDB id' });
    }
    return answer(reply, () => media.title(p.user, type, tmdb));
  });

  app.get<{ Querystring: { take?: string } }>(`${P}/requests`, async (req, reply) => {
    const p = gate(req, reply, 'media');
    if (!p) return;
    return answer(reply, async () => ({ requests: await media.myRequests(p.user, int(req.query.take, 30, 1, 100)) }));
  });

  app.post<{ Body: { type?: string; tmdb_id?: number; seasons?: number[] | 'all' } }>(`${P}/requests`, async (req, reply) => {
    const p = gate(req, reply, 'media');
    if (!p) return;
    const b = req.body ?? {};
    const tmdb = Number(b.tmdb_id);
    const type = b.type;
    const seasons = Array.isArray(b.seasons) ? b.seasons.map(Number).filter((n) => Number.isInteger(n) && n > 0) : 'all';
    if ((type !== 'movie' && type !== 'tv') || !Number.isInteger(tmdb) || tmdb <= 0) {
      return reply.code(400).send({ error: 'bad_request', service: 'casa', reason: 'type (movie|tv) and tmdb_id are required' });
    }
    return answer(reply, async () => {
      const r = await media.request(p.user, type, tmdb, seasons);
      audit.log({
        user: p.user, role: p.role, device: p.device, source: 'ui',
        method: `POST ${P}/requests`, target: `${type}:${tmdb}`,
        params: { seasons }, decision: 'allow',
      });
      return r;
    });
  });
}
