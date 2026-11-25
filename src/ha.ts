import WebSocket from 'ws';

export interface HaState {
  entity_id: string;
  state: string;
  attributes: Record<string, unknown>;
  last_changed?: string;
  last_updated?: string;
}

type Listener = (state: HaState) => void;

/**
 * One upstream connection to Home Assistant for the whole service.
 *
 * The state cache lives here and downstream subscribers are filtered per user
 * before anything leaves the process — the raw stream is never fanned out.
 */
export class HaClient {
  readonly states = new Map<string, HaState>();
  connected = false;
  lastError: string | null = null;
  private ws: WebSocket | null = null;
  private nextId = 1;
  private listeners = new Set<Listener>();
  private backoffMs = 1000;
  private stopped = false;

  constructor(
    private readonly httpUrl: string,
    private readonly token: string,
    private readonly log: (msg: string) => void = () => {},
  ) {}

  onState(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  start(): void {
    this.stopped = false;
    this.open();
  }

  stop(): void {
    this.stopped = true;
    this.ws?.close();
  }

  private wsUrl(): string {
    return `${this.httpUrl.replace(/^http/, 'ws')}/api/websocket`;
  }

  private open(): void {
    if (this.stopped) return;
    const ws = new WebSocket(this.wsUrl());
    this.ws = ws;

    ws.on('open', () => this.log(`ha: socket open -> ${this.wsUrl()}`));

    ws.on('message', (raw) => {
      let msg: any;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg.type === 'auth_required') {
        ws.send(JSON.stringify({ type: 'auth', access_token: this.token }));
        return;
      }
      if (msg.type === 'auth_invalid') {
        this.lastError = 'ha auth rejected the token';
        this.log(`ha: ${this.lastError}`);
        ws.close();
        return;
      }
      if (msg.type === 'auth_ok') {
        this.connected = true;
        this.lastError = null;
        this.backoffMs = 1000;
        ws.send(JSON.stringify({ id: this.nextId++, type: 'get_states' }));
        ws.send(JSON.stringify({ id: this.nextId++, type: 'subscribe_events', event_type: 'state_changed' }));
        return;
      }
      if (msg.type === 'result' && Array.isArray(msg.result)) {
        for (const s of msg.result as HaState[]) this.states.set(s.entity_id, s);
        this.log(`ha: state cache primed with ${this.states.size} entities`);
        return;
      }
      if (msg.type === 'event' && msg.event?.event_type === 'state_changed') {
        const newState = msg.event.data?.new_state as HaState | null;
        const entityId = msg.event.data?.entity_id as string | undefined;
        if (!newState) {
          if (entityId) this.states.delete(entityId);
          return;
        }
        this.states.set(newState.entity_id, newState);
        for (const fn of this.listeners) {
          try {
            fn(newState);
          } catch {
            /* a bad subscriber must not take down the upstream */
          }
        }
      }
    });

    const reopen = () => {
      this.connected = false;
      this.ws = null;
      if (this.stopped) return;
      const wait = this.backoffMs;
      this.backoffMs = Math.min(this.backoffMs * 2, 30_000);
      this.log(`ha: reconnecting in ${wait}ms`);
      setTimeout(() => this.open(), wait).unref?.();
    };

    ws.on('close', reopen);
    ws.on('error', (err) => {
      this.lastError = String(err instanceof Error ? err.message : err);
      this.log(`ha: socket error ${this.lastError}`);
    });
  }

  snapshot(): HaState[] {
    return [...this.states.values()];
  }

  /** Call a service over REST so the HTTP status is a real upstream result. */
  async callService(
    domain: string,
    service: string,
    data: Record<string, unknown>,
  ): Promise<{ status: number; body: unknown }> {
    const res = await fetch(`${this.httpUrl}/api/services/${domain}/${service}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(data),
      signal: AbortSignal.timeout(15_000),
    });
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    return { status: res.status, body };
  }
}
