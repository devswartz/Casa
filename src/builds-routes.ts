/*
 * HTTP for Apple build status (src/builds.ts, docs/builds.md).
 *
 *   POST /api/builds/events            no session. notify.sh: bearer; Xcode Cloud:
 *                                      ?app=&key=; ASC webhooks: x-apple-signature.
 *                                      server.ts skips the session preHandler for
 *                                      exactly this method+path.
 *   GET  /api/builds[?app=]            read-only. Devon's session (admin), or an
 *                                      agent's runner bearer (casarun1.…).
 *   GET  /api/builds/:app/refs         admin: main + the repo's tags, for the picker.
 *   POST /api/builds/:app/dispatch     admin: "Ship to TestFlight" {ref}.
 *
 * Every refusal says why. A 2xx from /events means the event is on disk.
 */
import { existsSync, readFileSync } from 'node:fs';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Audit } from './audit.js';
import {
  BuildStore, REF, appForApplePayload, appStatus, bearerMatches, dedupeKey, dispatchUnavailable, dispatchWorkflow,
  isXcodeCloudPayload, listTags, mapAscWebhook, mapXcodeCloud, newEventId, parseNotifyEvent, pushKind, pushPayload,
  verifyAppleSignature, xcodeCloudKeyMatches, type BuildApp, type BuildEvent, type Fetcher, type Source,
} from './builds.js';

export const BUILD_EVENTS_PATH = '/api/builds/events';
export const BUILDS_PATH = '/api/builds';
export const MIN_SECRET_LEN = 24;
export const EVENTS_BODY_LIMIT = 256 * 1024;

/** For the session preHandler: the event intake carries its own credential. */
export function isBuildEventsPath(method: string, url: string): boolean {
  return method === 'POST' && url.split('?')[0] === BUILD_EVENTS_PATH;
}

/** For the session preHandler: an agent reading build status with its runner's bearer. */
export function isAgentBuildsRead(method: string, url: string, authorization: unknown): boolean {
  return method === 'GET' && url.split('?')[0] === BUILDS_PATH && typeof authorization === 'string' && /^Bearer casarun1\./.test(authorization);
}

/**
 * A secret from the box: env `NAME`, else the file env `NAME_FILE` points at,
 * else `defaultFile` (in /secrets, the read-only mount of /opt/casa/secrets).
 * Read on every call, so dropping the file in needs no restart.
 */
export function readSecret(name: string, defaultFile: string, env: NodeJS.ProcessEnv = process.env): string {
  const v = (env[name] ?? '').trim();
  if (v) return v;
  const file = (env[`${name}_FILE`] ?? '').trim() || defaultFile;
  try {
    return existsSync(file) ? readFileSync(file, 'utf8').trim() : '';
  } catch {
    return '';
  }
}

export interface BuildsDeps {
  store: BuildStore;
  audit: Audit;
  /** False in fixture mode: every route answers 404. */
  enabled: boolean;
  apps: () => { apps: BuildApp[]; problems: string[] };
  /** The shared secret: notify.sh's bearer and the Xcode Cloud URL keys. */
  secret: () => string;
  /** App Store Connect's webhook signing secret (defaults to `secret` in server.ts). */
  webhookSecret: () => string;
  githubToken: () => string;
  push: { sendToUser(user: string, payload: unknown): Promise<{ sent: number; failed: number; pruned: number; errors: string[] }> };
  pushTo: string;
  /** Is this request Devon's session (admin)? */
  canView: (req: FastifyRequest) => boolean;
  /** The runner id for a valid runner bearer, else null. */
  runnerFor: (authorization: string | undefined) => string | null;
  fetch?: Fetcher;
  now?: () => number;
  log?: (m: string) => void;
}

