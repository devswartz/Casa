/**
 * Music routes: Spotify via Spotify Connect (docs/spotify.md).
 *
 * Every route but the OAuth callback is behind the `media` surface and acts as
 * the signed-in casa person with THEIR linked Spotify (src/spotify.ts). The
 * callback is reached by Spotify's redirect, so it carries no casa credential
 * of its own: the single-use, 10-minute `state` it brings back is what names
 * the person, and it was minted only for a signed-in, gated request. That path
 * is exempted (exact match) in server.ts's auth hook.
 *
 * Errors are `{ error, service, reason }` with a plain reason, never an empty list.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Principal } from './auth.js';
import type { Audit } from './audit.js';
import { sendFailure } from './music-fail.js';
import { CALLBACK_PATH, GROUP_NOTE, Spotify, SpotifyError } from './spotify.js';

export { CALLBACK_PATH as SPOTIFY_CALLBACK_PATH };

export interface SpotifyRouteDeps {
  spotify: Spotify;
  audit: Audit;
  /** The surface gate: replies 404/403 itself and returns null. */
  gate: (req: any, reply: any) => Principal | null;
}

const P = '/api/v1/spotify';
/** Spotify ids and URIs: base62 ids, `spotify:<kind>:<id>` URIs. Nothing else reaches the upstream. */
export const DEVICE = /^[A-Za-z0-9_-]{1,128}$/;
export const URI = /^spotify:(track|album|artist|playlist|episode|show)(:[A-Za-z0-9]{1,64})$|^spotify:user:[A-Za-z0-9._-]{1,64}:playlist:[A-Za-z0-9]{1,64}$/;

const escHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
/** The page the browser lands on after Spotify: says what happened and goes back to Music. */
export function callbackPage(ok: boolean, text: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Spotify — Casa</title>${ok ? '<meta http-equiv="refresh" content="2;url=/#music">' : ''}
<style>body{font:16px/1.5 system-ui,-apple-system,sans-serif;background:#0d1117;color:#e9edf3;display:grid;place-items:center;min-height:100vh;margin:0;padding:24px;box-sizing:border-box}
main{max-width:30em}h1{font-size:20px;margin:0 0 8px}a{color:#7cc4ff}.bad{color:#ff9b8f}</style></head>
<body><main><h1 class="${ok ? '' : 'bad'}">${ok ? 'Spotify linked' : 'Spotify was not linked'}</h1><p>${escHtml(text)}</p><p><a href="/#music">Back to Music</a></p></main></body></html>`;
}

export function registerSpotifyRoutes(app: FastifyInstance, deps: SpotifyRouteDeps): void {
  const { spotify, audit, gate } = deps;
  const log = (p: Principal, method: string, target?: string, params?: Record<string, unknown>) => audit.log({
    user: p.user, role: p.role, device: p.device, source: 'ui', method, target, params, decision: 'allow', reason: 'spotify',
  });
  const bad = (reply: FastifyReply, reason: string) => reply.code(400).send({ error: 'bad_request', service: 'casa', reason });

  /** Gate, then run; a failure becomes its status and plain reason (music-fail.ts). */
  const route = (fn: (req: any, reply: FastifyReply, p: Principal) => Promise<unknown>) => async (req: any, reply: FastifyReply) => {
    const p = gate(req, reply);
    if (!p) return;
    try { return await fn(req, reply, p); }
    catch (e) { return sendFailure(audit, p, req, reply, e); }
  };
  const deviceOf = (v: unknown): string | undefined | false => (v === undefined || v === null || v === '' ? undefined : typeof v === 'string' && DEVICE.test(v) ? v : false);

  app.get(`${P}/status`, route(async (_req, _reply, p) => { await spotify.refreshProduct(p.user); return { ...spotify.status(p.user), redirect_uri: spotify.redirectUri }; }));

  app.post(`${P}/link`, route(async (_req, _reply, p) => {
    const url = spotify.beginLink(p.user);
    log(p, `POST ${P}/link`);
    return { url };
  }));

  app.delete(`${P}/link`, route(async (_req, _reply, p) => {
    const was = spotify.unlink(p.user);
    log(p, `DELETE ${P}/link`, undefined, { was_linked: was });
    return { ok: true, was_linked: was };
  }));

  // No gate: Spotify's redirect. The state names the person (see the header).
  app.get(CALLBACK_PATH, async (req: any, reply) => {
    const q = req.query ?? {};
    reply.header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer').type('text/html; charset=utf-8');
    if (typeof q.error === 'string') {
      const why = q.error === 'access_denied' ? 'You (or Spotify) cancelled the link on Spotify\'s page.' : `Spotify said: ${q.error}.`;
      return reply.code(400).send(callbackPage(false, `${why} Nothing was saved; try again from Music.`));
    }
    if (typeof q.state !== 'string' || typeof q.code !== 'string' || !q.state || !q.code) {
      return reply.code(400).send(callbackPage(false, 'Spotify came back without a code. Start again from Music.'));
    }
    try {
      const r = await spotify.finishLink(q.state, q.code);
      audit.log({ user: r.user, role: 'unknown', device: null, source: 'ui', method: `GET ${CALLBACK_PATH}`, decision: 'allow', reason: 'spotify linked', params: { product: r.product } });
      const prem = r.product === 'premium' || r.product === 'unknown' ? '' : ` Note: this account is "${r.product}", not Premium, so Spotify will not let casa play or control music on it.`;
      return reply.send(callbackPage(true, `Linked ${r.display_name}'s Spotify to Casa.${prem}`));
    } catch (e) {
      if (e instanceof SpotifyError) return reply.code(e.status >= 500 ? 502 : 400).send(callbackPage(false, e.message));
      throw e;
    }
  });

  app.get(`${P}/search`, route(async (req, reply, p) => {
    const q = typeof req.query?.q === 'string' ? req.query.q.trim() : '';
    if (!q) return bad(reply, 'Type something to search for.');
    if (q.length > 200) return bad(reply, 'That search is too long.');
    const types = typeof req.query?.type === 'string' ? req.query.type.split(',') : [];
    const r = await spotify.search(p.user, q, types);
    const total = r.tracks.length + r.albums.length + r.artists.length + r.playlists.length;
    return { ...r, reason: total ? null : `Spotify found nothing for "${q}".` };
  }));

  app.get(`${P}/playlists`, route(async (_req, _reply, p) => {
    const playlists = await spotify.playlists(p.user);
    return { playlists, reason: playlists.length ? null : 'This Spotify account has no playlists of its own or followed.' };
  }));

  /** Recently played and Liked Songs need two scopes added 2026-12-20: an older link must be renewed first. */
  for (const [kind, scope] of [['recent', 'user-read-recently-played'], ['liked', 'user-library-read']] as const) {
    app.get(`${P}/${kind}`, route(async (_req, _reply, p) => {
      if ((spotify.status(p.user).missing_scopes ?? []).includes(scope)) {
        throw new SpotifyError(409, 'relink_needed', `To show ${kind === 'recent' ? 'recently played music' : 'Liked Songs'}, link Spotify again (Unlink, then Link Spotify): casa needs one more permission.`);
      }
      const items = kind === 'recent' ? await spotify.recent(p.user) : await spotify.liked(p.user);
      return { items, reason: items.length ? null : kind === 'recent' ? 'Nothing played recently on this Spotify account.' : 'No Liked Songs on this Spotify account.' };
    }));
  }

  app.get(`${P}/devices`, route(async (_req, _reply, p) => {
    const devices = await spotify.devices(p.user);
    return {
      devices,
      group_note: GROUP_NOTE,
      reason: devices.length ? null
        : 'Spotify sees no speakers for this account. Echo Dots show up only when this same Spotify account is linked in the Alexa app and the Dot is online; opening Spotify on a phone also makes it a device (docs/spotify.md).',
    };
  }));

  app.put(`${P}/transfer`, route(async (req, reply, p) => {
    const id = deviceOf(req.body?.device_id);
    if (!id) return bad(reply, 'Pick a speaker.');
    await spotify.transfer(p.user, id, req.body?.play !== false);
    log(p, `PUT ${P}/transfer`, id);
    return { ok: true };
  }));

  app.put(`${P}/play`, route(async (req, reply, p) => {
    const b = req.body ?? {};
    const id = deviceOf(b.device_id);
    if (id === false) return bad(reply, 'Not a Spotify device id.');
    const ctx = b.context_uri;
    if (ctx !== undefined && (typeof ctx !== 'string' || !URI.test(ctx) || /^spotify:(track|episode):/.test(ctx))) return bad(reply, 'Not a Spotify album, artist or playlist.');
    const uris = b.uris;
    if (uris !== undefined && (!Array.isArray(uris) || uris.length > 50 || !uris.every((u: unknown) => typeof u === 'string' && /^spotify:(track|episode):[A-Za-z0-9]{1,64}$/.test(u)))) return bad(reply, 'Not a list of Spotify tracks.');
    const off = b.offset_uri;
    if (off !== undefined && (typeof off !== 'string' || !/^spotify:(track|episode):[A-Za-z0-9]{1,64}$/.test(off))) return bad(reply, 'Not a Spotify track.');
    await spotify.play(p.user, { device_id: id, context_uri: ctx, uris, offset_uri: off });
    log(p, `PUT ${P}/play`, ctx ?? (uris?.[0] ?? 'resume'));
    return { ok: true };
  }));

  for (const what of ['pause', 'next', 'previous'] as const) {
    const method = what === 'pause' ? 'put' : 'post';
    app[method](`${P}/${what}`, route(async (req, reply, p) => {
      const id = deviceOf(req.body?.device_id);
      if (id === false) return bad(reply, 'Not a Spotify device id.');
      await spotify.command(p.user, what, id);
      return { ok: true };
    }));
  }

  app.put(`${P}/volume`, route(async (req, reply, p) => {
    const n = Number(req.body?.percent ?? NaN);
    if (req.body?.percent === '' || !Number.isFinite(n) || n < 0 || n > 100) return bad(reply, 'Volume is 0 to 100.');
    const id = deviceOf(req.body?.device_id);
    if (id === false) return bad(reply, 'Not a Spotify device id.');
    await spotify.volume(p.user, n, id);
    return { ok: true };
  }));

  app.get(`${P}/now`, route(async (_req, _reply, p) => spotify.nowPlaying(p.user)));
}
