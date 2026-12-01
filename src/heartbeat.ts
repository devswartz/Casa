/**
 * Keeping casa's long-lived WebSockets alive through the proxy path, and
 * noticing when one has quietly died.
 *
 * WHY. Every socket here crosses Cloudflare and cloudflared, and an idle one is
 * cut there: the CT105 runner's link dropped every ~125 s on 2026-12-01
 * (casa-api logged `runner ct105 … connected` at 09:21:15, 09:23:21, 09:25:27;
 * the runner logged `link down` 125 s after each connect). Nothing in either
 * direction was sent while no session was running, so the path saw an idle
 * stream. A ping every 25 s is traffic the proxy counts; a socket that misses
 * two pongs in a row is terminated so its `close` handler runs and the peer
 * reconnects, instead of casa holding a half-open runner it thinks is online.
 *
 * Browsers answer pings on their own (RFC 6455 — no page code involved), so the
 * same call covers the phone's sockets too.
 */
import type { WebSocket as WS, WebSocketServer } from 'ws';

export const HEARTBEAT_MS = 25_000;
export const MISSED_LIMIT = 2;

export interface HeartbeatOpts {
  intervalMs?: number;
  /** Consecutive unanswered pings after which the socket is terminated. */
  missed?: number;
  onDead?: (ws: WS) => void;
}

/** Ping every client of `wss` on a timer. Returns a stop function. */
export function heartbeat(wss: Pick<WebSocketServer, 'clients'>, o: HeartbeatOpts = {}): () => void {
  const limit = o.missed ?? MISSED_LIMIT;
  const missed = new WeakMap<WS, number>();
  const timer = setInterval(() => {
    for (const ws of wss.clients) {
      if (!missed.has(ws)) {
        const alive = () => missed.set(ws, 0);
        ws.on('pong', alive);
        ws.on('message', alive);
        missed.set(ws, 0);
      }
      const n = missed.get(ws)!;
      if (n >= limit) {
        o.onDead?.(ws);
        ws.terminate();
        continue;
      }
      missed.set(ws, n + 1);
      try { ws.ping(); } catch { /* closing; its close handler cleans up */ }
    }
  }, o.intervalMs ?? HEARTBEAT_MS);
  timer.unref();
  return () => clearInterval(timer);
}
