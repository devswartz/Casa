/**
 * Phase-zero dev token minter. Produces the HS256 tokens the verification
 * script uses before Pocket ID has passkeys enrolled.
 *
 *   node dist/mint.js devon            -> ordinary 10-minute access token
 *   node dist/mint.js vida --stepup    -> token carrying a fresh assertion
 *
 * Requires CASA_DEV_SECRET. Unset that secret and these stop being accepted.
 */
import { SignJWT } from 'jose';
import { env, loadUsers } from './config.js';

const args = process.argv.slice(2);
const who = args.find((a) => !a.startsWith('--'));
const stepup = args.includes('--stepup');

if (!who) {
  console.error('usage: node dist/mint.js <user> [--stepup]');
  process.exit(2);
}
if (!env.devSecret) {
  console.error('CASA_DEV_SECRET is not set — dev tokens are disabled');
  process.exit(2);
}

const users = loadUsers();
const mapping = users.find((u) => u.user === who);
if (!mapping) {
  console.error(`unknown user: ${who} (known: ${users.map((u) => u.user).join(', ')})`);
  process.exit(2);
}

const now = Math.floor(Date.now() / 1000);
const payload: Record<string, unknown> = {
  sub: `dev:${mapping.user}`,
  user: mapping.user,
  email: mapping.email ?? undefined,
  device: 'dev-cli',
};
if (stepup) {
  payload.amr = ['webauthn'];
  payload.auth_time = now;
}

const token = await new SignJWT(payload)
  .setProtectedHeader({ alg: 'HS256' })
  .setIssuedAt(now)
  .setAudience(env.oidcAudience)
  .setExpirationTime(now + env.accessTtlSec)
  .sign(new TextEncoder().encode(env.devSecret));

process.stdout.write(token + '\n');
