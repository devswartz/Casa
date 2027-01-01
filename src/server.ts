import Fastify from 'fastify';
import { WebSocketServer, type WebSocket as WS } from 'ws';
import { env, loadPolicy, loadUsers } from './config.js';
import { Audit } from './audit.js';
import { HaClient, type HaState } from './ha.js';
import { awayRefusal, presetFailure, upstreamDetail } from './climate-confirm.js';
import { AuthError, bearerFrom, hasFreshStepUp, verifyToken, type Principal } from './auth.js';
import {
  FLOW, SESSION_TTL_SEC, SID, Sessions, clearCookie, readCookie, sameState, setCookie,
} from './session.js';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { canRead, canSurface, canWrite, domainOf, filterStates, serviceData } from './policy.js';
import { registerRoutes, surfaceGate } from './routes.js';
import { startTileKeeper } from './tiles.js';
import { warmAllThumbs } from './archive.js';
import { frigateStorage } from './frigate-storage.js';
import { Push } from './push.js';
import { Chat } from './chat.js';
import { People, loadPeople } from './people.js';
import { HaMqttPublisher, haMqttConfigFromEnv, stableClientId } from './ha-mqtt.js';
import { CRED_PREFIX, DeviceCreds, denyScoped, devicePrincipal } from './devicecreds.js';
import { assetVersion, serveStatic } from './static.js';
import { MapNudge, fanOut } from './nudge.js';
import { PlaceAlerts, alertConfig } from './place-alerts.js';
import { HaNotify, NOTIFY_PATH } from './ha-notify.js';
import { Maint, type MaintMode, parseEventTokens } from './maint.js';
import { EVENTS_PATH, registerMaintRoutes } from './maint-routes.js';
import { Docs, parseRoots } from './docs.js';
import { registerDocsRoutes } from './docs-routes.js';
import { Library } from './library.js';
import { registerLibraryRoutes } from './library-routes.js';
import { IMessage } from './imessage.js';
import { imessageSocket, registerIMessageRoutes } from './imessage-routes.js';
import { readBBConfig } from './imessage-bb.js';
import { isAgentLibraryPath, registerLibraryAgentRoutes } from './library-agent.js';
import { ImageGen } from './imagegen.js';
import { isAgentImagegenPath, registerImagegenRoutes } from './imagegen-routes.js';
import { Harness } from './harness.js';
import { isAgentHarnessPath, registerHarnessRoutes } from './harness-routes.js';
import { isAgentWakePath, registerWakeAgentRoutes } from './wake-agent.js';
import { MachineLocks } from './machine-lock.js';
import { isAgentLockPath, registerLockRoutes } from './machine-lock-routes.js';
import { isAgentVaultPath, registerVaultRoutes } from './vault-routes.js';
import { parseVaultConfig, Vault } from './vault.js';
import { VaultOwned } from './vault-owned.js';
import { parseRecipients } from './maint-kinds.js';
import { registerPlaceAlertRoutes } from './place-alerts-routes.js';
import { Kitchen } from './kitchen.js';
import { registerKitchenRoutes, registerKitchenShare } from './kitchen-routes.js';
import { browserFetcher, ytDlpReader } from './kitchen-add.js';
import { claudeRecipeLlm } from './kitchen-import.js';
import { claudeCleanupLlm, claudeImageClassifier } from './kitchen-crouton.js';
import Anthropic from '@anthropic-ai/sdk';
import { Receipts } from './receipts.js';
import { registerReceiptRoutes, type SureTxn } from './receipts-routes.js';
import { claudeReceiptLlm } from './receipts-extract.js';
import { Intake } from './receipts-intake.js';
import { dkimVerifier } from './dkim.js';
import { frigate, sure } from './upstreams.js';
import { KitchenCatalog } from './kitchen-catalog.js';
import { Spotify, TokenStore } from './spotify.js';
import { registerSpotifyRoutes, SPOTIFY_CALLBACK_PATH } from './spotify-routes.js';
import { MusicPrefs, MusicZones } from './music-zones.js';
import { MusicHolds, MusicRooms } from './music-rooms.js';
import { registerMusicRoutes } from './music-routes.js';
import { MusicBrowse, forPipe, registerMusicBrowseRoutes } from './music-browse.js';
import { claudeNormalizeLlm, normalizePending } from './kitchen-normalize.js';
import { AlexaMirrors, parseAlexaLists } from './kitchen-alexa.js';
import { Messages } from './messages.js';
import { registerMessageRoutes } from './messages-routes.js';
import { LiveActivities } from './live.js';
import { registerLiveRoutes } from './live-routes.js';
import { PersonAccents } from './person-accent.js';
import { Avatars } from './avatars.js';
import { ClaudeHub, ClaudeStore, authenticateRunner, claudeAvailableFor, parseRunners, parseWake } from './claude.js';
import { probeDirect, sendWakeDirect } from './wol.js';
import { registerClaudeRoutes } from './claude-routes.js';
import { loadBuildInfo } from './build-info.js';
import { DriveSummaries } from './drive-summary.js';
import { registerDriveSummaryRoutes } from './drive-summary-routes.js';
import { SmartAlerts } from './smart-alerts.js';
import { PhoneHealth } from './phone-health.js';
import { Fun } from './fun.js';
import { registerFunRoutes } from './fun-routes.js';
import { Wrapped } from './wrapped.js';
import { registerWrappedRoutes } from './wrapped-routes.js';
import { registerSmartAlertRoutes } from './smart-alerts-routes.js';
import { PetFind } from './pet-find.js';
import { registerPetFindRoutes } from './pet-find-routes.js';
import { TractiveHistory, trackerIdOf } from './tractive-history.js';
import { heartbeat } from './heartbeat.js';
import { readFileSync } from 'node:fs';
import YAML from 'yaml';
import { BuildStore, parseBuildsConfig } from './builds.js';
import { isAgentBuildsRead, isBuildEventsPath, readSecret, registerBuildsRoutes } from './builds-routes.js';

const policy = loadPolicy();
const users = loadUsers();
const audit = new Audit(env.dataDir);

const app = Fastify({
  logger: {
    level: process.env.CASA_LOG_LEVEL ?? 'info',
    serializers: {
      // Tokens travel in the query string in two places an <img> or a
      // WebSocket cannot send a header, and the request log would otherwise
      // keep them in plain text long after they were useful.
      req(req: any) {
        const url = String(req.url ?? '').replace(
          /([?&](?:access_token|sig|t)=)[^&]*/gi,
          '$1<redacted>',
        );
        return { method: req.method, url, host: req.headers?.host, remoteAddress: req.ip };
      },
    },
  },
  trustProxy: true,
});

const ha = new HaClient(env.haUrl, env.haToken, (m) => app.log.info(m), env.fixtureFile);
const push = new Push(env.dataDir);
const chat = new Chat(env.dataDir);
/*
 * The collector's credentials. Its own table in the same casa.db, and the
 * only thing in this process that can mint one is POST /api/v1/devices,
 * inside an authenticated session, for a member whose roster entry says
 * `collector: casa`. See src/devicecreds.ts for what it may reach.
 */
const creds = new DeviceCreds(env.dataDir);
/*
 * Location history. Constructed here and started below, after ha.start().
 *
 * It owns its own tables in the same casa.db every other module uses, and it
 * READS Home Assistant — one subscription to the already-filtered in-process
 * state cache. It never calls an HA service: six presence automations key off
 * `person.*`, one of which opens the garage door, so HA stays authoritative
 * for presence and casa keeps only the history HA throws away after 10 days.
 */
const people = new People(env.dataDir, loadPeople(env.peoplePath), ha, (m) => app.log.info(m));
/* Each member's accent colour (src/person-accent.ts): one row per person in
   casa.db, shared by every device. */
const personAccents = new PersonAccents(env.dataDir);
/* Photo avatars (src/avatars.ts): files under data/avatars (gitignored; the
   repo is public), served only through the authed /people/:key/photo. */
const avatars = new Avatars(env.dataDir);
/*
 * Casa -> Home Assistant presence over MQTT discovery (src/ha-mqtt.ts,
 * docs/ha-location-source.md). OFF unless CASA_HA_MQTT=on; the broker login
 * lives in /opt/casa/.env only. A paused or stale person is published as
 * UNAVAILABLE, never as a made-up home/not_home.
 */
const haMqttCfg = haMqttConfigFromEnv();
/* Stable per install (kept in the data dir), so a restart resumes the MQTT
   session and the broker's delayed Will is cancelled. See src/ha-mqtt.ts. */
if (haMqttCfg.enabled && !haMqttCfg.clientId) haMqttCfg.clientId = stableClientId(env.dataDir);
const haMqtt = new HaMqttPublisher(haMqttCfg, people, (m) => app.log.info(m));
/*
 * The maintenance layer, Phase 0/1 (src/maint.ts, docs/maintenance-layer.md):
 * one durable event log, the direct lane through the same APNs path, grouped
 * maintenance cases, the lock deadline and heartbeat watch in a 15 s tick.
 * CASA_MAINT=live|shadow|off (default shadow: no agent exists yet).
 */
const maintMode: MaintMode = (['live', 'shadow', 'off'] as const).find((m) => m === process.env.CASA_MAINT) ?? 'shadow';
const maintRecipients = parseRecipients(process.env.CASA_MAINT_RECIPIENTS);
const eventTokens = parseEventTokens(process.env.CASA_EVENT_TOKENS);
const maint = new Maint({
  dataDir: env.dataDir,
  push,
  users: () => users.map((u) => u.user),
  admin: process.env.CASA_MAINT_ADMIN || 'devon',
  mode: maintMode,
  recipients: maintRecipients.map,
  tz: env.tz,
  /* §7.5: unknown, paused or stale counts as NOT home (the shorter deadline). */
  someoneHome: () => {
    const now = Date.now();
    let known = false;
    for (const p of people.list().filter((x) => !!x.ha_person)) {
      if (people.isPaused(p.key, now)) continue;
      const pr = people.presence(p.key);
      if (!pr || pr.gap) continue;
      const fresh = now - pr.fix_ts < (pr.held ? 12 * 3_600_000 : 3_600_000);
      if (!fresh) continue;
      known = true;
      if (pr.home) return true;
    }
    return known ? false : null;
  },
  /* Break-glass (Devon's decision 5): the HA companion app, only for "Casa could not deliver". */
  breakGlass: async (title, message) => {
    const svc = process.env.CASA_BREAKGLASS_SERVICE ?? 'notify.mobile_app_devons_iphone';
    const [domain, service] = svc.split('.');
    if (!domain || !service) return { ok: false, detail: `CASA_BREAKGLASS_SERVICE "${svc}" is not domain.service` };
    try {
      const r = await ha.callService(domain, service, { title, message });
      return { ok: r.status >= 200 && r.status < 300, detail: `HA ${svc}: ${r.status}` };
    } catch (e) {
      return { ok: false, detail: `HA ${svc}: ${(e as Error).message}` };
    }
  },
  log: (m) => app.log.info(m),
});
for (const prob of [...maintRecipients.problems, ...eventTokens.problems]) app.log.error(prob);
/* HA → Casa over the LAN broker (§2.3): survives a WAN drop. */
haMqtt.addIngest('casa/ingest/ha', (payload) => { void maint.ingestMqtt(payload); });
/*
 * Arrival/departure pushes for saved places. Reads the visit machine above
 * through People.alertView() and sends through the one APNs channel. Every
 * preference defaults off; see src/place-alerts.ts for the four gates.
 */
