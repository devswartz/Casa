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
  /** entity_id → area name, resolved from HA's own registries. */
  readonly areas = new Map<string, string>();
  areasLoaded = false;
  connected = false;
  lastError: string | null = null;
  private ws: WebSocket | null = null;
  private nextId = 1;
  private pending = new Map<number, (result: unknown) => void>();
  private areaNames = new Map<string, string>();
  private deviceArea = new Map<string, string>();
  private registryTimer: ReturnType<typeof setTimeout> | undefined;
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
        this.send(ws, { type: 'get_states' }, (result) => {
          for (const s of result as HaState[]) this.states.set(s.entity_id, s);
          this.log(`ha: state cache primed with ${this.states.size} entities`);
        });
        ws.send(JSON.stringify({ id: this.nextId++, type: 'subscribe_events', event_type: 'state_changed' }));
        this.loadRegistries(ws);
        // Areas are cached at connect, so a reassignment in HA would otherwise
        // need a restart here to show up. Re-read on any registry change.
        for (const ev of ['area_registry_updated', 'device_registry_updated', 'entity_registry_updated']) {
          ws.send(JSON.stringify({ id: this.nextId++, type: 'subscribe_events', event_type: ev }));
        }
        return;
      }
      if (msg.type === 'result' && this.pending.has(msg.id)) {
        const fn = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        if (msg.success === false) {
          this.log(`ha: request ${msg.id} failed: ${JSON.stringify(msg.error ?? {})}`);
        } else {
          try { fn(msg.result); } catch (err) { this.log(`ha: handler threw ${(err as Error).message}`); }
        }
        return;
      }
      if (msg.type === 'event' && String(msg.event?.event_type ?? '').endsWith('_registry_updated')) {
        clearTimeout(this.registryTimer);
        this.registryTimer = setTimeout(() => this.loadRegistries(ws), 1500);
        this.registryTimer.unref?.();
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

  private send(ws: WebSocket, payload: Record<string, unknown>, onResult: (r: unknown) => void): void {
    const id = this.nextId++;
    this.pending.set(id, onResult);
    ws.send(JSON.stringify({ id, ...payload }));
  }

  /**
   * HA does not put the area on the state object — it lives only in the
   * registries, which are WebSocket-only. Resolve entity → area properly:
   * an entity's own area_id wins, otherwise it inherits its device's.
   */
  private loadRegistries(ws: WebSocket): void {
    this.send(ws, { type: 'config/area_registry/list' }, (r) => {
      for (const a of r as Array<{ area_id: string; name: string }>) {
        this.areaNames.set(a.area_id, a.name);
      }
      this.send(ws, { type: 'config/device_registry/list' }, (rd) => {
        for (const d of rd as Array<{ id: string; area_id: string | null }>) {
          if (d.area_id) this.deviceArea.set(d.id, d.area_id);
        }
        this.send(ws, { type: 'config/entity_registry/list' }, (re) => {
          this.areas.clear();
          for (const e of re as Array<{ entity_id: string; area_id: string | null; device_id: string | null }>) {
            const areaId = e.area_id ?? (e.device_id ? this.deviceArea.get(e.device_id) : undefined);
            const name = areaId ? this.areaNames.get(areaId) : undefined;
            if (name) this.areas.set(e.entity_id, name);
          }
          this.areasLoaded = true;
          this.log(`ha: area registry resolved ${this.areas.size} entities into ${this.areaNames.size} areas`);
        });
      });
    });
  }

  /** The real area, or null. Never a guess. */
  areaOf(entityId: string): string | null {
    return this.areas.get(entityId) ?? null;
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
