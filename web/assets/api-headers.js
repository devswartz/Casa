/* The headers casa's own fetch wrapper (app.js api()) sends. Pure, so it is tested. */

/**
 * The headers api() sends. Header names are case-insensitive: a caller's
 * 'content-type' and a default 'Content-Type' used to be sent together, and
 * fetch joined them into "application/json, application/json", which Fastify
 * refuses with 415 before any route runs (Play on TV broke exactly so).
 */
export function apiHeaders(method, opts = {}) {
  const h = new Headers(opts.headers || {});
  // Proves the request came from this app's own code, not from someone
  // else's page riding the cookie. The server demands it on every
  // state-changing request; see the preHandler in src/server.ts.
  if (method !== 'GET' && method !== 'HEAD') h.set('X-Casa', '1');
  // JSON unless the caller named its own type (a photo upload sends image bytes);
  // a form with a file gets its type, with its boundary, from fetch itself.
  if (opts.body && !(opts.body instanceof FormData) && !h.has('content-type')) h.set('Content-Type', 'application/json');
  return h;
}
