/**
 * Music by room, floor and group: `/api/v1/music` (src/music-zones.ts,
 * docs/music-rooms.md). Behind the `media` surface, as the signed-in casa
 * person (their own Spotify link).
 *
 *   GET  /zones[?fresh=1]          rooms, groups, floors; state, volume, Spotify id or the reason
 *   PUT  /zones/:id/play           {context_uri | uris[, offset_uri]} via Spotify Connect (409 + reason if none)
 *                                  {search} → HA search-phrase play ("play by search", not exact)
 *   PUT  /zones/:id/{pause|resume|next|previous|stop}   via HA
 *   PUT  /zones/:id/volume         {percent, mode?: "balance"|"same"} via HA
 *   PUT  /zones/:id/prefs          {hidden?, order?, default_volume?}
 *
 * Errors are `{ error, service, reason }` with a plain reason, never an empty list.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Principal } from './auth.js';
import type { Audit } from './audit.js';
import { SpotifyError } from './spotify.js';
import { URI } from './spotify-routes.js';
import { MusicError, type MusicZones, type Prefs, type Transport } from './music-zones.js';

export interface MusicRouteDeps {
  zones: MusicZones;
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
    if (req.params?.id !== undefined && !ZONE.test(String(req.params.id))) return bad(reply, 'Not a speaker or group id.');
    try { return await fn(req, reply, p); }
    catch (e) {
      if (e instanceof MusicError || e instanceof SpotifyError) return reply.code(e.status).send(e.toJSON());
      throw e;
    }
  };

  app.get(`${P}/zones`, route(async (req, _reply, p) => zones.zones(p.user, { fresh: req.query?.fresh === '1' })));

  app.put(`${P}/zones/:id/play`, route(async (req, reply, p) => {
    const b = req.body ?? {};
    const id = String(req.params.id);
    if (b.search !== undefined) {
      const s = typeof b.search === 'string' ? b.search.trim() : '';
      if (!s || s.length > 200) return bad(reply, 'Say what to search for (at most 200 characters).');
      const r = await zones.play(p.user, id, { search: s });
      log(p, `PUT ${P}/zones/:id/play`, id, { search: s });
      return r;
    }
    const ctx = b.context_uri;
    if (ctx !== undefined && (typeof ctx !== 'string' || !URI.test(ctx) || /^spotify:(track|episode):/.test(ctx))) return bad(reply, 'Not a Spotify album, artist or playlist.');
    const uris = b.uris;
    if (uris !== undefined && (!Array.isArray(uris) || !uris.length || uris.length > 50 || !uris.every((u: unknown) => typeof u === 'string' && TRACK.test(u)))) return bad(reply, 'Not a list of Spotify tracks.');
    const off = b.offset_uri;
    if (off !== undefined && (typeof off !== 'string' || !TRACK.test(off))) return bad(reply, 'Not a Spotify track.');
    if (!ctx && !uris) return bad(reply, 'Pick a playlist, album or song to play.');
    const r = await zones.play(p.user, id, { context_uri: ctx, uris, offset_uri: off });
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
}
