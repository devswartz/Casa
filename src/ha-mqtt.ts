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
 *  4. State and attributes are NOT retained, so a broker or HA restart can
 *     never resurrect an old position. HA's birth message
 *     (`homeassistant/status = online`) makes Casa republish what is current.
 *  5. After a pause or a stale spell, the tracker comes back only with a fix
 *     taken AFTER it — never the one from before.
 *
 * OFF BY DEFAULT (`CASA_HA_MQTT=on` enables it). Credentials come from
 * CASA_HA_MQTT_URL / _USER / _PASSWORD in /opt/casa/.env on the box only.
 * Neither the password nor a URL's userinfo is ever logged or put on the
 * health endpoint.
 */
import { randomBytes } from 'node:crypto';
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
  keepalive: number;
  reconnectPeriod: number;
  connectTimeout: number;
  clean: boolean;
  will: { topic: string; payload: string; qos: 1; retain: true };
}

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
}

/** What the publisher reads from the People store. Narrow on purpose. */
export interface PresenceSource {
  list(): PersonConfig[];
  presence(key: string): Presence | null;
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
  people: Array<{ key: string; entity: string; available: boolean; reason: Reason; fix_ms: number | null }>;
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

  constructor(
    private readonly cfg: HaMqttConfig,
    private readonly src: PresenceSource,
    private readonly log: (m: string) => void = () => {},
    private readonly connectFn: MqttConnect = mqtt.connect as unknown as MqttConnect,
    private readonly now: () => number = Date.now,
  ) {}

  /** Who is published: explicit list, or everyone with ha_person AND collector: casa. */
  people(): PersonConfig[] {
    const all = this.src.list();
    if (this.cfg.people) return all.filter((p) => this.cfg.people!.includes(p.key));
    return all.filter((p) => !!p.ha_person && p.collector === 'casa');
  }

  private pub(key: string): PersonPub {
    let s = this.per.get(key);
    if (!s) {
      s = { available: null, reason: 'disconnected', freshAfter: -Infinity, lastPublishMs: 0, lastFixTs: null, timer: null };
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
    const c = this.connectFn(this.cfg.url, {
      username: this.cfg.username || undefined,
      password: this.cfg.password || undefined,
      clientId: `casa-${randomBytes(4).toString('hex')}`,
      keepalive: 30,
      reconnectPeriod: 10_000,
      connectTimeout: 15_000,
      clean: true,
      will: { topic: STATUS_TOPIC, payload: 'offline', qos: 1, retain: true },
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
    c.on('close', () => {
      if (this.client === c) {
        for (const s of this.per.values()) { s.available = null; s.reason = 'disconnected'; }
      }
    });
    this.log(`ha-mqtt: connecting to ${brokerLabel(this.cfg.url)}`);
    this.tickTimer = setInterval(() => this.tick(), 30_000);
    this.tickTimer.unref?.();
  }

  /** Graceful: say offline ourselves (the Will only fires on an unclean drop). */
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
      if (c.connected) {
        c.publish(STATUS_TOPIC, 'offline', { qos: 1, retain: true }, () => c.end(false, {}, done));
      } else {
        c.end(true, {}, done);
      }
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
    this.log(`ha-mqtt: connected to ${brokerLabel(this.cfg.url)}`);
    this.send(STATUS_TOPIC, 'online', 1, true);
    this.client?.subscribe(`${this.cfg.discoveryPrefix}/status`, { qos: 1 });
    this.publishAll();
  }

  private onMessage(topic: string, payload: Buffer): void {
    if (topic === `${this.cfg.discoveryPrefix}/status` && String(payload).trim() === 'online') {
      // HA (re)started. Its MQTT entities restored nothing: give it what is current.
      this.log('ha-mqtt: Home Assistant birth message — republishing');
      this.publishAll();
    }
  }

  /** Discovery for everyone, then each person's current truth, forced. */
  publishAll(): void {
    if (!this.client?.connected) return;
    this.send(STATUS_TOPIC, 'online', 1, true);
    for (const p of this.people()) {
      this.send(`${this.cfg.discoveryPrefix}/device_tracker/casa_${topicKey(p.key)}/config`,
        JSON.stringify(discoveryConfig(p)), 1, true);
      const s = this.pub(p.key);
      s.available = null; // force the availability write
      s.lastFixTs = null; // and the state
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
  judge(key: string): { reason: Reason; presence: Presence | null } {
    if (this.src.pauseOf(key)) return { reason: 'paused', presence: null };
    const pr = this.src.presence(key);
    if (!pr) return { reason: 'no_fix', presence: null };
    const now = this.now();
    const contact = this.src.lastContact(key) ?? pr.fix_ts;
    if (now - contact > this.cfg.staleSec * 1000 || pr.gap) return { reason: 'stale', presence: null };
    if (pr.fix_ts < this.pub(key).freshAfter) return { reason: 'awaiting_fresh_fix', presence: null };
    return { reason: 'ok', presence: pr };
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
      return;
    }
    // State first, availability last: HA processes state while unavailable,
    // so when the entity reappears it already shows the NEW fix.
    if (s.lastFixTs !== presence.fix_ts || s.available !== true) {
      this.send(`casa/person/${k}/attributes`, JSON.stringify(attributesOf(presence)), 0, false);
      this.send(`casa/person/${k}/state`, presence.home ? 'home' : 'not_home', 0, false);
      s.lastFixTs = presence.fix_ts;
      s.lastPublishMs = this.now();
    }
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
