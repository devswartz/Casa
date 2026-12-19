import { readFileSync } from 'node:fs';
import WebSocket from 'ws';

export interface HaState {
  entity_id: string;
  state: string;
  attributes: Record<string, unknown>;
  last_changed?: string;
  last_updated?: string;
  /** HA's own "entity wrote its state again" time (changes even when the value does not). */
  last_reported?: string;
}

type Listener = (state: HaState) => void;

/**
 * The parts of an entity's registry row that are not on its state object.
 *
 * `options` is where a vacuum's area→segment mapping lives (written by HA's
 * own "areas this vacuum can clean" dialog), and `unique_id` is the only
 * honest way to tell which entities belong to the same physical machine: a
 * Roborock dock is a SEPARATE device from its vacuum, with no via_device
 * linking them, but every entity of both carries the vacuum's duid inside its
 * unique_id.
 */
export interface RegistryEntry {
  entity_id: string;
  unique_id: string;
  platform: string;
  device_id: string | null;
  options: Record<string, Record<string, unknown>>;
}

/**
 * One upstream connection to Home Assistant for the whole service.
 *
 * The state cache lives here and downstream subscribers are filtered per user
 * before anything leaves the process — the raw stream is never fanned out.
 */
/**
 * What a service call does to an invented entity. Returns null to leave it
 * alone — a service this does not model should be a no-op, not a guess.
 */
