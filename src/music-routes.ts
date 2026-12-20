/**
 * Music by room, floor and group: `/api/v1/music` (src/music-zones.ts,
 * docs/music-rooms.md). Behind the `media` surface. Everything that plays on
 * the speakers goes through the ONE speaker pipe account (the Spotify the Echos
 * answer to), whoever is signed in; browsing stays per person (music-browse.ts).
 *
 *   GET  /zones[?fresh=1]          rooms, groups, floors; state, volume, Spotify id or the reason
 *   PUT  /zones/:id/play           {context_uri | uris[, offset_uri]} via Spotify Connect (409 + reason if none)
 *                                  {search} → HA search-phrase play ("play by search", not exact)
 *   PUT  /zones/:id/{pause|resume|next|previous|stop}   via HA
 *   PUT  /zones/:id/volume         {percent, mode?: "balance"|"same"} via HA
 *   PUT  /zones/:id/prefs          {hidden?, order?, default_volume?}
 *
 * The page uses the ROOM model (src/music-rooms.ts): rooms and floors only, never
 * a speaker, group or Spotify device name.
 *
 *   GET  /state[?fresh=1]          now playing on the speakers (shared, started_by), rooms by floor, chips
 *   PUT  /rooms                    {rooms: [id…]} play in exactly these rooms ([] = off)
 *   PUT  /rooms/:id/{on|off|only}  add a room, take it out, move the music to just it
 *   PUT  /rooms/:id/volume         {percent} that room's own volume
 *   PUT  /rooms/:id/prefs          {hidden}
 *   PUT  /volume                   {percent} every room the music is in, keeping the mix
 *   PUT  /play                     {context_uri | uris[, offset_uri], rooms?} new music (default: current rooms)
 *   PUT  /player/{pause|resume|next|previous}
 *   PUT  /player/seek {position_ms} · /player/shuffle {on} · /player/repeat {mode}
 *
 * Errors are `{ error, service, reason }` with a plain reason, never an empty list.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Principal } from './auth.js';
import type { Audit } from './audit.js';
import { SpotifyError } from './spotify.js';
import { URI } from './spotify-routes.js';
import { MusicError, type MusicZones, type Prefs, type Transport } from './music-zones.js';
import type { MusicRooms } from './music-rooms.js';

export interface MusicRouteDeps {
  zones: MusicZones;
  rooms?: MusicRooms;
  audit: Audit;
  gate: (req: any, reply: any) => Principal | null;
}

const P = '/api/v1/music';
const ZONE = /^[a-z0-9_]{1,64}$/;
const TRACK = /^spotify:(track|episode):[A-Za-z0-9]{1,64}$/;

export function registerMusicRoutes(app: FastifyInstance, deps: MusicRouteDeps): void {
  const { zones, audit, gate } = deps;
  const log = (p: Principal, method: string, target?: string, params?: Record<string, unknown>) => audit.log({
    user: p.user, role: p.role, device: p.device, source: 'ui', method, target, params, decision: 'allow', reason: 'music',
  });
  const bad = (reply: FastifyReply, reason: string) => reply.code(400).send({ error: 'bad_request', service: 'casa', reason });
  const route = (fn: (req: any, reply: FastifyReply, p: Principal) => Promise<unknown>) => async (req: any, reply: FastifyReply) => {
    const p = gate(req, reply);
    if (!p) return;
    if (req.params?.id !== undefined && !ZONE.test(String(req.params.id))) return bad(reply, 'Not a room id.');
    try { return await fn(req, reply, p); }
    catch (e) {
      if (e instanceof MusicError || e instanceof SpotifyError) return reply.code(e.status).send(e.toJSON());
      if (typeof (e as any)?.status === 'number' && typeof (e as any)?.toJSON === 'function') return reply.code((e as any).status).send((e as any).toJSON()); // BrowseError from resolving a pick
      throw e;
    }
  };

  /** Spotify on the speakers goes through the one speaker pipe account (docs/music-rooms.md), whoever asks. */
  const pipe = (p: Principal) => deps.rooms ? deps.rooms.pipeFor(p.user) : Promise.resolve(p.user);
  const podcast = (reply: FastifyReply) => bad(reply, 'Podcasts can\'t be played on the rooms from casa. Pick songs, an album, an artist or a playlist.');

  app.get(`${P}/zones`, route(async (req, _reply, p) => zones.zones(p.user, { fresh: req.query?.fresh === '1' })));

  app.put(`${P}/zones/:id/play`, route(async (req, reply, p) => {
    const b = req.body ?? {};
    const id = String(req.params.id);
    if (b.search !== undefined) {
      const s = typeof b.search === 'string' ? b.search.trim() : '';
      if (!s || s.length > 200) return bad(reply, 'Say what to search for (at most 200 characters).');
      const r = await zones.play(await pipe(p), id, { search: s });
      log(p, `PUT ${P}/zones/:id/play`, id, { search: s });
      return r;
    }
    const ctx = b.context_uri;
    if (typeof ctx === 'string' && /^spotify:(show|episode):/.test(ctx)) return podcast(reply);
    if (ctx !== undefined && (typeof ctx !== 'string' || !URI.test(ctx) || /^spotify:(track|episode):/.test(ctx))) return bad(reply, 'Not a Spotify album, artist or playlist.');
    const uris = b.uris;
    if (uris !== undefined && (!Array.isArray(uris) || !uris.length || uris.length > 50 || !uris.every((u: unknown) => typeof u === 'string' && TRACK.test(u)))) return bad(reply, 'Not a list of Spotify tracks.');
    const off = b.offset_uri;
    if (off !== undefined && (typeof off !== 'string' || !TRACK.test(off))) return bad(reply, 'Not a Spotify track.');
    if (!ctx && !uris) return bad(reply, 'Pick a playlist, album or song to play.');
    const r = await zones.play(await pipe(p), id, { context_uri: ctx, uris, offset_uri: off });
    log(p, `PUT ${P}/zones/:id/play`, id, { uri: ctx ?? uris[0] });
    return r;
  }));

  for (const what of ['pause', 'resume', 'next', 'previous', 'stop'] as Transport[]) {
    app.put(`${P}/zones/:id/${what}`, route(async (req, _reply, p) => {
      await zones.transport(p.user, String(req.params.id), what);
      return { ok: true };
    }));
  }

  app.put(`${P}/zones/:id/volume`, route(async (req, reply, p) => {
    const n = Number(req.body?.percent);
    if (req.body?.percent === undefined || req.body?.percent === null || !Number.isFinite(n) || n < 0 || n > 100) return bad(reply, 'Volume is 0 to 100.');
    const mode = req.body?.mode ?? 'balance';
    if (mode !== 'balance' && mode !== 'same') return bad(reply, 'Volume mode is "balance" or "same".');
    return zones.volume(p.user, String(req.params.id), n, mode);
  }));

  app.put(`${P}/zones/:id/prefs`, route(async (req, reply, p) => {
    const b = req.body ?? {};
    const out: Partial<Prefs> = {};
    if (b.hidden !== undefined) { if (typeof b.hidden !== 'boolean') return bad(reply, 'hidden is true or false.'); out.hidden = b.hidden; }
    if (b.order !== undefined) { if (b.order !== null && !(Number.isInteger(b.order) && b.order >= 0 && b.order <= 1000)) return bad(reply, 'order is a whole number 0 to 1000, or null.'); out.order = b.order; }
    if (b.default_volume !== undefined) { if (b.default_volume !== null && !(Number.isInteger(b.default_volume) && b.default_volume >= 0 && b.default_volume <= 100)) return bad(reply, 'Default volume is 0 to 100, or null for none.'); out.default_volume = b.default_volume; }
    if (!Object.keys(out).length) return bad(reply, 'Nothing to change.');
    const r = await zones.setPrefs(p.user, String(req.params.id), out);
    log(p, `PUT ${P}/zones/:id/prefs`, String(req.params.id), out as Record<string, unknown>);
    return { ok: true, prefs: r };
  }));

  const rooms = deps.rooms;
  if (!rooms) return;
  const music = (b: any, reply: FastifyReply): { context_uri?: string; uris?: string[]; offset_uri?: string } | null => {
    const ctx = b.context_uri;
    if (typeof ctx === 'string' && /^spotify:(show|episode):/.test(ctx)) { podcast(reply); return null; }
    if (ctx !== undefined && (typeof ctx !== 'string' || !URI.test(ctx) || /^spotify:(track|episode):/.test(ctx))) { bad(reply, 'Not a Spotify album, artist or playlist.'); return null; }
    const uris = b.uris;
    if (uris !== undefined && (!Array.isArray(uris) || !uris.length || uris.length > 50 || !uris.every((u: unknown) => typeof u === 'string' && TRACK.test(u)))) { bad(reply, 'Not a list of Spotify tracks.'); return null; }
    const off = b.offset_uri;
    if (off !== undefined && (typeof off !== 'string' || !TRACK.test(off))) { bad(reply, 'Not a Spotify track.'); return null; }
    if (!ctx && !uris) { bad(reply, 'Pick a playlist, album or song to play.'); return null; }
    return { context_uri: ctx, uris, offset_uri: off };
  };
  const roomList = (v: unknown): string[] | null => Array.isArray(v) && v.length <= 50 && v.every((x) => typeof x === 'string' && ZONE.test(x)) ? v as string[] : null;
  const pct = (v: unknown): number | null => { const n = Number(v); return v === undefined || v === null || v === '' || !Number.isFinite(n) || n < 0 || n > 100 ? null : n; };

  app.get(`${P}/state`, route(async (req, _reply, p) => rooms.state(p.user, { fresh: req.query?.fresh === '1', topo: req.query?.fresh === '1' })));

  app.put(`${P}/rooms`, route(async (req, reply, p) => {
    const ids = roomList(req.body?.rooms);
    if (!ids) return bad(reply, 'rooms is a list of room ids.');
    const r = await rooms.setRooms(p.user, ids);
    log(p, `PUT ${P}/rooms`, ids.join(',') || 'off');
    return r;
  }));
  app.put(`${P}/rooms/:id/on`, route(async (req, _reply, p) => { const r = await rooms.roomOn(p.user, String(req.params.id)); log(p, `PUT ${P}/rooms/:id/on`, String(req.params.id)); return r; }));
  app.put(`${P}/rooms/:id/off`, route(async (req, _reply, p) => { const r = await rooms.roomOff(p.user, String(req.params.id)); log(p, `PUT ${P}/rooms/:id/off`, String(req.params.id)); return r; }));
  app.put(`${P}/rooms/:id/only`, route(async (req, _reply, p) => { const r = await rooms.setRooms(p.user, [String(req.params.id)]); log(p, `PUT ${P}/rooms/:id/only`, String(req.params.id)); return r; }));
  app.put(`${P}/rooms/:id/volume`, route(async (req, reply, p) => {
    const n = pct(req.body?.percent);
    if (n === null) return bad(reply, 'Volume is 0 to 100.');
    return rooms.roomVolume(p.user, String(req.params.id), n);
  }));
  app.put(`${P}/rooms/:id/prefs`, route(async (req, reply, p) => {
    if (typeof req.body?.hidden !== 'boolean') return bad(reply, 'hidden is true or false.');
    const r = await rooms.setHidden(p.user, String(req.params.id), req.body.hidden);
    log(p, `PUT ${P}/rooms/:id/prefs`, String(req.params.id), { hidden: req.body.hidden });
    return r;
  }));
  app.put(`${P}/volume`, route(async (req, reply, p) => {
    const n = pct(req.body?.percent);
    if (n === null) return bad(reply, 'Volume is 0 to 100.');
    return rooms.masterVolume(p.user, n);
  }));
  app.put(`${P}/play`, route(async (req, reply, p) => {
    const b = req.body ?? {};
    const m = music(b, reply);
    if (!m) return reply;
    let ids: string[] | undefined;
    if (b.rooms !== undefined) { const l = roomList(b.rooms); if (!l) return bad(reply, 'rooms is a list of room ids.'); ids = l; }
    const r = await rooms.play(p.user, m, ids);
    log(p, `PUT ${P}/play`, ids?.join(','), { uri: m.context_uri ?? m.uris?.[0] });
    return r;
  }));
  // Controls act on the speakers' music for whoever asks (it may have been started by someone else): audited by who.
  for (const what of ['pause', 'resume', 'next', 'previous'] as const) {
    app.put(`${P}/player/${what}`, route(async (_req, _reply, p) => { const r = await rooms.player(p.user, what); log(p, `PUT ${P}/player/${what}`); return r; }));
  }
  app.put(`${P}/player/seek`, route(async (req, reply, p) => {
    const n = Number(req.body?.position_ms);
    if (!Number.isInteger(n) || n < 0 || n > 24 * 3600_000) return bad(reply, 'position_ms is a whole number of milliseconds.');
    const r = await rooms.seek(p.user, n);
    log(p, `PUT ${P}/player/seek`, undefined, { position_ms: n });
    return r;
  }));
  app.put(`${P}/player/shuffle`, route(async (req, reply, p) => {
    if (typeof req.body?.on !== 'boolean') return bad(reply, 'on is true or false.');
    const r = await rooms.shuffle(p.user, req.body.on);
    log(p, `PUT ${P}/player/shuffle`, undefined, { on: req.body.on });
    return r;
  }));
  app.put(`${P}/player/repeat`, route(async (req, reply, p) => {
    const m = req.body?.mode;
    if (m !== 'off' && m !== 'context' && m !== 'track') return bad(reply, 'mode is off, context or track.');
    const r = await rooms.repeat(p.user, m);
    log(p, `PUT ${P}/player/repeat`, undefined, { mode: m });
    return r;
  }));
}
