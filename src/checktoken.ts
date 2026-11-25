/**
 * Diagnostic: verify one token exactly the way the server does and print the
 * precise reason it failed. Reads the token from argv or stdin.
 *
 *   docker compose exec -T api node dist/checktoken.js "<token>"
 */
import { readFileSync } from 'node:fs';
import { decodeProtectedHeader, decodeJwt } from 'jose';
import { env, loadUsers } from './config.js';
import { verifyToken } from './auth.js';

const raw = (process.argv[2] ?? readFileSync(0, 'utf8')).trim();
if (!raw) {
  console.error('no token given');
  process.exit(2);
}

console.log('--- expectations from this container ---');
console.log('  issuer  :', env.oidcIssuer || '(unset)');
console.log('  jwks    :', env.oidcJwks || '(unset)');
console.log('  audience:', env.oidcAudience || '(unset)');
console.log('  now     :', Math.floor(Date.now() / 1000));

try {
  console.log('--- token header ---');
  console.log(' ', JSON.stringify(decodeProtectedHeader(raw)));
  const claims = decodeJwt(raw);
  console.log('--- token claims (unverified) ---');
  console.log('  iss:', claims.iss, '| aud:', JSON.stringify(claims.aud));
  console.log('  sub:', claims.sub, '| exp:', claims.exp, '| iat:', claims.iat);
} catch (err) {
  console.log('  could not decode:', (err as Error).message);
}

try {
  const p = await verifyToken(raw, loadUsers());
  console.log('--- VERIFIED ---');
  console.log(' ', JSON.stringify(p));
} catch (err) {
  console.log('--- REJECTED ---');
  console.log(' ', (err as Error).message);
}
