/*
 * The BlueBubbles server on Devon's Mac, as casa's SERVER sees it
 * (docs/imessage.md). The browser never talks to the Mac and never sees the
 * password: every call here runs on casa-api.
 *
 *   BBClient  the REST API v1 (auth = ?password=), with a timeout per call and
 *             errors that say what failed (never an empty list as success).
 *   BBSocket  a minimal socket.io client (Engine.IO v4 over a plain WebSocket,
 *             no polling transport, no CDN, no new dependency): connect, answer
 *             pings, decode `42["event",data]` frames, reconnect with backoff.
 *
 * The password is put on the URL only at the moment of the request and is
 * scrubbed from every error message (`scrub`), so it cannot reach a log.
 */
import WebSocket from 'ws';

export interface BBConfig { url: string; password: string }

export class BBError extends Error {
  constructor(public kind: 'unreachable' | 'auth' | 'http' | 'timeout' | 'invalid', message: string, public status = 0) { super(message); }
}

/** Read the server URL and password: env CASA_BB_URL / CASA_BB_PASSWORD(_FILE), else secrets/bluebubbles.json {url, password}. */
export function readBBConfig(env: NodeJS.ProcessEnv = process.env, readFile: (p: string) => string | null): BBConfig | null {
  let url = (env.CASA_BB_URL ?? '').trim();
  let password = (env.CASA_BB_PASSWORD ?? '').trim();
  if (!password && env.CASA_BB_PASSWORD_FILE) password = (readFile(env.CASA_BB_PASSWORD_FILE) ?? '').trim();
  if (!url || !password) {
    const raw = readFile((env.CASA_BB_CONFIG_FILE ?? '').trim() || '/secrets/bluebubbles.json');
    if (raw) {
      try {
        const j = JSON.parse(raw) as { url?: unknown; password?: unknown };
        if (!url && typeof j.url === 'string') url = j.url.trim();
        if (!password && typeof j.password === 'string') password = j.password.trim();
      } catch { /* a malformed file is the same as none: status says not configured */ }
    }
  }
  if (!url || !password) return null;
  return { url: url.replace(/\/+$/, ''), password };
}

/** Remove the password (raw and URL-encoded) from any text before it is logged or shown. */
export function scrub(text: string, password: string): string {
  if (!password) return text;
  let out = text.split(password).join('***');
  const enc = encodeURIComponent(password);
  if (enc !== password) out = out.split(enc).join('***');
  return out;
}

type Query = Record<string, string | number | boolean | undefined>;

export class BBClient {
  constructor(private cfg: BBConfig, private o: { timeoutMs?: number; fetch?: typeof fetch } = {}) {}

  get base(): string { return this.cfg.url; }

  url(path: string, query: Query = {}): string {
    const u = new URL(`${this.cfg.url}/api/v1/${path.replace(/^\/+/, '')}`);
    for (const [k, v] of Object.entries(query)) if (v !== undefined) u.searchParams.set(k, String(v));
    u.searchParams.set('password', this.cfg.password);
    return u.toString();
  }

  /** The raw response (attachments): the caller streams the body. Throws BBError for anything but 2xx. */
  async raw(path: string, init: { method?: string; query?: Query; body?: BodyInit; headers?: Record<string, string>; timeoutMs?: number } = {}): Promise<Response> {
    const f = this.o.fetch ?? fetch;
    const ctl = new AbortController();
    const ms = init.timeoutMs ?? this.o.timeoutMs ?? 15_000;
    const timer = setTimeout(() => ctl.abort(), ms);
    let r: Response;
    try {
      r = await f(this.url(path, init.query), { method: init.method ?? 'GET', body: init.body, headers: init.headers, signal: ctl.signal });
    } catch (e) {
      clearTimeout(timer);
      if (ctl.signal.aborted) throw new BBError('timeout', `BlueBubbles did not answer within ${Math.round(ms / 1000)} s`);
      const err = e as Error & { cause?: { code?: string; message?: string } };
      const why = err.cause?.code || err.cause?.message || err.message;
      throw new BBError('unreachable', scrub(`cannot reach the Mac at ${this.cfg.url} (${why})`, this.cfg.password));
    }
    clearTimeout(timer);
    if (r.status === 401 || r.status === 403) {
      await r.body?.cancel().catch(() => {});
      throw new BBError('auth', 'BlueBubbles refused the password (check secrets/bluebubbles.json)', r.status);
    }
    if (!r.ok) {
      let msg = '';
      try { const j = await r.json() as { message?: string; error?: { message?: string } }; msg = j.error?.message || j.message || ''; } catch { /* not JSON */ }
      throw new BBError('http', scrub(`BlueBubbles ${path.split('?')[0]} → ${r.status}${msg ? `: ${msg}` : ''}`, this.cfg.password), r.status);
    }
    return r;
  }

  /** A JSON call; returns the envelope's `data`. */
  async call<T = unknown>(method: string, path: string, body?: unknown, query?: Query): Promise<T> {
    const r = await this.raw(path, {
      method, query,
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    });
    let j: { status?: number; data?: unknown; message?: string };
    try { j = await r.json() as typeof j; } catch { throw new BBError('invalid', `BlueBubbles ${path} answered something that is not JSON`); }
    return j.data as T;
  }
  get<T = unknown>(path: string, query?: Query) { return this.call<T>('GET', path, undefined, query); }
  post<T = unknown>(path: string, body?: unknown, query?: Query) { return this.call<T>('POST', path, body ?? {}, query); }
  del<T = unknown>(path: string, query?: Query) { return this.call<T>('DELETE', path, undefined, query); }
}