/* The Map's fun set (status, streaks, weekly recap, homecomings): see
   src/fun.ts. Opt-in pushes use the place-alerts mode and quiet hours. */
const fun: Fun = new Fun({
  dataDir: env.dataDir,
  tz: env.tz,
  mode: env.placeAlerts,
  people,
  viewers: () => users.map((u) => ({ user: u.user, role: u.role, surfaceAllowed: canSurface(policy, u.role, 'people').allow })),
  quietOf: (v) => placeAlerts.quiet(v),
  push,
  log: (m) => app.log.info(m),
});
const placeAlerts = new PlaceAlerts({
  dataDir: env.dataDir,
  mode: env.placeAlerts,
  tz: env.tz,
  cfg: alertConfig(env.locationMinDwellSec),
  people,
  /* Arrivals fire on the first confident fix inside (Devon, 2026-12-07);
     "confidently outside" for the re-arm uses the visit machine's margin. */
  early: { exitMarginM: env.locationExitMarginM },
  cheer: (person, placeId, arrivedMs, viewer): string | null => fun.cheer(person, placeId, arrivedMs, viewer),
  viewers: () => users.map((u) => ({ user: u.user, role: u.role, surfaceAllowed: canSurface(policy, u.role, 'people').allow })),
  push,
  log: (m) => app.log.info(m),
});
/* Drive summaries: opt-in, default off, same mode/quiet hours/permission as
   place alerts. See src/drive-summary.ts. */
const driveSummaries = new DriveSummaries({
  dataDir: env.dataDir,
  mode: env.placeAlerts,
  tz: env.tz,
  people,
  viewers: () => users.map((u) => ({ user: u.user, role: u.role, surfaceAllowed: canSurface(policy, u.role, 'people').allow })),
  quietOf: (v) => placeAlerts.quiet(v),
  push,
  log: (m) => app.log.info(m),
});
/* Smart alerts (arriving soon, hasn't left, somewhere new,
   late): opt-in, default off, same mode/quiet hours/permission as place
   alerts. A paused person has no location. See src/smart-alerts.ts. */
const smartAlerts = new SmartAlerts({
  dataDir: env.dataDir,
  mode: env.placeAlerts,
  tz: env.tz,
  cfg: { staleMs: env.locationStaleSec * 1000 },
  people,
  /* The real pause store (people.ts): honours expiry to the millisecond. */
  isPaused: (person) => people.isPaused(person),
  viewers: () => users.map((u) => ({ user: u.user, role: u.role, surfaceAllowed: canSurface(policy, u.role, 'people').allow })),
  quietOf: (v) => placeAlerts.quiet(v),
  push,
  log: (m) => app.log.info(m),
});

/* Phone health (docs/heartbeat.md): health with every contact, a SPARSE silent
   check-in probe only after hours of silence, and the one evidence-based
   "phone is offline" judgement, shown on the Map and never pushed. Its only
   alert is "location is turned off" (default on per viewer). And
   the KEEP-UP: while someone is held at a place, a check-in every
   CASA_KEEP_UP_MIN (20) so the map can say "Still there at 9:40 AM" instead
   of going stale on a parked, healthy phone (KEEP_UP_MS). */
const phoneHealth = new PhoneHealth({
  dataDir: env.dataDir,
  tz: env.tz,
  mode: env.placeAlerts,
  never: env.phoneAlertsNever,
  cfg: { staleMs: env.locationStaleSec * 1000, keepUpMs: env.keepUpMin * 60_000 },
  people,
  push,
  viewers: () => users.map((u) => ({ user: u.user, role: u.role, surfaceAllowed: canSurface(policy, u.role, 'people').allow })),
  quietOf: (v) => placeAlerts.quiet(v),
  log: (m) => app.log.info(m),
});

people.setConfirmSource((k) => phoneHealth.confirmedAt(k));

/* Find Miley (B4): Tractive live mode / buzzer / LED through HA's switches. */
const petFind = new PetFind({
  dataDir: env.dataDir,
  cfg: { pet: env.tractivePet, live: env.tractiveLive, buzzer: env.tractiveBuzzer, led: env.tractiveLed },
  ha, people, log: (m) => app.log.info(m),
});

/* Miley's full track from the Tractive cloud (HA only has the latest fix). */
const tractiveHistory = new TractiveHistory({
  cfg: {
    email: env.tractiveEmail,
    password: env.tractivePassword,
    tracker: env.tractiveTracker
      || trackerIdOf(people.list().find((c) => c.key === env.tractivePet)?.trackers?.[0]) || '',
    pet: env.tractivePet,
    activeMs: env.tractiveHistoryActiveMin * 60_000,
    idleMs: env.tractiveHistoryMin * 60_000,
  },
  people,
  log: (m) => app.log.info(m),
});

if (env.devSecret) {
  app.log.warn(
    'CASA_DEV_SECRET is set: HS256 dev tokens are accepted. Unset it before publishing the hostname.',
  );
}

declare module 'fastify' {
  interface FastifyRequest {
    principal?: Principal;
  }
}

/** Deny reads as 404, never 403 — a 403 confirms the entity exists. */
const notFound = (reply: any) => reply.code(404).send({ error: 'not_found' });

/**
 * Public liveness only. The detailed view (entity counts, which upstreams
 * exist, the assistant model and its spend) is reconnaissance for anyone
 * scanning the hostname, so it needs an admin token.
 */
app.get('/healthz', async () => ({ ok: true, policy_version: policy.version }));

/**
 * Apple's associated-domains file.
 *
 * A passkey ceremony inside a WKWebView only works if the app claims the
 * WebAuthn relying party in its associated-domains entitlement AND Apple can
 * fetch this file from that host and find the app listed. The entitlement on
 * its own does nothing, which makes this the most likely thing to be broken on
 * a first install.
 *
 * The relying party here is the IdP's hostname, which the tunnel sends to
 * Pocket ID — so a path-scoped ingress rule sends just this one path here
 * instead. Served for the app's own origin too, since the entitlement claims
 * both. 404s when unconfigured rather than serving a file naming no app:
 * Apple caches what it fetches.
 */
app.get('/.well-known/apple-app-site-association', async (_req, reply) => {
  if (env.appleTeamId === '' || env.appleBundleId === '') {
    return reply.code(404).send({ error: 'not_found' });
  }
  reply
    .header('content-type', 'application/json')
    .header('cache-control', 'public, max-age=3600');
  return { webcredentials: { apps: [`${env.appleTeamId}.${env.appleBundleId}`] } };
});

app.get('/api/v1/health', async (req, reply) => {
  const p = (req as any).principal as Principal;
  if (!canSurface(policy, p.role, 'audit').allow) return reply.code(404).send({ error: 'not_found' });
  return {
    ok: true,
    policy_version: policy.version,
    ha: { connected: ha.connected, entities: ha.states.size, last_error: ha.lastError },
    dev_tokens: env.devSecret !== '',
    roles: Object.keys(policy.roles),
    upstreams: {
      ha: ha.connected,
      frigate: env.frigateUrl !== '',
      jellyfin: env.jellyfinUrl !== '' && env.jellyfinToken !== '',
      prometheus: env.prometheusUrl !== '',
      sure: env.sureUrl !== '' && env.sureKey !== '',
    },
    assistant: { enabled: chat.enabled(), model: env.chatModel, usage_today: chat.usageToday() },
    /*
     * Location history, the four numbers that say whether this feature is
     * actually working. `oldest_ms` is the one that matters most: the whole
     * point of the store is outliving HA's 10-day recorder purge, so a value
     * that never gets older than ten days means the backfill ran and nothing
     * has been written since. `push_ha` must read false — see hard rule 1.
     */
    people: (() => {
      const s = people.stats();
      return {
        people: people.list().length,
        points: s.points,
        visits: s.visits,
        oldest_ms: s.oldest_ms,
        backfilled: s.backfilled,
        push_ha: env.locationPushHa,
        /* Casa's Home vs HA's zone.home: HA's radius is the single value. */
        home_drift: people.homeDrift(),
      };
    })(),
    /* Casa -> HA presence: connected, last publish, who is paused and why
       each tracker is (un)available. Never the broker password. */
    ha_presence: haMqtt.health(),
    push: { apns_configured: push.configured() },
    // Arrival/departure alerts: mode, delivery counts and the last failure.
    place_alerts: placeAlerts.stats(),
    drive_summaries: driveSummaries.stats(),
    smart_alerts: smartAlerts.stats(),
    /* Per person: technical state, reasons, last check-in, probe results. */
    phone_health: phoneHealth.health(),
    live_activities: liveActivities.stats(),
    ha_notify: haNotify.stats(),
    maint: maint.stats(),
    fun: fun.stats(),
    tractive_history: tractiveHistory.status(),
    /* Whether Frigate can still serve what it STORED (not just the live
       frame): `fault` true means saved snapshots 404 and recording has
       probably stopped (src/frigate-storage.ts). */
    frigate_storage: frigate.enabled()
      ? await frigate.cameras().then((c) => frigateStorage(c)).catch((err) => ({ error: String(err) }))
      : null,
    signed_urls: env.signingSecret !== '',
  };
});

/**
 * What the browser needs before it has a token. Deliberately the only
 * unauthenticated /api route besides the signed snapshot: public OIDC metadata
 * and the public client id, nothing about the house.
 */
