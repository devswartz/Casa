import type { FastifyInstance } from 'fastify';
import { env, loadFeatured, loadHouse } from './config.js';
import type { Policy } from './policy.js';
import { canRead, canSurface, canWrite, domainOf, filterStates } from './policy.js';
import { hasFreshStepUp, type Principal } from './auth.js';
import type { Audit } from './audit.js';
import type { HaClient } from './ha.js';
import type { Push } from './push.js';
import type { Chat } from './chat.js';
import { frigate, jellyfin, prometheus, proxyBytes, proxyRange, proxyStream, sure } from './upstreams.js';
import { footageDay, footageDays, knownCamera, previewUrl, validDay } from './footage.js';
import { PANEL_SURFACE, labDetail, labOverview } from './lab.js';
import { moneyOverview } from './money.js';
import { appDetail, appsOverview } from './apps.js';
import { signedPath, signedUrl, verify } from './sign.js';
import { climateDetail, vacuumDetail } from './thing.js';
import { archiveClips, archiveDays, archivePath, sendArchiveFile, thumbPath, warmThumbs } from './archive.js';

export interface Deps {
  policy: Policy;
  audit: Audit;
  ha: HaClient;
  push: Push;
  chat: Chat;
}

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
 * What the thing IS, not what domain it lives in.
 *
 * Several lights in this house are wired as `switch` entities, so keying the
 * icon off the domain put a power symbol on half the lamps. HA gives three
 * usable signals, in descending reliability: the entity's own mdi icon, its
 * device_class, and failing those the name.
 */
const MDI_ICON: Record<string, string> = {
  'mdi:lightbulb': 'lightbulb', 'mdi:ceiling-light': 'lightbulb',
  'mdi:coach-lamp': 'lightbulb', 'mdi:candle': 'lightbulb',
  'mdi:floor-lamp': 'lightbulb', 'mdi:lamp': 'lightbulb',
  'mdi:hearth': 'local_fire_department', 'mdi:radiator': 'mode_heat',
  'mdi:fan': 'mode_fan', 'mdi:sofa': 'weekend', 'mdi:television': 'tv', 'mdi:power-plug': 'outlet',
};
const NAME_ICON: Array<[RegExp, string]> = [
  [/\b(lights?|lamps?|candles?|sconces?|chandeliers?)\b/i, 'lightbulb'],
  [/\bfan\b/i, 'mode_fan'],
  [/\b(tv|television)\b/i, 'tv'],
  [/\b(hearth|heat)\b/i, 'local_fire_department'],
  [/\b(plug|outlet)\b/i, 'outlet'],
];
const DOMAIN_ICON: Record<string, string> = {
  light: 'lightbulb', switch: 'power_settings_new', fan: 'mode_fan',
  climate: 'thermostat', lock: 'lock', cover: 'garage', media_player: 'tv',
  vacuum: 'cleaning_services', script: 'bolt', scene: 'bolt',
};

const COLOUR_MODES = ['hs', 'rgb', 'rgbw', 'rgbww', 'xy'];
function supportsBrightness(attrs: Record<string, unknown> | undefined): boolean {
  const modes = (attrs?.supported_color_modes as string[] | undefined) ?? [];
  return modes.some((m) => m === 'brightness' || m === 'color_temp' || COLOUR_MODES.includes(m));
}
function supportsColour(attrs: Record<string, unknown> | undefined): boolean {
  const modes = (attrs?.supported_color_modes as string[] | undefined) ?? [];
  return modes.some((m) => COLOUR_MODES.includes(m));
}

function iconFor(entityId: string, attrs: Record<string, unknown> | undefined): string {
  const mdi = typeof attrs?.icon === 'string' ? attrs.icon : '';
  if (mdi && MDI_ICON[mdi]) return MDI_ICON[mdi]!;
  const name = String(attrs?.friendly_name ?? entityId);
  for (const [re, ic] of NAME_ICON) if (re.test(name)) return ic;
  const dc = typeof attrs?.device_class === 'string' ? attrs.device_class : '';
  if (dc === 'outlet') return 'outlet';
  return DOMAIN_ICON[domainOf(entityId)] ?? 'bolt';
}