export function registerBuildsRoutes(app: FastifyInstance, d: BuildsDeps): void {
  const now = d.now ?? Date.now;
  const fetcher: Fetcher = d.fetch ?? ((u, i) => fetch(u, i));
  let lastDenyAudit = 0;

  const secretProblem = (): string | null => {
    const s = d.secret();
    if (!s) return 'CASA_BUILDS_TOKEN is not set on this server (env, or secrets/builds-token): build events are refused';
    if (s.length < MIN_SECRET_LEN) return `CASA_BUILDS_TOKEN is shorter than ${MIN_SECRET_LEN} characters: build events are refused`;
    return null;
  };

  const deny = (reply: FastifyReply, why: string) => {
    if (now() - lastDenyAudit > 60_000) {
      lastDenyAudit = now();
      d.audit.log({ user: 'build-sender', role: 'builds-ingest', source: 'system', method: `POST ${BUILD_EVENTS_PATH}`, params: null, decision: 'deny', reason: why });
    }
    return reply.code(401).send({ error: 'unauthorized', reason: why });
  };

  /** Store, then push if this event warrants one. The reply is decided here. */
  async function accept(reply: FastifyReply, source: Source, ev: Omit<BuildEvent, 'id' | 'at' | 'source'>, buildApp: BuildApp) {
    const t = now();
    const full: BuildEvent = { id: newEventId(), at: t, source, ...ev };
    const twin = d.store.findDuplicate({ ...full }, t);
    const stored = twin ?? full;
    if (!twin) {
      try {
        d.store.append(full);
      } catch (e) {
        d.log?.(`builds: event for ${ev.app} NOT stored: ${(e as Error).message}`);
        return reply.code(500).send({ error: 'not_stored', reason: (e as Error).message });
      }
    }
    const kind = pushKind(stored);
    let push: Record<string, unknown> | null = null;
    if (kind) {
      const key = dedupeKey(stored, kind);
      if (d.store.wasPushed(key)) push = { kind, deduped: true };
      else {
        const r = await d.push.sendToUser(d.pushTo, pushPayload(stored, kind, buildApp.name)).catch((e: Error) => ({ sent: 0, failed: 1, pruned: 0, errors: [e.message] }));
        push = { kind, sent: r.sent, failed: r.failed, errors: r.errors };
        if (r.sent > 0) {
          try { d.store.markPushed(key, t); } catch (e) { d.log?.(`builds: push sent but dedupe record not written: ${(e as Error).message}`); }
        } else {
          d.log?.(`builds: ${kind} push for ${ev.app} failed: ${r.errors.join('; ')}`);
          // notify.sh falls back to HA notify on a non-2xx; Apple has no fallback and would only retry.
          if (source === 'notify') return reply.code(502).send({ error: 'push_failed', stored: true, event_id: stored.id, reason: r.errors.join('; ') || 'nothing was delivered' });
        }
      }
    }
    return reply.code(200).send({ stored: true, duplicate: !!twin, event_id: stored.id, push });
  }

  void app.register(async (sub) => {
    // The raw bytes, for the signature. Every content type, so a webhook with
    // an unexpected one is still answered by this handler, with a reason.
    sub.removeAllContentTypeParsers();
    sub.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

    sub.post(BUILD_EVENTS_PATH, { bodyLimit: EVENTS_BODY_LIMIT }, async (req, reply) => {
      if (!d.enabled) return reply.code(404).send({ error: 'not_found' });
      const off = secretProblem();
      if (off) return reply.code(503).send({ error: 'disabled', reason: off });
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const { apps, problems } = d.apps();
      const q = (req.query ?? {}) as Record<string, unknown>;
      const appParam = typeof q.app === 'string' && q.app ? q.app : null;
      const sig = req.headers['x-apple-signature'];
      const auth = req.headers['authorization'];
      const bearer = typeof auth === 'string' && /^bearer /i.test(auth) ? auth.slice(7).trim() : '';

      let body: unknown;
      const parse = (): string | null => {
        try { body = JSON.parse(raw.toString('utf8')); return null; } catch { return 'body is not JSON'; }
      };

      // (b2) App Store Connect API webhook: signed.
      if (sig !== undefined) {
        if (!verifyAppleSignature(sig, raw, d.webhookSecret())) return deny(reply, 'x-apple-signature does not match');
        const bad = parse();
        if (bad) return reply.code(400).send({ error: 'invalid', reason: bad });
        const target = appForApplePayload(body, apps, appParam);
        if (!target) return reply.code(400).send({ error: 'unknown_app', reason: appParam ? `app ${appParam} is not configured` : 'add ?app=<key> to the webhook URL, or asc_app_id/xcode_cloud_product in lab.yaml', problems });
        const ev = isXcodeCloudPayload(body) ? mapXcodeCloud(body, target.key) : mapAscWebhook(body, target.key);
        if (!ev) return reply.code(200).send({ stored: false, ignored: true, reason: 'not a build event (acknowledged)' });
        return accept(reply, isXcodeCloudPayload(body) ? 'xcode-cloud' : 'asc', ev, target);
      }

      // (a) notify.sh: bearer.
      if (bearer) {
        if (!bearerMatches(bearer, d.secret())) return deny(reply, 'bad bearer token');
        const bad = parse();
        if (bad) return reply.code(400).send({ error: 'invalid', reason: bad });
        const ev = parseNotifyEvent(body, (k) => apps.some((a) => a.key === k));
        if (ev instanceof Error) {
          d.audit.log({ user: 'build-sender', role: 'builds-ingest', source: 'system', method: `POST ${BUILD_EVENTS_PATH}`, params: null, decision: 'deny', reason: `invalid: ${ev.message}` });
          return reply.code(400).send({ error: 'invalid', reason: ev.message, ...(problems.length ? { problems } : {}) });
        }
        return accept(reply, 'notify', ev, apps.find((a) => a.key === ev.app)!);
      }

      // (b1) Xcode Cloud webhook: unsigned by Apple, so the URL carries a per-app key.
      if (typeof q.key === 'string' && appParam) {
        const target = apps.find((a) => a.key === appParam);
        if (!target) return reply.code(400).send({ error: 'unknown_app', reason: `app ${appParam} is not configured` });
        if (!xcodeCloudKeyMatches(q.key, d.secret(), appParam)) return deny(reply, `bad key for app ${appParam}`);
        const bad = parse();
        if (bad) return reply.code(400).send({ error: 'invalid', reason: bad });
        if (!isXcodeCloudPayload(body)) return reply.code(400).send({ error: 'invalid', reason: 'not an Xcode Cloud webhook payload (ciBuildRun.id and metadata.attributes.eventType are required)' });
        const ev = mapXcodeCloud(body, target.key);
        if (!ev) return reply.code(200).send({ stored: false, ignored: true, reason: 'event type is not a build state (acknowledged)' });
        return accept(reply, 'xcode-cloud', ev, target);
      }

      return deny(reply, 'no credential: send Authorization: Bearer, x-apple-signature, or ?app=&key=');
    });
  });

  /* ------------------------------------------------------------ reads --- */

  const view = () => {
    const { apps, problems } = d.apps();
    const t = now();
    const token = d.githubToken();
    return {
      apps, problems, t,
      rows: apps.map((a) => ({ ...appStatus(a, d.store.events(a.key), t), dispatch_unavailable: dispatchUnavailable(a, token) })),
    };
  };

  app.get(BUILDS_PATH, async (req, reply) => {
    if (!d.enabled) return reply.code(404).send({ error: 'not_found' });
    const runner = (req as { principal?: unknown }).principal ? null : d.runnerFor(req.headers.authorization);
    if (!runner && !d.canView(req)) return reply.code(404).send({ error: 'not_found' });
    const v = view();
    const q = (req.query ?? {}) as Record<string, unknown>;
    const base = {
      generated: v.t,
      store_error: d.store.loadError,
      intake: secretProblem() ?? 'ok',
      problems: v.problems,
    };
    if (typeof q.app === 'string' && q.app) {
      const row = v.rows.find((r) => r.key === q.app);
      if (!row) return reply.code(404).send({ error: 'unknown_app', reason: `app ${q.app} is not configured; known: ${v.apps.map((a) => a.key).join(', ') || 'none'}` });
      return { ...base, app: row, events: [...d.store.events(row.key)].reverse() };
    }
    return { ...base, apps: v.rows };
  });

  const adminApp = (req: FastifyRequest, reply: FastifyReply): BuildApp | null => {
    if (!d.enabled || !d.canView(req)) { void reply.code(404).send({ error: 'not_found' }); return null; }
    const key = (req.params as { app: string }).app;
    const a = d.apps().apps.find((x) => x.key === key);
    if (!a) { void reply.code(404).send({ error: 'unknown_app', reason: `app ${key} is not configured` }); return null; }
    return a;
  };

  app.get(`${BUILDS_PATH}/:app/refs`, async (req, reply) => {
    const a = adminApp(req, reply);
    if (!a) return;
    const token = d.githubToken();
    const off = dispatchUnavailable(a, token);
    if (off) return reply.code(409).send({ error: 'unavailable', reason: off });
    try {
      const tags = await listTags(fetcher, token, a);
      return { refs: ['main', ...tags.filter((t) => t !== 'main')] };
    } catch (e) {
      return reply.code(502).send({ error: 'github', reason: (e as Error).message, refs: ['main'] });
    }
  });

  app.post(`${BUILDS_PATH}/:app/dispatch`, async (req, reply) => {
    const a = adminApp(req, reply);
    if (!a) return;
    const p = (req as { principal?: { user: string; role: string } }).principal;
    const b = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const ref = typeof b.ref === 'string' && b.ref.trim() ? b.ref.trim() : 'main';
    const token = d.githubToken();
    const audit = (decision: 'allow' | 'deny', reason: string | null) => d.audit.log({
      user: p?.user ?? 'unknown', role: p?.role ?? 'none', source: 'ui', method: `POST ${BUILDS_PATH}/:app/dispatch`, target: a.key, params: { ref }, decision, reason,
    });
    const off = dispatchUnavailable(a, token);
    if (off) { audit('deny', off); return reply.code(409).send({ error: 'unavailable', reason: off }); }
    if (!REF.test(ref)) { audit('deny', 'bad ref'); return reply.code(400).send({ error: 'invalid', reason: 'ref must be a branch or tag name' }); }
    if (d.store.loadError) return reply.code(500).send({ error: 'store', reason: d.store.loadError });
    const st = appStatus(a, d.store.events(a.key), now());
    if (st.running) {
      const why = `a ${a.name} build is ${st.running.status} (${st.running.lane}, ${st.running.stage}) since ${new Date(st.running.since).toISOString()}; wait for it to finish`;
      audit('deny', why);
      return reply.code(409).send({ error: 'busy', reason: why });
    }
    let url: string;
    try {
      ({ url } = await dispatchWorkflow(fetcher, token, a, ref));
    } catch (e) {
      audit('deny', `dispatch failed: ${(e as Error).message}`);
      return reply.code(502).send({ error: 'dispatch_failed', reason: (e as Error).message });
    }
    audit('allow', null);
    // Recorded as queued so the card shows it and a second tap is refused until
    // the pipeline's own events take over.
    let note: string | null = null;
    try {
      d.store.append({ id: newEventId(), at: now(), source: 'casa', app: a.key, lane: 'manual', stage: 'dispatch', status: 'queued', version: null, build: null, sha: null, duration_s: null, url, error: null });
    } catch (e) {
      note = `dispatched, but not recorded here: ${(e as Error).message}`;
    }
    return { dispatched: true, app: a.key, ref, url, note };
  });
}
