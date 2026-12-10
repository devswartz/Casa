/*
 * The runner's one connection to casa: dialled OUT, authenticated, resilient.
 *
 * Out, because the work PC sits behind NAT and a corporate network. The work
 * PC dials the public hostname over TLS. ct105 dials casa's LAN port first
 * (ws://192.168.12.151:3200, since 2026-12-10: Cloudflare tunnel blips dropped
 * it 13 times that day) with the public URL as its automatic fallback
 * (config "casaFallback"). One code path either way.
 *
 * Authentication is a bearer header on the upgrade request:
 *     Authorization: Bearer casarun1.<runner-id>.<secret>
 * casa holds only the SHA-256 of each runner's secret, so its config cannot be
 * used to impersonate a runner. An unknown or wrong secret is refused before
 * the upgrade completes, and casa shows the refusal on the Claude page.
 *
 * Delivery: every persisted frame (events, files) carries an id and sits in an
 * outbox until casa acks it, so a dropped link loses nothing — the outbox is
 * replayed in order after the next hello. Ephemeral frames (live text deltas)
 * are sent best-effort and never queued.
 */
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';

export const PROTOCOL = 1;

/*
 * Heartbeat. An idle link is cut on the proxy path (Cloudflare): on
 * 2026-12-01 it dropped every ~125 s while no session ran. casa pings every
 * 25 s too (src/heartbeat.ts); this side pings as well so a dead path is
 * noticed from here — two unanswered pings and the socket is terminated,
 * which runs the normal close-and-reconnect.
 */
export const HEARTBEAT_MS = 25_000;
export const MISSED_LIMIT = 2;

export function authHeader(runnerId, secret) {
  if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(runnerId)) throw new Error('runner id must be lowercase letters, digits and dashes');
  if (!secret || secret.length < 32) throw new Error('runner secret is missing or shorter than 32 characters');
  return `Bearer casarun1.${runnerId}.${secret}`;
}

