import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { env, loadFeatured, loadHouse, loadTv } from './config.js';
import type { Policy } from './policy.js';
import { canRead, canSurface, canWrite, domainOf, filterStates } from './policy.js';
import { hasFreshStepUp, type Principal } from './auth.js';
import type { Audit } from './audit.js';
import type { HaClient } from './ha.js';
import type { Push } from './push.js';
import type { Chat } from './chat.js';
import { frigate, jellyfin, prometheus, proxyBytes, proxyRange, proxyStream, sure } from './upstreams.js';
import { footageDay, footageDays, knownCamera, previewUrl, validDay } from './footage.js';
import { PANEL_SURFACE, labDetail, labOverview, panelNeedsProm, type LabContext } from './lab.js';
import {
  DeviceEnvelopes, burstIdOf, collectorReport, collectorSummary, parseEnvelope, parseEvents,
} from './collector.js';
import { monthError, moneyMonth, moneyOverview, monthKey, parseMonth } from './money.js';
import { appDetail, appsAvailable, appsOverview } from './apps.js';
import { frigateStorage } from './frigate-storage.js';
import { signedPath, signedUrl, verify } from './sign.js';
import { climateDetail, vacuumDetail } from './thing.js';
import { archiveClips, archiveDays, archivePath, sendArchiveFile, thumbPath, warmThumbs } from './archive.js';
import {
  FUTURE_TOLERANCE_MS, IngestLimiter, RejectedFixes, TRACK_MAX, collectsForCasa,
  PAUSE_CHOICES, implausibleFix, isIngestFault, pauseUntil, type PauseChoice, type People,
  type PersonLive, type Place,
} from './people.js';
import { historyDay } from './history.js';
import { DEVICE_SCOPE, type DeviceCreds } from './devicecreds.js';
import { getTile, notModified, parseTile, tileCacheStatus, tileHeaders, type TileLayer } from './tiles.js';
import { assetPath, fileExists, getVectorTile, vectorMeta } from './vectiles.js';
import { readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { iconFor } from './icons.js';
import { onLan } from './net.js';
import * as agentLogin from './agentlogin.js';
import { Media, mediaConfigFromEnv } from './movies.js';
import { registerMoviesRoutes } from './movies-routes.js';
import { TvPlay, tvConfigFromEnv } from './tv-play.js';
import { TvControl, tvControlConfigFromEnv, type WolRelay } from './tv-control.js';
import { registerTvRoutes } from './tv-routes.js';
import { Books, booksConfigFromEnv } from './books.js';
import { registerBooksRoutes } from './books-routes.js';
import { badgeOf, type Fun } from './fun.js';
import type { PhoneHealth } from './phone-health.js';
import { accents, mayEditLook, ringDef, type PersonAccents, type ResolvedAccent } from './person-accent.js';
import { Avatars, PHOTO_MAX_BYTES, PHOTO_SIZES, PhotoRejected, type PhotoSize } from './avatars.js';
import { DemoMedia, mediaBackends, registerMediaDemoRoutes } from './media-demo.js';

export interface Deps {
  policy: Policy;
  audit: Audit;
  ha: HaClient;
  push: Push;
  chat: Chat;
  people: People;
  creds: DeviceCreds;
  /** Movies & TV. Built from the environment when not handed one (tests do). */
  media?: Media;
  tv?: TvPlay;
  /** TV remote (src/tv-control.ts). Built from the environment when not handed one (tests do). */
  tvControl?: TvControl;
  /** Sends the TV box's magic packet from a runner on the LAN (server.ts: ClaudeHub.sendWakePacket). */
  tvWakeRelay?: WolRelay;
  /** Audiobooks. Built from the environment when not handed one (tests do). */
  books?: Books;
  /** Map icons. Absent (older tests): every row is served with no icon. */
  accents?: PersonAccents;
  /** Quiet text links under the Lab overview (e.g. Maintenance), per role. */
  labLinks?: (role: string) => { key: string; label: string }[];
  /** Photo avatars (src/avatars.ts). Absent (older tests): rows carry no `photo` and the photo routes are 404. */
  avatars?: Avatars;
  /** The Map's fun set (src/fun.ts). Absent (older tests): rows carry no status, streak or homecoming. */
  fun?: Fun;
  /**
   * One sentence when Casa's link to Home Assistant's presence is broken
   * (MQTT publisher enabled but not connected, Home radius drifted from
   * zone.home), else null. Rides on GET /api/v1/people so the Map tab's
   * fault bar can say it. Absent (tests): never a fault.
   */
  presenceFault?: () => string | null;
  /**
   * Phone health (src/phone-health.ts, docs/heartbeat.md): the ingest route
   * hands it each contact's health envelope and check-ins, and every people
   * row carries `connection` (normal, or one plain offline line). Absent
   * (older tests): no `connection` on the rows.
   */
  phoneHealth?: PhoneHealth;
}

/** How far back the Lab card's cadence breakdown looks. A day, because the
 *  question it answers is "what did this morning's commute look like". */
const TRIGGER_WINDOW_MS = 86_400_000;

/** Reads are denied as 404 so a refusal never confirms that something exists. */
const notFound = (reply: any) => reply.code(404).send({ error: 'not_found' });

/**
 * A successful step-up on a *surface* is remembered briefly, so opening the
 * Money tab twice in a minute does not demand a passkey twice. Entity step-up
 * (locks, the garage) is deliberately NOT granted this way — those stay
 * per-action, every time, which is the whole point of them.
 *
 * In memory on purpose: a restart revokes every grant.
 */
const surfaceGrants = new Map<string, number>();
const grantKey = (sub: string, surface: string) => `${sub}|${surface}`;
function hasGrant(sub: string, surface: string): boolean {
  const until = surfaceGrants.get(grantKey(sub, surface));
  if (!until) return false;
  if (until < Date.now()) { surfaceGrants.delete(grantKey(sub, surface)); return false; }
  return true;
}
function giveGrant(sub: string, surface: string): void {
  surfaceGrants.set(grantKey(sub, surface), Date.now() + env.surfaceGrantSec * 1000);
}


/**
 * The surface check every gated route uses: deny (audited, 404), or a
 * step-up demand (403 step_up_required), or the principal. Exported so a
 * module with its own routes (receipts' Money side) gates exactly the same way.
 */
export function surfaceGate(policy: Policy, audit: Audit, req: any, reply: any, surface: string): Principal | null {
  const p = req.principal as Principal;
  const d = canSurface(policy, p.role, surface);
  if (!d.allow) {
    audit.log({
      user: p.user, role: p.role, device: p.device, source: 'ui',
      method: `${req.method} ${req.url.split('?')[0]}`, target: surface,
      decision: 'deny', reason: d.reason,
    });
    notFound(reply);
    return null;
  }
  if (d.stepup && hasFreshStepUp(p)) giveGrant(p.sub, surface);
  if (d.stepup && !hasFreshStepUp(p) && !hasGrant(p.sub, surface)) {
    audit.log({
      user: p.user, role: p.role, device: p.device, source: 'ui',
      method: `${req.method} ${req.url.split('?')[0]}`, target: surface,
      decision: 'stepup-required', reason: 'surface requires a fresh assertion',
    });
    reply.code(403).send({ error: 'step_up_required', surface, max_age_sec: env.stepUpMaxAgeSec });
    return null;
  }
  return p;
}


const COLOUR_MODES = ['hs', 'rgb', 'rgbw', 'rgbww', 'xy'];
function supportsBrightness(attrs: Record<string, unknown> | undefined): boolean {
  const modes = (attrs?.supported_color_modes as string[] | undefined) ?? [];
  return modes.some((m) => m === 'brightness' || m === 'color_temp' || COLOUR_MODES.includes(m));
}
function supportsColour(attrs: Record<string, unknown> | undefined): boolean {
  const modes = (attrs?.supported_color_modes as string[] | undefined) ?? [];
  return modes.some((m) => COLOUR_MODES.includes(m));
}

export function registerRoutes(app: FastifyInstance, deps: Deps): void {
  const { policy, audit, ha, push, chat, people, creds } = deps;
  const featured = new Set(loadFeatured());
  /*
   * The collector's two in-memory ledgers. In memory for the same reason
   * `surfaceGrants` above is: a restart forgetting them is the right failure
   * direction, and neither is worth a table and a migration for a number
   * that is meaningless a day later.
   *
   *   · how many requests each principal has made, so a retry loop on a
   *     long-lived credential cannot write unboundedly (there was no rate
   *     limiting anywhere in casa before the Map tab's `Ask`);
   *   · how many fixes were REFUSED, per person, over the last day — the
   *     number GET /api/v1/people puts on the wire and the Map tab's fault
   *     bar renders, because a filter nobody can see is a paper-over.
   *
   * Per instance rather than per module: there is exactly one of these in a
   * server, and two instances in one process (a self-test) must not be able
   * to see each other's counts.
   */
  const ingestLimit = new IngestLimiter();
  const refusedFixes = new RejectedFixes();
  /*
   * ...and a THIRD, added 2026-11-30: what the phone said about itself.
   *
   * The `device` envelope on an ingest batch was read by nothing, which is why
   * a morning's drive that came back as a point every few minutes could only be
   * diagnosed by arithmetic over the gaps — and gap arithmetic cannot tell "the
   * burst never ran" from "the burst ran and its points were refused". It is
   * DIAGNOSTIC ONLY and no authorization decision reads it; see src/collector.ts
   * for the four rules that govern it.
   */
  const envelopes = new DeviceEnvelopes();
  const who = (req: any) => req.principal as Principal;

  /**
   * The non-Prometheus facts the Lab panels read out of this running server.
   *
   * Built per request rather than held: these are live counters, and a Lab page
   * showing a cached collector state is the same lie as a frozen "12 min ago".
   */
  const labContext = (): LabContext => ({
    collector: collectorReport({
      roster: people.list().map((c) => ({ key: c.key, name: c.name, casa: collectsForCasa(c) })),
      rows: envelopes.all(),
      /* The last day's cadence, read from the one table that has it. This is
         the number that settles "duty-cycled burst" against "no burst at all",
         which gap arithmetic cannot. */
      triggers: people.triggers(TRIGGER_WINDOW_MS).people,
      /* One knob, not two. `locationStaleSec` is the house's answer to "how long
         before silence is worth mentioning"; the collector asks it of the app
         rather than of the position, which is a different question with no
         reason to have a different number until one shows up. */
      quietMs: env.locationStaleSec * 1000,
    }),
  });

  const gate = (req: any, reply: any, surface: string): Principal | null => surfaceGate(policy, audit, req, reply, surface);

  // ------------------------------------------------------------- cameras ---
  app.get('/api/v1/cameras', async (req, reply) => {
    const p = gate(req, reply, 'cameras');
    if (!p) return;
    if (!frigate.enabled()) return [];
    const all = await frigate.cameras();
    const visible = all.filter((c) => canRead(policy, p.role, `camera.${c}`).allow);
    // Whether this camera's SAVED pictures still load (src/frigate-storage.ts).
    // A live tile can look perfect while the disk behind every clip is gone;
    // `storage.state === 'fault'` is that, in words the page can show.
    // Bounded: a slow Frigate must not hold up the live tiles; the next poll
    // reads the cached answer.
    const storage = await Promise.race([frigateStorage(visible),
      new Promise<null>((res) => setTimeout(() => res(null), 1500).unref())]);
    return visible
      .map((c) => ({
        name: c,
        storage: storage?.cameras.find((x) => x.camera === c) ?? null,
        entity_id: `camera.${c}`,
        // Signed: an <img> cannot carry a bearer token. Minted only after the
        // policy check two lines up.
        snapshot: signedPath(env.signingSecret, `/api/v1/s/cam/${encodeURIComponent(c)}`, env.assetUrlTtlSec),
        // The same trick for the moving picture. The signature covers the
        // path only, so the page appends its own fps/height — see the `live`
        // case in the signed route for the clamps.
        live: signedPath(env.signingSecret, `/api/v1/s/live/${encodeURIComponent(c)}`, env.assetUrlTtlSec),
      }));
  });

  app.get<{ Params: { name: string } }>('/api/v1/cameras/:name/snapshot', async (req, reply) => {
    const p = gate(req, reply, 'cameras');
    if (!p) return;
    const name = req.params.name;
    if (!canRead(policy, p.role, `camera.${name}`).allow) return notFound(reply);
    const r = await proxyBytes(frigate.snapshotUrl(name));
    return reply.code(r.status).header('content-type', r.contentType).header('cache-control', 'no-store').send(r.body);
  });

  app.get<{ Querystring: { camera?: string; limit?: string; label?: string } }>(
    '/api/v1/clips',
    async (req, reply) => {
      const p = gate(req, reply, 'cameras');
      if (!p) return;
      if (!frigate.enabled()) return [];
      const camera = req.query.camera;
      if (camera && !canRead(policy, p.role, `camera.${camera}`).allow) return notFound(reply);
      const evs = await frigate.events({
        camera,
        label: req.query.label,
        limit: Math.min(Number(req.query.limit ?? 20) || 20, 100),
      });
      return evs
        .filter((e) => canRead(policy, p.role, `camera.${e.camera}`).allow)
        .map((e) => ({
          id: e.id,
          camera: e.camera,
          label: e.label,
          start: e.start_time,
          end: e.end_time,
          score: e.data?.score ?? e.top_score ?? null,
          has_clip: e.has_clip,
          thumbnail: signedPath(env.signingSecret, `/api/v1/s/thumb/${e.id}`, env.assetUrlTtlSec),
          clip: e.has_clip
            ? signedPath(env.signingSecret, `/api/v1/s/clip/${e.id}`, env.assetUrlTtlSec)
            : null,
          // Shareable with a push notification: no session needed, expires.
          push_image: env.signingSecret
            ? signedUrl(env.signingSecret, env.publicBase, `/api/v1/snapshot/${e.id}`, 600)
            : null,
        }));
    },
  );

  app.get<{ Params: { id: string } }>('/api/v1/clips/:id/thumbnail', async (req, reply) => {
    const p = gate(req, reply, 'cameras');
    if (!p) return;
    const r = await proxyBytes(frigate.eventSnapshotUrl(req.params.id));
    return reply.code(r.status).header('content-type', r.contentType).send(r.body);
  });

  app.get<{ Params: { id: string } }>('/api/v1/clips/:id/video', async (req, reply) => {
    const p = gate(req, reply, 'cameras');
    if (!p) return;
    const r = await proxyBytes(frigate.eventClipUrl(req.params.id));
    return reply.code(r.status).header('content-type', r.contentType).send(r.body);
  });

  /**
   * Signed, session-less snapshot — this is the one route the iOS Notification
   * Service Extension can reach, because it runs outside the app's session.
   */
  app.get<{ Params: { id: string }; Querystring: { exp?: string; sig?: string } }>(
    '/api/v1/snapshot/:id',
    { config: { public: true } },
    async (req, reply) => {
      const path = `/api/v1/snapshot/${req.params.id}`;
      const ok = verify(env.signingSecret, path, Number(req.query.exp ?? 0), String(req.query.sig ?? ''));
      if (!ok) return reply.code(403).send({ error: 'bad_signature' });
      const r = await proxyBytes(frigate.eventSnapshotUrl(req.params.id));
      return reply.code(r.status).header('content-type', r.contentType).send(r.body);
    },
  );

  /**
   * Signed assets. No bearer token: the signature IS the capability, it is
   * scoped to exactly this path, and it expires. This is the only way an
   * <img>/<video> tag can fetch a protected image, and it is the same
   * mechanism the push notification extension uses.
   */
  app.get<{ Params: { kind: string; id: string }; Querystring: { exp?: string; sig?: string; fps?: string; h?: string } }>(
    '/api/v1/s/:kind/:id',
    async (req, reply) => {
      const { kind, id } = req.params;
      const path = `/api/v1/s/${kind}/${encodeURIComponent(id)}`;
      if (!verify(env.signingSecret, path, Number(req.query.exp ?? 0), String(req.query.sig ?? ''))) {
        return reply.code(403).send({ error: 'bad_or_expired_signature' });
      }
      let upstream: string;
      let headers: Record<string, string> = {};
      switch (kind) {
        case 'cam': upstream = frigate.snapshotUrl(id); break;
        case 'live': {
          /*
           * Endless by nature, so it is piped rather than buffered.
           *
           * The height default is decided HERE rather than by the page,
           * because the server is the only side that knows where the viewer
           * is. MJPEG has no inter-frame compression, so 720p costs
           * 4.7 Mbit/s — 21% of this house's 22.1 Mbit/s upload, and two
           * viewers would be 43%. On the LAN that number is free, and a
           * full-screen camera has no business being 360p at home; off-LAN it
           * is the whole upload budget, so the default stays where it has
           * actually been for the last two weeks.
           *
           * The page may still ask: `?h=` overrides either way, clamped. It
           * was a dead knob until 2026-11-29 (see `liveUrl` — 0.18 renamed
           * the parameter and ignored the old one), so nothing downstream has
           * ever depended on a particular answer.
           */
          const fps = Math.min(Math.max(Number(req.query.fps ?? 6) || 6, 1), 15);
          const asked = Number(req.query.h);
          const h = Math.min(Math.max(asked || (onLan(req.ip) ? 720 : 360), 240), 1080);
          const live = await proxyStream(frigate.liveUrl(id, fps, h), reply as never);
          if (!live.body) return reply.code(live.status).send();
          return reply
            .code(live.status)
            .header('content-type', live.contentType)
            .header('cache-control', 'no-store')
            .send(live.body);
        }
        // The clip list draws these at 72x41 CSS pixels, so 240 is already
        // generous at 3x. The push/NSE route below keeps the larger default:
        // that one is a single image on a lock screen.
        case 'thumb': upstream = frigate.eventSnapshotUrl(id, 240); break;
        case 'clip': upstream = frigate.eventClipUrl(id); break;
        case 'poster': upstream = jellyfin.imageUrl(id); headers = jellyfin.headers(); break;
        default: return reply.code(404).send({ error: 'not_found' });
      }
      const r = await proxyBytes(upstream, headers);
      return reply
        .code(r.status)
        .header('content-type', r.contentType)
        .header('cache-control', kind === 'cam' ? 'no-store' : 'private, max-age=600')
        .send(r.body);
    },
  );

  // --------------------------------------------------------------- media ---
  app.get<{ Querystring: { kind?: string } }>('/api/v1/media', async (req, reply) => {
    const p = gate(req, reply, 'media');
    if (!p) return;
    if (!jellyfin.enabled()) return { latest: [], resume: [] };
    const [latest, resume] = await Promise.all([jellyfin.latest(), jellyfin.resume()]);
    const shape = (i: any) => ({
      id: i.Id, name: i.Name, type: i.Type, series: i.SeriesName ?? null,
      year: i.ProductionYear ?? null,
      watched_pct: i.UserData?.PlayedPercentage ?? null,
      image: signedPath(env.signingSecret, `/api/v1/s/poster/${i.Id}`, env.assetUrlTtlSec),
      watch: env.jellyfinPublicBase ? `${env.jellyfinPublicBase}/web/#/details?id=${i.Id}` : null,
    });
    return { latest: latest.map(shape), resume: resume.map(shape) };
  });

  /** What is playing, and what you could play it on. */
  app.get('/api/v1/media/targets', async (req, reply) => {
    const p = gate(req, reply, 'media');
    if (!p) return;
    if (!jellyfin.enabled()) return { now_playing: [], targets: [] };
    const sessions = await jellyfin.sessions();
    const shapeNow = (s: any) => ({
      session_id: s.Id,
      device: s.DeviceName,
      client: s.Client,
      item: s.NowPlayingItem?.SeriesName
        ? `${s.NowPlayingItem.SeriesName} — ${s.NowPlayingItem.Name}`
        : s.NowPlayingItem?.Name,
      paused: s.PlayState?.IsPaused ?? false,
      progress_pct:
        s.NowPlayingItem?.RunTimeTicks && s.PlayState?.PositionTicks
          ? Math.round((s.PlayState.PositionTicks / s.NowPlayingItem.RunTimeTicks) * 100)
          : null,
    });
    return {
      now_playing: sessions.filter((s) => s.NowPlayingItem).map(shapeNow),
      // Only devices that can actually be driven remotely, and never this phone.
      targets: sessions
        .filter((s) => s.SupportsRemoteControl && s.Client !== 'casa')
        .map((s) => ({ session_id: s.Id, device: s.DeviceName, client: s.Client, busy: Boolean(s.NowPlayingItem) })),
    };
  });

  app.post<{ Body: { item_id?: string; session_id?: string } }>(
    '/api/v1/media/play',
    async (req, reply) => {
      const p = gate(req, reply, 'media');
      if (!p) return;
      const itemId = String(req.body?.item_id ?? '');
      const sessionId = String(req.body?.session_id ?? '');
      if (!itemId || !sessionId) return reply.code(400).send({ error: 'item_id and session_id are required' });
      const status = await jellyfin.playOn(sessionId, itemId);
      audit.log({
        user: p.user, role: p.role, device: p.device, source: 'ui',
        method: 'POST /api/v1/media/play', target: itemId,
        params: { session_id: sessionId }, decision: 'allow', upstream_status: status,
      });
      return reply.code(status < 400 ? 200 : 502).send({ ok: status < 400, upstream_status: status });
    },
  );

  app.post<{ Body: { session_id?: string; command?: string } }>(
    '/api/v1/media/command',
    async (req, reply) => {
      const p = gate(req, reply, 'media');
      if (!p) return;
      const allowed = ['PlayPause', 'Stop', 'NextTrack', 'PreviousTrack'];
      const command = String(req.body?.command ?? '');
      const sessionId = String(req.body?.session_id ?? '');
      if (!sessionId || !allowed.includes(command)) {
        return reply.code(400).send({ error: `session_id and one of ${allowed.join(', ')} are required` });
      }
      const status = await jellyfin.command(sessionId, command);
      audit.log({
        user: p.user, role: p.role, device: p.device, source: 'ui',
        method: 'POST /api/v1/media/command', target: sessionId,
        params: { command }, decision: 'allow', upstream_status: status,
      });
      return reply.code(status < 400 ? 200 : 502).send({ ok: status < 400, upstream_status: status });
    },
  );

  app.get<{ Params: { id: string } }>('/api/v1/media/image/:id', async (req, reply) => {
    const p = gate(req, reply, 'media');
    if (!p) return;
    const r = await proxyBytes(jellyfin.imageUrl(req.params.id), jellyfin.headers());
    return reply
      .code(r.status)
      .header('content-type', r.contentType)
      .header('cache-control', 'private, max-age=3600')
      .send(r.body);
  });

  // ------------------------------------------------- movies & tv, books ---
  // Per-person library, playback and requests. See src/movies.ts,
  // src/books.ts, docs/movies-tv-api.md and docs/books-api.md. On the
  // reviewer demo only (env.mediaDemo: CASA_MEDIA_DEMO=1 in fixture mode) the
  // same routes serve the built-in sample library instead: src/media-demo.ts.
  const mb = mediaBackends(env.mediaDemo, env.signingSecret, () => ({
    media: deps.media ?? new Media(mediaConfigFromEnv()),
    books: deps.books ?? new Books(booksConfigFromEnv()),
  }));
  // Play on TV only with the real library (the demo never reaches a TV).
  const tv = deps.tv ?? (mb.demo ? undefined : new TvPlay(tvConfigFromEnv(), mb.media));
  if (tv) app.addHook('onClose', async () => tv.close());
  registerMoviesRoutes(app, { media: mb.media, audit, gate, signingSecret: mb.secret, tv });
  // The TV remote (More -> TV); the demo gets an unconfigured one, which says so.
  registerTvRoutes(app, { tv: deps.tvControl ?? new TvControl(tvControlConfigFromEnv(mb.demo ? {} : process.env, mb.demo ? {} : loadTv()), undefined, undefined, undefined, undefined, mb.demo ? null : deps.tvWakeRelay ?? null), audit, gate });
  registerBooksRoutes(app, { books: mb.books, audit, gate, signingSecret: mb.secret });
  if (mb.media instanceof DemoMedia) {
    registerMediaDemoRoutes(app, mb.media, mb.secret);
    app.log.info('media: SAMPLE library (reviewer demo) — no Audiobookshelf, Jellyfin or Jellyseerr is contacted');
  }

  // ------------------------------------------------------------- metrics ---
  app.get('/api/v1/metrics', async (req, reply) => {
    const p = gate(req, reply, 'metrics');
    if (!p) return;
    if (!prometheus.enabled()) return {};
    const names = prometheus.queries();
    const out: Record<string, unknown> = {};
    await Promise.all(
      names.map(async (n) => {
        try {
          out[n] = await prometheus.instant(n);
        } catch (err) {
          out[n] = { error: (err as Error).message };
        }
      }),
    );
    return out;
  });

  /**
   * The Lab surface. `/lab` is the overview grid; `/lab/:panel` is one panel's
   * detail page. Both are shaped server-side — see src/lab.ts for why the
   * browser is never allowed to name a query.
   */
  /**
   * The handful of things Lab can DO rather than show.
   *
   * Named here and not in the browser, like every other entity id in this
   * app, and each one is checked against the caller's own policy before it is
   * offered — an action a person cannot perform must not appear as a button
   * that 404s when tapped.
   */
  /** The one entity id code has to name. Private; see config/critical.yaml. */
  const HOUSE = loadHouse() as { agent_script?: string };
  interface LabAction {
    label: string;
    icon: string;
    sub: string;
    /** Fires an HA service on an entity. */
    entity_id?: string;
    service?: string;
    /** Opens a Lab panel instead of doing anything. */
    goto?: string;
    /** The surface a `goto` action belongs to, checked before it is offered. */
    surface?: string;
  }

  const LAB_ACTIONS: LabAction[] = [
    {
      entity_id: HOUSE.agent_script ?? '',
      service: 'turn_on',
      label: 'Start an agent',
      icon: 'bolt',
      // What actually happens, in one line, because the button fires a real
      // Claude Code session on CT105 that then waits to be connected to.
      // Short because the two actions sit side by side: half a phone each.
      sub: 'A new Claude Code session, ready to connect',
    },
    {
      // Beside it on Devon's instruction, for the exact case it exists for:
      // the login has lapsed, Remote Control is down, and casa is the only
      // way he can still reach the box. A button, not just a panel you have
      // to know to tap — if this is needed at all, it is needed in a hurry.
      goto: 'agent',
      surface: 'agent',
      label: 'Renew the Claude login',
      icon: 'update',
      sub: 'Sign in again when this one has expired',
    },
  ];

  app.get('/api/v1/lab', async (req, reply) => {
    const p = gate(req, reply, 'metrics');
    if (!p) return;
    // An action a person cannot perform must never appear as a button that
    // 404s when tapped — so each kind is checked against its own gate: an
    // entity action against the entity, a `goto` against its surface (and
    // against whether that thing is configured on this instance at all, which
    // is what keeps the login control off the public demo).
    const actions = LAB_ACTIONS.filter((a) => (a.goto
      ? canSurface(policy, p.role, a.surface ?? 'metrics').allow
        && (a.goto !== 'agent' || agentLogin.enabled())
      : Boolean(a.entity_id) && ha.states.has(a.entity_id!)
        && canWrite(policy, p.role, a.entity_id!).allow));
    // The Jellyfin panel rides on the `media` surface, so someone with metrics
    // but not media simply does not get that card. And a dead Prometheus drops
    // the Prometheus panels without taking the others — the agent-login expiry
    // is the one number that must never go quiet because an exporter did.
    const out = await labOverview(
      (surface) => canSurface(policy, p.role, surface).allow,
      { prometheus: prometheus.enabled() },
      labContext(),
    );
    return { ...out, actions, links: deps.labLinks?.(p.role) ?? [] };
  });

  /* ------------------------------------------------- the agent's login ---
   *
   * Renewing CT105's Claude Code credential from a phone. The expiry is fixed
   * and using Claude Code does not extend it, so when it lapses Devon loses
   * Remote Control entirely — and he has no terminal on a phone. Hence a
   * three-step conversation here: start a flow, open the URL in a browser,
   * hand back the code.
   *
   * `agent` is an admin-only surface and the whole group is absent unless
   * `CASA_RELOGIN_URL`/`CASA_RELOGIN_TOKEN` are set, which they are not on the
   * demo instance. The shared secret never leaves the box: the browser talks
   * to casa, casa talks to the LAN-only service on :8992.
   *
   * No step-up. Devon took the second ceremony off Money and off his own front
   * door on 2026-11-27, and this is less consequential than either: nothing
   * here touches the house, and the one destructive action (restarting the
   * agent, which drops live sessions) is confirmed in the UI every time.
   * Everything is audited.
   */
  const agentGate = (req: any, reply: any): Principal | null => {
    if (!agentLogin.enabled()) { notFound(reply); return null; }
    return gate(req, reply, 'agent');
  };

  const agentAudit = (p: Principal, req: any, target: string, note?: string) =>
    audit.log({
      user: p.user, role: p.role, device: p.device, source: 'ui',
      method: `${req.method} ${req.url.split('?')[0]}`, target,
      decision: 'allow', reason: note ?? 'agent login',
    });

  app.get('/api/v1/agent', async (req, reply) => {
    const p = agentGate(req, reply);
    if (!p) return;
    return agentLogin.status();
  });

  app.post('/api/v1/agent/flow/start', async (req, reply) => {
    const p = agentGate(req, reply);
    if (!p) return;
    agentAudit(p, req, 'agent.flow.start');
    try {
      return await agentLogin.startFlow();
    } catch (e) {
      return reply.code(502).send({ error: 'relogin_unreachable', detail: (e as Error).message });
    }
  });

  app.post<{ Body: { code?: string } }>('/api/v1/agent/flow/code', async (req, reply) => {
    const p = agentGate(req, reply);
    if (!p) return;
    const code = String(req.body?.code ?? '').trim();
    // Shaped `<code>#<state>`; checked here only so an empty tap is not a
    // round trip. The service is the authority on whether it is valid.
    if (!code) return reply.code(400).send({ error: 'no_code' });
    agentAudit(p, req, 'agent.flow.code');
    try {
      return await agentLogin.submitCode(code);
    } catch (e) {
      return reply.code(502).send({ error: 'relogin_unreachable', detail: (e as Error).message });
    }
  });

  app.post('/api/v1/agent/flow/cancel', async (req, reply) => {
    const p = agentGate(req, reply);
    if (!p) return;
    agentAudit(p, req, 'agent.flow.cancel');
    try {
      return await agentLogin.cancelFlow();
    } catch (e) {
      return reply.code(502).send({ error: 'relogin_unreachable', detail: (e as Error).message });
    }
  });

  app.get<{ Params: { panel: string } }>('/api/v1/lab/:panel', async (req, reply) => {
    const p = gate(req, reply, PANEL_SURFACE[req.params.panel] ?? 'metrics');
    if (!p) return;
    // Most panels are Prometheus-backed; the ones that are not still answer.
    if (!prometheus.enabled() && panelNeedsProm(req.params.panel)) return notFound(reply);
    const d = await labDetail(req.params.panel, labContext());
    // An unknown panel is a 404 like any other unknown thing, so probing the
    // catalogue tells you nothing you could not already see in the overview.
    if (!d) return notFound(reply);
    return d;
  });

  /**
   * The Apps surface. Same shape as Lab — an overview of cards, then one
   * detail per app — because they are the same kind of page and the UI draws
   * them with the same components.
   */
  app.get('/api/v1/apps', async (req, reply) => {
    const p = gate(req, reply, 'apps');
    if (!p) return;
    // Not merely "no Prometheus": a fixture-mode instance (the reviewer demo)
    // never answers here, because Notivelo's page names its real users.
    if (!appsAvailable()) return { apps: [], generated: Date.now() };
    return appsOverview();
  });

  app.get<{ Params: { app: string } }>('/api/v1/apps/:app', async (req, reply) => {
    const p = gate(req, reply, 'apps');
    if (!p) return;
    // The detail had no such check, and on an instance without Prometheus it
    // answered a 500 from a fetch to a relative URL. A 404, like the overview's
    // empty list, and never real data on the demo.
    if (!appsAvailable()) return notFound(reply);
    const d = await appDetail(req.params.app);
    if (!d) return notFound(reply);
    return d;
  });

  // ------------------------------------------------------------- finance ---
  // Admin only AND step-up — both enforced by `gate` from the policy file.
  app.get('/api/v1/finance', async (req, reply) => {
    const p = gate(req, reply, 'finance');
    if (!p) return;
    if (!sure.enabled()) return { accounts: null, budgets: null };
    const [accounts, budgets] = await Promise.all([
      sure.accounts().catch((e) => ({ error: String(e.message) })),
      sure.budgets().catch((e) => ({ error: String(e.message) })),
    ]);
    audit.log({
      user: p.user, role: p.role, device: p.device, source: 'ui',
      method: 'GET /api/v1/finance', target: 'finance', decision: 'allow',
    });
    return { accounts, budgets };
  });

  /** The Money page, shaped. Same gate as /finance — see src/money.ts. */
  app.get('/api/v1/finance/overview', async (req, reply) => {
    const p = gate(req, reply, 'finance');
    if (!p) return;
    if (!sure.enabled()) return notFound(reply);
    audit.log({
      user: p.user, role: p.role, device: p.device, source: 'ui',
      method: 'GET /api/v1/finance/overview', target: 'finance', decision: 'allow',
    });
    try {
      return await moneyOverview();
    } catch (e) {
      return reply.code(502).send({ error: `Money could not be read: ${(e as Error).message}` });
    }
  });

  /**
   * Any one month: money in and out, spending by category, every transaction.
   * `?m=YYYY-MM`, no later than this month. A Sure that cannot be reached is a
   * 502 with the reason (and the month's arrows, so the page can still move),
   * never an empty month.
   */
  app.get<{ Querystring: { m?: string } }>('/api/v1/finance/month', async (req, reply) => {
    const p = gate(req, reply, 'finance');
    if (!p) return;
    if (!sure.enabled()) return notFound(reply);
    const key = parseMonth(req.query.m);
    if (!key) return reply.code(400).send({ error: 'm must be a month, YYYY-MM' });
    if (key > monthKey(new Date())) return reply.code(400).send({ error: 'that month has not happened yet' });
    audit.log({
      user: p.user, role: p.role, device: p.device, source: 'ui',
      method: 'GET /api/v1/finance/month', target: `finance ${key}`, decision: 'allow',
    });
    try {
      return await moneyMonth(key);
    } catch (e) {
      return reply.code(502).send(monthError(key, e));
    }
  });

  app.get<{ Querystring: { per_page?: string; page?: string } }>(
    '/api/v1/finance/transactions',
    async (req, reply) => {
      const p = gate(req, reply, 'finance');
      if (!p) return;
      if (!sure.enabled()) return [];
      audit.log({
        user: p.user, role: p.role, device: p.device, source: 'ui',
        method: 'GET /api/v1/finance/transactions', target: 'finance', decision: 'allow',
      });
      return sure.transactions(
        Math.min(Number(req.query.per_page ?? 25) || 25, 100),
        Math.max(Number(req.query.page ?? 1) || 1, 1),
      );
    },
  );

  /**
   * Move one transaction to another category (or to none).
   *
   * The only write this app makes against Sure, so it is deliberately narrow:
   * a transaction id and a category id, nothing else about the transaction can
   * be changed from here. Same `finance` gate as every other Money call, and
   * the state-changing-request header check in server.ts applies on top.
   *
   * Sure has no API for creating rules — `config/routes.rb` exposes rules as
   * read-only — so this changes THIS transaction and nothing about the next
   * one from the same merchant. The UI says so.
   */
  app.post<{ Params: { id: string }; Body: { category_id?: string | null } }>(
    '/api/v1/finance/transactions/:id/category',
    async (req, reply) => {
      const p = gate(req, reply, 'finance');
      if (!p) return;
      if (!sure.enabled()) return notFound(reply);
      const id = String(req.params.id ?? '');
      if (!/^[0-9a-fA-F-]{36}$/.test(id)) {
        return reply.code(400).send({ error: 'a transaction id is required' });
      }
      const categoryId = req.body?.category_id ? String(req.body.category_id) : null;
      try {
        const out = await sure.setCategory(id, categoryId);
        audit.log({
          user: p.user, role: p.role, device: p.device, source: 'ui',
          method: 'POST /api/v1/finance/transactions/:id/category',
          target: `transaction ${id} -> ${out.category?.name ?? 'no category'}`,
          decision: 'allow',
        });
        return { ok: true, category: out.category ?? null };
      } catch (e) {
        audit.log({
          user: p.user, role: p.role, device: p.device, source: 'ui',
          method: 'POST /api/v1/finance/transactions/:id/category',
          target: `transaction ${id}`, decision: 'deny',
        });
        return reply.code(502).send({ error: String((e as Error).message) });
      }
    },
  );

  // ------------------------------------------------------------- devices ---
  /*
   * One phone, two credentials, and they are deliberately not the same row.
   *
   *   · the APNs token (`push.devices`), which Apple rotates under you;
   *   · casa's own collector credential (`device_creds`), which the native
   *     shell sends as a bearer from a background launch.
   *
   * `registerDevice()` in web/assets/app.js calls this on every foreground,
   * so everything here has to be idempotent: the push row upserts on the
   * token, and minting revokes the credential it replaces rather than adding
   * a second one.
   *
   * THE COLLECTOR SHIPS DARK. A credential is minted only when the caller's
   * own roster entry says `collector: casa`, so a build on a phone whose
   * member has not been switched on is inert — it never asks for background
   * location and never starts a location API — and the switch is one line of
   * config plus a restart, with no build and no App Store in the loop. A
   * reviewer on the demo instance maps to no person at all and so can never
   * be minted one.
   *
   * MINTING IS CONDITIONAL ON THE PHONE NOT ALREADY HOLDING ONE, and that is
   * about keeping faults visible rather than about saving a row. Minting
   * revokes what it replaces, so minting on every foreground meant any
   * background upload in flight across a foreground came back `401`. The
   * client recovers from that correctly — it discards the credential and
   * keeps the queue — but a log full of EXPECTED auth failures is exactly
   * where a real credential problem hides. So the shell reports whether it
   * holds one (`has_credential`), and when it does the server neither mints
   * nor rotates.
   *
   * The claim is the phone's and is not verified here: the server cannot tell
   * WHICH credential the phone is holding, only how many live rows this user
   * has. It does not need to. A phone whose credential has since been revoked
   * or expired gets one `401`, clears it (ios/COLLECTOR.md §4), and reports
   * `has_credential: false` on the next foreground — so a stale claim costs
   * one round trip and self-heals, and no claim can keep a credential alive
   * that this server has revoked.
   *
   * The flag defaults to FALSE, which is the old behaviour: a shell too old
   * to report, or one whose bridge did not answer in time, is minted one as
   * before. The failure direction matters — defaulting the other way would
   * leave a phone that holds nothing with nothing, and silently.
   */
  app.post<{ Body: { token?: string; name?: string; want_collector?: boolean; has_credential?: boolean; collector?: unknown } }>(
    '/api/v1/devices',
    async (req, reply) => {
      const p = who(req);
      const token = String(req.body?.token ?? '');
      const wantCollector = req.body?.want_collector === true;
      /* Only a literal `true` counts. Anything else — absent, null, a string,
         a truthy object from a mangled body — reads as "holds none" and so
         mints, because that is the direction that cannot leave a collector
         silently dead. */
      const heldByShell = req.body?.has_credential === true;
      const name = req.body?.name ? String(req.body.name).slice(0, 80) : null;
      const hasToken = /^[0-9a-fA-F]{64,200}$/.test(token);
      /* A phone that declined notifications still has to be able to enrol a
         collector, so the token is only required when that is all this call
         is for. A malformed token is still a 400 either way: silently
         ignoring it would register push for nothing and look like success. */
      if (!hasToken && (!wantCollector || token !== '')) {
        return reply.code(400).send({ error: 'a hex APNs device token is required' });
      }
      if (hasToken) push.register(p.user, token, name ?? undefined);

      const me = people.list().find((c) => c.key === p.user);
      const enabled = collectsForCasa(me);
      let minted: { id: string; secret: string; expires: number } | null = null;
      if (wantCollector && enabled && !heldByShell) {
        minted = creds.mint({ user: p.user, name, apnsToken: hasToken ? token : null });
      } else if (!enabled) {
        /*
         * Switching a member back to `collector: ha` has to STOP THE PHONE
         * POSTING, not merely stop issuing new credentials — so the next
         * foreground after the roster changes kills what it is holding. A
         * member who was never switched on has nothing to revoke and this
         * costs one no-op UPDATE.
         */
        const gone = creds.revokeAllFor(p.user);
        if (gone > 0) {
          audit.log({
            user: p.user, role: p.role, device: p.device, source: 'ui',
            method: 'POST /api/v1/devices', target: 'collector',
            decision: 'allow', reason: `revoked ${gone} collector credential(s): not a casa collector`,
          });
        }
      }

      audit.log({
        user: p.user, role: p.role, device: p.device, source: 'ui',
        method: 'POST /api/v1/devices', decision: 'allow',
        params: {
          name, push: hasToken, want_collector: wantCollector,
          collector_enabled: enabled, minted: minted !== null,
          /* Both of them, so "no credential was minted" can be read back as
             either "the phone already had one" or "this member does not
             collect" without guessing. */
          has_credential: heldByShell,
          /* What the app says its collector is doing, on every foreground
             (2026-12-07: Devon's phone said has_credential:true for two days
             while posting nothing, and nothing on the server said why).
             Whitelisted scalars only, never coordinates. */
          ...(collectorSummary(req.body?.collector) ? { collector: collectorSummary(req.body?.collector) } : {}),
        },
      });
      return {
        ok: true,
        apns_configured: push.configured(),
        /* The server decides, and says so plainly: the shell stands down on
           false rather than guessing from a missing credential. ALWAYS
           present, including on the path that mints nothing because the phone
           already holds one — that is the only thing telling a phone that is
           happily collecting that its roster entry has been switched off. */
        collector_enabled: enabled,
        /*
         * THE PLAINTEXT, ONCE. Only ever in this response — the table holds
         * sha256(secret) and nothing can read it back out.
         *
         * `credential` is the WHOLE `casa1.<id>.<secret>` string, named as
         * the bridge contract names it (ios/COLLECTOR.md §3), so the page
         * passes it straight through to the shell and never has to assemble
         * a secret itself. Omitted, not null, when nothing was minted — both
         * when this member does not collect and when the phone said it
         * already holds one: the contract reads an absent `credential` as
         * "nothing new, keep what you have", and the shell leaves its
         * Keychain item alone. `null` would be a second spelling of the same
         * thing and the shell would have to learn it, so it is never sent.
         */
        ...(minted
          ? { collector: { id: minted.id, credential: minted.secret, expires: minted.expires } }
          : {}),
      };
    },
  );

  /** This user's own collector credentials. Ids and times, never a secret. */
  app.get('/api/v1/devices', async (req) => {
    const p = who(req);
    const me = people.list().find((c) => c.key === p.user);
    return {
      apns_configured: push.configured(),
      collector_enabled: collectsForCasa(me),
      devices: creds.list(p.user).map((c) => ({
        id: c.id, name: c.name, scope: c.scope,
        created: c.created, last_seen: c.last_seen, expires: c.expires,
      })),
    };
  });

  /** Revoke one phone's collector credential. Only ever your own. */
  app.delete<{ Params: { id: string } }>('/api/v1/devices/:id', async (req, reply) => {
    const p = who(req);
    const id = String(req.params.id ?? '');
    const gone = /^[0-9a-f]{16}$/.test(id) && creds.revoke(id, p.user);
    audit.log({
      user: p.user, role: p.role, device: p.device, source: 'ui',
      method: 'DELETE /api/v1/devices/:id', target: `device ${id}`,
      decision: gone ? 'allow' : 'deny',
      reason: gone ? 'collector credential revoked' : 'no such credential for this user',
    });
    // Somebody else's id is the same answer as a made-up one.
    if (!gone) return notFound(reply);
    return { ok: true, id };
  });

  // ---------------------------------------------------------------- chat ---
  app.post<{ Body: { messages?: unknown; thread_id?: string } }>('/api/v1/chat', async (req, reply) => {
    const p = gate(req, reply, 'chat');
    if (!p) return;
    if (!chat.enabled()) return reply.code(503).send({ error: 'assistant_not_configured' });
    if (chat.overBudget()) {
      return reply.code(429).send({ error: 'daily_budget_reached', usage: chat.usageToday() });
    }
    const msgs = Array.isArray(req.body?.messages) ? (req.body!.messages as any[]) : [];
    if (msgs.length === 0) return reply.code(400).send({ error: 'messages[] is required' });
    const threadId = String(req.body?.thread_id ?? `t-${Date.now()}`);
    try {
      const out = await chat.respond(msgs, p, { policy, audit, ha }, threadId);
      return { ...out, thread_id: threadId, usage_today: chat.usageToday() };
    } catch (err) {
      req.log.error({ err }, 'chat failed');
      return reply.code(502).send({ error: (err as Error).message });
    }
  });

  app.get('/api/v1/chat/usage', async (req, reply) => {
    const p = gate(req, reply, 'chat');
    if (!p) return;
    return { ...chat.usageToday(), cap: env.chatDailyTokenCap, model: env.chatModel, enabled: chat.enabled() };
  });

  // ------------------------------------------------------------ archive ----
  /*
   * What the cameras recorded before Frigate forgot it.
   *
   * Two different stores, two different shapes, one tab:
   *   /api/v1/archive/...  the nightly CLIP archive on the DAS (months)
   *   /api/v1/footage/...  the CONTINUOUS recording, straight from Frigate,
   *                        which only has the last two days of it
   *
   * These are cookie-authenticated like every other route rather than signed:
   * a same-origin <video> sends the session cookie by itself, and a signed URL
   * could not work here anyway — an HLS playlist's segment URIs are relative
   * and would resolve without the query string that carries the signature.
   */
  const maySee = (p: Principal, camera: string) => canRead(policy, p.role, `camera.${camera}`).allow;

  app.get('/api/v1/archive', async (req, reply) => {
    const p = gate(req, reply, 'cameras');
    if (!p) return;
    const cams = (await frigate.cameras().catch(() => [] as string[])).filter((c) => maySee(p, c));
    const out = [];
    for (const camera of cams) out.push({ camera, days: await archiveDays(camera) });
    return out;
  });

  app.get<{ Params: { camera: string; day: string } }>('/api/v1/archive/:camera/:day', async (req, reply) => {
    const p = gate(req, reply, 'cameras');
    if (!p) return;
    const { camera, day } = req.params;
    if (!maySee(p, camera)) return notFound(reply);
    const clips = await archiveClips(camera, day);
    warmThumbs(camera, day, clips.map((c) => c.file.replace(/\.mp4$/, '.jpg')));
    return clips.map((c) => ({
      id: c.id,
      label: c.label,
      time: c.time,
      start: c.start,
      clip: `/api/v1/archive/${encodeURIComponent(camera)}/${encodeURIComponent(day)}/${encodeURIComponent(c.file)}`,
      thumbnail: `/api/v1/archive/${encodeURIComponent(camera)}/${encodeURIComponent(day)}/${encodeURIComponent(c.file.replace(/\.mp4$/, '.jpg'))}?thumb=1`,
    }));
  });

  app.get<{ Params: { camera: string; day: string; file: string }; Querystring: { thumb?: string } }>(
    '/api/v1/archive/:camera/:day/:file',
    async (req, reply) => {
      const p = gate(req, reply, 'cameras');
      if (!p) return;
      const { camera, day, file } = req.params;
      if (!maySee(p, camera)) return notFound(reply);
      // `?thumb=1` asks for the 320px version; the clip grid always does.
      const path = req.query.thumb === '1'
        ? await thumbPath(camera, day, file)
        : archivePath(camera, day, file);
      if (!path) return notFound(reply);
      return sendArchiveFile(path, req, reply);
    },
  );

  // ------------------------------------------------------------ footage ----
  /** Local day/hour buckets, built from the segments Frigate still holds. */
  app.get<{ Params: { camera: string } }>('/api/v1/footage/:camera', async (req, reply) => {
    const p = gate(req, reply, 'cameras');
    if (!p) return;
    const camera = req.params.camera;
    if (!maySee(p, camera) || !(await knownCamera(camera))) return notFound(reply);
    const segs = await frigate.recordings(camera).catch(() => []);
    // Frigate buckets by LOCAL day and hour; so must this, or an hour lands on
    // the wrong date for everyone west of Greenwich.
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: env.tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hour12: false,
    });
    const buckets = new Map<string, { day: string; hour: string; start: number; end: number; seconds: number }>();
    for (const sg of segs) {
      const parts = fmt.formatToParts(new Date(sg.start_time * 1000));
      const get = (t: string) => parts.find((x) => x.type === t)?.value ?? '';
      const day = `${get('year')}-${get('month')}-${get('day')}`;
      const hour = get('hour') === '24' ? '00' : get('hour');
      const key = `${day} ${hour}`;
      const b = buckets.get(key) ?? { day, hour, start: sg.start_time, end: sg.end_time, seconds: 0 };
      b.start = Math.min(b.start, sg.start_time);
      b.end = Math.max(b.end, sg.end_time);
      b.seconds += Math.max(0, sg.end_time - sg.start_time);
      buckets.set(key, b);
    }
    const days = new Map<string, Array<{ hour: string; start: number; end: number; seconds: number }>>();
    for (const b of buckets.values()) {
      const list = days.get(b.day) ?? [];
      list.push({ hour: b.hour, start: Math.floor(b.start), end: Math.ceil(b.end), seconds: Math.round(b.seconds) });
      days.set(b.day, list);
    }
    return [...days.entries()]
      .map(([day, hours]) => ({ day, hours: hours.sort((a, b) => b.hour.localeCompare(a.hour)) }))
      .sort((a, b) => b.day.localeCompare(a.day));
  });

  /**
   * The playlist and its segments, under one path prefix.
   *
   * `index.m3u8` names its segments relatively, so they arrive back here as
   * siblings and are proxied the same way. `clip.mp4` is the fallback for a
   * browser with no native HLS; both are capped so one tap cannot ask Frigate
   * to transcode an afternoon.
   */
  const MAX_FOOTAGE_SEC = 3900;
  app.get<{ Params: { camera: string; start: string; end: string; file: string } }>(
    '/api/v1/footage/:camera/:start/:end/:file',
    async (req, reply) => {
      const p = gate(req, reply, 'cameras');
      if (!p) return;
      const { camera, file } = req.params;
      const start = Number(req.params.start);
      const end = Number(req.params.end);
      if (!maySee(p, camera)) return notFound(reply);
      if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return notFound(reply);
      if (end - start > MAX_FOOTAGE_SEC) return reply.code(413).send({ error: 'range_too_long' });
      if (!/^[A-Za-z0-9._-]+$/.test(file)) return notFound(reply);
      const url = file === 'clip.mp4'
        ? frigate.rangeClipUrl(camera, start, end)
        : frigate.vodUrl(camera, start, end, file);
      const r = await proxyStream(url, reply as never);
      if (!r.body) return reply.code(r.status).send();
      return reply
        .code(r.status)
        .header('content-type', r.contentType)
        .header('cache-control', 'private, max-age=60')
        .send(r.body);
    },
  );

  /* ------------------------------ the timeline ------------------------- */
  /**
   * Four reads behind one scrubbable day. See footage.ts for why each exists;
   * the short version is that the old picker could not tell you which hour
   * had anything in it, and all of this was already on the recorder.
   */
  app.get<{ Params: { camera: string } }>('/api/v1/footage/:camera/days', async (req, reply) => {
    const p = gate(req, reply, 'cameras');
    if (!p) return;
    const { camera } = req.params;
    if (!maySee(p, camera) || !(await knownCamera(camera))) return notFound(reply);
    return { camera, tz: env.tz, days: await footageDays(camera) };
  });

  app.get<{ Params: { camera: string; day: string } }>('/api/v1/footage/:camera/day/:day', async (req, reply) => {
    const p = gate(req, reply, 'cameras');
    if (!p) return;
    const { camera, day } = req.params;
    if (!maySee(p, camera) || !(await knownCamera(camera))) return notFound(reply);
    if (!validDay(day)) return notFound(reply);
    return footageDay(camera, day);
  });

  /**
   * One hour of timelapse, by the window the day document named.
   *
   * The Range header has to survive: a `<video>` scrubbing an mp4 is doing
   * byte-range requests, and Safari will not scrub a file whose server
   * answered 200 to one. `accept-ranges` goes back out for the same reason.
   * These files never change once written, so they cache hard.
   */
  app.get<{ Params: { camera: string; start: string; end: string } }>(
    '/api/v1/footage/:camera/preview/:start/:end',
    async (req, reply) => {
      const p = gate(req, reply, 'cameras');
      if (!p) return;
      const { camera } = req.params;
      const start = Number(req.params.start);
      const end = Number(req.params.end);
      if (!maySee(p, camera) || !(await knownCamera(camera))) return notFound(reply);
      if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || end - start > 2 * 3600) {
        return notFound(reply);
      }
      const url = await previewUrl(camera, start, end);
      if (!url) return notFound(reply);
      const r = await proxyRange(url, reply as never, req.headers.range as string | undefined);
      if (!r.body) return reply.code(r.status).send();
      reply.code(r.status)
        .header('content-type', r.contentType)
        .header('accept-ranges', 'bytes')
        .header('cache-control', 'private, max-age=86400');
      if (r.contentRange) reply.header('content-range', r.contentRange);
      if (r.contentLength) reply.header('content-length', r.contentLength);
      return reply.send(r.body);
    },
  );

  /**
   * A sharp frame at one second, so the picture stops being a 320-pixel blur
   * the moment a scrub stops moving. Height is clamped because the default is
   * 2560x1440 and half a megabyte.
   */
  app.get<{ Params: { camera: string; ts: string }; Querystring: { h?: string } }>(
    '/api/v1/footage/:camera/frame/:ts',
    async (req, reply) => {
      const p = gate(req, reply, 'cameras');
      if (!p) return;
      const { camera } = req.params;
      const ts = Number(req.params.ts);
      if (!maySee(p, camera) || !(await knownCamera(camera))) return notFound(reply);
      if (!Number.isFinite(ts) || ts < 1e9) return notFound(reply);
      const h = Math.max(120, Math.min(720, Number(req.query.h) || 320));
      const r = await proxyBytes(frigate.frameUrl(camera, ts, h));
      if (r.status !== 200) return notFound(reply);
      return reply.code(200)
        .header('content-type', r.contentType)
        .header('cache-control', 'private, max-age=3600')
        .send(r.body);
    },
  );

  // ------------------------------------------------------------- detail ----
  /**
   * The page behind a tile, for the things that have more to say than on/off.
   *
   * Read-only: every control it offers goes back out through /api/v1/action
   * like any other tap, so the policy, the step-up rules and the audit log
   * are exactly the ones the Home tab already uses. A domain with no detail
   * page is a 404, like anything else this user may not have.
   */
  app.get<{ Params: { id: string } }>('/api/v1/thing/:id', async (req, reply) => {
    const p = gate(req, reply, 'home');
    if (!p) return;
    const id = req.params.id;
    const s = ha.states.get(id);
    if (!s || !canRead(policy, p.role, id).allow) return notFound(reply);
    const domain = domainOf(id);
    if (domain === 'vacuum') return vacuumDetail(ha, s);
    if (domain === 'climate') return climateDetail(ha, s);
    return notFound(reply);
  });

  // -------------------------------------------------------------- rooms ----
  /** The home screen: entities grouped by HA area, already policy-filtered. */
  app.get<{ Querystring: { all?: string } }>('/api/v1/rooms', async (req, reply) => {
    const p = gate(req, reply, 'home');
    if (!p) return;
    const showAll = req.query.all === '1' || featured.size === 0;
    const visible = filterStates(policy, p.role, ha.snapshot())
      // The curated list narrows what is *shown*; the policy above already
      // decided what may be seen at all, and this can only ever remove more.
      .filter((s) => showAll || featured.has(s.entity_id));
    const interesting = new Set([
      'light', 'switch', 'fan', 'media_player', 'climate', 'cover', 'lock', 'vacuum',
      // Scenes and scripts are the most-used controls in this house (lock up,
      // cozy mode, lights-off-by-level), so they belong in the curated view.
      // In "show everything" they would bury the devices, hence the split.
      ...(showAll ? [] : ['script', 'scene']),
    ]);
    const rooms = new Map<string, any[]>();
    for (const s of visible) {
      const domain = domainOf(s.entity_id);
      if (!interesting.has(domain)) continue;
      // The real area from HA's registry. Scripts have none by design, and a
      // genuinely unassigned entity says so rather than being guessed at.
      // Scenes and scripts are house-wide actions, not room fixtures: they
      // have no area in HA and should never fall into "Unassigned".
      const area =
        domain === 'script' || domain === 'scene'
          ? 'Shortcuts'
          : (ha.areaOf(s.entity_id) ?? 'Unassigned');
      const list = rooms.get(area) ?? [];
      list.push({
        entity_id: s.entity_id,
        name: (s.attributes?.friendly_name as string) ?? s.entity_id,
        domain,
        icon: iconFor(s.entity_id, s.attributes),
        // Six of this house's "lights" are switch entities that cannot dim.
        // Say so, so the UI never offers a slider it can't honour.
        dimmable: supportsBrightness(s.attributes),
        colour: supportsColour(s.attributes),
        state: s.state,
        step_up_required: canRead(policy, p.role, s.entity_id).allow
          ? (canRead(policy, p.role, s.entity_id) as { stepup: boolean }).stepup
          : false,
        attributes: pick(s.attributes, [
          'brightness', 'rgb_color', 'color_temp_kelvin', 'current_temperature', 'temperature',
          'hvac_action', 'media_title', 'volume_level', 'battery_level',
        ]),
      });
      rooms.set(area, list);
    }
    return {
      curated: !showAll,
      featured_count: featured.size,
      total_visible: filterStates(policy, p.role, ha.snapshot()).length,
      rooms: [...rooms.entries()]
        .map(([area, entities]) => ({ area, entities: entities.sort((a, b) => a.name.localeCompare(b.name)) }))
        .sort((a, b) => a.area.localeCompare(b.area)),
    };
  });

  /* ====================================================== people =========
   *
   * The family map and its history — the Life360 replacement. Kept in one
   * block after everything that came before it so the diff that added a
   * whole feature reads as one thing.
   *
   * Three rules shape all of it:
   *
   *  1. A person this role may not see DOES NOT EXIST. Not 403 — 404, via the
   *     same `notFound()` as every other refusal, and the key never appears
   *     in a response or an error message. "no such person: X" and "you
   *     may not see X" are the same sentence to anybody probing.
   *
   *  2. Positions are read from `ha.states` inside this process, so the
   *     per-user HA entity filter never runs on this data. The `people`
   *     surface plus `visible_to` in config/people.yaml IS the gate. Nothing
   *     in config/policy.yaml needed widening for this feature — in
   *     particular `member` still has no `device_tracker` domain, and must
   *     not gain one as a tidy-up.
   *
   *  3. Writes are narrow. A place write is audited with its actor and open
   *     to the same roles the surface is. A location point can only ever be
   *     written for the caller's OWN person.
   */

  /** Per-person visibility, from people.yaml — never from the HA policy. */
  const maySeePerson = (p: Principal, key: string): boolean =>
    people.visibleTo(p.role).some((c) => c.key === key);

  /** The house's own calendar day. Same reason as the footage buckets: a day
   *  boundary in UTC puts the evening on tomorrow's timeline. */
  const peopleDayFmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: env.tz, year: 'numeric', month: '2-digit', day: '2-digit',
  });
  const peopleLocalDay = (ms: number): string => {
    const parts = peopleDayFmt.formatToParts(new Date(ms));
    const get = (t: string) => parts.find((x) => x.type === t)?.value ?? '';
    return `${get('year')}-${get('month')}-${get('day')}`;
  };

  /** `YYYY-MM-DD` and nothing else, the same strict shape the archive uses. */
  const peopleIsDay = (s: string): boolean => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
    const month = Number(s.slice(5, 7));
    const dom = Number(s.slice(8, 10));
    return month >= 1 && month <= 12 && dom >= 1 && dom <= 31;
  };

  /**
   * The rows this caller may see, each marked if it IS the caller.
   *
   * `is_me` is here because "add a place where I am" has to know which row is
   * the person holding the phone. The browser was inferring that by matching
   * the signed-in username against a person's key and then against their
   * first name — a guess that silently picks the wrong person's coordinates
   * the day a name changes. The session already knows; say so.
   */
  const funOf = (x: PersonLive) => {
    try { return deps.fun!.rowFun(x); } catch (err) { app.log.error(`fun: row for ${x.key} failed: ${(err as Error).message}`); return null; }
  };
  const connectionOf = (key: string) => {
    try { return deps.phoneHealth!.connection(key); } catch (err) { app.log.error(`phone-health: ${key}: ${(err as Error).message}`); return { offline: false, line: null, since_ms: null }; }
  };
  const peopleFor = (p: Principal, rows: PersonLive[]): Array<PersonLive & ResolvedAccent & { is_me: boolean; can_look: boolean; can_pause: boolean }> => {
    const allowed = new Set(people.visibleTo(p.role).map((c) => c.key));
    const mine = people.list().find((c) => c.key === p.user)?.key ?? null;
    /* The accent rides on the row the map already reads, so every device
       draws the same marker with no second request. `can_look` is the same
       answer PUT /people/:key/icon gives: yourself, or an admin. */
    return rows.filter((x) => allowed.has(x.key)).map((x) => ({
      ...x, ...(deps.accents?.of(x.key) ?? { ring: null }),
      /* The photo: present whenever one is stored (so the chooser can offer
         it), drawn on the map. URLs carry `?v=`, so the
         browser caches each version for good. */
      ...(deps.avatars ? { photo: deps.avatars.row(x.key) } : {}),
      is_me: x.key === mine, can_look: !!deps.accents && mayEditLook(p, x.key),
      /* Pausing is the same rule: yourself, or an admin. A tracker (the
         dog's collar) has nobody to ask for privacy, so it is not offered. */
      can_pause: x.kind === 'person' && mayEditLook(p, x.key),
      /* The fun set: status (set by the person only, cleared by them or an
         admin), the automatic driving status, streaks and a fresh homecoming.
         All derived for a row the caller may already see. */
      ...(deps.fun ? { fun: funOf(x), can_status: x.key === p.user, can_clear_status: mayEditLook(p, x.key) } : {}),
      /* Normal, or offline with one plain line. Nothing technical (docs/heartbeat.md). */
      ...(deps.phoneHealth ? { connection: connectionOf(x.key) } : {}),
    }));
  };

  /**
   * PAUSE SHARING. Yourself, or an admin; 404 for someone you cannot see,
   * 403 for someone you can see but may not pause (the row's `can_pause`
   * already said so). Enforced in people.ingest(), not here: this only
   * records the decision. Audited both ways. A store failure is a 500 with
   * the reason, never a silent "ok".
   */
  app.post<{ Params: { key: string }; Body: { for?: unknown } }>('/api/v1/people/:key/pause', async (req, reply) => {
    const p = gate(req, reply, 'people');
    if (!p) return;
    const key = req.params.key;
    if (!maySeePerson(p, key)) return notFound(reply);
    const one = people.list().find((c) => c.key === key);
    if (!one || !one.ha_person || !mayEditLook(p, key)) {
      return reply.code(403).send({ error: 'forbidden', reason: 'only that person or an admin can pause their sharing' });
    }
    const choice = (req.body ?? {}).for;
    if (typeof choice !== 'string' || !(PAUSE_CHOICES as readonly string[]).includes(choice)) {
      return reply.code(400).send({ error: `for must be one of ${PAUSE_CHOICES.join(', ')}` });
    }
    const until = pauseUntil(choice as PauseChoice, Date.now(), env.tz);
    let paused;
    try {
      paused = people.pause(key, until, p.user);
    } catch (e) {
      req.log.error({ err: String(e) }, 'pause not recorded');
      return reply.code(500).send({ error: 'pause_failed', reason: (e as Error).message });
    }
    audit.log({
      user: p.user, role: p.role, device: p.device, source: 'ui', method: 'POST /api/v1/people/:key/pause',
      target: key, params: { for: choice, until_ms: until }, decision: 'allow', reason: 'location sharing paused',
    });
    return { key, paused };
  });

  app.delete<{ Params: { key: string } }>('/api/v1/people/:key/pause', async (req, reply) => {
    const p = gate(req, reply, 'people');
    if (!p) return;
    const key = req.params.key;
    if (!maySeePerson(p, key)) return notFound(reply);
    if (!mayEditLook(p, key)) {
      return reply.code(403).send({ error: 'forbidden', reason: 'only that person or an admin can resume their sharing' });
    }
    let was: boolean;
    try {
      was = people.resume(key, p.user);
    } catch (e) {
      req.log.error({ err: String(e) }, 'resume not recorded');
      return reply.code(500).send({ error: 'resume_failed', reason: (e as Error).message });
    }
    audit.log({
      user: p.user, role: p.role, device: p.device, source: 'ui', method: 'DELETE /api/v1/people/:key/pause',
      target: key, params: { was_paused: was }, decision: 'allow', reason: 'location sharing resumed',
    });
    return { key, paused: null, was_paused: was };
  });

  /** The chooser's accent colours. */
  app.get('/api/v1/people/accents', async (req, reply) => {
    const p = gate(req, reply, 'people');
    if (!p) return;
    if (!deps.accents) return notFound(reply);
    return accents();
  });

  /**
   * Set a person's accent colour (`ring`). Yourself, or anybody you can see if you are an admin —
   * pets and trackers with no login included. Someone you cannot see is a 404
   * like everywhere else here; someone you can see but may not edit is a 403
   * — the row already told the UI (`can_look`), so reaching this is not a
   * probe. The path keeps its old name for old clients; the `icon` and `photo`
   * fields they send are ignored.
   */
  app.put<{ Params: { key: string }; Body: { ring?: unknown } }>('/api/v1/people/:key/icon', async (req, reply) => {
    const p = gate(req, reply, 'people');
    if (!p) return;
    const key = req.params.key;
    if (!deps.accents || !maySeePerson(p, key)) return notFound(reply);
    if (!mayEditLook(p, key)) return reply.code(403).send({ error: 'forbidden', reason: 'only that person or an admin can change their look' });
    const b = req.body ?? {};
    /* Absent `ring` keeps what is stored, so an old client that sends only
       an icon or photo cannot erase the colour. Explicit null clears it. */
    const ring = b.ring === undefined ? (deps.accents.of(key).ring?.key ?? null) : b.ring;
    if (ring !== null && !ringDef(ring)) {
      return reply.code(400).send({ error: 'ring must be an accent key (GET /api/v1/people/accents) or null' });
    }
    const saved = deps.accents.set(key, ring as string | null, p.user);
    audit.log({
      user: p.user, role: p.role, device: p.device, source: 'ui', method: 'PUT /api/v1/people/:key/icon',
      target: key, params: { ring }, decision: 'allow', reason: 'map look',
    });
    return { key, ...saved, ...(deps.avatars ? { photo: deps.avatars.row(key) } : {}) };
  });

  /*
   * PHOTO AVATARS (src/avatars.ts). The same two gates as the icon: a person
   * you cannot see is a 404, someone you can see but may not edit is a 403;
   * yourself, or an admin for anybody (Miley's collar included).
   *
   * The photo itself is served ONLY here, signed in, behind the `people`
   * surface and maySeePerson() — the repo is public and the files live in
   * data/avatars on the box, nowhere else.
   */
  app.register(async (sub) => {
    /* Raw image bytes, in this scope only: no other route accepts them. */
    for (const t of ['image/jpeg', 'image/png', 'image/webp', 'application/octet-stream']) {
      sub.addContentTypeParser(t, { parseAs: 'buffer', bodyLimit: PHOTO_MAX_BYTES }, (_req, body, done) => done(null, body));
    }
    const photoGate = (req: any, reply: any, write: boolean): Principal | null => {
      const p = gate(req, reply, 'people');
      if (!p) return null;
      const key = req.params.key as string;
      if (!deps.avatars || !maySeePerson(p, key)) { notFound(reply); return null; }
      if (write && !mayEditLook(p, key)) {
        reply.code(403).send({ error: 'forbidden', reason: 'only that person or an admin can change their photo' });
        return null;
      }
      return p;
    };

    /** Upload or replace. Body: the image bytes. */
    sub.put<{ Params: { key: string } }>(
      '/api/v1/people/:key/photo', { bodyLimit: PHOTO_MAX_BYTES }, async (req, reply) => {
        const p = photoGate(req, reply, true);
        if (!p) return;
        const key = req.params.key;
        if (!Buffer.isBuffer(req.body)) {
          return reply.code(415).send({ error: 'send the image bytes with Content-Type image/jpeg, image/png or image/webp' });
        }
        let saved;
        try {
          saved = await deps.avatars!.put(key, req.body, p.user);
        } catch (e) {
          if (e instanceof PhotoRejected) return reply.code(400).send({ error: 'bad_image', reason: e.message });
          req.log.error({ err: String(e) }, 'photo not stored');
          return reply.code(500).send({ error: 'photo_failed', reason: (e as Error).message });
        }
        audit.log({
          user: p.user, role: p.role, device: p.device, source: 'ui', method: 'PUT /api/v1/people/:key/photo',
          target: key, params: { bytes: req.body.length, frame: saved.frame.kind, v: saved.meta.v }, decision: 'allow', reason: 'map photo',
        });
        return { key, photo: deps.avatars!.row(key) };
      });

    sub.delete<{ Params: { key: string } }>('/api/v1/people/:key/photo', async (req, reply) => {
      const p = photoGate(req, reply, true);
      if (!p) return;
      const key = req.params.key;
      let had: boolean;
      try {
        had = deps.avatars!.remove(key);
      } catch (e) {
        req.log.error({ err: String(e) }, 'photo not removed');
        return reply.code(500).send({ error: 'photo_failed', reason: (e as Error).message });
      }
      audit.log({
        user: p.user, role: p.role, device: p.device, source: 'ui', method: 'DELETE /api/v1/people/:key/photo',
        target: key, params: { had }, decision: 'allow', reason: 'map photo removed',
      });
      return { key, photo: null, had };
    });

    /**
     * The image. `?size=map|full`. With the current `?v=` it is immutable for
     * a year (a new upload is a new URL); without, or with an old one, it is
     * revalidated (ETag) so nobody keeps a replaced face. `private` either
     * way: no shared cache may hold a household photo.
     */
    sub.get<{ Params: { key: string }; Querystring: { size?: string; v?: string } }>('/api/v1/people/:key/photo', async (req, reply) => {
      const p = photoGate(req, reply, false);
      if (!p) return;
      const size = (req.query?.size ?? 'map') as PhotoSize;
      if (!PHOTO_SIZES.includes(size)) return reply.code(400).send({ error: 'size must be map or full' });
      const got = deps.avatars!.read(req.params.key, size);
      if (!got) return notFound(reply);
      const etag = `"${got.v}-${size}"`;
      const current = req.query?.v === String(got.v);
      reply.header('Cache-Control', current ? 'private, max-age=31536000, immutable' : 'private, no-cache');
      reply.header('ETag', etag);
      reply.header('X-Content-Type-Options', 'nosniff');
      if (req.headers['if-none-match'] === etag) return reply.code(304).send();
      return reply.type('image/webp').send(got.bytes);
    });
  });

  app.get('/api/v1/people', async (req, reply) => {
    const p = gate(req, reply, 'people');
    if (!p) return;
    const rows = peopleFor(p, people.live());
    /* Someone is looking: a phone silent for a while gets one on-demand probe
       (rate limited inside; never counts towards "offline"). Fire and forget. */
    if (deps.phoneHealth) {
      for (const r of rows) if (r.key !== p.user) void deps.phoneHealth.demand(r.key).catch(() => {});
    }
    /*
     * Refused fixes travel WITH the map, so the tab that draws the pins is
     * the tab that says when casa threw a reading away. Narrowed to the
     * people this caller may see, by the same rule the pins are: a count
     * attributed to a member you cannot see is still a fact about them.
     */
    const seen = new Set(rows.map((x) => x.key));
    const all = refusedFixes.summary();
    const mine = all.people.filter((x) => seen.has(x.key));
    return {
      asof_ms: Date.now(),
      stale_sec: env.locationStaleSec,
      people: rows,
      /* The caller's own "celebrate homecomings on the map" switch (default on). */
      ...(deps.fun ? { fun_prefs: { celebrate: deps.fun.viewerPrefs(p.user).celebrate } } : {}),
      /* Together / apart (B7): set when both people the caller may see are within ~100 m on fresh,
         unpaused fixes; null otherwise. The map may draw one couple marker. */
      ...(deps.fun ? { couple: (() => { try { return deps.fun!.couple(rows, env.locationStaleSec * 1000); } catch (err) { app.log.error(`fun: couple failed: ${(err as Error).message}`); return null; } })() } : {}),
      presence_fault: deps.presenceFault?.() ?? null,
      refused: {
        since_ms: all.since_ms,
        total: mine.reduce((n, x) => n + x.count, 0),
        people: mine,
      },
    };
  });

  app.get<{ Params: { key: string } }>('/api/v1/people/:key', async (req, reply) => {
    const p = gate(req, reply, 'people');
    if (!p) return;
    if (!maySeePerson(p, req.params.key)) return notFound(reply);
    const one = people.one(req.params.key);
    // Configured but with no fix yet is still a 404 here rather than a half
    // person: the UI's list comes from /people, and a direct hit on a key it
    // did not offer should tell you nothing.
    if (!one) return notFound(reply);
    return peopleFor(p, [one])[0];
  });

  app.get<{ Params: { key: string }; Querystring: { day?: string } }>(
    '/api/v1/people/:key/timeline',
    async (req, reply) => {
      const p = gate(req, reply, 'people');
      if (!p) return;
      if (!maySeePerson(p, req.params.key)) return notFound(reply);
      // Defaults to today in the house's timezone so the UI can open the page
      // without first working out what day it is here.
      const day = req.query.day ?? peopleLocalDay(Date.now());
      // A malformed day is a 404, exactly as a malformed camera/day/file is in
      // the footage routes: it names nothing, so there is nothing to report.
      if (!peopleIsDay(day)) return notFound(reply);
      // `truncated` travels with the day: a dense day is thinned to keep the
      // response small, and a track drawn from fewer points than were stored
      // must say so rather than quietly flattening someone's afternoon.
      const { visits, track, truncated } = people.timeline(req.params.key, day, env.tz);
      return { person: req.params.key, day, tz: env.tz, visits, track, truncated };
    },
  );

  /*
   * HISTORY: one person's day as stops and trips (src/history.ts). Gated
   * exactly like /timeline — the `people` surface, then `maySeePerson()`, a
   * malformed day is a 404 — because it is the same data, segmented.
   */
  app.get<{ Params: { key: string }; Querystring: { day?: string } }>(
    '/api/v1/people/:key/history',
    async (req, reply) => {
      const p = gate(req, reply, 'people');
      if (!p) return;
      if (!maySeePerson(p, req.params.key)) return notFound(reply);
      const day = req.query.day ?? peopleLocalDay(Date.now());
      if (!peopleIsDay(day)) return notFound(reply);
      const h = historyDay(people, req.params.key, day, env.tz);
      return { person: req.params.key, day, tz: env.tz, today: peopleLocalDay(Date.now()), keep_days: env.locationKeepDays, ...h };
    },
  );

  /*
   * A day of track points is a few hundred; a month is tens of thousands, and
   * a phone drawing a polyline of those is a locked-up tab. `max` is the
   * caller's hint, `TRACK_MAX` is the ceiling, and `truncated` tells the UI to
   * say "simplified" rather than quietly drawing a lie.
   *
   * The ceiling is imported from people.ts rather than written again here:
   * the store thins to the same number, and two copies of a cap are two
   * numbers that drift.
   */
  app.get<{ Params: { key: string }; Querystring: { from?: string; to?: string; max?: string } }>(
    '/api/v1/people/:key/track',
    async (req, reply) => {
      const p = gate(req, reply, 'people');
      if (!p) return;
      if (!maySeePerson(p, req.params.key)) return notFound(reply);
      const to = req.query.to === undefined ? Date.now() : Number(req.query.to);
      const from = req.query.from === undefined ? to - 86_400_000 : Number(req.query.from);
      if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) {
        return reply.code(400).send({ error: 'from and to must be unix ms, with to after from' });
      }
      const max = Math.min(Math.max(Number(req.query.max ?? 2000) || 2000, 1), TRACK_MAX);
      const out = people.track(req.params.key, from, to, max);
      return { ...out, max, cap: TRACK_MAX };
    },
  );

  /*
   * ASK ONE PHONE TO REPORT ITS OWN POSITION.
   *
   * The only outbound action the Map tab has, and the one place casa WRITES
   * to Home Assistant outside the default-off presence push. Hard rule 1 in
   * docs/design/people.md — "no code path may call any other HA service" —
   * is amended by exactly this one service family, with the argument written
   * down beside the allowlist in people.ts (`LOCATE_SERVICE_PREFIX`): a
   * `notify.mobile_app_*` push cannot actuate anything in the house, it asks
   * a phone to report its own position, and it is reachable only through an
   * allowlist built from config. Signed off by Devon, 2026-11-29, on
   * docs/design/map/proposal.md §7. Nothing else may be added here.
   *
   *   202  { asked: true, next_allowed_ms }
   *   429  { error: 'rate_limited', next_allowed_ms }
   *   404  not a member you may see, or no locate channel for them
   *
   * 202 and not the fix: the phone answers asynchronously through HA's normal
   * state path, so this must not block and must not pretend.
   *
   * The REQUEST BODY IS NOT READ. The member key in the URL selects a service
   * name out of config/people.yaml and nothing else does — the same reasoning
   * as /ingest/location taking the person key from the session.
   */
  app.post<{ Params: { key: string } }>('/api/v1/people/:key/locate', async (req, reply) => {
    const p = gate(req, reply, 'people');
    if (!p) return;
    const key = req.params.key;
    if (!maySeePerson(p, key)) return notFound(reply);
    const r = await people.requestLocation(key);
    /*
     * Audited, but not per-request-flood. A refusal is rare and is always
     * worth a line; an allowed request is routine, so one line carries the
     * running hourly count for that phone rather than a line per tap — the
     * same reasoning that keeps routine /ingest/location out of the log.
     */
    const base = {
      user: p.user, role: p.role, device: p.device, source: 'ui' as const,
      method: 'POST /api/v1/people/:key/locate', target: key,
    };
    if (!r.ok) {
      audit.log({
        ...base,
        decision: 'deny',
        reason: r.reason === 'rate_limited' ? 'rate limited'
          : r.reason === 'no_channel' ? 'no locate channel configured'
            : r.detail ?? 'refused',
      });
      /* A phone that cannot be asked is a 404, the same shape as a member you
         may not see: there is no affordance for it in the UI, so a caller
         reaching it is asking about something that does not exist for them.
         A misconfigured service is the same answer on purpose — the reason is
         in the audit line and the log, not in the response. */
      if (r.reason === 'rate_limited') {
        return reply.code(429).send({ error: 'rate_limited', next_allowed_ms: r.next_allowed_ms });
      }
      return notFound(reply);
    }
    audit.log({
      ...base,
      params: { asked_this_hour: people.locateUsed(key) },
      decision: 'allow',
    });
    return reply.code(202).send({ asked: true, next_allowed_ms: r.next_allowed_ms });
  });

  // ------------------------------------------------------------- places ----
  app.get('/api/v1/places', async (req, reply) => {
    const p = gate(req, reply, 'people');
    if (!p) return;
    /* `badge`: the kind the map draws for it — the editor's kind, else a
       guess from the name (src/fun.ts badgeOf), else null. */
    return { places: people.places().map((q) => ({ ...q, badge: badgeOf(q) })) };
  });

  /*
   * Place writes follow the `people` surface — admin AND member — on Devon's
   * instruction, 2026-11-28: "let Vida add places too". They were admin-only
   * in the first build on my own reasoning, never his.
   *
   * There is deliberately no separate gate left here. A role check with one
   * consumer is the kind that drifts out of step with the policy it is
   * supposed to express, and the surface already answers the question. Every
   * write is still audited with the actor who made it, which is what makes a
   * shared geofence list accountable rather than anonymous.
   */

  /*
   * What a place may be, and why each bound is where it is:
   *
   *   name      1..60 characters. It is a label on a map pin, not a note.
   *   lat/lon   the limits of the coordinate system itself. Anything outside
   *             them is not a point on Earth, and `resolvePlace` would answer
   *             nonsense for every fix from then on.
   *   radius_m  25..20000. Below 25 m is inside GPS noise, so the place would
   *             flap arrived/left all day and fill `place_visits` with
   *             garbage; above 20 km it covers the metro and every point in
   *             the house's life is "at" it.
   */
  const RADIUS_MIN_M = 25;
  const RADIUS_MAX_M = 20_000;
  interface PlaceInput {
    name: string; lat: number; lon: number; radius_m: number; icon: string | null;
  }
  /** The validated fields, or the one-line reason there are none. `base` is
   *  the existing row on a PATCH, so an omitted field means "leave it". */
  const readPlace = (body: any, base?: Place): PlaceInput | string => {
    const name = String(body?.name ?? base?.name ?? '').trim();
    if (name.length < 1 || name.length > 60) return 'name must be 1 to 60 characters';
    const given = (v: unknown, fallback: number | undefined): number =>
      v === undefined || v === null || v === '' ? (fallback ?? NaN) : Number(v);
    const lat = given(body?.lat, base?.lat);
    const lon = given(body?.lon, base?.lon);
    const radius_m = given(body?.radius_m, base?.radius_m);
    if (!Number.isFinite(lat) || lat < -90 || lat > 90) return 'lat must be between -90 and 90';
    if (!Number.isFinite(lon) || lon < -180 || lon > 180) return 'lon must be between -180 and 180';
    if (!Number.isFinite(radius_m) || radius_m < RADIUS_MIN_M || radius_m > RADIUS_MAX_M) {
      return `radius_m must be between ${RADIUS_MIN_M} and ${RADIUS_MAX_M} metres`;
    }
    // A short keyword the UI maps to a glyph. Stripped rather than rejected:
    // it is decoration, and it is also the only free text that reaches a
    // page, so it leaves here as [a-z0-9_-] and nothing else.
    const rawIcon = body?.icon === undefined ? (base?.icon ?? null) : body.icon;
    const icon = rawIcon === null || rawIcon === '' ? null
      : String(rawIcon).replace(/[^a-z0-9_-]/gi, '').slice(0, 32) || null;
    return { name, lat, lon, radius_m, icon };
  };

  app.post<{ Body: any }>('/api/v1/places', async (req, reply) => {
    const p = gate(req, reply, 'people');
    if (!p) return;
    const f = readPlace(req.body);
    if (typeof f === 'string') return reply.code(400).send({ error: f });
    /*
     * `savePlace`, not `upsertPlace`: it answers with the re-resolved people
     * as well as the saved place. Devon drops a place around where he is
     * standing and expects his own card to say "at Work" under his thumb; the
     * extra round-trip the browser would otherwise need is exactly the window
     * in which it shows a stale "Away".
     */
    const saved = people.savePlace(f);
    audit.log({
      user: p.user, role: p.role, device: p.device, source: 'ui',
      method: 'POST /api/v1/places', target: saved.place.id,
      params: { created: f }, decision: 'allow',
    });
    return reply.code(201).send({ place: saved.place, people: peopleFor(p, saved.people) });
  });

  app.patch<{ Params: { id: string }; Body: any }>('/api/v1/places/:id', async (req, reply) => {
    const p = gate(req, reply, 'people');
    if (!p) return;
    const base = people.places().find((x) => x.id === req.params.id);
    if (!base) return notFound(reply);
    const f = readPlace(req.body, base);
    if (typeof f === 'string') return reply.code(400).send({ error: f });
    // Only what actually moved goes into the audit line. "someone updated a place"
    // with no diff is not a record of anything, and this log is the only
    // place a changed geofence is ever written down.
    const changed: Record<string, { from: unknown; to: unknown }> = {};
    for (const k of ['name', 'lat', 'lon', 'radius_m', 'icon'] as const) {
      if (f[k] !== base[k]) changed[k] = { from: base[k], to: f[k] };
    }
    // A place seeded from an HA zone CAN be edited here — renaming or
    // resizing it locally is the point of having our own `places` table — and
    // the edit deliberately does not write back to HA. Hard rule 1: six
    // presence automations key off HA's own zones, and one of them opens a
    // garage door.
    const saved = people.savePlace({ id: base.id, ...f });
    audit.log({
      user: p.user, role: p.role, device: p.device, source: 'ui',
      method: 'PATCH /api/v1/places/:id', target: base.id,
      params: { changed, mirrors_ha_zone: base.ha_zone ?? null }, decision: 'allow',
    });
    return { place: saved.place, people: peopleFor(p, saved.people) };
  });

  app.delete<{ Params: { id: string } }>('/api/v1/places/:id', async (req, reply) => {
    const p = gate(req, reply, 'people');
    if (!p) return;
    const base = people.places().find((x) => x.id === req.params.id);
    if (!base) return notFound(reply);
    if (base.ha_zone) {
      /*
       * It mirrors an HA zone, so the seeder puts it straight back on the
       * next start: the delete would appear to work and then undo itself,
       * which is the worst of the three possible behaviours.
       *
       * Said out loud as a 409 rather than hidden as a 404 — this is not a
       * secrecy question. The caller is an admin who can already see the
       * place and its `ha_zone` in /places; the useful answer is what to do
       * instead.
       */
      audit.log({
        user: p.user, role: p.role, device: p.device, source: 'ui',
        method: 'DELETE /api/v1/places/:id', target: base.id,
        decision: 'deny', reason: `mirrors HA zone ${base.ha_zone}`,
      });
      return reply.code(409).send({
        error: 'mirrors_ha_zone',
        ha_zone: base.ha_zone,
        message: `"${base.name}" mirrors the Home Assistant zone ${base.ha_zone}, and would be re-seeded the next time casa starts. Remove the zone in Home Assistant instead, or rename this place here.`,
      });
    }
    const removed = people.removePlace(base.id);
    audit.log({
      user: p.user, role: p.role, device: p.device, source: 'ui',
      method: 'DELETE /api/v1/places/:id', target: base.id,
      params: { deleted: { name: base.name, lat: base.lat, lon: base.lon, radius_m: base.radius_m } },
      decision: 'allow',
    });
    return { ok: removed.deleted, id: base.id, people: peopleFor(p, removed.people) };
  });

  // ------------------------------------------------------------- ingest ----
  /*
   * Where casa's own iOS app will post the trail.
   *
   * Nothing calls this yet — today's points come from HA's trackers, read
   * in-process. It exists now so the native work has a target that already
   * exists, and so that the swap changes nothing above it.
   *
   * THE PERSON KEY COMES FROM THE SESSION, NEVER FROM THE BODY. A `person`
   * field in the payload is ignored outright. This is the one route in casa
   * where a signed-in member could otherwise write history attributed to
   * somebody else — a fabricated trail for the person whose arrival unlocks
   * the front door — so the authenticated identity is the only input that
   * decides whose row it becomes. The source string is ours to state for the
   * same reason: provenance a caller can choose is not provenance.
   */
  const INGEST_MAX_POINTS = 200;
  /** Older than this is a backfill, not a report. `CASA_LOCATION_BACKFILL_DAYS`
   *  is the sanctioned path for history, and it reads HA's recorder directly. */
  const INGEST_PAST_MS = 30 * 86_400_000;
  /** Below this an epoch is in seconds; above it, milliseconds. A 10-digit ms
   *  value would be 1970, so there is no ambiguity to guess wrong about. */
  const INGEST_SECONDS_CEILING = 1e11;

  /*
   * The app does not exist yet, so this accepts the spellings it is plausibly
   * going to use (`ts_ms`, `ts`, `timestamp`; epoch ms, epoch seconds, or
   * ISO-8601) rather than making the first build of an iOS client a protocol
   * negotiation.
   *
   * A MISSING timestamp is an error, not "now". The store is keyed
   * UNIQUE(person, ts, source), so stamping `now` on a batch uploaded after a
   * day offline would collapse the whole trail onto one instant and keep
   * exactly one point of it.
   */
  const ingestTsOf = (pt: any): number | null => {
    const raw = pt?.ts_ms ?? pt?.ts ?? pt?.timestamp;
    const fromNumber = (n: number) =>
      n < INGEST_SECONDS_CEILING ? Math.round(n * 1000) : Math.round(n);
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return fromNumber(raw);
    if (typeof raw === 'string' && raw.trim() !== '') {
      const n = Number(raw);
      if (Number.isFinite(n) && n > 0) return fromNumber(n);
      const parsed = Date.parse(raw);
      return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
  };
  const ingestNum = (v: unknown): number | null =>
    v === undefined || v === null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v);

  /**
   * WHAT WOKE THE PHONE for this fix: 'burst', 'slc', 'place', or null.
   *
   * Same three rules as the device envelope, for the same reasons. An
   * UNRECOGNISED string is stored as itself rather than flattened — a trigger a
   * newer build invented must show up as a word, not as a hole, or the next
   * cadence question is unanswerable for exactly as long as this server is
   * older than the app. A non-string is null: a number or an object is not a
   * trigger, and coercing one would put `[object Object]` in a column meant to
   * be grouped by. Length-capped because this lands on EVERY row, so an app
   * sending a paragraph would grow the table rather than a single ledger entry.
   *
   * It never fails an ingest and it never drops a point: a bad trigger costs
   * its own value and nothing else.
   */
  const INGEST_TRIGGER_MAX = 32;
  const ingestTrigger = (v: unknown): string | null => {
    if (typeof v !== 'string') return null;
    const t = v.trim();
    return t === '' ? null : t.slice(0, INGEST_TRIGGER_MAX);
  };

  app.post<{ Body: any }>('/api/v1/ingest/location', async (req, reply) => {
    /*
     * TWO KINDS OF CALLER, ONE IDENTITY RULE.
     *
     * A session (a person, or the verification script) is gated on the
     * `people` surface as before. casa's own collector arrives with a device
     * credential instead, and a scoped principal has a role no policy
     * defines, so `gate()` would deny it — correctly, but for the wrong
     * reason. The allowlist in the preHandler hook is what admits it, and it
     * admits it to exactly this URL; by the time we are here, a scoped
     * principal has already proved it is allowed to be here.
     *
     * What does NOT change is where the person comes from. A session's
     * person is its user; a credential's person is the user recorded in
     * `device_creds` when it was minted, server-side. Neither is in the
     * request, and the body's `person` field is still ignored outright.
     */
    const scoped = (req as any).principal?.scopes?.includes(DEVICE_SCOPE) === true;
    const p = scoped ? who(req) : gate(req, reply, 'people');
    if (!p) return;

    /*
     * RATE LIMIT, KEYED PER PRINCIPAL, BEFORE ANYTHING ELSE IS READ.
     *
     * casa had no rate limiting anywhere until the Map tab's `Ask`. With a
     * long-lived credential whose whole job is to POST on a timer, a client
     * stuck in a retry loop can write unboundedly and grow the database with
     * nothing noticing. Per principal so one phone's storm cannot throttle
     * the Home Assistant path for the two members who are still on it.
     *
     * The slot is consumed for every request that gets this far, including
     * one that goes on to 404 or 400: a loop that is refused for some other
     * reason is exactly the loop this is for. 429 with `Retry-After`, and the
     * client's rule is to KEEP THE POINTS and back off — never to drop a
     * batch.
     */
    const limitKey = scoped ? p.sub : `user:${p.user}`;
    const rate = ingestLimit.check(limitKey);
    if (!rate.ok) {
      req.log.warn(
        { user: p.user, via: p.via, used: ingestLimit.usedThisWindow(limitKey) },
        'ingest rate limited',
      );
      return reply
        .code(429)
        .header('retry-after', String(rate.retry_after_sec))
        .send({
          error: 'rate_limited',
          retry_after_sec: rate.retry_after_sec,
          next_allowed_ms: rate.next_allowed_ms,
        });
    }
    ingestLimit.took(limitKey);

    /*
     * Session → person. casa's user names and people.yaml's keys are the same
     * strings today, so the match is direct; if they ever
     * diverge this becomes a `casa_user:` field in people.yaml and a lookup
     * here — never a body parameter.
     *
     * `list()`, not `visibleTo()`: this is your own trail, and whether your
     * role may look at the map is a different question from whether you may
     * report where you are. A user who maps to no person gets a 404 — there
     * is nothing here for them, and saying more would tell them which keys
     * exist.
     */
    const me = people.list().find((c) => c.key === p.user);
    if (!me) {
      audit.log({
        user: p.user, role: p.role, device: p.device, source: 'ui',
        method: 'POST /api/v1/ingest/location', target: 'ingest',
        decision: 'deny', reason: 'no person is configured for this user',
      });
      return notFound(reply);
    }

    const body: any = req.body ?? {};
    // `{points:[...]}` is what the app will send after a period offline; a
    // bare point is the convenient shape for a single live fix and for a
    // one-line curl during the native build.
    const given: any[] | null = Array.isArray(body.points)
      ? body.points
      : (body && typeof body === 'object' && body.lat !== undefined ? [body] : null);
    /*
     * A batch may now carry ONLY decision events (drive-detection,
     * 2026-11-30): a drive whose burst never started can have no new points
     * at all, and its refusals are exactly what has to arrive. Everything
     * else about the 400 is unchanged — no points AND no events is still a
     * malformed body, so an older client sees byte-identical behaviour.
     */
    const hasEvents = Array.isArray(body.events) && body.events.length > 0;
    if ((!given || given.length === 0) && !hasEvents) {
      return reply.code(400).send({ error: 'points[] or a single point with lat and lon is required' });
    }
    const raw: any[] = given ?? [];
    if (raw.length > INGEST_MAX_POINTS) {
      // 413 rather than a silent truncation: the app has to know the batch did
      // not land, or it will drop the tail of a day's trail and never retry.
      return reply.code(413).send({ error: 'too_many_points', max: INGEST_MAX_POINTS, sent: raw.length });
    }

    const now = Date.now();
    /*
     * The newest point we already hold, carried forward through the batch so
     * each fix is judged against the one before it rather than against the
     * state of the table when the request started. `implausibleFix` needs a
     * predecessor and a batch supplies its own after the first point.
     */
    let prev = people.lastPoint(me.key);
    const results = raw.map((pt) => {
      const lat = Number(pt?.lat);
      const lon = Number(pt?.lon);
      if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
        return { stored: false, place_id: null, reason: 'bad_lat' };
      }
      if (!Number.isFinite(lon) || lon < -180 || lon > 180) {
        return { stored: false, place_id: null, reason: 'bad_lon' };
      }
      const ts = ingestTsOf(pt);
      if (ts === null) return { stored: false, place_id: null, reason: 'missing_timestamp' };
      /*
       * THE STORE'S future bound, imported rather than restated here.
       *
       * This route carried its own `INGEST_FUTURE_MS` of 24 hours while
       * `people.ingest()` refused anything past five minutes, so every point
       * in between passed the route and was refused by the store: the
       * route's bound was unreachable, and its justification (a flight
       * crossing time zones) was wrong anyway, because these are epoch
       * timestamps and crossing a zone does not change an epoch. One number,
       * defined beside the refusal it mirrors.
       */
      if (ts > now + FUTURE_TOLERANCE_MS) return { stored: false, place_id: null, reason: 'timestamp_in_future' };
      if (ts < now - INGEST_PAST_MS) return { stored: false, place_id: null, reason: 'timestamp_too_old' };
      const accuracy = ingestNum(pt?.accuracy);
      /*
       * IMPLAUSIBLE FIXES ARE REFUSED, NOT SMOOTHED.
       *
       * A fix that cannot be reached from the previous one, a 10 km accuracy
       * circle, or 0,0 — none of these is a position, and storing one means
       * the map asserts it and the derivation walks through it. Every refusal
       * is counted below, which is the half that makes this a filter rather
       * than a paper-over.
       */
      const bad = implausibleFix(prev, { ts, lat, lon, accuracy });
      if (bad) return { stored: false, place_id: null, reason: bad };
      // One bad reading does not fail the batch: an offline phone's upload is
      // the one thing that must not be all-or-nothing.
      const out = people.ingest({
        person: me.key,
        ts_ms: ts,
        lat,
        lon,
        accuracy,
        speed: ingestNum(pt?.speed),
        course: ingestNum(pt?.course),
        battery: ingestNum(pt?.battery) === null ? null : Math.round(Number(pt.battery)),
        source: 'casa:ios',
        /* PROVENANCE, NOT INPUT. It is written to the row and counted on the
           Lab card; nothing upstream of here or downstream of the INSERT reads
           it. In particular it is NOT part of the plausibility check above and
           not part of the throttle inside `people.ingest()` — the day a
           trigger changes what gets kept, the measurement is perturbing the
           thing it is measuring. */
        trigger: ingestTrigger(pt?.trigger),
        /* Which burst captured it, epoch seconds. Provenance, like trigger:
           not part of plausibility, the throttle, or anything downstream. */
        burst: burstIdOf(pt?.burst),
      });
      // Only a point that is now IN the store becomes the next predecessor.
      // A throttled fix is a real reading that was simply not worth a row, so
      // it counts too; a refused one must not, or one bad coordinate would
      // make every honest fix after it look like a teleport.
      if (out.stored || out.reason === 'throttled') {
        if (!prev || ts >= prev.ts) prev = { ts, lat, lon, accuracy };
      }
      return out.reason
        ? { stored: out.stored, place_id: out.place_id, reason: out.reason }
        : { stored: out.stored, place_id: out.place_id };
    });

    const stored = results.filter((r) => r.stored).length;
    /* The phone was heard from (ignored by the store while paused). Home
       Assistant's stale timer runs on this, not on the last stored point. */
    people.noteContact(me.key, now);
    /*
     * EVERY REFUSED FIX IS COUNTED AND REACHES THE SCREEN.
     *
     * Devon's standing rule: "I would rather they not fire if there's an
     * issue so that we could see issues with the system." A silent filter is
     * a paper-over — the trail looks fine, the phone looks fine, and nobody
     * learns that a clock is wrong. `refusedFixes` keeps a rolling day per
     * person and `GET /api/v1/people` puts it on the wire, where the Map
     * tab's fault bar says so in words.
     *
     * `throttled` and `duplicate` are dropped inside `note()`: they are the
     * normal case for a phone that reports constantly, and counting them
     * would leave the bar amber for ever, which is how an alarm stops
     * meaning anything.
     */
    for (const r of results) refusedFixes.note(me.key, r.reason ?? '');
    const refused = results.filter((r) => isIngestFault(r.reason)).length;
    /*
     * AND WHAT THE PHONE SAID ABOUT ITSELF — recorded here, AFTER every point
     * has been offered to the store.
     *
     * The order is the requirement, not a preference: the points are the
     * payload and this is a footnote on them, so a batch whose envelope is
     * garbage must still store its trail. `parseEnvelope` cannot throw and
     * answers null for anything that is not an object — which is also the
     * ordinary case for the Home-Assistant-sourced path, where there is no
     * envelope at all and nothing here does anything. The try/catch is the
     * belt to that braces: nothing about a diagnostic may ever cost a fix.
     *
     * Keyed by the CREDENTIAL, not by the body: `p.sub` for the collector and
     * the session's device for a browser. A `device` field in the payload would
     * be a client naming itself, which is the same non-provenance as the body's
     * `person` field two screens up.
     */
    let envelope: ReturnType<typeof parseEnvelope> = null;
    try {
      envelope = parseEnvelope(body.device);
      envelopes.note(me.key, scoped ? p.sub : p.device ?? null, envelope, now);
    } catch { /* unreachable by construction; see src/collector.ts rule 2 */ }
    /*
     * AND THE DECISIONS, PERSISTED — also after the points, for the same
     * reason. Unlike the envelope these are kept in `collector_events`, because
     * the question they answer ("why did no burst start at 15:32?") is asked
     * the next morning, not within the hour. Keyed by the credential like the
     * envelope; held to the same clock bounds as a point. A batch with no
     * `events` key gets no `events` key back, so an older client's response is
     * unchanged.
     */
    let eventsOut: { received: number; stored: number; refused: number } | null = null;
    /* Paused: decision events carry coordinates, so they are dropped like
       the points — counted as received, none stored. */
    if (body.events !== undefined && people.isPaused(me.key)) {
      eventsOut = { received: Array.isArray(body.events) ? body.events.length : 0, stored: 0, refused: 0 };
    } else if (body.events !== undefined) {
      try {
        const parsed = parseEvents(body.events, now, FUTURE_TOLERANCE_MS, INGEST_PAST_MS);
        const stored = people.recordCollectorEvents(
          me.key, scoped ? p.sub : p.device ?? null, parsed.events, now);
        eventsOut = {
          received: Array.isArray(body.events) ? body.events.length : 0,
          stored,
          refused: parsed.refused + parsed.truncated,
        };
      } catch (err) {
        /* A diagnostic must never cost a point — but it must not vanish
           either. Logged, and the response says nothing was stored. */
        req.log.warn({ err: String(err) }, 'collector events not recorded');
        eventsOut = { received: Array.isArray(body.events) ? body.events.length : 0, stored: 0, refused: 0 };
      }
    }
    /*
     * PHONE HEALTH: every contact answers any outstanding check-in probe, and
     * a new build's envelope carries its health. AFTER the points and the
     * events are stored: a contact while held is a confirmation ("still
     * there"), so an exit edge in this same batch must already have ended the
     * hold (src/phone-health.ts KEEP_UP_MS). Check-ins are read even while
     * paused (they carry no coordinates); nothing here can cost a point.
     */
    if (deps.phoneHealth) {
      try {
        const checkins = parseEvents(body.events, now, FUTURE_TOLERANCE_MS, INGEST_PAST_MS).events
          .filter((e) => e.kind === 'checkin').map((e) => ({ ref: e.ref }));
        deps.phoneHealth.noteContact(me.key, envelope, checkins, now);
      } catch (err) { req.log.warn({ err: String(err) }, 'phone health not recorded'); }
    }
    /*
     * Routine ingest is NOT audited.
     *
     * A phone reporting every few minutes is roughly five hundred rows a day,
     * which would push every real event out of the last-100 window the audit
     * view reads — an audit log nobody can read is not an audit log. Anything
     * unusual is still recorded, and the points themselves are the record of
     * what was written.
     */
    /*
     * ...and a FAULT is: this line used to fire whenever `stored` was short
     * of `received`, which was fine while nothing called this route and
     * floods the log the moment something does. A phone draining a backlog
     * re-sends points it already sent and a parked phone reports the same
     * place over and over, so `duplicate` and `throttled` are the normal
     * case, and a line per batch about them would push every real event out
     * of the last-100 window the audit view reads.
     */
    if (refused > 0) {
      const reasons = [...new Set(results.map((r) => r.reason).filter(isIngestFault))];
      audit.log({
        user: p.user, role: p.role, device: p.device, source: 'ui',
        method: 'POST /api/v1/ingest/location', target: me.key,
        params: { received: results.length, stored, refused, reasons }, decision: 'deny',
        reason: `${refused} of ${results.length} points refused`,
      });
    }
    return eventsOut === null
      ? { person: me.key, received: results.length, stored, refused, results }
      : { person: me.key, received: results.length, stored, refused, results, events: eventsOut };
  });

  // -------------------------------------------------------------- tiles ----
  /*
   * The map's own pixels. See src/tiles.ts for why they are proxied at all —
   * in one line: a direct tile URL hands a third party a live feed of where
   * this household is looking at a map.
   *
   * Registered as `:y` with the `.png` stripped here rather than as `:y.png`.
   * Both spellings work in the router; one fewer router feature in the path of
   * the only route in this app that turns URL integers into a filesystem path
   * is worth the one line. Validation lives in `parseTile`, which is pure and
   * has its own tests.
   */
  const serveTile = (layer: TileLayer) => async (
    req: FastifyRequest<{ Params: { z: string; x: string; y: string } }>,
    reply: FastifyReply,
  ) => {
    const p = gate(req, reply, 'people');
    if (!p) return;
    const t = parseTile(req.params.z, req.params.x, req.params.y.replace(/\.(png|jpg)$/, ''));
    // Not a tile that can exist. 404, like every other unknown thing.
    if (!t) return notFound(reply);
    const tile = await getTile(t, layer);
    // Upstream failed AND nothing was cached: a broken dependency, not a
    // missing resource. The map leaves a hole and the next pan retries.
    if (!tile) return reply.code(502).send({ error: 'tile_unavailable' });
    // Headers (private, a month, immutable, ETag) live beside the cache in
    // src/tiles.ts so the perf harness serves exactly what production does.
    const h = tileHeaders(tile, layer);
    if (notModified(req.headers['if-none-match'], h.etag!)) return reply.code(304).headers(h).send();
    return reply.code(200).headers(h).send(tile.body);
  };
  /* How big the tile cache is, its cap, and how the last warm went. */
  app.get('/api/v1/tiles/status', async (req, reply) => {
    const p = gate(req, reply, 'people');
    if (!p) return;
    return tileCacheStatus();
  });
  app.get<{ Params: { z: string; x: string; y: string } }>('/api/v1/tiles/:z/:x/:y', serveTile('map'));
  // Aerial imagery (Esri World Imagery) for the Satellite toggle.
  app.get<{ Params: { z: string; x: string; y: string } }>('/api/v1/tiles/sat/:z/:x/:y', serveTile('sat'));
  // Street names over the satellite picture, requested only when zoomed right in.
  app.get<{ Params: { z: string; x: string; y: string } }>('/api/v1/tiles/lbl/:z/:x/:y', serveTile('lbl'));

  /*
   * Vector tiles from local PMTiles archives: the map-next prototype
   * (src/vectiles.ts, docs/map-next.md). Same gate as the raster tiles.
   * Nothing is fetched from anywhere: a tile no archive holds is 204
   * (MapLibre draws it empty) and the client falls back to raster there.
   */
  app.get('/api/v1/tiles/vec/meta', async (req, reply) => {
    const p = gate(req, reply, 'people');
    if (!p) return;
    return vectorMeta();
  });
  app.get<{ Params: { z: string; x: string; y: string } }>('/api/v1/tiles/vec/:z/:x/:y', async (req, reply) => {
    const p = gate(req, reply, 'people');
    if (!p) return;
    const t = parseTile(req.params.z, req.params.x, req.params.y.replace(/\.(mvt|pbf)$/, ''));
    if (!t) return notFound(reply);
    let tile;
    try { tile = await getVectorTile(t); } catch (e) {
      // A damaged archive is a fault to see, not an empty map.
      return reply.code(500).send({ error: 'vector_archive_failed', reason: (e as Error).message });
    }
    const cache = 'private, max-age=604800';
    if (!tile) return reply.code(204).header('cache-control', cache).send();
    if (notModified(req.headers['if-none-match'], tile.etag)) return reply.code(304).header('etag', tile.etag).header('cache-control', cache).send();
    reply.header('content-type', 'application/vnd.mapbox-vector-tile').header('cache-control', cache).header('etag', tile.etag).header('x-tile-source', tile.archive);
    if (tile.gzip) {
      // Stored gzipped; every browser accepts that. Anything that does not gets it unpacked.
      if (/\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''))) return reply.header('content-encoding', 'gzip').header('vary', 'accept-encoding').send(tile.body);
      return reply.header('vary', 'accept-encoding').send(gunzipSync(tile.body));
    }
    return reply.send(tile.body);
  });
  const serveMapAsset = (path: string | null, type: string) => async (reply: FastifyReply) => {
    if (!path || !(await fileExists(path))) return notFound(reply);
    return reply.code(200).header('content-type', type).header('cache-control', 'private, max-age=604800').send(await readFile(path));
  };
  app.get<{ Params: { stack: string; range: string } }>('/api/v1/tiles/vec/glyphs/:stack/:range', async (req, reply) => {
    const p = gate(req, reply, 'people');
    if (!p) return;
    return serveMapAsset(assetPath('glyphs', req.params.stack, req.params.range.replace(/\.pbf$/, '')), 'application/x-protobuf')(reply);
  });
  app.get<{ Params: { name: string } }>('/api/v1/tiles/vec/sprite/:name', async (req, reply) => {
    const p = gate(req, reply, 'people');
    if (!p) return;
    const n = req.params.name;
    return serveMapAsset(assetPath('sprite', n), n.endsWith('.png') ? 'image/png' : 'application/json')(reply);
  });
}

function pick(attrs: Record<string, unknown> | undefined, keys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of keys) if (attrs && attrs[k] !== undefined) out[k] = attrs[k];
  return out;
}