/* --------------------------------------------------------------- socket.io */

export interface SocketEvents {
  onOpen(): void;
  onClose(reason: string): void;
  onEvent(name: string, data: unknown): void;
}

/** Backoff for the n-th consecutive failure: 1 s, 2 s, 4 s … capped at 60 s, with ±20 % jitter. */
export function backoffMs(n: number, rand: () => number = Math.random): number {
  const base = Math.min(60_000, 1000 * 2 ** Math.max(0, n));
  return Math.round(base * (0.8 + rand() * 0.4));
}

/**
 * Engine.IO v4 framing, just enough of it: `0{open}`, `2` ping → `3` pong,
 * `40` connect, `41` disconnect, `42[...]` event, `44{err}` connect error.
 * With EIO=3 (older servers) the CLIENT pings, so a timer does that too.
 */
export class BBSocket {
  private ws: WebSocket | null = null;
  private stopped = true;
  private fails = 0;
  private retry: NodeJS.Timeout | null = null;
  private watchdog: NodeJS.Timeout | null = null;
  private pinger: NodeJS.Timeout | null = null;
  private pingWindow = 50_000;
  connected = false;
  lastError = '';
  nextRetryAt = 0;

  constructor(private cfg: BBConfig, private ev: SocketEvents, private o: { eio?: 3 | 4; backoff?: (n: number) => number } = {}) {}

  start(): void { if (!this.stopped) return; this.stopped = false; this.open(); }
  stop(): void {
    this.stopped = true;
    if (this.retry) clearTimeout(this.retry);
    this.clearTimers();
    try { this.ws?.terminate(); } catch { /* gone */ }
    this.ws = null;
    this.connected = false;
  }
  /** Drop the link and dial again now (an explicit retry from the page). */
  kick(): void { if (this.stopped) return; this.fails = 0; if (this.retry) clearTimeout(this.retry); try { this.ws?.terminate(); } catch { /* */ } if (!this.ws) this.open(); }

  private clearTimers() {
    if (this.watchdog) clearTimeout(this.watchdog);
    if (this.pinger) clearInterval(this.pinger);
    this.watchdog = this.pinger = null;
  }

  private open(): void {
    const eio = this.o.eio ?? 4;
    const u = new URL(this.cfg.url);
    u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
    u.pathname = `${u.pathname.replace(/\/+$/, '')}/socket.io/`;
    u.search = '';
    u.searchParams.set('EIO', String(eio));
    u.searchParams.set('transport', 'websocket');
    u.searchParams.set('password', this.cfg.password);
    const ws = new WebSocket(u.toString(), { handshakeTimeout: 10_000 });
    this.ws = ws;
    let closed = false;
    const fail = (reason: string) => {
      if (closed) return;
      closed = true;
      this.clearTimers();
      const was = this.connected;
      this.connected = false;
      this.lastError = scrub(reason, this.cfg.password);
      if (this.ws === ws) this.ws = null;
      try { ws.terminate(); } catch { /* */ }
      if (was) this.ev.onClose(this.lastError);
      if (this.stopped) return;
      const wait = (this.o.backoff ?? backoffMs)(this.fails++);
      this.nextRetryAt = Date.now() + wait;
      this.retry = setTimeout(() => { this.retry = null; if (!this.stopped) this.open(); }, wait);
      this.retry.unref?.();
    };
    const feed = () => {
      if (this.watchdog) clearTimeout(this.watchdog);
      this.watchdog = setTimeout(() => fail('no ping from BlueBubbles (link went quiet)'), this.pingWindow);
      this.watchdog.unref?.();
    };
    ws.on('message', (buf) => {
      const s = buf.toString();
      feed();
      const t = s[0];
      if (t === '0') {
        try {
          const o = JSON.parse(s.slice(1)) as { pingInterval?: number; pingTimeout?: number };
          this.pingWindow = (o.pingInterval ?? 25_000) + (o.pingTimeout ?? 20_000) + 5_000;
          if (eio === 3) { this.pinger = setInterval(() => { try { ws.send('2'); } catch { /* */ } }, o.pingInterval ?? 25_000); this.pinger.unref?.(); }
        } catch { /* defaults */ }
        feed();
        ws.send('40');
      } else if (t === '2') ws.send('3');
      else if (t === '1') fail('BlueBubbles closed the link');
      else if (t === '4') {
        const k = s[1];
        if (k === '0') { this.connected = true; this.fails = 0; this.lastError = ''; this.ev.onOpen(); }
        else if (k === '1') fail('BlueBubbles ended the session');
        else if (k === '4') fail(`BlueBubbles refused the socket (${s.slice(2, 200)})`);
        else if (k === '2') {
          const body = s.slice(2).replace(/^\d+/, '');   // an ack id may precede the array
          try {
            const arr = JSON.parse(body) as unknown[];
            if (Array.isArray(arr) && typeof arr[0] === 'string') this.ev.onEvent(arr[0], arr[1]);
          } catch { /* a frame we cannot read is skipped; catch-up covers the gap */ }
        }
      }
    });
    ws.on('unexpected-response', (_req, res) => fail(res.statusCode === 401 || res.statusCode === 403 ? 'BlueBubbles refused the password on the socket' : `socket upgrade refused (${res.statusCode})`));
    ws.on('error', (e) => fail(`socket error: ${(e as Error).message}`));
    ws.on('close', (code) => fail(`socket closed (${code})`));
  }
}
