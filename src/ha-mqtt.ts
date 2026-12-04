/**
 * Casa → Home Assistant: where each person is, over MQTT discovery.
 *
 * Approved design: docs/ha-location-source.md (option C). One
 * `device_tracker.casa_<key>` per published person, fed by Casa's own place
 * resolver, so HA's `person.*` can follow Casa instead of the companion app.
 *
 * THE RULES THIS FILE EXISTS TO KEEP (Devon, 2026-12-03):
 *
 *  1. HA only ever sees `home` or `not_home`. The Casa place name rides in
 *     the `place` attribute. A named state ("Work") would read as "not
 *     not_home" to the house-empty automations.
 *  2. A paused, stale or unknown person NEVER counts as away. They are not
 *     given a made-up `home`/`not_home`; their tracker goes `unavailable`
 *     (per-person availability topic) and HA's person goes `unknown`.
 *  3. Casa being down is visible: the MQTT Last Will flips `casa/status` to
 *     `offline`, and every tracker lists it under `availability_mode: all`.
 *     The Will is DELAYED (MQTT 5, WILL_DELAY_SEC) and the client id is
 *     stable per install, so a container restart that is back inside the
 *     delay resumes the session and the broker never sends it — see
 *     "Restarts" below.
 *  4. State and attributes are NOT retained, so a broker or HA restart can
 *     never resurrect an old position. HA's birth message
 *     (`homeassistant/status = online`) makes Casa republish what is current.
 *  5. After a pause or a stale spell, the tracker comes back only with a fix
 *     taken AFTER it — never the one from before.
 *  6. ONLY CASA'S OWN COLLECTOR (`casa:ios`) IS EVER PUBLISHED, and only its
 *     contact keeps the tracker alive. An HA-sourced fix (`ha:*`) published
 *     here is HA's companion app echoed back into HA: the tracker would stop
 *     being an independent source. No casa:ios fix fresh enough → unavailable,
 *     never a fallback to HA's.
 *  7. Silence INSIDE a saved place is "still there" for up to heldSec (12 h,
 *     see People HELD_MAX_MS) unless the collector reported an exit. The same
 *     holds at an UNSAVED spot where the phone armed its departure geofence
 *     around the last fix and has reported nothing since that ends it
 *     (2026-12-04 Vida incident; People.armedAtFix). Otherwise the staleSec
 *     (60 min) fuse stands. Health says which: `held_by`.
 *  8. Nothing is sent that HA already has. HA bumps `last_updated` only when
 *     state or attributes change, and `person.*` follows the GPS tracker with
 *     the newest `last_updated` — so a needless republish of an old fix that
 *     DID change something (e.g. coming back from unavailable) would beat a
 *     fresher companion-app fix. Attributes are a pure function of the fix
 *     (no publish-time fields), a reconnect of our own client re-asserts
 *     availability only, and state is re-sent only when it differs from what
 *     was last sent or when HA's birth says it lost everything.
 *
 * RESTARTS (root cause of the 2026-12-03 ~11 s `unavailable` blips, found in
 * Mosquitto's log): every blip was a casa-api container replacement. On
 * SIGTERM Casa published `casa/status offline` itself, the process then took
 * Docker's full 10 s to be killed, and the new container connected under a
 * new random client id. No keepalive timeout, no client-id takeover, no Will
 * ever fired. Now: no `offline` of our own on shutdown; the socket is dropped
 * without DISCONNECT so the broker holds the (delayed) Will; the new process
 * reconnects with the SAME client id and `clean: false`, which resumes the
 * session and cancels the Will (proven against Mosquitto 2.0.21). HA's
 * availability topics have no delay of their own, so a Casa outage LONGER
 * than WILL_DELAY_SEC still reads `unavailable` — on purpose: that is Casa
 * really being down.
 *
 * OFF BY DEFAULT (`CASA_HA_MQTT=on` enables it). Credentials come from
 * CASA_HA_MQTT_URL / _USER / _PASSWORD in /opt/casa/.env on the box only.
 * Neither the password nor a URL's userinfo is ever logged or put on the
 * health endpoint.
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { EventEmitter } from 'node:events';
import mqtt from 'mqtt';
import type { PauseInfo, PersonConfig, Presence } from './people.js';

/** The slice of an mqtt.js client this module uses. A fake implements it in tests. */
export interface MqttLike extends EventEmitter {
  connected: boolean;
  publish(topic: string, payload: string, opts: { qos: 0 | 1; retain: boolean },
    cb?: (err?: Error) => void): unknown;
  subscribe(topic: string, opts: { qos: 0 | 1 }, cb?: (err: Error | null) => void): unknown;
  end(force?: boolean, opts?: object, cb?: () => void): unknown;
}