function fixtureStateFor(domain: string, service: string, st: HaState): string | null {
  const on = ['turn_on', 'open_cover', 'unlock', 'start', 'play'];
  const off = ['turn_off', 'close_cover', 'lock', 'stop', 'pause', 'return_to_base'];
  if (service === 'toggle') return st.state === 'on' ? 'off' : 'on';
  if (domain === 'lock') return service === 'lock' ? 'locked' : service === 'unlock' ? 'unlocked' : null;
  if (domain === 'cover') {
    return service === 'close_cover' ? 'closed' : service === 'open_cover' ? 'open' : null;
  }
  if (domain === 'vacuum') {
    if (service === 'start') return 'cleaning';
    if (service === 'return_to_base') return 'returning';
    if (service === 'stop' || service === 'pause') return 'paused';
    return null;
  }
  if (domain === 'scene' || domain === 'script' || domain === 'button') return st.state;
  if (on.includes(service)) return 'on';
  if (off.includes(service)) return 'off';
  return null;
}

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
  /** Error replies for request(): HA sends `success:false` with no result. */
  private failures = new Map<number, () => void>();
  private areaNames = new Map<string, string>();
  private deviceArea = new Map<string, string>();
  /** The registry row itself, for the things that live only there. */
  private registry = new Map<string, RegistryEntry>();
  private registryTimer: ReturnType<typeof setTimeout> | undefined;
  private listeners = new Set<Listener>();
  private backoffMs = 1000;
  private stopped = false;

  constructor(
    private readonly httpUrl: string,
    private readonly token: string,
    private readonly log: (msg: string) => void = () => {},
    /**
     * Fixture mode. When set, this client NEVER opens a socket and never calls
     * a service upstream: it loads an invented house from this file and serves
     * that instead.
     *
     * It exists so an App Store reviewer can use the app without being pointed
     * at a real home. The flag belongs to the whole PROCESS, deliberately —
     * the demo runs as its own container with no Home Assistant token, no
     * finance key and no camera host, so it cannot reach the real house even
     * if some future route forgets to ask. A per-request "use fixtures" flag
     * in the live process would have had to be threaded through 45+ upstream
     * call sites, and missing one would show a stranger a real camera.
     */
    private readonly fixtureFile: string = '',
  ) {}

  /** True when this process is serving an invented house. */
  get isFixture(): boolean {
    return this.fixtureFile !== '';
  }

  onState(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  start(): void {
    this.stopped = false;
    if (this.isFixture) {
      this.loadFixture();
      return;
    }
    this.open();
  }

  /**
   * Populate from the fixture file. Accepts either a bare `/api/states` array
   * or `{ states, areas }`, so the file can carry the area mapping that HA's
   * own /api/states does not include.
   */
  private loadFixture(): void {
    const raw = JSON.parse(readFileSync(this.fixtureFile, 'utf8')) as
      | HaState[]
      | { states: HaState[]; areas?: Record<string, string> };
    const states = Array.isArray(raw) ? raw : raw.states;
    const areas = Array.isArray(raw) ? {} : raw.areas ?? {};
    this.states.clear();
    for (const st of states) this.states.set(st.entity_id, st);
    this.areas.clear();
    for (const [id, area] of Object.entries(areas)) this.areas.set(id, area);
    this.areasLoaded = true;
    this.connected = true;
    this.lastError = null;
    this.log(`ha: FIXTURE mode — ${this.states.size} invented entities, ${this.areas.size} mapped to areas`);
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
    // An empty or malformed base URL used to take the whole process down here:
    // `new WebSocket('ws:///api/websocket')` throws, at startup, before the
    // server listens. Fail visibly instead — a misconfigured upstream should
    // leave a dead-looking house, not a crash loop.
    if (this.httpUrl === '') {
      this.lastError = 'no Home Assistant URL configured';
      this.log('ha: no CASA_HA_URL — not connecting');
      return;
    }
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
          this.failures.get(msg.id)?.();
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
          this.registry.clear();
          for (const e of re as Array<RegistryEntry & { area_id: string | null }>) {
            const areaId = e.area_id ?? (e.device_id ? this.deviceArea.get(e.device_id) : undefined);
            const name = areaId ? this.areaNames.get(areaId) : undefined;
            if (name) this.areas.set(e.entity_id, name);
            this.registry.set(e.entity_id, {
              entity_id: e.entity_id,
              unique_id: String(e.unique_id ?? ''),
              platform: String(e.platform ?? ''),
              device_id: e.device_id ?? null,
              options: (e.options ?? {}) as Record<string, Record<string, unknown>>,
            });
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

  /** An area's display name, by id — the other direction from areaOf(). */
  areaName(areaId: string): string | null {
    return this.areaNames.get(areaId) ?? null;
  }

  registryOf(entityId: string): RegistryEntry | null {
    return this.registry.get(entityId) ?? null;
  }

  /**
   * Every entity belonging to the same physical machine, by unique_id.
   *
   * A Roborock vacuum's dock is its own device with no link back, so walking
   * the device registry misses the water tank, the dust bin and the dock
   * error. Both devices' entities carry the vacuum's duid inside their own
   * unique_id, which is what this matches on. Entity-id prefixes would be
   * wrong here: where two robots share a brand, one vacuum's id prefix also
   * matches every entity belonging to the OTHER one.
   */
  relatives(entityId: string): string[] {
    const self = this.registry.get(entityId);
    if (!self || !self.unique_id) return [];
    const out: string[] = [];
    for (const e of this.registry.values()) {
      if (e.entity_id === entityId) continue;
      if (e.platform !== self.platform) continue;
      if (!e.unique_id.includes(self.unique_id)) continue;
      out.push(e.entity_id);
    }
    return out;
  }

  /**
   * One request/response over the upstream socket.
   *
   * Used for the few things that exist only as WebSocket commands —
   * `vacuum/get_segments`, which asks the robot which rooms its CURRENT map
   * has. Resolves null rather than throwing when the socket is down or the
   * command fails, because every caller here degrades to "no rooms" fine.
   */
  request<T>(type: string, payload: Record<string, unknown> = {}, timeoutMs = 10_000): Promise<T | null> {
    const ws = this.ws;
    if (!ws || !this.connected) return Promise.resolve(null);
    return new Promise<T | null>((resolve) => {
      const id = this.nextId++;
      const done = (v: T | null) => { clearTimeout(timer); this.pending.delete(id); this.failures.delete(id); resolve(v); };
      const timer = setTimeout(() => done(null), timeoutMs);
      timer.unref?.();
      this.pending.set(id, (result) => done(result as T));
      // An error reply never reaches `pending` — the message handler drops it
      // — so without this the promise would sit until the timeout.
      this.failures.set(id, () => done(null));
      try {
        ws.send(JSON.stringify({ id, type, ...payload }));
      } catch {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve(null);
      }
    });
  }

  snapshot(): HaState[] {
    return [...this.states.values()];
  }

  /**
   * One authenticated REST GET (e.g. an integration's diagnostics). Throws when
   * HA cannot be reached; a non-2xx is returned as is, for the caller to explain.
   * Fixture mode has no upstream: 404.
   */
  async getJson(path: string): Promise<{ status: number; body: unknown }> {
    if (this.isFixture || this.httpUrl === '') return { status: 404, body: null };
    const res = await fetch(`${this.httpUrl}${path}`, {
      headers: { Authorization: `Bearer ${this.token}` },
      signal: AbortSignal.timeout(15_000),
    });
    let body: unknown = null;
    try { body = await res.json(); } catch { body = null; }
    return { status: res.status, body };
  }

  /** Call a service over REST so the HTTP status is a real upstream result. */
  async callService(
    domain: string,
    service: string,
    data: Record<string, unknown>,
  ): Promise<{ status: number; body: unknown }> {
    // In fixture mode the call is applied to the in-memory house and goes
    // nowhere. A reviewer who taps a light must see it change, or the app
    // looks broken; and there is no upstream here to call even if we wanted
    // one. Notifying listeners keeps the live stream honest too.
    if (this.isFixture) {
      const ids = ([] as string[]).concat((data.entity_id as string | string[]) ?? []);
      for (const id of ids) {
        const st = this.states.get(id);
        if (!st) continue;
        const next = fixtureStateFor(domain, service, st);
        if (next === null) continue;
        const updated: HaState = {
          ...st,
          state: next,
          last_changed: new Date().toISOString(),
          last_updated: new Date().toISOString(),
        };
        this.states.set(id, updated);
        for (const fn of this.listeners) fn(updated);
      }
      return { status: 200, body: [] };
    }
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
