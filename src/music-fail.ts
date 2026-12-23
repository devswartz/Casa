/**
 * A failed music request, for every music route (spotify, browse, rooms): its
 * status and plain reason go to the page, and a change that failed is audited
 * with why, so "it didn't play last night" can be answered.
 */
import type { FastifyReply } from 'fastify';
import type { Audit } from './audit.js';
import type { Principal } from './auth.js';

export function sendFailure(audit: Audit, p: Principal, req: any, reply: FastifyReply, e: unknown): FastifyReply {
  // SpotifyError, MusicError and BrowseError carry their status and reason; anything else is a fault in casa.
  const known = typeof (e as any)?.status === 'number' && typeof (e as any)?.toJSON === 'function';
  if (!known) req.log?.error?.(e);
  const status: number = known ? (e as any).status : 500;
  const body = known ? (e as any).toJSON() : { error: 'casa_error', service: 'casa', reason: `Something went wrong inside casa (${(e as Error)?.message ?? e}). Try again.` };
  if (req.method !== 'GET') audit.log({
    user: p.user, role: p.role, device: p.device, source: 'ui', method: `${req.method} ${req.routeOptions?.url ?? 'music'}`, target: req.params?.id, decision: 'allow', reason: `music failed: ${body.error}`,
    upstream_status: status, params: { error: body.reason, ...(body.room ? { room: body.room } : {}), ...(body.account ? { account: body.account } : {}) },
  });
  return reply.code(status).send(body);
}