export interface MqttConnectOptions {
  username?: string;
  password?: string;
  clientId: string;
  protocolVersion: 5;
  keepalive: number;
  reconnectPeriod: number;
  connectTimeout: number;
  clean: boolean;
  properties: { sessionExpiryInterval: number };
  will: { topic: string; payload: string; qos: 1; retain: true; properties: { willDelayInterval: number } };
}

/**
 * How long the broker holds Casa's Last Will after the connection drops. A
 * restart back inside this resumes the session and the Will is never sent;
 * Casa really down reads `unavailable` this much later. Deploys measured
 * 2026-12-03: SIGTERM to reconnect 11 s (10 s of it Docker's kill timeout).
 */
export const WILL_DELAY_SEC = 60;
/** Longer than the Will delay, or the session ending would send it early. */
export const SESSION_EXPIRY_SEC = 3600;
/** The only source the Casa tracker ever publishes. */
export const CASA_SOURCE = 'casa:ios';

export type MqttConnect = (url: string, opts: MqttConnectOptions) => MqttLike;

export interface HaMqttConfig {
  enabled: boolean;
  url: string;
  username: string;
  password: string;
  /** No contact from the phone for this long → unavailable. Devon: 60 min. */
  staleSec: number;
  /** HA's discovery prefix. */
  discoveryPrefix: string;
  /** Explicit person keys, or null for "everyone with ha_person and collector: casa". */
  people: string[] | null;
  /** At most one state publish per person per this many ms; the latest wins. */
  coalesceMs: number;
  /** Silence allowed while held at a saved place. Default 12 h (People HELD_MAX_MS). */
  heldSec: number;
  /**
   * MQTT client id: STABLE across restarts (so the session resumes and the
   * delayed Will is cancelled) and UNIQUE per install (two connections with
   * one id evict each other). Empty → server.ts supplies `stableClientId()`.
   */
  clientId: string;
}

/**
 * This install's client id: `casa-<8 hex>`, minted once and kept in the data
 * directory, so it survives container replacement and a second install (the
 * demo, a dev checkout) never shares it.
 */
export function stableClientId(dataDir: string): string {
  const f = join(dataDir, 'ha-mqtt-client-id');
  try {
    const v = readFileSync(f, 'utf8').trim();
    if (/^casa-[0-9a-f]{8}$/.test(v)) return v;
  } catch { /* first run */ }
  const id = `casa-${randomBytes(4).toString('hex')}`;
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(f, id + '\n');
  return id;
}

/** What the publisher reads from the People store. Narrow on purpose. */
export interface PresenceSource {
  list(): PersonConfig[];
  /** With `source`, the newest fix FROM that source only. */
  presence(key: string, source?: string): Presence | null;
  lastContact(key: string): number | null;
  pauseOf(key: string): PauseInfo | null;
}

export type Reason = 'ok' | 'paused' | 'stale' | 'no_fix' | 'awaiting_fresh_fix' | 'disconnected';

export interface HaMqttHealth {
  enabled: boolean;
  /** Host and port only: never userinfo. */
  broker: string | null;
  connected: boolean;
  last_connect_ms: number | null;
  last_publish_ms: number | null;
  last_error: string | null;
  stale_sec: number;
  paused: string[];
  people: Array<{
    key: string; entity: string; available: boolean; reason: Reason; fix_ms: number | null;
    /** Which hold set the fuse: heldSec for place/departure, staleSec for null. */
    held_by: 'place' | 'departure' | null;
  }>;
}

export const STATUS_TOPIC = 'casa/status';

