import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Signed, expiring URLs for assets that must be fetched WITHOUT a session —
 * specifically the iOS Notification Service Extension, which downloads a push
 * image from a process that holds no credentials.
 */
export function sign(secret: string, path: string, expSec: number): string {
  return createHmac('sha256', secret).update(`${path}|${expSec}`).digest('base64url');
}

export function verify(secret: string, path: string, expSec: number, sig: string): boolean {
  if (!secret || !sig) return false;
  if (!Number.isFinite(expSec) || expSec * 1000 < Date.now()) return false;
  const expected = Buffer.from(sign(secret, path, expSec));
  const given = Buffer.from(sig);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

export function signedUrl(secret: string, base: string, path: string, ttlSec = 600): string {
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  return `${base}${path}?exp=${exp}&sig=${sign(secret, path, exp)}`;
}

/** Same signature, returned as a same-origin path for use in an <img src>. */
export function signedPath(secret: string, path: string, ttlSec = 1800): string {
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  return `${path}?exp=${exp}&sig=${sign(secret, path, exp)}`;
}