app.get('/api/v1/public/oidc', async (_req, reply) => {
  if (!env.oidcIssuer) return reply.code(503).send({ error: 'no identity provider configured' });
  return {
    issuer: env.oidcIssuer,
    authorization_endpoint: `${env.oidcIssuer}/authorize`,
    token_endpoint: `${env.oidcIssuer}/api/oidc/token`,
    client_id: env.oidcAudience,
  };
});

/* ----------------------------------------------------------- sign-in ---
 * The authorization-code exchange runs HERE, not in the browser. See
 * src/session.ts for why: the browser gets an opaque httpOnly cookie and
 * never holds a credential it could leak.
 */
const sessions = new Sessions(env.dataDir);
const b64url = (b: Buffer) => b.toString('base64url');

/** Only ever send someone back inside this app. */
function safeNext(raw: unknown): string {
  const s = typeof raw === 'string' ? raw : '';
  // ':' and '+' let a shared link (#kitchen/add?url=https://…) survive a sign-in; the leading-slash rule keeps it on this site.
  return /^\/(?![/\\])[A-Za-z0-9/_\-.#?=&%:+]*$/.test(s) ? s : '/';
}

/**
 * The reviewer demo door.
 *
 * App Store review cannot complete a passkey ceremony — a passkey is bound to
 * a device authenticator, and there is nothing to type into a form. So the
 * demo instance accepts a password instead.
 *
 * TWO conditions, both required, and the first is the one that matters:
 * this process must be in FIXTURE mode, and a password must be set. The live
 * instance has no fixture file, so these routes do not exist there at all —
 * setting CASA_DEMO_PASSWORD on the real container would do nothing. That is
 * deliberate: a password door into the real house is exactly what passkey-only
 * sign-in exists to prevent.
 */
const demoEnabled = (): boolean => ha.isFixture && env.demoPassword !== '';

// Registered ONLY in fixture mode, so on the live instance these paths do not
// exist at all rather than existing-and-refusing. Measured: with fixture off,
// GET was already 404 (the handler's own guard) but POST answered 415 from
// Fastify's content-type check, which runs BEFORE any handler — so the route
// was observably there. Absent is better than refusing.
//
// The 415 was also a real bug in the door itself: an HTML form posts
// `application/x-www-form-urlencoded`, which Fastify does not parse out of the
// box, so the reviewer's sign-in would have failed with an unhelpful error.
// Parsed here rather than app-wide: the live app has no business accepting
// form bodies on any route.
if (demoEnabled()) {
  app.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'string' },
    (_req, body, done) => {
      const out: Record<string, string> = {};
      for (const [k, v] of new URLSearchParams(String(body))) out[k] = v;
      done(null, out);
    },
  );

app.get('/auth/demo', async (_req, reply) => {
  if (!demoEnabled()) return notFound(reply);
  return reply.type('text/html').send(`<!doctype html><meta name=viewport content="width=device-width,initial-scale=1">
<title>casa — reviewer demo</title>
<body style="background:#111418;color:#e8eaed;font:16px/1.5 -apple-system,system-ui,sans-serif;display:grid;place-items:center;height:100vh;margin:0">
<form method="post" action="/auth/demo" style="width:min(22rem,86vw);text-align:center">
  <h1 style="font-size:1.4rem;font-weight:600">casa</h1>
  <p style="color:#9aa5b1">Reviewer demo. This instance shows an invented house:
     no real home, camera or account is reachable from here.</p>
  <input name="password" type="password" autocomplete="current-password" placeholder="Demo password"
    style="width:100%;padding:.8rem;border-radius:.6rem;border:1px solid #2a313a;background:#181c21;color:inherit;font-size:1rem">
  <button type="submit" style="width:100%;margin-top:.7rem;padding:.8rem;border:0;border-radius:.6rem;background:#2f6f9f;color:#fff;font-size:1rem">Sign in</button>
</form></body>`);
});

app.post<{ Body: { password?: string } }>('/auth/demo', async (req, reply) => {
  if (!demoEnabled()) return notFound(reply);
  const given = Buffer.from(String(req.body?.password ?? ''));
  const want = Buffer.from(env.demoPassword);
  const ok = given.length === want.length && timingSafeEqual(given, want);
  audit.log({
    user: 'reviewer', role: 'admin', source: 'ui',
    method: 'POST /auth/demo', target: null,
    decision: ok ? 'allow' : 'deny',
    reason: ok ? 'demo sign-in (fixture instance)' : 'wrong demo password',
  });
  if (!ok) return reply.code(401).type('text/html').send('<body style="background:#111418;color:#e8eaed;font-family:system-ui;padding:2rem">Wrong password. <a style="color:#7fb4d8" href="/auth/demo">Try again</a></body>');
  // admin, on a house that does not exist. The role is not the safeguard here;
  // the absence of any real upstream in this process is.
  const sid = sessions.create(
    { sub: 'demo-reviewer', user: 'reviewer', role: 'admin', device: null,
      stepUpAt: Math.floor(Date.now() / 1000), amr: ['pwd'], via: 'demo' },
    Math.floor(Date.now() / 1000),
  );
  return reply.header('set-cookie', setCookie(SID, sid, SESSION_TTL_SEC)).redirect('/');
});
}

app.get<{ Querystring: { next?: string; stepup?: string } }>('/auth/login', async (req, reply) => {
  if (!env.oidcIssuer) return reply.code(503).send({ error: 'no identity provider configured' });
  const verifier = b64url(randomBytes(40));
  const state = b64url(randomBytes(16));
  const stepup = req.query.stepup === '1';
  const flowId = sessions.startFlow(state, verifier, safeNext(req.query.next), stepup);

  const p = new URLSearchParams({
    client_id: env.oidcAudience,
    response_type: 'code',
    redirect_uri: `${env.publicBase}/auth/callback`,
    scope: 'openid profile email',
    state,
    nonce: b64url(randomBytes(12)),
    code_challenge: b64url(createHash('sha256').update(verifier).digest()),
    code_challenge_method: 'S256',
  });
  // A step-up is a brand-new ceremony, every time: the server only accepts an
  // auth_time inside its window, and this is what produces a fresh one.
  if (stepup) { p.set('prompt', 'login'); p.set('max_age', '0'); }

  return reply
    .header('set-cookie', setCookie(FLOW, flowId, 900))
    .redirect(`${env.oidcIssuer}/authorize?${p}`, 302);
});

