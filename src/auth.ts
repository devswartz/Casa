import { createRemoteJWKSet, jwtVerify, decodeProtectedHeader, type JWTPayload } from 'jose';
import { env, type UserMapping } from './config.js';

export interface Principal {
  sub: string;
  user: string;
  role: string;
  device: string | null;
  /** Unix seconds of the last authentication ceremony (OIDC `auth_time`). */
  stepUpAt: number | null;
  /** Whatever the IdP reported about *how* they authenticated. Recorded for
   *  the audit log; deliberately NOT used as the step-up gate — see below. */
  amr: string[];
  via: 'oidc' | 'dev' | 'demo' | 'device';
  /**
   * Present ONLY on a device credential, and it narrows rather than widens.
   *
   * A principal carrying scopes is refused every URL but the ones its scope
   * names — see `denyScoped()` in src/devicecreds.ts, which the preHandler
   * hook applies at the edge. A session principal has no `scopes` field at
   * all, so nothing here can be read as granting anything: the only code that
   * looks at it is code that denies.
   */
  scopes?: string[];
}

export class AuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthError';
  }
}

let jwks: ReturnType<typeof createRemoteJWKSet> | null = null;
function jwkSet() {
  if (!jwks) {
    if (!env.oidcJwks) throw new AuthError('no OIDC JWKS configured');
    jwks = createRemoteJWKSet(new URL(env.oidcJwks));
  }
  return jwks;
}

function mapUser(payload: JWTPayload, users: UserMapping[]): UserMapping {
  const sub = typeof payload.sub === 'string' ? payload.sub : '';
  const email = typeof payload.email === 'string' ? payload.email.toLowerCase() : '';
  const bySub = users.find((u) => u.sub && u.sub === sub);
  if (bySub) return bySub;
  const byEmail = email ? users.find((u) => u.email && u.email.toLowerCase() === email) : undefined;
  if (byEmail) return byEmail;
  throw new AuthError(`token subject is not a known user: ${sub || email || 'anonymous'}`);
}

/**
 * Step-up freshness comes from OIDC `auth_time`, not from `amr`.
 *
 * The original design required `amr` to contain "webauthn". Measured against
 * the real IdP on 2026-11-25, Pocket ID reports `amr: ["otp"]` even for a
 * browser login completed with a passkey, so that gate would never have
 * fired — locks would have been permanently unreachable rather than
 * protected, which is a failure mode that looks like security.
 *
 * `auth_time` is the standards-based answer: the client demands a fresh
 * ceremony with `prompt=login&max_age=0`, and the IdP states when it
 * happened. The app still renders an explicit confirmation for these
 * actions; this is the server-side half of that guarantee.
 */
function stepUpFrom(payload: JWTPayload): number | null {
  const at = payload.auth_time ?? payload.stepup_at;
  if (typeof at === 'number') return at;
  // Dev tokens may assert it directly.
  return payload.stepup === true && typeof payload.iat === 'number' ? payload.iat : null;
}

function amrFrom(payload: JWTPayload): string[] {
  const amr = payload.amr;
  if (Array.isArray(amr)) return amr.filter((x): x is string => typeof x === 'string');
  return typeof amr === 'string' ? [amr] : [];
}

export async function verifyToken(raw: string, users: UserMapping[]): Promise<Principal> {
  if (!raw) throw new AuthError('missing bearer token');

  let alg: string | undefined;
  try {
    alg = decodeProtectedHeader(raw).alg;
  } catch {
    throw new AuthError('malformed token');
  }

  // Phase-zero dev tokens. Only ever accepted while CASA_DEV_SECRET is set,
  // which must not be true once the hostname is published.
  if (alg === 'HS256') {
    if (!env.devSecret) throw new AuthError('HS256 tokens are not accepted');
    const { payload } = await jwtVerify(raw, new TextEncoder().encode(env.devSecret), {
      audience: env.oidcAudience,
    });
    // Dev tokens name the user directly. This shortcut exists ONLY on the
    // HS256 path — an OIDC token's own `user` claim is never trusted.
    const named = typeof payload.user === 'string' ? payload.user : '';
    const mapped = users.find((u) => u.user === named) ?? mapUser(payload, users);
    return {
      sub: String(payload.sub ?? mapped.user),
      user: mapped.user,
      role: mapped.role,
      device: typeof payload.device === 'string' ? payload.device : null,
      stepUpAt: stepUpFrom(payload),
      amr: amrFrom(payload),
      via: 'dev',
    };
  }

  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(raw, jwkSet(), {
      issuer: env.oidcIssuer || undefined,
      audience: env.oidcAudience,
    }));
  } catch (err) {
    // Keep the underlying reason: jose's `code` is the difference between a
    // clock problem, a key mismatch and a wrong audience, and guessing
    // between them costs a round trip every time.
    const e = err as { code?: string; message?: string; claim?: string };
    const parts = [e.code, e.claim, e.message].filter(Boolean);
    throw new AuthError(`oidc verify failed: ${parts.join(' | ') || String(err)}`);
  }
  const mapped = mapUser(payload, users);
  return {
    sub: String(payload.sub ?? ''),
    user: mapped.user,
    role: mapped.role,
    device: typeof payload.device === 'string' ? payload.device : null,
    stepUpAt: stepUpFrom(payload),
    amr: amrFrom(payload),
    via: 'oidc',
  };
}

/** A step-up is only good for a short window after the ceremony itself. */
export function hasFreshStepUp(p: Principal, nowSec = Math.floor(Date.now() / 1000)): boolean {
  if (p.stepUpAt === null) return false;
  const age = nowSec - p.stepUpAt;
  return age >= 0 && age <= env.stepUpMaxAgeSec;
}

export function bearerFrom(headers: Record<string, unknown>, url?: string): string {
  const h = headers['authorization'];
  if (typeof h === 'string' && h.toLowerCase().startsWith('bearer ')) return h.slice(7).trim();
  if (url) {
    const q = new URL(url, 'http://local').searchParams.get('access_token');
    if (q) return q;
  }
  return '';
}