export class Link extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.url        wss://…/api/v1/claude/runner
   * @param {string[]} [o.fallback] tried in order when a connection attempt
   *   fails before it opens; any drop of an OPEN link goes back to o.url
   * @param {string} o.runnerId
   * @param {string} o.secret
   * @param {() => object} o.hello  builds the hello frame at each (re)connect
   * @param {number} [o.maxOutbox]
   * @param {number} [o.heartbeatMs]
   * @param {typeof WebSocket} [o.WebSocketImpl]
   */
  constructor(o) {
    super();
    this.o = o;
    this.ws = null;
    this.ready = false;
    this.outbox = new Map();
    this.backoff = 1000;
    this.stopped = false;
    this.lastError = null;
    this.urls = [o.url, ...(o.fallback ?? [])];
    this.urlIndex = 0;
  }

  /** The URL the current (or next) connection dials. */
  get url() { return this.urls[this.urlIndex]; }

  start() { this.connect(); }

  connect() {
    if (this.stopped) return;
    const WS = this.o.WebSocketImpl ?? WebSocket;
    const ws = new WS(this.url, { headers: { Authorization: authHeader(this.o.runnerId, this.o.secret) }, handshakeTimeout: 15_000 });
    this.ws = ws;
    let missed = 0;
    let beat = null;
    let unreachable = false;
    let opened = false;
    const alive = () => { missed = 0; };
    ws.on('pong', alive);
    ws.on('open', () => {
      opened = true;
      this.backoff = 1000;
      this.lastError = null; // a reason from an earlier connection would mislabel this one's close
      beat = setInterval(() => {
        if (missed >= MISSED_LIMIT) {
          this.lastError = `no pong from casa for ${missed} heartbeats`;
          ws.terminate();
          return;
        }
        missed++;
        try { ws.ping(); } catch { /* closing */ }
      }, this.o.heartbeatMs ?? HEARTBEAT_MS);
      ws.send(JSON.stringify({ type: 'hello', v: PROTOCOL, ...this.o.hello() }));
    });
    ws.on('unexpected-response', (_req, res) => {
      const code = res.statusCode;
      // 5xx = casa was not reached at all: Cloudflare answers 530 while the
      // tunnel is down (WAN outage) and 502 while casa-api restarts on a
      // deploy. Not a refusal: no "check the secret" (2026-12-04 the ct105 log
      // said exactly that through a WAN outage) and no slow retry; the normal
      // backoff brings the runner back as soon as casa answers again.
      if (code >= 500) {
        this.lastError = `casa unreachable: HTTP ${code} from the proxy (tunnel, network or casa itself is down)`;
        this.emit('unreachable', code);
        // A listened 'unexpected-response' leaves the request open until the
        // 15 s handshake timeout; end it now and keep this reason for 'down'.
        unreachable = true;
        try { ws.terminate(); } catch { /* gone */ }
        return;
      }
      // 401 = casa does not know this runner (or the secret is wrong). Logged
      // loudly; retried slowly so a fixed config is picked up without a restart.
      this.lastError = `casa refused the connection: HTTP ${code}`;
      this.emit('refused', code);
      this.backoff = Math.max(this.backoff, 60_000);
    });
    ws.on('message', (buf) => {
      alive();
      let f;
      try { f = JSON.parse(String(buf)); } catch { return; }
      if (f.type === 'welcome') {
        this.ready = true;
        this.emit('ready', f);
        for (const frame of this.outbox.values()) ws.send(JSON.stringify(frame));
        return;
      }
      if (f.type === 'ack') { for (const id of [].concat(f.ids ?? f.id ?? [])) { this.outbox.delete(id); this.emit('acked', id); } return; }
      if (f.type === 'reject') { this.lastError = `casa rejected hello: ${f.reason}`; this.emit('rejected', f.reason); return; }
      this.emit('frame', f);
    });
    ws.on('close', (code, reason) => {
      clearInterval(beat);
      this.ready = false;
      this.lastClose = { code, reason: String(reason ?? '') };
      this.emit('down', this.lastClose);
      if (this.stopped) return;
      // Several URLs (LAN first, tunnel second): an attempt that never opened
      // moves on to the next one at once; a drop of an open link starts again
      // from the primary, so a fallback is only used while it is needed.
      let wait = this.backoff;
      if (this.urls.length > 1) {
        if (opened) this.urlIndex = 0;
        else {
          this.urlIndex = (this.urlIndex + 1) % this.urls.length;
          if (this.urlIndex !== 0 && code !== 4009) wait = Math.min(wait, 1000);
        }
      }
      // casa keeps a live first instance and refuses a second (src/claude.ts
      // attachRunner): this process is the duplicate. Retry rarely, so the
      // working one is left alone and the fault stays visible on casa's page.
      if (code === 4009) {
        this.lastError = 'another instance of this runner is already connected to casa; this one is a duplicate (retrying every 5 min)';
        this.backoff = 300_000;
        wait = this.backoff;
      }
      this.backoff = code === 4009 ? 300_000 : Math.min(this.backoff * 2, 60_000);
      setTimeout(() => this.connect(), wait); // NOT unref: this timer is what keeps the process alive while the link is down
    });
    ws.on('error', (e) => { if (!unreachable) this.lastError = String(e?.message ?? e); });
  }

  /** A frame that must arrive: queued until acked. */
  sendDurable(frame) {
    const max = this.o.maxOutbox ?? 5000;
    if (this.outbox.size >= max) {
      const oldest = this.outbox.keys().next().value;
      this.outbox.delete(oldest);
      this.emit('overflow', oldest);
    }
    this.outbox.set(frame.id, frame);
    if (this.ready) this.ws.send(JSON.stringify(frame));
  }

  /** Best effort. */
  send(frame) {
    if (this.ready && this.ws?.readyState === 1) this.ws.send(JSON.stringify(frame));
  }

  stop() { this.stopped = true; try { this.ws?.close(); } catch { /* gone */ } }
}
