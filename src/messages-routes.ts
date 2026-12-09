import type { FastifyInstance } from 'fastify';
import type { Principal } from './auth.js';
import type { Audit } from './audit.js';
import { actingRole } from './devicecreds.js';
import { LOVE_EMOJI, MAX_TEXT, RATE_PER_HOUR, type MessageRow, type Messages, type SendOutcome } from './messages.js';

/**
 * Notes between people on the Map (src/messages.ts). Behind the `people`
 * surface like the rest of the Map; per-person rules live in Messages.check().
 *
 *   GET  /api/v1/messages/meta            the Message button's state per person, the palette
 *   GET  /api/v1/people/:key/message/propose?not=  the "Thinking of you" note to preview {kind:'love', text}
 *   POST /api/v1/people/:key/message      {kind: love|emoji|text|checkin, emoji?, text?}; love's text must be a proposal
 *   GET  /api/v1/messages/:id             one note, for its sender or recipient (the push deep link)
 *   POST /api/v1/messages/:id/reply       {kind: heart|okay}, the recipient only
 *   GET  /api/v1/messages?with=<key>      the two people's recent notes
 *   PUT  /api/v1/messages/mute            {person, muted}: notes from them stop reaching you
 *   GET  /api/v1/messages/log             admin (`audit` surface): delivery log, never bodies
 *
 * Every send is audited with its kind and result; the text is not.
 */
export function registerMessageRoutes(app: FastifyInstance, deps: {
  messages: Messages;
  audit: Pick<Audit, 'log'>;
  surfaceAllowed: (role: string) => boolean;
  logAllowed: (role: string) => boolean;
  nameOf: (key: string) => string | null;
  /** A device credential (the notification action, iOS 1.0.2) acts with its user's role on /reply only. */
  roleOf?: (user: string) => string | null;
}): void {
  const { messages, audit } = deps;
  const who = (req: any) => req.principal as Principal;
  const notFound = (reply: any) => reply.code(404).send({ error: 'not_found' });

  const rowOut = (m: MessageRow, user: string) => ({
    id: m.id, ts: m.ts, from: m.sender, from_name: deps.nameOf(m.sender), to: m.recipient, kind: m.kind,
    text: m.body, mine: m.sender === user, answered_ms: m.answered_ms, reply_to: m.reply_to, result: m.result,
  });

  const answer = (reply: any, p: Principal, method: string, target: string, out: SendOutcome) => {
    audit.log({
      user: p.user, role: p.role, device: p.device, source: 'ui', method, target,
      params: { id: out.message?.id ?? null, kind: out.message?.kind ?? null, result: out.ok ? out.message.result : out.error },
      decision: out.ok ? 'allow' : 'deny', reason: out.ok ? 'note sent' : `note not sent: ${out.error}`,
    });
    if (!out.ok) {
      if (out.status === 404) return notFound(reply);
      return reply.code(out.status).send({ error: out.error, reason: out.reason, ...(out.message ? { id: out.message.id } : {}) });
    }
    return { ok: true, id: out.message.id, kind: out.message.kind, text: out.message.body, sent: out.sent, ...(out.warning ? { warning: out.warning } : {}) };
  };

  app.get('/api/v1/messages/meta', async (req, reply) => {
    const p = who(req);
    if (!deps.surfaceAllowed(p.role)) return notFound(reply);
    return { emoji: LOVE_EMOJI, max_len: MAX_TEXT, per_hour: RATE_PER_HOUR, peers: messages.peers(p.user, p.role) };
  });

  /* The note the button is about to send, so the screen can show it first.
     `?not=` is the one on screen, so a shuffle changes it. */
  app.get<{ Params: { key: string }; Querystring: { not?: string } }>('/api/v1/people/:key/message/propose', async (req, reply) => {
    const p = who(req);
    if (!deps.surfaceAllowed(p.role)) return notFound(reply);
    const bad = messages.check(p.user, p.role, req.params.key);
    if (bad) return bad.status === 404 ? notFound(reply) : reply.code(bad.status).send({ error: bad.error, reason: bad.reason });
    return { kind: 'love', text: messages.propose(p.user, req.params.key, req.query?.not) };
  });

  app.post<{ Params: { key: string }; Body: { kind?: unknown; text?: unknown; emoji?: unknown } }>('/api/v1/people/:key/message', async (req, reply) => {
    const p = who(req);
    if (!deps.surfaceAllowed(p.role)) return notFound(reply);
    const out = await messages.send(p.user, p.role, req.params.key, req.body ?? {});
    return answer(reply, p, 'POST /api/v1/people/:key/message', req.params.key, out);
  });

  app.get('/api/v1/messages/log', async (req, reply) => {
    const p = who(req);
    if (!deps.logAllowed(p.role)) return notFound(reply);
    const n = Number((req.query as { limit?: string })?.limit ?? 100);
    return { log: messages.log(Number.isFinite(n) ? n : 100) };
  });

  app.get<{ Querystring: { with?: string } }>('/api/v1/messages', async (req, reply) => {
    const p = who(req);
    if (!deps.surfaceAllowed(p.role)) return notFound(reply);
    const other = String(req.query?.with ?? '');
    if (!messages.peers(p.user, p.role).some((x) => x.key === other)) return notFound(reply);
    return { messages: messages.thread(p.user, other).map((m) => rowOut(m, p.user)) };
  });

  app.get<{ Params: { id: string } }>('/api/v1/messages/:id', async (req, reply) => {
    const p = who(req);
    if (!deps.surfaceAllowed(p.role)) return notFound(reply);
    const m = messages.get(Number(req.params.id));
    if (!m || (m.sender !== p.user && m.recipient !== p.user)) return notFound(reply);
    return rowOut(m, p.user);
  });

  /* The one route here a device credential may reach (src/devicecreds.ts):
     "Send a heart back" / "I'm okay" from the notification itself, with no
     webview alive. It acts with its user's role, looked up server-side. */
  app.post<{ Params: { id: string }; Body: { kind?: unknown } }>('/api/v1/messages/:id/reply', async (req, reply) => {
    const p0 = who(req);
    const role = deps.roleOf ? actingRole(p0, deps.roleOf) : p0.role;
    if (!role || !deps.surfaceAllowed(role)) return notFound(reply);
    const p = { ...p0, role };
    const out = await messages.reply(p.user, p.role, Number(req.params.id), req.body ?? {});
    return answer(reply, p, 'POST /api/v1/messages/:id/reply', String(req.params.id), out);
  });

  app.put<{ Body: { person?: unknown; muted?: unknown } }>('/api/v1/messages/mute', async (req, reply) => {
    const p = who(req);
    if (!deps.surfaceAllowed(p.role)) return notFound(reply);
    const person = String(req.body?.person ?? '');
    if (!messages.peers(p.user, p.role).some((x) => x.key === person)) return notFound(reply);
    if (typeof req.body?.muted !== 'boolean') return reply.code(400).send({ error: 'muted must be true or false' });
    messages.setMute(p.user, person, req.body.muted);
    audit.log({
      user: p.user, role: p.role, device: p.device, source: 'ui', method: 'PUT /api/v1/messages/mute',
      target: person, params: { muted: req.body.muted }, decision: 'allow', reason: 'note mute',
    });
    return { person, muted: req.body.muted };
  });
}