export function registerRoutes(app: FastifyInstance, deps: Deps): void {
  const { policy, audit, ha, push, chat } = deps;
  const featured = new Set(loadFeatured());
  const who = (req: any) => req.principal as Principal;

  const gate = (req: any, reply: any, surface: string): Principal | null => {
    const p = who(req);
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
  };

  // ------------------------------------------------------------- cameras ---
  app.get('/api/v1/cameras', async (req, reply) => {
    const p = gate(req, reply, 'cameras');
    if (!p) return;
    if (!frigate.enabled()) return [];
    const all = await frigate.cameras();
    return all
      .filter((c) => canRead(policy, p.role, `camera.${c}`).allow)
      .map((c) => ({
        name: c,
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
          // Endless by nature, so it is piped rather than buffered, and the
          // quality is a query the page asks for: a phone on cellular wants
          // fewer, smaller frames than a laptop on the LAN.
          const fps = Math.min(Math.max(Number(req.query.fps ?? 6) || 6, 1), 15);
          const h = Math.min(Math.max(Number(req.query.h ?? 720) || 720, 240), 1080);
          const live = await proxyStream(frigate.liveUrl(id, fps, h), reply as never);
          if (!live.body) return reply.code(live.status).send();
          return reply
            .code(live.status)
            .header('content-type', live.contentType)
            .header('cache-control', 'no-store')
            .send(live.body);
        }
        case 'thumb': upstream = frigate.eventSnapshotUrl(id); break;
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
  const LAB_ACTIONS = [
    {
      entity_id: HOUSE.agent_script ?? '',
      service: 'turn_on',
      label: 'Start an agent',
      icon: 'bolt',
      // What actually happens, in one line, because the button fires a real
      // Claude Code session on CT105 that then waits to be connected to.
      sub: 'Opens a Claude Code session on claude-agent, ready for remote control',
    },
  ];

  app.get('/api/v1/lab', async (req, reply) => {
    const p = gate(req, reply, 'metrics');
    if (!p) return;
    const actions = LAB_ACTIONS.filter(
      (a) => ha.states.has(a.entity_id) && canWrite(policy, p.role, a.entity_id).allow,
    );
    if (!prometheus.enabled()) return { panels: [], actions, generated: Date.now() };
    // The Jellyfin panel rides on the `media` surface, so someone with metrics
    // but not media simply does not get that card.
    const out = await labOverview((surface) => canSurface(policy, p.role, surface).allow);
    return { ...out, actions };
  });

  app.get<{ Params: { panel: string } }>('/api/v1/lab/:panel', async (req, reply) => {
    const p = gate(req, reply, PANEL_SURFACE[req.params.panel] ?? 'metrics');
    if (!p) return;
    // Every panel but Jellyfin is Prometheus-backed.
    if (!prometheus.enabled() && req.params.panel !== 'media') return notFound(reply);
    const d = await labDetail(req.params.panel);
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
    if (!prometheus.enabled()) return { apps: [], generated: Date.now() };
    return appsOverview();
  });

  app.get<{ Params: { app: string } }>('/api/v1/apps/:app', async (req, reply) => {
    const p = gate(req, reply, 'apps');
    if (!p) return;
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
    return moneyOverview();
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

  // ------------------------------------------------------------- devices ---
  app.post<{ Body: { token?: string; name?: string } }>('/api/v1/devices', async (req, reply) => {
    const p = who(req);
    const token = String(req.body?.token ?? '');
    if (!/^[0-9a-fA-F]{64,200}$/.test(token)) {
      return reply.code(400).send({ error: 'a hex APNs device token is required' });
    }
    push.register(p.user, token, req.body?.name);
    audit.log({
      user: p.user, role: p.role, device: p.device, source: 'ui',
      method: 'POST /api/v1/devices', decision: 'allow',
      params: { name: req.body?.name ?? null },
    });
    return { ok: true, apns_configured: push.configured() };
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
}

function pick(attrs: Record<string, unknown> | undefined, keys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of keys) if (attrs && attrs[k] !== undefined) out[k] = attrs[k];
  return out;
}

