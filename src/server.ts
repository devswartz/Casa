import Fastify from 'fastify';
import { WebSocketServer, type WebSocket as WS } from 'ws';
import { env, loadPolicy, loadUsers } from './config.js';
import { Audit } from './audit.js';
import { HaClient, type HaState } from './ha.js';
import { AuthError, bearerFrom, hasFreshStepUp, verifyToken, type Principal } from './auth.js';
import { canRead, canSurface, canWrite, domainOf, filterStates } from './policy.js';
import { registerRoutes } from './routes.js';
import { Push } from './push.js';
import { Chat } from './chat.js';
import { serveStatic } from './static.js';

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

const ha = new HaClient(env.haUrl, env.haToken, (m) => app.log.info(m));
const push = new Push(env.dataDir);
const chat = new Chat(env.dataDir);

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
    push: { apns_configured: push.configured() },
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
  try {
    req.principal = await verifyToken(bearerFrom(req.headers as any), users);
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

  if (decision.stepup && !hasFreshStepUp(p)) {
    audit.log({ ...base, decision: 'stepup-required', reason: 'no fresh assertion', ms: Date.now() - started });
    return reply.code(403).send({
      error: 'step_up_required',
      entity_id: entityId,
      max_age_sec: env.stepUpMaxAgeSec,
    });
  }

  const domain = domainOf(entityId);
  // A service may be given bare ("turn_on") or qualified ("light.turn_on").
  const service = body.service.includes('.') ? body.service.split('.')[1]! : body.service;
  const upstream = await ha.callService(domain, service, {
    entity_id: entityId,
    ...(body.data ?? {}),
  });
  audit.log({
    ...base,
    decision: 'allow',
    upstream_status: upstream.status,
    ms: Date.now() - started,
  });
  return reply.code(upstream.status >= 400 ? 502 : 200).send({
    ok: upstream.status < 400,
    upstream_status: upstream.status,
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

registerRoutes(app, { policy, audit, ha, push, chat });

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

ha.onState((state: HaState) => {
  for (const c of clients) {
    if (!canRead(policy, c.principal.role, state.entity_id).allow) continue;
    if (c.socket.readyState === 1) {
      c.socket.send(JSON.stringify({ type: 'state', state }));
    }
  }
});

app.server.on('upgrade', async (request, socket, head) => {
  const url = request.url ?? '';
  if (!url.startsWith('/api/v1/stream')) {
    socket.destroy();
    return;
  }
  let principal: Principal;
  try {
    principal = await verifyToken(bearerFrom(request.headers as any, url), users);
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

const shutdown = async () => {
  app.log.info('shutting down');
  ha.stop();
  for (const c of clients) c.socket.close();
  await app.close();
  audit.close();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

ha.start();
await app.listen({ port: env.port, host: env.host });
app.log.info(`casa-api listening on ${env.host}:${env.port}, policy v${policy.version}`);