app.get<{ Querystring: { code?: string; state?: string; error?: string; error_description?: string } }>(
  '/auth/callback',
  async (req, reply) => {
    const fail = (why: string) => {
      req.log.warn({ why }, 'sign-in failed');
      return reply
        .header('set-cookie', clearCookie(FLOW))
        .type('text/html')
        .code(400)
        .send(`<!doctype html><meta charset=utf-8><title>Sign-in failed</title>
<body style="font:15px system-ui;background:#0d1016;color:#e8eaef;display:grid;place-content:center;height:100vh;text-align:center">
<p>${why.replace(/[<&]/g, '')}</p><p><a style="color:#7fb4d8" href="/auth/login">Try again</a></p>`);
    };
    if (req.query.error) return fail(req.query.error_description || req.query.error);

    const flow = sessions.takeFlow(readCookie(req.headers.cookie, FLOW));
    if (!flow) return fail('That sign-in link expired. Start again.');
    if (!sameState(flow.state, String(req.query.state ?? ''))) return fail('State mismatch — sign-in stopped.');

    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code: String(req.query.code ?? ''),
      redirect_uri: `${env.publicBase}/auth/callback`,
      client_id: env.oidcAudience,
      code_verifier: flow.verifier,
    });
    let idToken = '';
    try {
      const r = await fetch(`${env.oidcIssuer}/api/oidc/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body,
        signal: AbortSignal.timeout(15_000),
      });
      if (!r.ok) return fail(`The identity provider refused the code (${r.status}).`);
      idToken = String(((await r.json()) as { id_token?: string }).id_token ?? '');
    } catch (err) {
      return fail(`Could not reach the identity provider: ${(err as Error).message}`);
    }

    let principal: Principal;
    try {
      principal = await verifyToken(idToken, users);
    } catch (err) {
      return fail((err as Error).message);
    }

    // A step-up on an existing session restarts its clock rather than piling
    // up a second session for the same browser.
    const existing = sessions.get(readCookie(req.headers.cookie, SID));
    const authTime = principal.stepUpAt ?? Math.floor(Date.now() / 1000);
    let sid: string;
    if (existing && existing.user === principal.user) {
      sessions.refreshAuthTime(existing.id, authTime);
      sid = existing.id;
    } else {
      sid = sessions.create(principal, authTime);
    }

    audit.log({
      user: principal.user, role: principal.role, device: principal.device, source: 'ui',
      method: 'GET /auth/callback', target: 'session', decision: 'allow',
      params: { stepup: flow.stepup, new_session: sid !== existing?.id },
    });

    return reply
      .header('set-cookie', [setCookie(SID, sid, SESSION_TTL_SEC), clearCookie(FLOW)])
      .redirect(flow.next || '/', 302);
  },
);

app.post('/auth/logout', async (req, reply) => {
  const sid = readCookie(req.headers.cookie, SID);
  if (sid) sessions.destroy(sid);
  return reply.header('set-cookie', clearCookie(SID)).send({ ok: true });
});

/**
 * Cookie first, device credential second, bearer token last.
 *
 * The cookie is how a person uses the app; the token is how the verification
 * script and dev tokens do. The middle tier is casa's own location collector,
 * and it is NOT a session: `casa1.<id>.<secret>` resolves against
 * `device_creds` into a principal that is refused every URL but
 * `POST /api/v1/ingest/location` by the hook below, carries `stepUpAt: null`
 * so it can never step up, and carries a role no policy defines so every
 * surface and entity check denies it anyway.
 *
 * It is checked BEFORE `verifyToken` because it is not a JWT and would fail
 * there with a misleading "malformed token".
 */
async function principalFor(req: any): Promise<Principal> {
  const sid = readCookie(req.headers.cookie, SID);
  if (sid) {
    const row = sessions.get(sid);
    if (row) {
      sessions.touch(sid);
      return {
        sub: row.sub, user: row.user, role: row.role, device: row.device,
        stepUpAt: row.auth_time, amr: [],
        // In a fixture process every cookie session came through the password
        // door, because there is no identity provider wired to one. Derived
        // rather than stored: it needs no column, and it cannot drift from
        // the truth of which process this is. Reporting a password sign-in as
        // `oidc` would have put a false claim in the audit log.
        via: ha.isFixture ? 'demo' : 'oidc',
      };
    }
  }
  const bearer = bearerFrom(req.headers as any);
  if (bearer.startsWith(CRED_PREFIX)) {
    const cred = creds.resolve(bearer);
    if (!cred) {
      /* Say whose and why (never the secret): an unattributed "rejected" is
         how a phone's dead credential hid on 2026-12-05. */
      const x = creds.explain(bearer);
      throw new AuthError(`device credential rejected (${x.id ? `id ${x.id}` : 'no id'}${x.user ? `, ${x.user}'s` : ''}: ${x.why})`);
    }
    return devicePrincipal(cred);
  }
  return verifyToken(bearer, users);
}

/**
 * One audit line per credential per hour for a denial. See its use below.
 *
 * In memory, like every other damper in this app: a restart forgetting it
 * costs one extra line.
 */
const scopedDenials = new Map<string, number>();
function noteScopedDenial(sub: string, nowMs = Date.now()): boolean {
  const last = scopedDenials.get(sub) ?? 0;
  if (nowMs - last < 3_600_000) return false;
  scopedDenials.set(sub, nowMs);
  return true;
}

app.addHook('preHandler', async (req, reply) => {
  if (!req.url.startsWith('/api/')) return;
  // The signed snapshot URL carries its own credential (HMAC + expiry) because
  // the push service extension holds no session. Skip bearer auth for it only.
  if (req.url.startsWith('/api/v1/snapshot/')) return;
  // Signed asset URLs. An <img> tag cannot send an Authorization header, so
  // image routes carry their own short-lived capability in the URL instead.
  // The signature is only ever minted for an asset the policy already allowed.
  if (req.url.startsWith('/api/v1/s/')) return;
  if (req.url.startsWith('/api/v1/public/')) return;
  // HA's push endpoint carries its own static bearer (src/ha-notify.ts). Exact
  // method+path match, never a prefix: it is a credential for this ONE route.
  if (req.method === 'POST' && req.url.split('?')[0] === NOTIFY_PATH) return;
  // Event sources carry their own per-source bearer (src/maint-routes.ts). Exact match again.
  if (req.method === 'POST' && req.url.split('?')[0] === EVENTS_PATH) return;
  // An agent's save_to_library carries its RUNNER's bearer, checked by the
  // routes themselves (src/library-agent.ts). Exact method+path matches only.
  if (isAgentLibraryPath(req.method, req.url)) return;
  // Same for the image generator's agent routes (src/imagegen-routes.ts).
  if (isAgentImagegenPath(req.method, req.url)) return;
  // And the image & 3D harness's (src/harness-routes.ts).
  if (isAgentHarnessPath(req.method, req.url)) return;
  // And wake_pc's (src/wake-agent.ts).
  if (isAgentWakePath(req.method, req.url)) return;
  // And machine locks (src/machine-lock-routes.ts).
  if (isAgentLockPath(req.method, req.url)) return;
  // And casa-vault's read-only lookups (src/vault-routes.ts).
  if (isAgentVaultPath(req.method, req.url)) return;
  // Apple build events carry their own credential (bearer, signed webhook or
  // per-app URL key; src/builds-routes.ts). Exact method+path match.
  if (isBuildEventsPath(req.method, req.url)) return;
  // An agent reads build status with its runner's bearer (checked by the route).
  if (isAgentBuildsRead(req.method, req.url, req.headers.authorization)) return;
  // Spotify's OAuth redirect (src/spotify-routes.ts): its single-use state names the person. Exact match.
  if (req.method === 'GET' && req.url.split('?')[0] === SPOTIFY_CALLBACK_PATH) return;
  try {
    req.principal = await principalFor(req);
    /*
     * DENY-BY-DEFAULT AT THE EDGE, for a scoped principal.
     *
     * casa's collector credential may reach exactly one URL. The check is
     * here, once, rather than as a reminder in each route somebody forgets:
     * a scoped principal never reaches `gate()`, the WebSocket handler,
     * `/api/v1/action` or `/api/v1/me`. It is a positive match on method AND
     * path — not a prefix test — so `/api/v1/ingest/location/../people`
     * cannot pass whatever a proxy did to the URL first.
     *
     * 404, like every other refusal in this app: a 403 would confirm the
     * route exists.
     */
    if (denyScoped(req.principal, req.method, req.url)) {
      req.log.warn(
        { user: req.principal.user, sub: req.principal.sub },
        'scoped credential refused a url outside its allowlist',
      );
      /*
       * Audited ONCE AN HOUR per credential, not once per request.
       *
       * A scoped credential reaching anything but its one URL is a real
       * event and belongs in the record. Its REPETITIONS do not: the premise
       * of this whole design is that the credential may leak, and something
       * hammering a denied URL would otherwise write an audit row per
       * request and push every real event out of the last-100 window the
       * audit view reads. The warn above carries every one of them.
       */
      if (noteScopedDenial(req.principal.sub)) {
        audit.log({
          user: req.principal.user, role: req.principal.role,
          device: req.principal.device, source: 'ui',
          method: `${req.method} ${req.url.split('?')[0]}`,
          decision: 'deny', reason: 'device credential is scoped to location ingest',
        });
      }
      return notFound(reply);
    }
    // A cookie is sent by the browser on any navigation, so a state-changing
    // request has to prove it came from this app's own code. SameSite=Lax
    // already blocks cross-site POSTs; this is the second lock, and it costs
    // one header. (Bearer callers are unaffected — a bearer cannot be
    // attached by somebody else's page.)
    if (req.method !== 'GET' && req.method !== 'HEAD'
        && readCookie(req.headers.cookie, SID)
        && req.headers['x-casa'] !== '1') {
      return reply.code(403).send({ error: 'missing_origin_header' });
    }
  } catch (err) {
    const msg =
      err instanceof AuthError
        ? err.message
        : `token rejected: ${(err as Error)?.message ?? String(err)}`;
    req.log.warn({ reason: msg }, 'auth rejected');
    audit.log({
      user: 'anonymous',
      role: 'none',
      source: 'ui',
      method: `${req.method} ${req.routeOptions?.url ?? req.url}`,
      decision: 'deny',
      reason: msg,
    });
    return reply.code(401).send({ error: 'unauthorized' });
  }
});

const principalOf = (req: any): Principal => req.principal as Principal;

app.get('/api/v1/me', async (req) => {
  const p = principalOf(req);
  const surfaces = Object.entries(policy.surfaces)
    .filter(([name]) => canSurface(policy, p.role, name).allow)
    .map(([name, rule]) => ({ name, stepup: rule.stepup === true }));
  const visible = filterStates(policy, p.role, ha.snapshot()).length;
  return {
    user: p.user,
    role: p.role,
    device: p.device,
    via: p.via,
    amr: p.amr,
    auth_time: p.stepUpAt,
    policy_version: policy.version,
    step_up_fresh: hasFreshStepUp(p),
    surfaces,
    // The Library (More tab) is Devon's only: the same gate as its routes.
    library: canSurface(policy, p.role, maintSurface()).allow,
    kitchen: canSurface(policy, p.role, kitchenSurface()).allow,
    // iMessage (More → Messages, docs/imessage.md): Devon's only, the same gate.
    imessage: canSurface(policy, p.role, maintSurface()).allow,
    visible_entities: visible,
  };
});

app.get('/api/v1/policy', async (req, reply) => {
  const p = principalOf(req);
  if (!canSurface(policy, p.role, 'audit').allow) return notFound(reply);
  return { policy_version: policy.version, policy };
});

app.get('/api/v1/states', async (req) => {
  const p = principalOf(req);
  return filterStates(policy, p.role, ha.snapshot());
});

app.get<{ Params: { id: string } }>('/api/v1/states/:id', async (req, reply) => {
  const p = principalOf(req);
  const id = req.params.id;
  const decision = canRead(policy, p.role, id);
  if (!decision.allow) {
    audit.log({
      user: p.user, role: p.role, device: p.device, source: 'ui',
      method: 'GET /api/v1/states/:id', target: id,
      decision: 'deny', reason: decision.reason,
    });
    return notFound(reply);
  }
  const state = ha.states.get(id);
  if (!state) return notFound(reply);
  return { ...state, step_up_required: decision.stepup };
});

interface ActionBody {
  entity_id: string;
  service: string;
  data?: Record<string, unknown>;
  source?: 'ui' | 'chat' | 'push-action' | 'shortcut';
  thread_id?: string;
}

app.post<{ Body: ActionBody }>('/api/v1/action', async (req, reply) => {
  const p = principalOf(req);
  const started = Date.now();
  const body = req.body ?? ({} as ActionBody);
  const entityId = String(body.entity_id ?? '');
  const source = body.source ?? 'ui';
  const base = {
    user: p.user, role: p.role, device: p.device, source,
    method: 'POST /api/v1/action', target: entityId,
    params: { service: body.service, data: body.data },
    thread_id: body.thread_id ?? null,
  } as const;

  if (!entityId || !body.service) {
    return reply.code(400).send({ error: 'entity_id and service are required' });
  }

  const decision = canWrite(policy, p.role, entityId);
  if (!decision.allow) {
    audit.log({ ...base, decision: 'deny', reason: decision.reason, ms: Date.now() - started });
    return notFound(reply);
  }

  /**
   * The policy allows by PATTERN, so `lock.*` permits a `lock.front_door` that
   * does not exist on this instance — Home Assistant accepts the call, does
   * nothing, and the audit log records a confident `allow` for an action that
   * never happened. Found 2026-11-26 when a verification script aimed a `lock`
   * service at an invented entity id and got a 200 back. An unknown entity is
   * a 404 like any other unknown thing.
   */
  if (!ha.states.has(entityId)) {
    audit.log({ ...base, decision: 'deny', reason: 'no such entity', ms: Date.now() - started });
    return notFound(reply);
  }

  if (decision.stepup && !hasFreshStepUp(p)) {
    audit.log({ ...base, decision: 'stepup-required', reason: 'no fresh assertion', ms: Date.now() - started });
    return reply.code(403).send({
      error: 'step_up_required',
      entity_id: entityId,
      max_age_sec: env.stepUpMaxAgeSec,
    });
  }

  const call = serviceData(entityId, body.data ?? {});
  if (call.refused !== undefined) {
    audit.log({ ...base, decision: 'deny', reason: call.refused, ms: Date.now() - started });
    return reply.code(400).send({ error: call.refused });
  }

  const domain = domainOf(entityId);
  // A service may be given bare ("turn_on") or qualified ("light.turn_on").
  const service = body.service.includes('.') ? body.service.split('.')[1]! : body.service;
  const away = awayRefusal(ha, entityId, service);
  if (away) {
    audit.log({ ...base, decision: 'allow', reason: away, ms: Date.now() - started });
    return reply.code(409).send({ ok: false, upstream_status: null, detail: away });
  }
  let upstream: { status: number; body: unknown };
  try {
    upstream = await ha.callService(domain, service, call.data);
  } catch (err) {
    const detail = `Home Assistant did not answer: ${(err as Error).message}`;
    audit.log({ ...base, decision: 'allow', reason: detail, ms: Date.now() - started });
    return reply.code(502).send({ ok: false, upstream_status: null, detail });
  }
  // HA's 200 is not proof for a thermostat preset: see climate-confirm.ts.
  const detail = upstream.status >= 400
    ? upstreamDetail(upstream.status, upstream.body)
    : await presetFailure(ha, entityId, service, body.data, started);
  audit.log({
    ...base,
    decision: 'allow',
    reason: detail,
    upstream_status: upstream.status,
    ms: Date.now() - started,
  });
  return reply.code(detail ? 502 : 200).send({
    ok: !detail,
    upstream_status: upstream.status,
    ...(detail ? { detail } : {}),
  });
});

app.get<{ Querystring: { limit?: string; user?: string; decision?: string } }>(
  '/api/v1/audit',
  async (req, reply) => {
    const p = principalOf(req);
    if (!canSurface(policy, p.role, 'audit').allow) {
      audit.log({
        user: p.user, role: p.role, device: p.device, source: 'ui',
        method: 'GET /api/v1/audit', decision: 'deny', reason: 'surface not allowed',
      });
      return notFound(reply);
    }
    const d = req.query.decision;
    return audit.recent({
      limit: req.query.limit ? Number(req.query.limit) : 100,
      user: req.query.user,
      decision: d === 'allow' || d === 'deny' || d === 'stepup-required' ? d : undefined,
    });
  },
);

/* What the Map tab's fault bar says about the HA link, or null. */
const presenceFault = (): string | null => {
  const h = haMqtt.health();
  if (h.enabled && !h.connected) return `Home Assistant isn’t getting locations: ${h.last_error ?? 'not connected to the MQTT broker'}`;
  const d = people.homeDrift();
  /* Only when both exist: a cold boot or a house with no Home is not drift
     (health still says so). */
  if (!d.ok && d.casa_radius_m !== null && d.ha_radius_m !== null) return d.reason;
  return null;
};
/* Admin only: a `maintenance` surface if the policy defines one, else `audit` (also admin-only). */
const maintSurface = () => (policy.surfaces as Record<string, unknown>)['maintenance'] ? 'maintenance' : 'audit';
/* A quiet text link on Lab, not a card or a tab (docs/maintenance-layer.md §11). */
const labLinks = (role: string) => (canSurface(policy, role, maintSurface()).allow
  ? [{ key: 'maintenance', label: 'Maintenance' }, { key: 'docs', label: 'Docs' }] : []);
/* The TV box's magic packet goes out from a runner on the LAN: casa's own broadcast stops at the Docker bridge (docs/tv-control.md). `claude` is built below; this runs only at request time. */
const tvWakeRelay = async (a: { mac: string; broadcast: string; ip: string }, waker: string) => {
  if (!claude) throw new Error('the Claude runners are not set up on this casa');
  return claude.sendWakePacket(a, waker);
};
registerRoutes(app, { policy, audit, ha, push, chat, people, creds, accents: personAccents, avatars, fun, presenceFault, labLinks, phoneHealth, tvWakeRelay });
/* Home Assistant -> phone push (src/ha-notify.ts, docs/ha-notify.md). */
const haNotify = new HaNotify({
  dataDir: env.dataDir, audit, token: () => process.env.CASA_HA_NOTIFY_TOKEN ?? '',
  users: () => users.map((u) => u.user), defaultTo: process.env.CASA_HA_NOTIFY_TO ?? 'devon', push,
  /* The legacy shim: every outcome is mirrored into the maintenance log. */
  onRecord: (r) => maint.recordLegacy(r),
});
haNotify.register(app);
registerMaintRoutes(app, {
  maint, audit, tokens: () => eventTokens.tokens,
  canView: (req) => {
    const p = (req as any).principal as Principal | undefined;
    return !!p && canSurface(policy, p.role, maintSurface()).allow;
  },
});
/* The Docs reader (src/docs.ts, docs/docs-reader.md): admin-only, same gate as Maintenance. */
const docsRoots = parseRoots(process.env.CASA_DOCS_ROOTS);
for (const prob of docsRoots.problems) app.log.error(prob);
registerDocsRoutes(app, {
  docs: new Docs({ repoDir: process.env.CASA_DOCS_DIR ?? '/app/docs', dataDir: env.dataDir, extra: docsRoots.roots }),
  audit, publicBase: env.publicBase,
  canView: (req) => {
    const p = (req as any).principal as Principal | undefined;
    return !!p && canSurface(policy, p.role, maintSurface()).allow;
  },
});
/* The Library (src/library.ts, docs/library.md): admin-only like Docs, plus the
   open share links at /s/<token> (outside /api/, so no session; see library-routes.ts). */
const library = new Library({ dataDir: env.dataDir, log: (m) => app.log.warn(m) });
registerLibraryRoutes(app, {
  library,
  audit, publicBase: env.publicBase, assetVersion: () => assetVersion(env.webRoot),
  canView: (req) => {
    const p = (req as any).principal as Principal | undefined;
    return !!p && canSurface(policy, p.role, maintSurface()).allow;
  },
});
/* iMessage through BlueBubbles on Devon's Mac (src/imessage.ts, docs/imessage.md):
   admin-only like the Library. casa-api is the only thing that talks to the Mac;
   the URL and password live in secrets/bluebubbles.json (or CASA_BB_*). */
const imessage = new IMessage({
  dataDir: env.dataDir,
  config: () => readBBConfig(process.env, (f) => { try { return readFileSync(f, 'utf8'); } catch { return null; } }),
  push, pushTo: process.env.CASA_IMESSAGE_PUSH_TO?.trim() || 'devon',
  socket: { eio: process.env.CASA_BB_EIO === '3' ? 3 : 4 },
  log: (m) => app.log.info(m),
});
const imCanView = (role: string) => canSurface(policy, role, maintSurface()).allow;
registerIMessageRoutes(app, {
  im: imessage, audit, dataDir: env.dataDir,
  cache: { capBytes: (Number(process.env.CASA_IMESSAGE_CACHE_MB) || 512) * 1024 * 1024 },
  canView: (req) => {
    const p = (req as any).principal as Principal | undefined;
    return !!p && imCanView(p.role);
  },
});
const imSocket = imessageSocket(imessage, (request) => {
  const sid = readCookie(request.headers.cookie, SID);
  const row = sid ? sessions.get(sid) : null;
  return !!row && imCanView(row.role);
});
/* Music: Spotify on the Echo Dots via Spotify Connect (docs/spotify.md). Each
   person links their own account; behind the same `media` surface as Movies & TV. */
const spotify = new Spotify({ clientId: env.spotifyClientId, clientSecret: env.spotifyClientSecret || undefined, redirectUri: env.spotifyRedirectUri, store: new TokenStore(env.dataDir) });
registerSpotifyRoutes(app, {
  spotify,
  audit,
  gate: (req, reply) => surfaceGate(policy, audit, req, reply, 'media'),
});
/* Music by room, floor and group (docs/music-rooms.md): where and how loud from
   HA's Alexa Devices integration, what plays from the person's Spotify. */
const musicPrefs = new MusicPrefs(env.dataDir);
const musicZones = new MusicZones({ ha, spotify, prefs: musicPrefs });
/* One speaker pipe (docs/music-rooms.md): the rooms play on the Spotify account the Echos answer to; another
   person's private playlist is read with their own token and sent as songs (forPipe). */
const musicRooms = new MusicRooms({ zones: musicZones, spotify, holds: new MusicHolds(env.dataDir), prefs: musicPrefs, resolve: (viewer, pipe, m) => forPipe(spotify, viewer, pipe, m) });
/* Rooms held quiet for someone's music go back to their own volume within a
   minute of that music stopping, even with no page open. */
setInterval(() => { void musicRooms.reconcile(); }, 60_000).unref();
registerMusicRoutes(app, {
  zones: musicZones,
  rooms: musicRooms,
  audit,
  gate: (req, reply) => surfaceGate(policy, audit, req, reply, 'media'),
});
/* Change music, browsed like the Spotify app (docs/music-browse.md). */
registerMusicBrowseRoutes(app, { browse: new MusicBrowse(spotify), pipe: (u) => musicRooms.pipeFor(u), audit, gate: (req, reply) => surfaceGate(policy, audit, req, reply, 'media') });

/* The Kitchen: shared household recipes, shopping list and week plan
   (docs/kitchen.md). The `kitchen` surface when the policy names one, else
   `home` (Devon and Vida). Import reads JSON-LD first, then Claude. */
const kitchen = new Kitchen({ dataDir: env.dataDir });
const kitchenSurface = () => (policy.surfaces as Record<string, unknown>)['kitchen'] ? 'kitchen' : 'home';
const kitchenLlm = claudeRecipeLlm({ apiKey: env.anthropicKey, model: env.kitchenModel });
/* Catalogue, stores, prices and rich list rows; Claude matches words
   it cannot place (a person confirms what it is not sure of); the Alexa lists are thin
   two-way mirrors, always on while CASA_KITCHEN_ALEXA_TODO (the plain list) or
   CASA_KITCHEN_ALEXA_LISTS (one per store) is set. */
const kitchenCatalog = new KitchenCatalog(kitchen.db, undefined, env.kitchenModel);
const kitchenNormalizeLlm = claudeNormalizeLlm({ apiKey: env.anthropicKey, model: env.kitchenModel });
const kitchenNormalize = async (ids?: number[]) => {
  const r = await normalizePending(kitchenCatalog, kitchenNormalizeLlm, { model: env.kitchenModel, dailyTokenCap: env.kitchenNormalizeDailyTokenCap, ids });
  if (r.applied) kitchenMirror?.poke(); // rows took their item's name
  return r;
};
const kitchenAskClaude = (ids: number[]) => {
  if (!ids.length) return;
  kitchenNormalize(ids).catch((e) => app.log.warn({ err: String(e) }, 'kitchen normalise failed'));
};
const kitchenAlexa = parseAlexaLists(env.kitchenAlexaTodo, env.kitchenAlexaLists);
for (const p of kitchenAlexa.problems) app.log.error(p);
const kitchenMirror = kitchenAlexa.lists.length || kitchenAlexa.problems.length
  ? new AlexaMirrors({ kitchen, catalog: kitchenCatalog, ha, added: kitchenAskClaude, ...kitchenAlexa })
  : null;
/* Crouton "Rebuild": its own Claude readers, metered per day (endpoint
   `rebuild`) and held to a day cap (CASA_KITCHEN_REBUILD_DAILY_TOKEN_CAP,
   default the normalise cap). The client is wrapped so every call is counted. */
const kitchenRebuildClient = (() => {
  if (!env.anthropicKey) return null;
  const real = new Anthropic({ apiKey: env.anthropicKey, maxRetries: 1, timeout: 90_000 });
  return { messages: { create: async (...a: Parameters<typeof real.messages.create>) => {
    try {
      const m = await real.messages.create(...a) as Anthropic.Message;
      kitchenCatalog.meter('anthropic', 'rebuild', m.usage ?? {});
      return m;
    } catch (e) { kitchenCatalog.meter('anthropic', 'rebuild', { error: true }); throw e; }
  } } } as unknown as Anthropic;
})();
const kitchenRebuildCap = Number(process.env.CASA_KITCHEN_REBUILD_DAILY_TOKEN_CAP) || env.kitchenNormalizeDailyTokenCap;
/* "Add recipe" fallbacks (docs/kitchen.md "Adding a recipe"): a real browser for
   pages that refuse the plain reader (CASA_KITCHEN_BROWSER: a render-service URL
   or a headless-Chromium command), yt-dlp for social videos (CASA_KITCHEN_YTDLP).
   Unset = not tried, and the import says so. */
const kitchenBrowser = browserFetcher(process.env.CASA_KITCHEN_BROWSER ?? '');
const kitchenYtDlp = process.env.CASA_KITCHEN_YTDLP ? ytDlpReader({ bin: process.env.CASA_KITCHEN_YTDLP }) : null;
registerKitchenShare(app);
registerKitchenRoutes(app, {
  kitchen, audit,
  add: { browser: kitchenBrowser, video: kitchenYtDlp },
  rebuild: {
    llm: kitchenRebuildClient ? claudeRecipeLlm({ apiKey: env.anthropicKey, model: env.kitchenModel, client: kitchenRebuildClient }) : null,
    cleanup: claudeCleanupLlm({ client: kitchenRebuildClient, model: env.kitchenModel }),
    classify: claudeImageClassifier({ client: kitchenRebuildClient, model: env.kitchenModel }),
    budget: () => kitchenCatalog.tokensToday('anthropic', 'rebuild') < kitchenRebuildCap,
  },
  surfaceAllowed: (role) => canSurface(policy, role, kitchenSurface()).allow,
  llm: () => kitchenLlm,
  catalog: kitchenCatalog,
  after: { added: kitchenAskClaude, changed: () => kitchenMirror?.poke() },
  normalize: kitchenNormalizeLlm ? kitchenNormalize : null,
  mirror: kitchenMirror ? {
    sync: () => kitchenMirror.sync(),
    state: () => kitchenMirror.state(),
  } : null,
});
/* Receipts (docs/receipts.md): one record of what was bought, feeding the
   Kitchen (paid prices) and Money (categories, bank link). Everyone the
   Kitchen lets in may add and review receipts; the Money side goes through
   the same finance gate as the Money tab. */
const receipts = new Receipts({ dataDir: env.dataDir, matcher: kitchenCatalog.receiptMatcher(), sink: kitchenCatalog.receiptPriceSink() });
const receiptsLlm = claudeReceiptLlm({ apiKey: env.anthropicKey, model: env.receiptsModel, spend: kitchenCatalog.spend });
const receiptsIntake = new Intake({ receipts, llm: () => receiptsLlm, model: env.receiptsModel, dkim: dkimVerifier() });
/* Imported emails are kept only for a while (docs/receipts.md "Imports"). */
const purgeMail = () => { void receiptsIntake.purge().catch((e) => console.error(`[receipts] removing old emails failed: ${e?.message ?? e}`)); };
purgeMail();
setInterval(purgeMail, 86_400_000).unref();
registerReceiptRoutes(app, {
  receipts, intake: receiptsIntake, audit,
  surfaceAllowed: (role) => canSurface(policy, role, kitchenSurface()).allow,
  financeView: (p) => canSurface(policy, p.role, 'finance').allow,
  financeGate: (req, reply) => surfaceGate(policy, audit, req, reply, 'finance'),
  llm: () => receiptsLlm,
  model: env.receiptsModel,
  spend: kitchenCatalog.spend,
  budgetAdmin: (p) => canSurface(policy, p.role, maintSurface()).allow,
  sureTxns: sure.enabled() ? async (range) => {
    const all = new Map<string, SureTxn>();
    for (let page = 1, pages = 1; page <= Math.min(pages, 10); page++) {
      const d = (await sure.transactions(100, page, range)) as { transactions?: unknown; pagination?: { total_pages?: number } };
      if (!d || !Array.isArray(d.transactions)) throw new Error('Sure answered without a list of transactions');
      for (const t of d.transactions as SureTxn[]) all.set(t.id, t);
      pages = Number(d.pagination?.total_pages) || 1;
    }
    return [...all.values()];
  } : null,
  sureCategories: sure.enabled() ? async () => {
    const d = (await sure.categories()) as { categories?: { name?: string }[] };
    if (!d || !Array.isArray(d.categories)) throw new Error('Sure answered without a list of categories');
    return d.categories.map((c) => String(c.name ?? '')).filter(Boolean);
  } : null,
});
registerPlaceAlertRoutes(app, {
  alerts: placeAlerts, people, audit,
  surfaceAllowed: (role) => canSurface(policy, role, 'people').allow,
  devicesFor: (user) => push.devicesFor(user).length,
});
/* Notes between people on the Map: "thinking of you", a chosen heart, a short
   text or a check-in request, pushed to every device the recipient has. See
   src/messages.ts. Both ends must be people who can see each other. */
const messages = new Messages({
  dataDir: env.dataDir,
  people,
  roleOf: (user) => users.find((u) => u.user === user)?.role ?? null,
  surfaceAllowed: (role) => canSurface(policy, role, 'people').allow,
  push,
  log: (m) => app.log.info(m),
});
registerMessageRoutes(app, {
  messages, audit,
  surfaceAllowed: (role) => canSurface(policy, role, 'people').allow,
  logAllowed: (role) => canSurface(policy, role, 'audit').allow,
  nameOf: (key) => people.list().find((c) => c.key === key)?.name ?? null,
  roleOf: (user) => users.find((u) => u.user === user)?.role ?? null,
});
/* Widgets/Siri glance and Live Activities (heading home, on my way): CasaHub
   1.0.2. Same people-surface + visible_to rules as the Map. A device
   credential reaches only the glance, token registration and on-my-way.
   See src/live.ts, src/glance.ts, docs/ios-bundle.md. */
const liveActivities = new LiveActivities({
  dataDir: env.dataDir,
  people,
  viewers: () => users.map((u) => ({ user: u.user, role: u.role, surfaceAllowed: canSurface(policy, u.role, 'people').allow })),
  push,
  log: (m) => app.log.info(m),
});
registerLiveRoutes(app, {
  live: liveActivities, people, audit,
  connection: (key) => phoneHealth.connection(key),
  surfaceAllowed: (role) => canSurface(policy, role, 'people').allow,
  roleOf: (user) => users.find((u) => u.user === user)?.role ?? null,
  tz: env.tz,
});
registerDriveSummaryRoutes(app, {
  drives: driveSummaries, people, audit,
  surfaceAllowed: (role) => canSurface(policy, role, 'people').allow,
  quietOf: (v) => placeAlerts.quiet(v),
});
registerFunRoutes(app, {
  fun, people, audit,
  surfaceAllowed: (role) => canSurface(policy, role, 'people').allow,
  quietOf: (v) => placeAlerts.quiet(v),
  devicesFor: (user) => push.devicesFor(user).length,
});
/* Casa Wrapped: the year in review, derived on read (src/wrapped.ts). */
const wrapped = new Wrapped({ dataDir: env.dataDir, tz: env.tz, people, hidden: (k) => fun.personPrefs(k).hide_stats, log: (m) => app.log.info(m) });
registerWrappedRoutes(app, { wrapped, people, surfaceAllowed: (role) => canSurface(policy, role, 'people').allow });
registerPetFindRoutes(app, { find: petFind, people, audit, surfaceAllowed: (role) => canSurface(policy, role, 'people').allow });
registerSmartAlertRoutes(app, {
  smart: smartAlerts, people, audit,
  surfaceAllowed: (role) => canSurface(policy, role, 'people').allow,
  quietOf: (v) => placeAlerts.quiet(v),
  devicesFor: (user) => push.devicesFor(user).length,
  offline: phoneHealth,
});

/*
 * Claude Code from the phone. Built only when this process may have it: never
 * in fixture mode, and only with runners configured. Otherwise `claude` is
 * null and every route under it answers 404, the WebSocket paths included.
 */
const claudeRunners = parseRunners(env.claudeRunners);
for (const prob of claudeRunners.problems) app.log.error(`CASA_CLAUDE_RUNNERS: ${prob}`);
const claudeWake = parseWake(env.claudeWake, claudeRunners.entries.map((e) => e.id));
for (const prob of claudeWake.problems) app.log.error(`CASA_CLAUDE_WAKE: ${prob}`);
const claude = claudeAvailableFor((k) => (k === 'CASA_FIXTURE_FILE' ? env.fixtureFile : k === 'CASA_CLAUDE_RUNNERS' ? env.claudeRunners : undefined))
  ? new ClaudeHub(new ClaudeStore(env.dataDir), claudeRunners.entries, {
      push, audit, log: (m) => app.log.info(m), signingSecret: env.signingSecret, urlTtlSec: env.assetUrlTtlSec, tz: env.tz,
      eventKeepDays: env.claudeEventKeepDays, fileKeepDays: env.claudeFileKeepDays, logError: (m) => app.log.error(m),
      defaultMode: env.claudeDefaultMode, build: loadBuildInfo(), wake: claudeWake.entries, wakeProblems: claudeWake.problems,
      // casa's own magic packet and LAN probe (src/wol.ts): the path that still works with every relay runner down.
      wakeDirect: env.claudeWakeDirect ? (a) => sendWakeDirect(a) : null, probeDirect: env.claudeWakeDirect ? (ip) => probeDirect(ip) : null,
    })
  : null;
if (claude) app.log.info(`claude: built from ${claude.build.commit ? claude.build.commit.slice(0, 7) : 'an unknown commit (no build-info.json; runner versions are shown without a head)'}`);
if (claude) app.log.info(`claude: ${claudeRunners.entries.length} runner(s) configured: ${claudeRunners.entries.map((e) => `${e.id}/${e.accounts.join('+')}`).join(', ')}`);
registerClaudeRoutes(app, { hub: claude, policy, audit, signingSecret: env.signingSecret, push });
/* Apple build status (src/builds.ts, docs/builds.md): event intake from
   notify.sh / Xcode Cloud / App Store Connect, the Lab Builds card, the Ship
   to TestFlight button. Apps in lab.yaml `builds:`; secrets in .env or
   /secrets. Off on the reviewer demo. */
registerBuildsRoutes(app, {
  store: new BuildStore(env.dataDir),
  audit,
  enabled: !ha.isFixture,
  apps: () => {
    try { return parseBuildsConfig(YAML.parse(readFileSync(env.labPath, 'utf8'))); }
    catch (e) { return { apps: [], problems: [`${env.labPath}: ${(e as Error).message}`] }; }
  },
  secret: () => readSecret('CASA_BUILDS_TOKEN', '/secrets/builds-token'),
  webhookSecret: () => readSecret('CASA_BUILDS_WEBHOOK_SECRET', '/secrets/builds-webhook-secret') || readSecret('CASA_BUILDS_TOKEN', '/secrets/builds-token'),
  githubToken: () => readSecret('CASA_GITHUB_DISPATCH_TOKEN', '/secrets/github-dispatch-token'),
  push,
  pushTo: process.env.CASA_BUILDS_PUSH_TO || 'devon',
  canView: (req) => {
    const p = (req as any).principal as Principal | undefined;
    return !!p && canSurface(policy, p.role, maintSurface()).allow;
  },
  runnerFor: (h) => { if (!claude) return null; const a = authenticateRunner(h, claude.entries); return a.ok ? a.entry.id : null; },
  log: (m) => app.log.warn(m),
});
/* Agents on any runner save to the Library with the runner's own credential
   (src/library-agent.ts, runner/src/library-save.mjs). No runners, no route. */
if (claude) {
  registerLibraryAgentRoutes(app, {
    library, audit, publicBase: env.publicBase,
    runnerFor: (h) => { const a = authenticateRunner(h, claude.entries); return a.ok ? a.entry.id : null; },
    session: (sid) => { const r = claude.store.get(sid); return r ? { runner: r.runner, role: r.role, project: r.project, title: r.title } : null; },
  });
  /* The image generator (src/imagegen.ts, docs/image-gen.md): ComfyUI on one
     runner's machine (CASA_IMAGEGEN_RUNNER, default homepc), reached through
     that runner's link; results go to the Library. */
  const runnerHub = {
    online: (r: string) => claude.online(r), features: (r: string) => claude.features(r),
    request: <T>(r: string, op: string, args: Record<string, unknown>, t?: number) => claude.request<T>(r, op, args, t),
    wakeRunner: (r: string, by: string) => claude.wakeRunner(r, by), machine: (r: string) => claude.machineName(r),
  };
  /* The image & 3D harness (src/harness.ts, docs/image-3d-harness.md §10):
     harnessd on one runner's machine (CASA_HARNESS_RUNNER, default homepc),
     reached through that runner's link (op harness). casa keeps no job state. */
  const harness = new Harness({ hub: runnerHub, library, publicBase: env.publicBase, runner: process.env.CASA_HARNESS_RUNNER?.trim() || undefined, log: (m) => app.log.info(m) });
  const gen = new ImageGen({
    hub: runnerHub,
    // §3.3: imagegen takes the harness's GPU lease before POST /prompt (going ahead, logged, when harnessd is absent).
    lease: harness.lease,
    library, publicBase: env.publicBase, runner: process.env.CASA_IMAGEGEN_RUNNER?.trim() || undefined, log: (m) => app.log.info(m),
  });
  /* Machine locks (src/machine-lock.ts, docs/ops/machine-lock.md): screen, gpu
     and quiet per machine; gpu and quiet share the harness's own GPU line. */
  const locks = new MachineLocks({
    file: `${env.dataDir}/machine-locks.json`,
    machines: () => claude.entries.map((e) => ({ id: e.id, name: claude.machineName(e.id) })),
    gpu: harness.gpuLease(),
    changed: () => claude.broadcastOverview(),
    audit: (what, e) => audit.log({ user: e.user, role: 'runner', source: 'system', method: `locks.${what}`, target: e.machine, params: e.params, decision: 'allow' }),
    log: (m) => app.log.warn(m),
  });
  claude.locksView = () => locks.status();
  locks.start();
  app.addHook('onClose', async () => { locks.stop(); });
  registerLockRoutes(app, {
    locks, audit,
    canView: (req) => {
      const p = (req as any).principal as Principal | undefined;
      return !!p && canSurface(policy, p.role, maintSurface()).allow;
    },
    runnerFor: (h) => { const a = authenticateRunner(h, claude.entries); return a.ok ? a.entry.id : null; },
    session: (sid) => { const r = claude.store.get(sid); return r ? { runner: r.runner, role: r.role, project: r.project, title: r.title } : null; },
  });
  const gpuJobProblem = (sid: string, runner: string) => locks.gpuJobProblem(sid, runner);
  registerImagegenRoutes(app, {
    gen, library, audit, gpuJobProblem,
    canView: (req) => {
      const p = (req as any).principal as Principal | undefined;
      return !!p && canSurface(policy, p.role, maintSurface()).allow;
    },
    runnerFor: (h) => { const a = authenticateRunner(h, claude.entries); return a.ok ? a.entry.id : null; },
    session: (sid) => { const r = claude.store.get(sid); return r ? { runner: r.runner, role: r.role, project: r.project, title: r.title } : null; },
  });
  /* wake_pc (src/wake-agent.ts, runner/src/wakepc.mjs): every casa-started agent may wake a machine, same path as the Wake button. */
  registerWakeAgentRoutes(app, {
    hub: claude, audit,
    runnerFor: (h) => { const a = authenticateRunner(h, claude.entries); return a.ok ? a.entry.id : null; },
    session: (sid) => { const r = claude.store.get(sid); return r ? { runner: r.runner, role: r.role, project: r.project, title: r.title } : null; },
    comfy: async (r) => (r === gen.runner ? (await gen.status()).comfy : null),
  });
  /* casa-vault (src/vault.ts, docs/vault.md): READ-ONLY vault lookups for team
     sessions on any runner. The only vault login lives on this box, in
     secrets/vault.json (CASA_VAULT_CONFIG_FILE), re-read at every unlock. */
  const vaultFile = process.env.CASA_VAULT_CONFIG_FILE?.trim() || '/secrets/vault.json';
  const vault = new Vault({
    readConfig: () => {
      let raw: string | null = null;
      try { raw = readFileSync(vaultFile, 'utf8'); } catch { raw = null; }
      return parseVaultConfig(raw, vaultFile === '/secrets/vault.json' ? 'secrets/vault.json' : vaultFile);
    },
    idleMs: (Number(process.env.CASA_VAULT_IDLE_MINUTES) || 10) * 60_000,
    log: (m) => app.log.info(m),
  });
  /* The WRITER (docs/vault.md "Writing"): a separate login in a separate file,
     secrets/vault-write.json (CASA_VAULT_WRITE_CONFIG_FILE). No file = writing
     is off and lookups are unaffected. Items it creates are recorded in
     data/vault-created.json; `set` changes only those. */
  const vaultWriteFile = process.env.CASA_VAULT_WRITE_CONFIG_FILE?.trim() || '/secrets/vault-write.json';
  const vaultWriteName = vaultWriteFile === '/secrets/vault-write.json' ? 'secrets/vault-write.json' : vaultWriteFile;
  const vaultWriter = new Vault({
    writable: true,
    readConfig: () => {
      let raw: string | null = null;
      try { raw = readFileSync(vaultWriteFile, 'utf8'); } catch { raw = null; }
      if (raw === null) return { config: null, problem: `writing to the vault is off on this server (no ${vaultWriteName}); see docs/vault.md` };
      return parseVaultConfig(raw, vaultWriteName);
    },
    idleMs: (Number(process.env.CASA_VAULT_IDLE_MINUTES) || 10) * 60_000,
    log: (m) => app.log.info(`writer: ${m}`),
  });
  app.addHook('onClose', async () => { vault.close(); vaultWriter.close(); });
  registerVaultRoutes(app, {
    vault, audit,
    writer: vaultWriter,
    owned: new VaultOwned(`${env.dataDir}/vault-created.json`),
    runnerFor: (h) => { const a = authenticateRunner(h, claude.entries); return a.ok ? a.entry.id : null; },
    session: (sid) => { const r = claude.store.get(sid); return r ? { runner: r.runner, role: r.role, project: r.project, title: r.title } : null; },
  });
  registerHarnessRoutes(app, {
    harness, audit, gpuJobProblem,
    canView: (req) => {
      const p = (req as any).principal as Principal | undefined;
      return !!p && canSurface(policy, p.role, maintSurface()).allow;
    },
    runnerFor: (h) => { const a = authenticateRunner(h, claude.entries); return a.ok ? a.entry.id : null; },
    session: (sid) => { const r = claude.store.get(sid); return r ? { runner: r.runner, role: r.role, project: r.project, title: r.title } : null; },
  });
}

// The web UI is served from this same origin: one origin means no CORS, and
// the browser's token never has to cross one.
app.setNotFoundHandler(async (req, reply) => {
  if (req.url.startsWith('/api/')) return reply.code(404).send({ error: 'not_found' });
  return serveStatic(req, reply, env.webRoot);
});

// ---- filtered live stream -------------------------------------------------
// One upstream HA socket, N filtered downstream sockets. Each client only ever
// receives entities its own role may read.
const wss = new WebSocketServer({ noServer: true });

interface Client {
  socket: WS;
  principal: Principal;
}
const clients = new Set<Client>();

/* An Alexa list changed in HA (someone spoke to Alexa): sync soon; a slow
   tick catches anything the state event did not show (the entity's state
   is only the open count, so a rename or a swap can leave it unchanged). */
if (kitchenMirror) {
  ha.onState((state: HaState) => { if (kitchenMirror.entities.has(state.entity_id)) kitchenMirror.poke(1500); });
  setInterval(() => kitchenMirror.poke(0), 60_000).unref();
}
ha.onState((state: HaState) => {
  for (const c of clients) {
    if (!canRead(policy, c.principal.role, state.entity_id).allow) continue;
    if (c.socket.readyState === 1) {
      c.socket.send(JSON.stringify({ type: 'state', state }));
    }
  }
});

/* ---- casa's own push: a point landed -------------------------------------
 *
 * The stream above carries Home Assistant states and nothing else, so a
 * `casa:ios` point — which never passes through HA at all — moved no dot until
 * the browser's 20-second poll came round. During a drive that is the whole
 * feature. See src/nudge.ts for the two holes this closes and for why widening
 * `device_tracker` into the member role's `allow_domains` was rejected as the
 * fix.
 *
 * COALESCED, so a phone draining its 200-point backlog is one frame and a drive
 * at a 10-second cadence is about six a minute. FILTERED to exactly what
 * `maySeePerson()` already permits, read fresh on every flush from the live
 * policy and the live roster rather than cached per socket — a membership
 * snapshot taken at connect time is a stale authorization decision, which is
 * the one kind this app does not keep.
 *
 * It carries person KEYS a viewer could already read from /api/v1/people, and
 * no positions: this is a "look again", not a second read path.
 */
const nudge = new MapNudge();
nudge.onFlush((keys) => {
  const sent = fanOut(keys, clients, {
    ready: (c) => c.socket.readyState === 1,
    viewer: (c) => ({
      surfaceAllowed: canSurface(policy, c.principal.role, 'people').allow,
      visible: people.visibleTo(c.principal.role).map((x) => x.key),
    }),
    send: (c, frame) => c.socket.send(JSON.stringify(frame)),
  });
  app.log.debug({ keys, clients: clients.size, sent }, 'map nudge');
});
people.onChange((person) => nudge.touch(person));
people.onChange((person) => haMqtt.notify(person));
/* Pause and resume: HA first (unavailable at once), then every open map. The
   expiry is audited here because no request carries it. */
people.onPause((person, paused, expired) => {
  if (paused) haMqtt.pause(person); else haMqtt.resume(person);
  /* Smart alerts drop their in-flight approach state for a paused person at
     once (observe() sees isPaused). Not on resume: that waits for a new fix. */
  if (paused) void smartAlerts.observe(person).catch((err) => app.log.error(`smart-alerts: ${(err as Error).message}`));
  nudge.touch(person);
  if (expired) {
    audit.log({ user: 'casa', role: 'system', source: 'system', method: 'people.pause_expired', target: person,
      decision: 'allow', reason: 'location sharing resumed: the pause ran out' });
  }
});
// Judged on every stored point; the 30 s tick in start() completes a dwell
// when the phone has gone quiet on arrival. Never throws into ingest().
people.onChange((person) => { void driveSummaries.observe(person).catch((err) => app.log.error(`drive-summary: ${(err as Error).message}`)); });
people.onChange((person) => { void liveActivities.observe(person).catch((err) => app.log.error(`live: ${(err as Error).message}`)); });
people.onChange((person) => { void smartAlerts.observe(person).catch((err) => app.log.error(`smart-alerts: ${(err as Error).message}`)); });
people.onChange((person) => { void placeAlerts.observe(person).catch((err) => app.log.error(`place-alerts: ${(err as Error).message}`)); });
/* An entry edge can reach casa before any fix inside the place does. */
people.onEntryEdge((person) => { void placeAlerts.observe(person).catch((err) => app.log.error(`place-alerts: ${(err as Error).message}`)); });

const claudeWss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });

/* Both servers' sockets cross Cloudflare, which cuts an idle one (the runner
   link dropped every ~125 s). See src/heartbeat.ts. */
const stopHeartbeats = [
  heartbeat(wss),
  heartbeat(claudeWss, { onDead: () => app.log.warn('claude: a socket missed two pongs; terminated') }),
  heartbeat(imSocket.wss),
];

/** The Claude page's two sockets: runners dialling in, and the phone. */
async function claudeUpgrade(request: any, socket: any, head: any, url: string): Promise<void> {
  const path = url.split('?')[0];
  const ip = String(request.headers['cf-connecting-ip'] ?? request.socket?.remoteAddress ?? '?');
  if (!claude) { socket.write('HTTP/1.1 404 Not Found\r\n\r\n'); socket.destroy(); return; }
  if (path === '/api/v1/claude/runner') {
    const a = authenticateRunner(request.headers.authorization, claude.entries);
    if (!a.ok) {
      claude.noteRejected(a.claimed, a.reason, ip);
      claude.broadcastOverview();
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    claudeWss.handleUpgrade(request, socket, head, (ws) => {
      audit.log({ user: `runner:${a.entry.id}`, role: 'runner', source: 'system', method: 'WS /api/v1/claude/runner', target: a.entry.accounts.join('+'), decision: 'allow', params: { ip } });
      claude.attachRunner(ws, a.entry, ip);
      ws.on('close', (code, reason) => app.log.info(`claude: runner ${a.entry.id} link closed (code ${code}${reason.length ? `, ${reason}` : ''})`));
    });
    return;
  }
  if (path === '/api/v1/claude/stream') {
    // Cookie sessions only: this is the page's own socket.
    const sid = readCookie(request.headers.cookie, SID);
    const row = sid ? sessions.get(sid) : null;
    if (!row || !canSurface(policy, row.role, 'claude').allow) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }
    const principal: Principal = { sub: row.sub, user: row.user, role: row.role, device: row.device, stepUpAt: row.auth_time, amr: [], via: 'oidc' };
    claudeWss.handleUpgrade(request, socket, head, (ws) => claude.attachPhone(ws, principal));
    return;
  }
  socket.destroy();
}

app.server.on('upgrade', async (request, socket, head) => {
  const url = request.url ?? '';
  if (url.startsWith('/api/v1/claude/')) {
    await claudeUpgrade(request, socket, head, url);
    return;
  }
  if (url.split('?')[0] === '/api/v1/imessage/stream') {
    imSocket.handle(request, socket, head);
    return;
  }
  if (!url.startsWith('/api/v1/stream')) {
    socket.destroy();
    return;
  }
  let principal: Principal;
  try {
    const sid = readCookie(request.headers.cookie, SID);
    const row = sid ? sessions.get(sid) : null;
    principal = row
      ? { sub: row.sub, user: row.user, role: row.role, device: row.device,
          stepUpAt: row.auth_time, amr: [], via: 'oidc' }
      : await verifyToken(bearerFrom(request.headers as any, url), users);
  } catch {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(request, socket as any, head, (ws) => {
    const client: Client = { socket: ws, principal };
    clients.add(client);
    const snapshot = filterStates(policy, principal.role, ha.snapshot());
    ws.send(
      JSON.stringify({
        type: 'snapshot',
        policy_version: policy.version,
        count: snapshot.length,
        states: snapshot,
      }),
    );
    audit.log({
      user: principal.user, role: principal.role, device: principal.device,
      source: 'ui', method: 'WS /api/v1/stream',
      decision: 'allow', params: { visible: snapshot.length },
    });
    ws.on('close', () => clients.delete(client));
    ws.on('error', () => clients.delete(client));
  });
});

/* Set once the tile keeper starts (below); a no-op until then. */
let stopTileKeeper: () => void = () => {};
let shuttingDown = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  app.log.info('shutting down');
  /* A deadline under Docker's 10 s stop timeout. Every deploy on 2026-12-03
     ran the full 10 s and was SIGKILLed ("Container failed to exit within
     10s of signal 15"): something in the close below waits on an open
     connection. Whatever it is, a stop must not cost ten seconds of outage. */
  setTimeout(() => {
    app.log.warn('shutdown: still waiting after 4 s — exiting anyway');
    process.exit(0);
  }, 4000).unref();
  /* Before people.stop(): a flush firing into closing sockets is noise, and the
     browser's poll is the floor under all of this anyway. */
  for (const stop of stopHeartbeats) stop();
  placeAlerts.stop();
  imessage.stop();
  driveSummaries.stop();
  smartAlerts.stop();
  phoneHealth.stop();
  petFind.stop();
  tractiveHistory.stop();
  liveActivities.stop();
  fun.stop();
  wrapped.close();
  await haMqtt.stop();
  maint.stop();
  stopTileKeeper();
  nudge.stop();
  people.stop();
  ha.stop();
  for (const c of clients) c.socket.close();
  await app.close();
  audit.close();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

ha.start();
/*
 * After ha.start(), never before: People seeds from `ha.states`, which is
 * empty until the socket has primed it. It also subscribes to onState, so a
 * cold cache here costs nothing — the first state event catches it up.
 */
people.start();
/* The map's tile cache: measure and cap it now, warm Home and the most
   visited places a little after start (src/tiles.ts startTileKeeper). */
stopTileKeeper = startTileKeeper(() => {
  const ps = people.placesByVisits(Date.now() - 60 * 86_400_000);
  const home = ps.find((p) => p.id === 'home') ?? null;
  return { home, others: ps.filter((p) => p !== home) };
}, { info: (m) => app.log.info(m), warn: (m) => app.log.warn(m) });
haMqtt.start();
maint.start();
imessage.start();
placeAlerts.start();
driveSummaries.start();
smartAlerts.start();
phoneHealth.start();
petFind.start();
tractiveHistory.start();
liveActivities.start();
fun.start();
if (env.placeAlerts !== 'live') app.log.warn(`place-alerts: mode is ${env.placeAlerts} (CASA_PLACE_ALERTS=${process.env.CASA_PLACE_ALERTS ?? ''}); nothing will be pushed`);
await app.listen({ port: env.port, host: env.host });
app.log.info(`casa-api listening on ${env.host}:${env.port}, policy v${policy.version}`);

/*
 * Build every archive thumbnail once, in the background, newest first.
 *
 * Without it the first visit to a day waits on sharp for each image; with it
 * the page is instant from the second night onward. Serial and unawaited: it
 * must never delay startup or compete with a request.
 */
void warmAllThumbs((m) => app.log.info(m));