export function haMqttConfigFromEnv(e: NodeJS.ProcessEnv = process.env): HaMqttConfig {
  const n = (v: string | undefined, d: number): number => {
    const x = Number(v);
    return v === undefined || v === '' || !Number.isFinite(x) || x <= 0 ? d : x;
  };
  const list = (e.CASA_HA_MQTT_PEOPLE ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  return {
    enabled: (e.CASA_HA_MQTT ?? 'off').trim().toLowerCase() === 'on',
    url: (e.CASA_HA_MQTT_URL ?? '').trim(),
    username: e.CASA_HA_MQTT_USER ?? '',
    password: e.CASA_HA_MQTT_PASSWORD ?? '',
    staleSec: n(e.CASA_HA_STALE_SEC, 3600),
    discoveryPrefix: (e.CASA_HA_MQTT_PREFIX ?? 'homeassistant').trim() || 'homeassistant',
    people: list.length ? list : null,
    coalesceMs: 5000,
    heldSec: n(e.CASA_HA_HELD_SEC, 12 * 3600),
    clientId: (e.CASA_HA_MQTT_CLIENT_ID ?? '').trim(),
  };
}

/** `mqtt://user:pw@host:1883/x` → `host:1883`. Unparseable → '(invalid url)'. */
export function brokerLabel(url: string): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}`;
  } catch {
    return '(invalid url)';
  }
}

const topicKey = (key: string): string => key.toLowerCase().replace(/[^a-z0-9_]/g, '_');

/** The discovery config for one person. Exported for tests and the runbook. */
export function discoveryConfig(p: PersonConfig): Record<string, unknown> {
  const k = topicKey(p.key);
  const first = p.name.split(/\s+/)[0] || p.key;
  return {
    name: null,
    unique_id: `casa_${k}_location`,
    /* HA 2025.10 replaced `object_id` with `default_entity_id` (the FULL
       entity id). It only seeds the id on first discovery; HA keeps any
       rename the user makes. */
    default_entity_id: `device_tracker.casa_${k}`,
    device: {
      identifiers: [`casa_person_${k}`],
      name: `${first} (Casa)`,
      manufacturer: 'Casa',
      model: 'Location',
    },
    source_type: 'gps',
    state_topic: `casa/person/${k}/state`,
    json_attributes_topic: `casa/person/${k}/attributes`,
    payload_home: 'home',
    payload_not_home: 'not_home',
    availability_mode: 'all',
    availability: [
      { topic: STATUS_TOPIC },
      { topic: `casa/person/${k}/availability` },
    ],
    icon: 'mdi:map-marker-account',
  };
}

/** The attributes for one fix. Only what the phone reported: nothing guessed. */
export function attributesOf(p: Presence): Record<string, unknown> {
  const a: Record<string, unknown> = {
    latitude: p.lat,
    longitude: p.lon,
  };
  if (p.accuracy !== null && Number.isFinite(p.accuracy)) a.gps_accuracy = Math.round(p.accuracy);
  if (p.battery !== null && Number.isFinite(p.battery)) a.battery_level = Math.round(p.battery);
  // CoreLocation reports -1 for "invalid"; that is not a speed.
  if (p.speed !== null && Number.isFinite(p.speed) && p.speed >= 0) a.speed = Math.round(p.speed * 10) / 10;
  if (p.course !== null && Number.isFinite(p.course) && p.course >= 0) a.course = Math.round(p.course);
  a.place = p.place_name;
  // A pure function of the fix: nothing here may change between two
  // publishes of the same fix, or HA bumps last_updated (rule 8).
  a.fix_ts = new Date(p.fix_ts).toISOString();
  a.source = p.source;
  return a;
}

interface PersonPub {
  available: boolean | null;
  reason: Reason;
  /** No fix taken before this may be published (set on resume). */
  freshAfter: number;
  lastPublishMs: number;
  lastFixTs: number | null;
  /** The exact state+attributes last sent: what HA already has. Null = unknown. */
  sent: string | null;
  timer: ReturnType<typeof setTimeout> | null;
}

export class HaMqttPublisher {
  private client: MqttLike | null = null;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private per = new Map<string, PersonPub>();
  private lastConnectMs: number | null = null;
  private lastPublishMs: number | null = null;
  private lastError: string | null = null;
  private stopping = false;
  /** Discovery is retained: once per process, and again on HA's birth. */
  private discoverySent = false;
  private clientId = '';
  /** Extra inbound topics (the maintenance layer's casa/ingest/ha). */
  private ingest = new Map<string, (payload: Buffer) => void>();

  constructor(
    private readonly cfg: HaMqttConfig,
    private readonly src: PresenceSource,
    private readonly log: (m: string) => void = () => {},
    private readonly connectFn: MqttConnect = mqtt.connect as unknown as MqttConnect,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Listen on an extra topic over this same session (QoS 1, clean: false, so
   * messages published while Casa restarts arrive on reconnect). Used for
   * `casa/ingest/ha` (docs/maintenance-layer.md §2.3).
   */
  addIngest(topic: string, handler: (payload: Buffer) => void): void {
    this.ingest.set(topic, handler);
    if (this.client?.connected) this.client.subscribe(topic, { qos: 1 });
  }

  /** Who is published: explicit list, or everyone with ha_person AND collector: casa. */
  people(): PersonConfig[] {
    const all = this.src.list();
    if (this.cfg.people) return all.filter((p) => this.cfg.people!.includes(p.key));
    return all.filter((p) => !!p.ha_person && p.collector === 'casa');
  }

  private pub(key: string): PersonPub {
    let s = this.per.get(key);
    if (!s) {
      s = { available: null, reason: 'disconnected', freshAfter: -Infinity, lastPublishMs: 0, lastFixTs: null, sent: null, timer: null };
      this.per.set(key, s);
    }
    return s;
  }

  start(): void {
    if (!this.cfg.enabled) {
      this.log('ha-mqtt: disabled (CASA_HA_MQTT is not "on")');
      return;
    }
    if (!this.cfg.url) {
      this.lastError = 'CASA_HA_MQTT=on but CASA_HA_MQTT_URL is not set';
      this.log(`ha-mqtt: ${this.lastError}`);
      return;
    }
    this.stopping = false;
    this.clientId = this.cfg.clientId || `casa-${randomBytes(4).toString('hex')}`;
    if (!this.cfg.clientId) {
      this.log('ha-mqtt: no stable client id configured — a restart cannot resume the session, so HA will see Casa offline for it');
    }
    const c = this.connectFn(this.cfg.url, {
      username: this.cfg.username || undefined,
      password: this.cfg.password || undefined,
      clientId: this.clientId,
      protocolVersion: 5,
      keepalive: 30,
      reconnectPeriod: 5_000,
      connectTimeout: 15_000,
      // Resume the session across restarts: that is what cancels the delayed Will.
      clean: false,
      properties: { sessionExpiryInterval: SESSION_EXPIRY_SEC },
      will: { topic: STATUS_TOPIC, payload: 'offline', qos: 1, retain: true,
        properties: { willDelayInterval: WILL_DELAY_SEC } },
    });
    this.client = c;
    c.on('connect', () => this.onConnect());
    c.on('message', (topic: string, payload: Buffer) => this.onMessage(topic, payload));
    c.on('error', (err: Error) => {
      // mqtt.js errors carry codes and broker reason strings, never the password;
      // scrub anyway in case a URL with userinfo ends up in one.
      this.lastError = this.scrub(err?.message ?? String(err));
      this.log(`ha-mqtt: ${this.lastError}`);
    });
    // MQTT 5: the broker says why it dropped us. 0x8E = another connection
    // took this client id — two installs sharing one, which must be visible.
    c.on('disconnect', (packet: { reasonCode?: number }) => {
      const rc = packet?.reasonCode ?? 0;
      this.lastError = rc === 0x8e
        ? `broker: session taken over — another connection is using client id ${this.clientId}`
        : `broker disconnected us (reason 0x${rc.toString(16)})`;
      this.log(`ha-mqtt: ${this.lastError}`);
    });
    c.on('close', () => {
      if (this.client === c && !this.stopping) {
        this.log('ha-mqtt: connection closed; reconnecting (HA keeps the tracker unless this outlasts the Will delay)');
        // Availability is re-asserted on reconnect; `sent` is kept: HA still
        // has that state, and resending it would only risk a needless bump.
        for (const s of this.per.values()) { s.available = null; s.reason = 'disconnected'; }
      }
    });
    this.log(`ha-mqtt: connecting to ${brokerLabel(this.cfg.url)} as ${this.clientId}`);
    this.tickTimer = setInterval(() => this.tick(), 30_000);
    this.tickTimer.unref?.();
  }

  /**
   * Shutdown: drop the socket WITHOUT a DISCONNECT and without publishing
   * `offline` ourselves. The broker holds the delayed Will; a restart that is
   * back within WILL_DELAY_SEC cancels it, and Casa really gone fires it.
   * (A clean DISCONNECT would discard the Will and leave `online` retained
   * for ever; publishing `offline` here was the 11 s blip on every deploy.)
   */
  async stop(): Promise<void> {
    this.stopping = true;
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.tickTimer = null;
    for (const s of this.per.values()) { if (s.timer) clearTimeout(s.timer); s.timer = null; }
    const c = this.client;
    this.client = null;
    if (!c) return;
    await new Promise<void>((resolve) => {
      const done = () => resolve();
      c.end(true, {}, done);
      setTimeout(done, 2000).unref?.();
    });
  }

  private scrub(m: string): string {
    let out = m;
    if (this.cfg.password) out = out.split(this.cfg.password).join('***');
    return out.replace(/\/\/[^/@\s]*@/g, '//***@');
  }

  private send(topic: string, payload: string, qos: 0 | 1, retain: boolean): void {
    const c = this.client;
    if (!c || !c.connected) return;
    c.publish(topic, payload, { qos, retain }, (err) => {
      if (err) {
        this.lastError = this.scrub(`publish ${topic}: ${err.message}`);
        this.log(`ha-mqtt: ${this.lastError}`);
      }
    });
    this.lastPublishMs = this.now();
  }

  private onConnect(): void {
    this.lastConnectMs = this.now();
    this.lastError = null;
    this.log(`ha-mqtt: connected to ${brokerLabel(this.cfg.url)} as ${this.clientId}`);
    // Online FIRST, before anything else: availability_mode all needs it.
    this.send(STATUS_TOPIC, 'online', 1, true);
    this.client?.subscribe(`${this.cfg.discoveryPrefix}/status`, { qos: 1 });
    for (const t of this.ingest.keys()) this.client?.subscribe(t, { qos: 1 });
    if (!this.discoverySent) this.sendDiscovery();
    // Not publishAll(): HA kept our state through a reconnect. Re-judge
    // everyone; only what differs from what was sent goes out (rule 8).
    for (const p of this.people()) this.publishPerson(p.key);
  }

  private sendDiscovery(): void {
    for (const p of this.people()) {
      this.send(`${this.cfg.discoveryPrefix}/device_tracker/casa_${topicKey(p.key)}/config`,
        JSON.stringify(discoveryConfig(p)), 1, true);
    }
    this.discoverySent = true;
  }

  private onMessage(topic: string, payload: Buffer): void {
    const h = this.ingest.get(topic);
    if (h) {
      try { h(payload); } catch (e) { this.log(`ha-mqtt: ingest handler for ${topic} threw: ${(e as Error).message}`); }
      return;
    }
    if (topic === `${this.cfg.discoveryPrefix}/status` && String(payload).trim() === 'online') {
      // HA (re)started. Its MQTT entities restored nothing: give it what is current.
      this.log('ha-mqtt: Home Assistant birth message — republishing');
      this.publishAll();
    }
  }

  /**
   * HA's birth: it lost every MQTT entity's state. Discovery for everyone,
   * then each person's current truth, forced.
   */
  publishAll(): void {
    if (!this.client?.connected) return;
    this.send(STATUS_TOPIC, 'online', 1, true);
    this.sendDiscovery();
    for (const p of this.people()) {
      const s = this.pub(p.key);
      s.available = null; // force the availability write
      s.lastFixTs = null; // and the state
      s.sent = null;
      this.publishPerson(p.key);
    }
  }

  /** A stored point landed for `key`. Coalesced to one publish per coalesceMs. */
  notify(key: string): void {
    if (!this.people().some((p) => p.key === key)) return;
    const s = this.pub(key);
    if (s.timer) return; // already scheduled; the latest fix wins when it fires
    const wait = s.lastPublishMs + this.cfg.coalesceMs - this.now();
    if (wait <= 0) { this.publishPerson(key); return; }
    s.timer = setTimeout(() => { s.timer = null; this.publishPerson(key); }, wait);
    s.timer.unref?.();
  }

  /** Sharing paused: unavailable AT ONCE, and drop anything queued. */
  pause(key: string): void {
    const s = this.pub(key);
    if (s.timer) { clearTimeout(s.timer); s.timer = null; }
    this.publishPerson(key);
  }

  /** Sharing back on: only a fix taken from now on may be published. */
  resume(key: string): void {
    const s = this.pub(key);
    s.freshAfter = this.now();
    this.publishPerson(key);
  }

  /** Re-judge everyone: this is how stale is noticed with no new message. */
  tick(): void {
    for (const p of this.people()) this.publishPerson(p.key);
  }

  /** Why this person is or is not shown right now. */
  judge(key: string): { reason: Reason; presence: Presence | null; held_by: Presence['held_by'] } {
    if (this.src.pauseOf(key)) return { reason: 'paused', presence: null, held_by: null };
    // Casa's own collector ONLY (rule 6): never HA's fix, not even as a fallback.
    const pr = this.src.presence(key, CASA_SOURCE);
    if (!pr || pr.source !== CASA_SOURCE) return { reason: 'no_fix', presence: null, held_by: null };
    const now = this.now();
    const contact = Math.max(this.src.lastContact(key) ?? pr.fix_ts, pr.fix_ts);
    // Rule 7: a saved place or an armed departure geofence (People.presence).
    const held_by = pr.held ? pr.held_by ?? 'place' : null;
    const fuse = (pr.held ? this.cfg.heldSec : this.cfg.staleSec) * 1000;
    if (now - contact > fuse || pr.gap) return { reason: 'stale', presence: null, held_by };
    if (pr.fix_ts < this.pub(key).freshAfter) return { reason: 'awaiting_fresh_fix', presence: null, held_by };
    return { reason: 'ok', presence: pr, held_by };
  }

  private publishPerson(key: string): void {
    const s = this.pub(key);
    const { reason, presence } = this.judge(key);
    if (!this.client?.connected || this.stopping) {
      s.reason = reason === 'ok' ? 'disconnected' : reason;
      return;
    }
    const k = topicKey(key);
    const avail = `casa/person/${k}/availability`;
    s.reason = reason;
    if (!presence) {
      if (s.available !== false) {
        this.send(avail, 'offline', 1, true);
        s.available = false;
        if (reason !== 'no_fix') this.log(`ha-mqtt: ${key} unavailable (${reason})`);
      }
      s.lastFixTs = null;
      s.sent = null; // HA's entity is unavailable: what it showed no longer counts
      return;
    }
    // State first, availability last: HA processes state while unavailable,
    // so when the entity reappears it already shows the NEW fix. Only what
    // differs from what HA already has (rule 8).
    const attrs = JSON.stringify(attributesOf(presence));
    const state = presence.home ? 'home' : 'not_home';
    const sig = `${state}\n${attrs}`;
    if (s.sent !== sig) {
      this.send(`casa/person/${k}/attributes`, attrs, 0, false);
      this.send(`casa/person/${k}/state`, state, 0, false);
      s.sent = sig;
      s.lastPublishMs = this.now();
    }
    s.lastFixTs = presence.fix_ts;
    if (s.available !== true) {
      this.send(avail, 'online', 1, true);
      s.available = true;
    }
  }

  health(): HaMqttHealth {
    const people = this.people().map((p) => {
      const s = this.pub(p.key);
      const j = this.judge(p.key);
      return {
        key: p.key,
        entity: `device_tracker.casa_${topicKey(p.key)}`,
        available: s.available === true && !!this.client?.connected,
        reason: this.client?.connected ? j.reason : 'disconnected' as Reason,
        fix_ms: s.lastFixTs,
        held_by: j.held_by,
      };
    });
    return {
      enabled: this.cfg.enabled,
      broker: brokerLabel(this.cfg.url),
      connected: !!this.client?.connected,
      last_connect_ms: this.lastConnectMs,
      last_publish_ms: this.lastPublishMs,
      last_error: this.lastError,
      stale_sec: this.cfg.staleSec,
      paused: this.src.list().filter((p) => this.src.pauseOf(p.key)).map((p) => p.key),
      people,
    };
  }
}
