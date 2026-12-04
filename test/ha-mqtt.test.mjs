/*
 * Casa → Home Assistant presence over MQTT (src/ha-mqtt.ts).
 *
 *  1. CONFIG — off by default; env names; password never in health or logs.
 *  2. PAYLOADS — discovery (default_entity_id, unique_id, availability_mode
 *     all with casa/status + per-person topic, home/not_home), attributes
 *     carry only what the phone reported.
 *  3. RULES with a fake client — state/attributes NOT retained; availability
 *     and discovery retained; place name never the state; pause → offline at
 *     once and a queued publish is dropped; resume waits for a fix taken
 *     after it; stale → offline; HA birth → republish; coalescing.
 *  4. THE REAL WIRE with an in-process aedes broker — auth, retained
 *     discovery, and the Last Will flipping casa/status to offline when Casa
 *     dies without saying goodbye. Plus the real People store end to end.
 *
 * No network beyond 127.0.0.1, and Home Assistant is never contacted.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.CASA_LOCATION_MIN_METRES = '25';
process.env.CASA_LOCATION_MIN_SEC = '60';
process.env.CASA_LOCATION_KEEP_DAYS = '0';
process.env.CASA_LOCATION_BACKFILL_DAYS = '0';
process.env.CASA_LOCATION_PUSH_HA = 'false';
process.env.CASA_HA_URL = '';
process.env.CASA_HA_TOKEN = '';

const { HaMqttPublisher, haMqttConfigFromEnv, discoveryConfig, attributesOf, brokerLabel, STATUS_TOPIC, WILL_DELAY_SEC, stableClientId } = await import('../dist/ha-mqtt.js');
const { HELD_MAX_MS } = await import('../dist/people.js');
const { People } = await import('../dist/people.js');
const { Aedes } = await import('aedes');
const mqtt = (await import('mqtt')).default;

const SECRET = 'hunter2-not-a-real-password';
const DEVON = { key: 'devon', name: 'Devon Swartz', ha_person: 'person.devon', trackers: [], collector: 'casa', visible_to: ['admin'] };
const VIDA = { key: 'vida', name: 'Vida', ha_person: 'person.vida', trackers: [], visible_to: ['admin'] };
const MILEY = { key: 'miley', name: 'Miley', trackers: [], collector: 'casa', visible_to: ['admin'] };

const cfg = (o = {}) => ({ enabled: true, url: 'mqtt://casa:' + SECRET + '@broker.test:1883', username: 'casa', password: SECRET,
  staleSec: 3600, discoveryPrefix: 'homeassistant', people: null, coalesceMs: 5000, heldSec: 43200, clientId: 'casa-0badc0de', ...o });

class FakeClient extends EventEmitter {
  constructor() { super(); this.connected = false; this.pubs = []; this.subs = []; this.ended = false; }
  publish(topic, payload, opts, cb) { this.pubs.push({ topic, payload, ...opts }); cb?.(); }
  subscribe(topic, opts, cb) { this.subs.push(topic); cb?.(null); }
  end(force, opts, cb) { this.ended = true; this.connected = false; cb?.(); }
  up() { this.connected = true; this.emit('connect'); }
  take() { const p = this.pubs; this.pubs = []; return p; }
}

function fakeSource(now) {
  const s = {
    cfg: [DEVON, VIDA, MILEY],
    pres: new Map(), contact: new Map(), paused: new Map(),
    list: () => s.cfg,
    // Like People.presence(key, source): the newest fix FROM that source.
    presence: (k, source) => { const p = s.pres.get(k) ?? null; return p && (!source || p.source === source) ? p : null; },
    lastContact: (k) => s.contact.get(k) ?? null,
    pauseOf: (k) => s.paused.get(k) ?? null,
    fix(k, o = {}) {
      const p = { fix_ts: now.t, lat: 41.5, lon: -93.6, accuracy: 3.4, speed: null, course: null, battery: 80,
        source: 'casa:ios', place_id: 'home', place_name: 'Home', home: true, gap: false, held: false, ...o };
      s.pres.set(k, p);
      if (p.source.startsWith('casa:')) s.contact.set(k, p.fix_ts);
      return p;
    },
  };
  return s;
}

function rig(o = {}) {
  const now = { t: 1_800_000_000_000 };
  const src = fakeSource(now);
  const client = new FakeClient();
  const logs = [];
  const calls = [];
  const pub = new HaMqttPublisher(cfg(o), src, (m) => logs.push(m), (url, opts) => { calls.push({ url, opts }); return client; }, () => now.t);
  return { now, src, client, logs, calls, pub };
}

// ---------------------------------------------------------------- config ---

test('config: OFF by default; env names; disabled publisher never connects', () => {
  const c = haMqttConfigFromEnv({});
  assert.equal(c.enabled, false);
  assert.equal(c.staleSec, 3600, 'Devon: 60 min');
  assert.equal(c.discoveryPrefix, 'homeassistant');
  const on = haMqttConfigFromEnv({ CASA_HA_MQTT: 'on', CASA_HA_MQTT_URL: 'mqtt://h:1883', CASA_HA_MQTT_USER: 'casa', CASA_HA_MQTT_PASSWORD: 'pw', CASA_HA_MQTT_PEOPLE: 'devon, vida' });
  assert.deepEqual([on.enabled, on.url, on.username, on.password, on.people], [true, 'mqtt://h:1883', 'casa', 'pw', ['devon', 'vida']]);
  assert.equal(haMqttConfigFromEnv({ CASA_HA_MQTT: 'yes' }).enabled, false, 'only "on" enables it');
  let connected = 0;
  const p = new HaMqttPublisher({ ...c }, fakeSource({ t: 0 }), () => {}, () => { connected++; return new FakeClient(); });
  p.start();
  p.notify('devon'); p.pause('devon'); p.resume('devon'); p.tick();
  assert.equal(connected, 0);
  const h = p.health();
  assert.equal(h.enabled, false);
  assert.equal(h.connected, false);
});

test('who is published: ha_person AND collector casa by default (Devon, not Vida yet, never the collar); explicit list overrides', () => {
  const { pub } = rig();
  assert.deepEqual(pub.people().map((p) => p.key), ['devon']);
  const { pub: p2 } = rig({ people: ['devon', 'vida'] });
  assert.deepEqual(p2.people().map((p) => p.key), ['devon', 'vida']);
});

test('secrets: the password and URL userinfo never reach logs or health; the Will is casa/status offline retained', () => {
  const { pub, client, logs, calls } = rig();
  pub.start();
  client.up();
  client.emit('error', new Error(`Connection refused: Not authorized (mqtt://casa:${SECRET}@broker.test)`));
  const h = pub.health();
  const all = JSON.stringify(h) + logs.join('\n');
  assert.ok(!all.includes(SECRET), 'password leaked: ' + all);
  assert.equal(h.broker, 'mqtt://broker.test:1883');
  assert.match(h.last_error, /Not authorized/);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].opts.will, { topic: STATUS_TOPIC, payload: 'offline', qos: 1, retain: true, properties: { willDelayInterval: WILL_DELAY_SEC } });
  assert.equal(calls[0].opts.keepalive, 30);
  assert.equal(calls[0].opts.protocolVersion, 5, 'Will Delay is MQTT 5');
  assert.equal(calls[0].opts.clean, false, 'the session must survive a restart to cancel the Will');
  assert.ok(calls[0].opts.properties.sessionExpiryInterval > WILL_DELAY_SEC, 'session outlives the Will delay');
  assert.equal(calls[0].opts.clientId, 'casa-0badc0de');
  assert.equal(calls[0].opts.password, SECRET, 'handed to the client, and only there');
  assert.equal(brokerLabel('not a url'), '(invalid url)');
});

// -------------------------------------------------------------- payloads ---

test('discovery: default_entity_id, unique_id, device, availability all-of casa/status + per person, home/not_home', () => {
  const d = discoveryConfig(DEVON);
  assert.equal(d.default_entity_id, 'device_tracker.casa_devon');
  assert.equal(d.unique_id, 'casa_devon_location');
  assert.equal(d.name, null);
  assert.equal(d.object_id, undefined, 'object_id is deprecated in favour of default_entity_id');
  assert.deepEqual(d.device.identifiers, ['casa_person_devon']);
  assert.equal(d.device.name, 'Devon (Casa)');
  assert.equal(d.availability_mode, 'all');
  assert.deepEqual(d.availability, [{ topic: 'casa/status' }, { topic: 'casa/person/devon/availability' }]);
  assert.equal(d.state_topic, 'casa/person/devon/state');
  assert.equal(d.json_attributes_topic, 'casa/person/devon/attributes');
  assert.deepEqual([d.payload_home, d.payload_not_home, d.source_type], ['home', 'not_home', 'gps']);
});

test('attributes: lat/lon/gps_accuracy/battery/speed/course/place, only what the phone reported', () => {
  const full = attributesOf({ fix_ts: Date.UTC(2026, 11, 3, 20, 54, 50), lat: 43.46919, lon: -88.06941, accuracy: 3.4, speed: 24.66, course: 270.4,
    battery: 95, source: 'casa:ios', place_id: 'work', place_name: 'Work', home: false, gap: false });
  assert.deepEqual(full, { latitude: 43.46919, longitude: -88.06941, gps_accuracy: 3, battery_level: 95, speed: 24.7, course: 270,
    place: 'Work', fix_ts: '2026-12-03T20:54:50.000Z', source: 'casa:ios' });
  const bare = attributesOf({ fix_ts: 0, lat: 1, lon: 2, accuracy: null, speed: -1, course: -1, battery: null, source: 'casa:ios', place_id: null, place_name: null, home: false, gap: false });
  assert.deepEqual(Object.keys(bare).sort(), ['fix_ts', 'latitude', 'longitude', 'place', 'source'], 'no invented or invalid speed/course/battery');
});

// ----------------------------------------------------------------- rules ---

test('connect: casa/status online (retained), discovery (retained), state + attributes NOT retained, availability last', () => {
  const { pub, client, src } = rig();
  src.fix('devon');
  pub.start();
  client.up();
  const p = client.take();
  const t = p.map((x) => x.topic);
  assert.equal(p[0].topic, 'casa/status'); assert.equal(p[0].payload, 'online'); assert.equal(p[0].retain, true);
  const disc = p.find((x) => x.topic === 'homeassistant/device_tracker/casa_devon/config');
  assert.equal(disc.retain, true);
  assert.ok(!t.some((x) => x.includes('casa_vida') || x.includes('casa_miley')));
  const st = p.find((x) => x.topic === 'casa/person/devon/state');
  const at = p.find((x) => x.topic === 'casa/person/devon/attributes');
  const av = p.find((x) => x.topic === 'casa/person/devon/availability');
  assert.equal(st.payload, 'home'); assert.equal(st.retain, false);
  assert.equal(at.retain, false);
  assert.equal(av.payload, 'online'); assert.equal(av.retain, true); assert.equal(av.qos, 1);
  assert.ok(t.indexOf('casa/person/devon/state') < t.indexOf('casa/person/devon/availability'), 'new state before reappearing');
  assert.deepEqual(client.subs, ['homeassistant/status']);
  assert.equal(pub.health().people[0].reason, 'ok');
  assert.equal(pub.health().people[0].available, true);
});

test('a named place is NEVER the state: Work → not_home with place in the attribute', () => {
  const { pub, client, src } = rig();
  src.fix('devon', { place_id: 'work', place_name: 'Work', home: false });
  pub.start(); client.up();
  const p = client.take();
  assert.equal(p.find((x) => x.topic === 'casa/person/devon/state').payload, 'not_home');
  assert.equal(JSON.parse(p.find((x) => x.topic === 'casa/person/devon/attributes').payload).place, 'Work');
});

test('pause: unavailable AT ONCE, a queued publish is dropped, nothing published while paused; resume waits for a fresh fix', () => {
  const { pub, client, src, now } = rig();
  src.fix('devon');
  pub.start(); client.up(); client.take();
  // A new fix 1 s later is coalesced (queued)…
  now.t += 1000; src.fix('devon', { lat: 41.6 });
  pub.notify('devon');
  assert.equal(client.take().length, 0, 'coalesced, not yet sent');
  // …and the person pauses before it fires.
  src.paused.set('devon', { since_ms: now.t, until_ms: null, by: 'devon' });
  pub.pause('devon');
  let p = client.take();
  assert.deepEqual(p.map((x) => [x.topic, x.payload, x.retain]), [['casa/person/devon/availability', 'offline', true]]);
  now.t += 10_000; pub.notify('devon'); pub.tick();
  assert.equal(client.take().length, 0, 'nothing while paused, even the queued fix');
  assert.equal(pub.health().paused[0], 'devon');
  assert.equal(pub.health().people[0].reason, 'paused');
  // Resume: the pre-pause fix must NOT be republished.
  now.t += 1000; src.paused.delete('devon');
  pub.resume('devon');
  pub.tick();
  assert.equal(client.take().length, 0, 'still offline: no fix taken since the resume');
  assert.equal(pub.health().people[0].reason, 'awaiting_fresh_fix');
  now.t += 5000; src.fix('devon', { lat: 41.7, home: false, place_id: null, place_name: null });
  pub.notify('devon');
  p = client.take();
  assert.deepEqual(p.map((x) => x.topic), ['casa/person/devon/attributes', 'casa/person/devon/state', 'casa/person/devon/availability']);
  assert.equal(JSON.parse(p[0].payload).latitude, 41.7);
  assert.equal(p[1].payload, 'not_home');
  assert.equal(p[2].payload, 'online');
});

test('stale: no contact for staleSec → unavailable (never a made-up not_home); fresh contact → back', () => {
  const { pub, client, src, now } = rig();
  src.fix('devon');
  pub.start(); client.up(); client.take();
  now.t += 3600_000 - 1000; pub.tick();
  assert.equal(client.take().length, 0, 'just inside 60 min: unchanged, and no churn');
  now.t += 2000; pub.tick();
  const p = client.take();
  assert.deepEqual(p.map((x) => [x.topic, x.payload]), [['casa/person/devon/availability', 'offline']]);
  assert.ok(!p.some((x) => x.topic.endsWith('/state')), 'no state at all, let alone not_home');
  assert.equal(pub.health().people[0].reason, 'stale');
  // A throttled fix (contact without a new stored point) confirms the position.
  src.contact.set('devon', now.t);
  pub.tick();
  assert.deepEqual(client.take().map((x) => x.topic).slice(-1), ['casa/person/devon/availability']);
  // A gap visit is stale too.
  src.fix('devon', { gap: true });
  pub.tick();
  assert.equal(client.take().at(-1).payload, 'offline');
});

test('no fix ever → offline; HA birth message → full republish; coalescing sends the latest once', () => {
  const { pub, client, src, now } = rig();
  pub.start(); client.up();
  assert.equal(client.take().find((x) => x.topic === 'casa/person/devon/availability').payload, 'offline');
  src.fix('devon');
  pub.notify('devon');
  assert.equal(client.take().length, 3);
  // HA restarts: everything again, current only.
  client.emit('message', 'homeassistant/status', Buffer.from('online'));
  const t = client.take().map((x) => x.topic);
  assert.ok(t.includes('homeassistant/device_tracker/casa_devon/config') && t.includes('casa/person/devon/state') && t.includes('casa/status'));
  client.emit('message', 'homeassistant/status', Buffer.from('offline'));
  assert.equal(client.take().length, 0);
  // Two fixes inside 5 s → one publish carrying the second, when the window opens.
  now.t += 1000; src.fix('devon', { lat: 41.51 }); pub.notify('devon');
  now.t += 1000; src.fix('devon', { lat: 41.52 }); pub.notify('devon');
  assert.equal(client.take().length, 0);
});

test('stop publishes NOTHING and drops the socket without DISCONNECT: the delayed Will decides (restart ≠ offline)', async () => {
  const { pub, client } = rig();
  let forced = null;
  client.end = (force, opts, cb) => { forced = force; client.ended = true; client.connected = false; cb?.(); };
  pub.start(); client.up(); client.take();
  await pub.stop();
  assert.deepEqual(client.take(), [], 'no casa/status offline of our own: that was the 11 s blip on every deploy');
  assert.equal(client.ended, true);
  assert.equal(forced, true, 'forced end = no DISCONNECT packet, so the broker keeps the Will');
});

// ------------------------------------------------- casa:ios only (rule 6) ---

test('an HA-sourced fix is NEVER published as the Casa tracker', () => {
  const { pub, client, src } = rig();
  src.fix('devon', { source: 'ha:device_tracker.devons_iphone' });
  src.contact.set('devon', src.pres.get('devon').fix_ts); // even with contact
  pub.start(); client.up();
  const p = client.take();
  assert.ok(!p.some((x) => x.topic.endsWith('/state') || x.topic.endsWith('/attributes')), 'no state from an ha:* fix');
  assert.equal(p.find((x) => x.topic === 'casa/person/devon/availability').payload, 'offline');
  assert.equal(pub.health().people[0].reason, 'no_fix');
});

test('casa:ios stale + HA fresh → offline, never HA\'s fix; source attribute is always casa:ios', () => {
  const { pub, client, src, now } = rig();
  src.fix('devon', { home: false, place_id: null, place_name: null });
  pub.start(); client.up();
  const first = client.take();
  assert.equal(JSON.parse(first.find((x) => x.topic.endsWith('/attributes')).payload).source, 'casa:ios');
  // 61 min on, HA's companion app has a fresh fix; Casa's own is stale.
  now.t += 61 * 60_000;
  const casaFix = src.pres.get('devon');
  src.presence = (k, source) => (source === 'casa:ios' ? casaFix : { ...casaFix, fix_ts: now.t, source: 'ha:device_tracker.devons_iphone' });
  pub.tick();
  const p = client.take();
  assert.deepEqual(p.map((x) => [x.topic, x.payload]), [['casa/person/devon/availability', 'offline']]);
  assert.equal(pub.health().people[0].reason, 'stale');
});

// ------------------------------------------- held at a place (rule 7) ---

test('held at a saved place: silence keeps the tracker up to heldSec; outside a place the 60 min fuse stands', () => {
  const { pub, client, src, now } = rig();
  src.fix('devon', { held: true });
  pub.start(); client.up(); client.take();
  now.t += 3 * 3600_000; pub.tick();
  assert.deepEqual(client.take(), [], 'three silent hours at home: still home, nothing republished');
  assert.equal(pub.health().people[0].available, true);
  now.t += 9 * 3600_000 + 1000; pub.tick();
  assert.deepEqual(client.take().map((x) => x.payload), ['offline'], 'past 12 h: the phone has not reported → unavailable');
  // Not held (outside a place, or an exit reported): the ordinary fuse.
  const b = rig();
  b.src.fix('devon', { held: false, home: false, place_id: null, place_name: null });
  b.pub.start(); b.client.up(); b.client.take();
  b.now.t += 3600_000 + 1000; b.pub.tick();
  assert.deepEqual(b.client.take().map((x) => x.payload), ['offline']);
});

// ------------------------------------------ nothing HA already has (rule 8) ---

test('a reconnect of our own client re-asserts online FIRST and does not republish an unchanged state', () => {
  const { pub, client, src } = rig();
  src.fix('devon');
  pub.start(); client.up(); client.take();
  client.connected = false; client.emit('close');
  client.up(); // mqtt.js reconnected
  const p = client.take();
  assert.equal(p[0].topic, 'casa/status'); assert.equal(p[0].payload, 'online');
  assert.ok(!p.some((x) => x.topic.endsWith('/state') || x.topic.endsWith('/attributes')), 'state unchanged → not resent');
  assert.ok(!p.some((x) => x.topic.endsWith('/config')), 'discovery is retained; not resent on a reconnect');
  assert.ok(!p.some((x) => x.payload === 'offline'), 'no offline of our own on a blip');
  assert.deepEqual(p.filter((x) => x.topic === 'casa/person/devon/availability').map((x) => x.payload), ['online']);
  // A NEW fix while disconnected is sent on reconnect.
  client.connected = false; client.emit('close');
  src.fix('devon', { lat: 41.6, fix_ts: src.pres.get('devon').fix_ts + 60_000 });
  client.up();
  assert.equal(JSON.parse(client.take().find((x) => x.topic.endsWith('/attributes')).payload).latitude, 41.6);
});

test('HA birth republishes everything (HA lost its state); attributes are identical for the same fix', () => {
  const { pub, client, src, now } = rig();
  src.fix('devon');
  pub.start(); client.up();
  const a1 = client.take().find((x) => x.topic.endsWith('/attributes')).payload;
  now.t += 10 * 60_000; pub.tick();
  assert.deepEqual(client.take(), [], 'a tick with nothing new sends nothing');
  client.emit('message', 'homeassistant/status', Buffer.from('online'));
  const p = client.take();
  const t = p.map((x) => x.topic);
  assert.ok(t.includes('homeassistant/device_tracker/casa_devon/config') && t.includes('casa/person/devon/state'));
  assert.equal(p.find((x) => x.topic.endsWith('/attributes')).payload, a1, 'byte-identical: HA will not bump last_updated');
});

test('client id: stable per install (kept in the data dir), unique between installs', () => {
  const d1 = mkdtempSync(join(tmpdir(), 'casa-cid-'));
  const d2 = mkdtempSync(join(tmpdir(), 'casa-cid-'));
  try {
    const a = stableClientId(d1);
    assert.match(a, /^casa-[0-9a-f]{8}$/);
    assert.equal(stableClientId(d1), a, 'same install, same id: the restart resumes the session');
    assert.notEqual(stableClientId(d2), a, 'another install never shares it');
  } finally { rmSync(d1, { recursive: true, force: true }); rmSync(d2, { recursive: true, force: true }); }
  assert.equal(haMqttConfigFromEnv({ CASA_HA_MQTT_CLIENT_ID: ' casa-x ' }).clientId, 'casa-x');
  assert.equal(haMqttConfigFromEnv({}).heldSec, HELD_MAX_MS / 1000, 'one bound for the map and for HA');
});

// ------------------------------------------------------------- real wire ---

async function broker() {
  const b = await Aedes.createBroker();
  b.authenticate = (client, user, pw, cb) => cb(null, user === 'casa' && String(pw) === SECRET);
  const srv = createServer(b.handle);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const url = `mqtt://127.0.0.1:${srv.address().port}`;
  return { b, srv, url, close: () => new Promise((r) => { srv.close(); b.close(r); }) };
}

/* aedes speaks MQTT 3.1.1 only: drop the v5-only parts (Will Delay, session
   expiry). The v5 restart behaviour is proven against real Mosquitto below. */
const v311 = (o) => ({ ...o, protocolVersion: 4, clean: true, properties: undefined, reconnectPeriod: 0,
  will: { ...o.will, properties: undefined } });

const until = async (fn, ms = 4000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (fn()) return true; await new Promise((r) => setTimeout(r, 20)); }
  return false;
};

test('real broker: auth, retained discovery + availability, live state; Last Will marks Casa offline when it dies', async () => {
  const br = await broker();
  const dir = mkdtempSync(join(tmpdir(), 'casa-mqtt-'));
  const ha = { states: new Map(), onState: () => () => {}, areaOf: () => null, callService() { throw new Error('no HA service'); } };
  const people = new People(dir, [{ ...DEVON }], ha, () => {});
  people.upsertPlace({ name: 'Home', lat: 41.5, lon: -93.6, icon: 'home' });
  const logs = [];
  let raw = null;
  const pub = new HaMqttPublisher(cfg({ url: br.url, coalesceMs: 0 }), people, (m) => logs.push(m),
    (u, o) => { raw = mqtt.connect(u, v311(o)); return raw; });
  people.onChange((k) => pub.notify(k));
  people.onPause((k, info) => (info ? pub.pause(k) : pub.resume(k)));
  // HA's side: a watcher subscribed to everything.
  const seen = [];
  const ha2 = mqtt.connect(br.url, { username: 'casa', password: SECRET, reconnectPeriod: 0 });
  await new Promise((r) => ha2.on('connect', r));
  ha2.subscribe(['casa/#', 'homeassistant/#']);
  ha2.on('message', (topic, payload, packet) => seen.push({ topic, payload: String(payload), retain: packet.retain }));
  try {
    // Wrong password first: refused, visible, no secret in the log.
    const bad = new HaMqttPublisher(cfg({ url: br.url, password: 'wrong' }), people, (m) => logs.push(m),
      (u, o) => mqtt.connect(u, v311(o)));
    bad.start();
    assert.ok(await until(() => bad.health().last_error), 'auth failure is visible');
    assert.equal(bad.health().connected, false);
    await bad.stop();

    pub.start();
    assert.ok(await until(() => pub.health().connected), 'connected');
    people.ingest({ person: 'devon', ts_ms: Date.now() - 1000, lat: 41.5, lon: -93.6, accuracy: 4, battery: 77, source: 'casa:ios' });
    assert.ok(await until(() => seen.some((m) => m.topic === 'casa/person/devon/state')), 'state arrived');
    assert.equal(seen.find((m) => m.topic === 'casa/person/devon/state').payload, 'home');
    assert.equal(JSON.parse(seen.find((m) => m.topic === 'casa/person/devon/attributes').payload).battery_level, 77);
    assert.ok(await until(() => seen.some((m) => m.topic === 'casa/person/devon/availability' && m.payload === 'online')));

    // Pause through the real store: offline at once.
    people.pause('devon', null, 'devon');
    assert.ok(await until(() => seen.at(-1)?.topic === 'casa/person/devon/availability' && seen.at(-1).payload === 'offline'), 'paused → offline');
    const before = seen.length;
    people.ingest({ person: 'devon', ts_ms: Date.now() - 500, lat: 41.6, lon: -93.6, accuracy: 4, source: 'casa:ios' });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(seen.length, before, 'a paused fix never reaches the broker');

    // A late subscriber (HA after a restart) gets retained discovery + availability, never a retained state.
    const late = mqtt.connect(br.url, { username: 'casa', password: SECRET, reconnectPeriod: 0 });
    const got = [];
    late.on('message', (topic, payload, packet) => got.push({ topic, payload: String(payload), retain: packet.retain }));
    await new Promise((r) => late.on('connect', r));
    late.subscribe(['casa/#', 'homeassistant/#']);
    assert.ok(await until(() => got.some((m) => m.topic.endsWith('/config'))));
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(!got.some((m) => m.topic.endsWith('/state') || m.topic.endsWith('/attributes')), 'state and attributes are not retained');
    assert.equal(got.find((m) => m.topic === 'casa/person/devon/availability').payload, 'offline');
    assert.equal(got.find((m) => m.topic === 'casa/status').payload, 'online');
    late.end(true);

    // Casa dies without a goodbye: the broker publishes the Will (3.1.1: at once).
    raw.stream.destroy();
    assert.ok(await until(() => seen.some((m) => m.topic === 'casa/status' && m.payload === 'offline')), 'Last Will fired');
    assert.ok(!logs.join('\n').includes(SECRET), 'no secret in any log line');
  } finally {
    pub.health();
    await pub.stop();
    ha2.end(true);
    people.stop();
    await br.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------ the People store, end to end ---

test('People: presence(key, casa:ios) ignores HA fixes; HA fixes are not contact; held at a place', () => {
  const dir = mkdtempSync(join(tmpdir(), 'casa-held-'));
  const ha = { states: new Map(), onState: () => () => {}, areaOf: () => null, callService() { throw new Error('no HA service'); } };
  const people = new People(dir, [{ ...DEVON }], ha, () => {});
  try {
    people.upsertPlace({ name: 'Home', lat: 41.5, lon: -93.6, icon: 'home' });
    const t0 = Date.now() - 5 * 3600_000;
    people.ingest({ person: 'devon', ts_ms: t0, lat: 41.5, lon: -93.6, accuracy: 4, source: 'casa:ios' });
    people.ingest({ person: 'devon', ts_ms: t0 + 3600_000, lat: 41.5001, lon: -93.6, accuracy: 4, source: 'ha:device_tracker.devons_iphone' });
    assert.equal(people.presence('devon').source, 'ha:device_tracker.devons_iphone', 'the map still sees the newest fix of any source');
    const casa = people.presence('devon', 'casa:ios');
    assert.equal(casa.source, 'casa:ios');
    assert.equal(casa.fix_ts, t0);
    assert.equal(casa.home, true);
    assert.equal(casa.held, true, 'inside Home with no exit reported');
    // The HA fix did not refresh Casa's contact.
    const fresh = new People(dir, [{ ...DEVON }], ha, () => {});
    assert.equal(fresh.lastContact('devon'), t0, 'cold start: the newest casa:* fix, not HA\'s');
    fresh.stop();
    // Five silent hours at Home: held, so the map does not grey him out.
    const live = people.one('devon');
    assert.equal(live.held, true);
    assert.equal(live.stale, false, '4 h silent at a saved place is not stale');
    // The collector reports leaving Home: no longer held.
    people.recordCollectorEvents('devon', null, [{ id: 'e1', ts_ms: Date.now() - 1000, kind: 'edge', reason: 'exit', place: 'home', burst: null,
      speed: null, accuracy: null, lat: null, lon: null, radius: null, motion: null, motion_access: null, age_sec: null, unknown_keys: [] }], Date.now());
    assert.equal(people.one('devon').held, false);
    assert.equal(people.one('devon').stale, true, 'an exit since the last fix: the 45-minute rule again');
    assert.equal(people.presence('devon', 'casa:ios').held, false);
  } finally {
    people.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('People: stale verdict past HELD_MAX_MS even at a place; outside a place the 45 min rule', () => {
  const dir = mkdtempSync(join(tmpdir(), 'casa-held2-'));
  const ha = { states: new Map(), onState: () => () => {}, areaOf: () => null, callService() { throw new Error('no HA service'); } };
  const people = new People(dir, [{ ...DEVON }, { ...MILEY }], ha, () => {});
  try {
    people.upsertPlace({ name: 'Home', lat: 41.5, lon: -93.6, icon: 'home' });
    people.ingest({ person: 'devon', ts_ms: Date.now() - HELD_MAX_MS - 60_000, lat: 41.5, lon: -93.6, accuracy: 4, source: 'casa:ios' });
    assert.equal(people.one('devon').stale, true, 'past 12 h of silence: the phone has not reported');
    people.ingest({ person: 'miley', ts_ms: Date.now() - 50 * 60_000, lat: 42.5, lon: -93.6, accuracy: 4, source: 'casa:ios' });
    const m = people.one('miley');
    assert.equal(m.held, false);
    assert.equal(m.stale, true, '50 min outside any place: stale as before');
  } finally {
    people.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------- restart: contact survives (2026-12-04) ---

/*
 * Incident 2026-12-04 (docs/ops/incident-2026-12-04-casa-devon-unavailable.md):
 * Devon held at home, last stored casa:ios fix 12.5 h old, the phone still
 * uploading (no fix stored). A deploy restart dropped the in-memory contact,
 * the new process fell back to the 12.5 h fix, the 12 h held fuse blew and
 * casa_devon went `unavailable` minutes before he left.
 */
function heldRig(name) {
  const dir = mkdtempSync(join(tmpdir(), `casa-${name}-`));
  const ha = { states: new Map(), onState: () => () => {}, areaOf: () => null, callService() { throw new Error('no HA service'); } };
  const open = () => new People(dir, [{ ...DEVON }], ha, () => {});
  const people = open();
  people.upsertPlace({ name: 'Home', lat: 41.5, lon: -93.6, icon: 'home' });
  const fixTs = Date.now() - 12.5 * 3600_000;
  people.ingest({ person: 'devon', ts_ms: fixTs, lat: 41.5, lon: -93.6, accuracy: 4, source: 'casa:ios' });
  const judge = (src) => new HaMqttPublisher(cfg(), src, () => {}, () => new FakeClient()).judge('devon').reason;
  return { dir, open, people, fixTs, judge, done: () => rmSync(dir, { recursive: true, force: true }) };
}
const ev = (id, tsMs) => ({ id, ts_ms: tsMs, kind: 'burst_refused', reason: 'stale_fix', place: null, burst: null,
  speed: null, accuracy: null, lat: null, lon: null, radius: null, motion: null, motion_access: null, age_sec: null, unknown_keys: [] });

test('restart: held person, fix 12.5 h old, contact 5 min old → still ok on a fresh People (persisted contact)', () => {
  const r = heldRig('restart-contact');
  try {
    assert.equal(r.people.presence('devon', 'casa:ios').held, true, 'precondition: held at Home');
    const contact = Date.now() - 5 * 60_000;
    r.people.noteContact('devon', contact);
    assert.equal(r.judge(r.people), 'ok', 'before the restart');
    // A crash, not even a graceful stop: the first contact is written at once.
    const fresh = r.open();
    try {
      assert.equal(fresh.lastContact('devon'), contact, 'cold start reads person_contact');
      assert.equal(r.judge(fresh), 'ok', 'a restart must not make a held, in-touch phone unavailable');
    } finally { fresh.stop(); }
  } finally { r.people.stop(); r.done(); }
});

test('restart: with no person_contact row, a collector event received 5 min ago still counts (first boot after the upgrade)', () => {
  const r = heldRig('restart-events');
  try {
    const recv = Date.now() - 5 * 60_000;
    // Phone clock says 13 h ago; only the SERVER received_ms is trusted.
    r.people.recordCollectorEvents('devon', null, [ev('e1', Date.now() - 13 * 3600_000)], recv);
    const fresh = r.open();
    try {
      assert.equal(fresh.lastContact('devon'), recv);
      assert.equal(r.judge(fresh), 'ok');
    } finally { fresh.stop(); }
  } finally { r.people.stop(); r.done(); }
});

test('restart positive control: no recent contact → still stale; genuine 12 h+ silence keeps the rule', () => {
  const r = heldRig('restart-stale');
  try {
    assert.equal(r.judge(r.people), 'stale', 'only the 12.5 h fix: stale');
    const fresh = r.open();
    try { assert.equal(r.judge(fresh), 'stale', 'and after a restart'); } finally { fresh.stop(); }
    // Contact that is itself 12.5 h old (persisted, events too) is still stale.
    r.people.noteContact('devon', r.fixTs + 60_000);
    r.people.recordCollectorEvents('devon', null, [ev('e2', r.fixTs)], r.fixTs + 120_000);
    r.people.stop();
    const again = r.open();
    try { assert.equal(r.judge(again), 'stale'); } finally { again.stop(); }
    // A future person_contact (bad clock) can never keep a silent phone alive.
    const fut = r.open();
    fut.noteContact('devon', Date.now() + 3600_000);
    fut.stop();
    const after = r.open();
    try { assert.equal(r.judge(after), 'stale', 'a future contact is ignored on cold start'); } finally { after.stop(); }
  } finally { r.people.stop(); r.done(); }
});

test('restart: person_contact writes are throttled to once a minute; stop() flushes the exact value', () => {
  const r = heldRig('restart-throttle');
  try {
    const t = Date.now() - 10 * 60_000;
    r.people.noteContact('devon', t);
    r.people.noteContact('devon', t + 30_000);
    assert.equal(r.open().lastContact('devon'), t, 'the 30 s later contact was not written');
    r.people.noteContact('devon', t + 61_000);
    assert.equal(r.open().lastContact('devon'), t + 61_000, 'a minute on: written');
    r.people.noteContact('devon', t + 90_000);
    r.people.stop();
    assert.equal(r.open().lastContact('devon'), t + 90_000, 'graceful stop flushes');
  } finally { r.people.stop(); r.done(); }
});

test('restart: paused behaviour unchanged — contact while paused is neither kept nor persisted; still paused after restart', () => {
  const r = heldRig('restart-paused');
  try {
    r.people.pause('devon', null, 'test');
    r.people.noteContact('devon', Date.now() - 60_000);
    assert.equal(r.judge(r.people), 'paused');
    r.people.stop();
    const fresh = r.open();
    try {
      assert.equal(r.judge(fresh), 'paused', 'the pause survives the restart');
      assert.equal(fresh.lastContact('devon'), r.fixTs, 'nothing heard while paused was stored');
      fresh.resume('devon', 'test');
      assert.equal(r.judge(fresh), 'stale', 'resumed: the old fix and old contact do not make him available');
    } finally { fresh.stop(); }
  } finally { r.done(); }
});

test('restart: shutdown publishes nothing; the new process re-asserts per-person availability online, never offline', async () => {
  const r = heldRig('restart-mqtt');
  try {
    r.people.noteContact('devon', Date.now() - 5 * 60_000);
    const a = new FakeClient();
    const calls = [];
    const pa = new HaMqttPublisher(cfg(), r.people, () => {}, (u, o) => { calls.push(o); return a; });
    pa.start(); a.up(); a.take();
    await pa.stop();
    assert.deepEqual(a.pubs, [], 'SIGTERM: no offline of our own, global or per person');
    r.people.stop();
    const fresh = r.open();
    const b = new FakeClient();
    const pb = new HaMqttPublisher(cfg(), fresh, () => {}, (u, o) => { calls.push(o); return b; });
    try {
      pb.start(); b.up();
      assert.equal(calls[0].clientId, calls[1].clientId, 'same client id across the restart');
      assert.equal(calls[1].clean, false, 'session resumed');
      const avail = b.pubs.filter((p) => p.topic === 'casa/person/devon/availability');
      assert.deepEqual(avail.map((p) => p.payload), ['online']);
      assert.ok(!b.pubs.some((p) => p.payload === 'offline'));
    } finally { await pb.stop(); fresh.stop(); }
  } finally { r.done(); }
});

// ------------------------------------ real Mosquitto: restart ≠ offline ---

/* Opt-in: CASA_TEST_MOSQUITTO=/path/to/mosquitto (needs a real MQTT 5 broker;
   aedes has no Will Delay). Proves the behaviour the restart fix rests on. */
test('real Mosquitto: a restart inside the Will delay never shows Casa offline; Casa really gone does', { skip: !process.env.CASA_TEST_MOSQUITTO }, async () => {
  const { spawn } = await import('node:child_process');
  const { writeFileSync } = await import('node:fs');
  const port = 20000 + Math.floor(Math.random() * 20000);
  const dir = mkdtempSync(join(tmpdir(), 'casa-mosq-'));
  writeFileSync(join(dir, 'm.conf'), `listener ${port} 127.0.0.1\nallow_anonymous true\npersistence false\n`);
  const broker = spawn(process.env.CASA_TEST_MOSQUITTO, ['-c', join(dir, 'm.conf')], { stdio: 'ignore' });
  const url = `mqtt://127.0.0.1:${port}`;
  const seen = [];
  let watcher;
  try {
    await new Promise((r) => setTimeout(r, 300));
    watcher = mqtt.connect(url, { protocolVersion: 5, reconnectPeriod: 0 });
    await new Promise((r, j) => { watcher.on('connect', r); watcher.on('error', j); });
    watcher.subscribe('casa/status');
    watcher.on('message', (t, p) => seen.push(String(p)));
    const src = fakeSource({ t: Date.now() });
    const mk = (delay) => new HaMqttPublisher(cfg({ url, username: '', password: '', clientId: 'casa-test0001' }), src, () => {},
      (u, o) => mqtt.connect(u, { ...o, will: { ...o.will, properties: { willDelayInterval: delay } } }));
    const a = mk(3);
    a.start();
    assert.ok(await until(() => a.health().connected));
    await a.stop(); // what SIGTERM does
    await new Promise((r) => setTimeout(r, 1000)); // the container is replaced
    const b = mk(3);
    b.start();
    assert.ok(await until(() => b.health().connected));
    await new Promise((r) => setTimeout(r, 4000)); // past the Will delay
    assert.ok(!seen.includes('offline'), `restart inside the delay must not flip Casa offline: ${seen}`);
    await b.stop(); // and now nobody comes back
    assert.ok(await until(() => seen.includes('offline'), 6000), 'Casa really gone → offline after the delay');
  } finally {
    watcher?.end(true);
    broker.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------- maintenance ingest topic ---

test('addIngest: casa/ingest/ha is subscribed QoS 1 on (re)connect and routed to its handler, not the HA birth logic', () => {
  const r = rig();
  const got = [];
  r.pub.addIngest('casa/ingest/ha', (p) => got.push(String(p)));
  r.pub.start();
  r.client.up();
  assert.ok(r.client.subs.includes('casa/ingest/ha'));
  r.client.emit('message', 'casa/ingest/ha', Buffer.from('{"kind":"heartbeat"}'));
  assert.deepEqual(got, ['{"kind":"heartbeat"}']);
  r.client.subs = [];
  r.client.up();
  assert.ok(r.client.subs.includes('casa/ingest/ha'), 'resubscribed after a reconnect');
  void r.pub.stop();
});

// --------------------- held by the departure geofence (2026-12-04 Vida) ---

/*
 * docs/ops/incident-2026-12-04-casa-vida-unavailable.md. Vida drove from
 * Wolffs (saved) to an unsaved spot, parked 14:01:10Z, last fix 14:06:11Z
 * (acc 24 m, speed 0). 14:08:27 her phone ended the burst stationary and
 * armed a 150 m departure geofence at that fix; 14:31:53.882 it woke once
 * (burst_refused stale_fix, same coordinates) and went quiet. At 15:32:02.7
 * the 60 min not-held fuse made casa_vida `unavailable` while she sat there.
 *
 * FAKE CLOCK: People reads Date.now() (future caps, pauses) and the publisher
 * takes `now`; both are driven by one clock so the timeline is exact.
 */
const VIDA_C = { key: 'vida', name: 'Vida', ha_person: 'person.vida', trackers: [], collector: 'casa', visible_to: ['admin'] };
const T = (hms) => Date.parse(`2026-12-04T${hms}Z`);
const SPOT = { lat: 43.39248, lon: -88.26345 };
const WOLFFS = { lat: 43.39248, lon: -88.35 };
const cev = (id, tsMs, kind, o = {}) => ({ id, ts_ms: tsMs, kind, reason: null, place: null, burst: null,
  speed: null, accuracy: null, lat: null, lon: null, radius: null, motion: null, motion_access: null, age_sec: null,
  unknown_keys: [], ...o });

/**
 * Build Vida's afternoon. `opts.armed === false` leaves out departure_armed
 * (the positive control); `opts.arm` overrides fields of the armed event;
 * `opts.lastFix` overrides the 14:06:11 fix.
 */
function vidaRig(name, opts = {}) {
  const realNow = Date.now;
  const clock = { t: T('13:40:00') };
  Date.now = () => clock.t;
  const dir = mkdtempSync(join(tmpdir(), `casa-dep-${name}-`));
  const ha = { states: new Map(), onState: () => () => {}, areaOf: () => null, callService() { throw new Error('no HA service'); } };
  const open = () => new People(dir, [{ ...VIDA_C }], ha, () => {});
  const people = open();
  const at = (t) => { clock.t = t; };
  const fix = (t, lat, lon, o = {}) => {
    at(t);
    return people.ingest({ person: 'vida', ts_ms: t, lat, lon, accuracy: 8, speed: 0, source: 'casa:ios', ...o });
  };
  const events = (recv, evs) => { at(recv); people.recordCollectorEvents('vida', 'device:v', evs, recv); people.noteContact('vida', recv); };
  try {
    people.upsertPlace({ name: 'Wolffs', lat: WOLFFS.lat, lon: WOLFFS.lon, icon: 'home' });
    fix(T('13:40:00'), WOLFFS.lat, WOLFFS.lon);
    events(T('13:45:48'), [cev('x1', T('13:45:47'), 'edge', { reason: 'exit', place: 'wolffs' }),
      cev('x2', T('13:45:48'), 'burst_start', { reason: 'left_place' })]);
    // 13:45:48 → 14:00:01: driving east, a fix a minute (~8 m/s).
    const t0 = T('13:45:48'), t1 = T('14:00:01');
    for (let i = 0; i <= 14; i++) {
      const t = t0 + Math.round((t1 - t0) * i / 14);
      fix(t, SPOT.lat, WOLFFS.lon + (SPOT.lon - 0.004 - WOLFFS.lon) * i / 14, { speed: 8.3, accuracy: 6 });
    }
    fix(T('14:01:10'), SPOT.lat, SPOT.lon, { accuracy: 10 });
    const last = { lat: SPOT.lat, lon: SPOT.lon, accuracy: 24, speed: 0, ...opts.lastFix };
    fix(T('14:06:11'), last.lat, last.lon, { accuracy: last.accuracy, speed: last.speed });
    const armed = [cev('e811', T('14:08:27'), 'burst_end', { reason: 'motion_stationary' })];
    if (opts.armed !== false) {
      armed.push(cev('e812', T('14:08:27') + 5, 'departure_armed', { reason: 'burst_end',
        lat: SPOT.lat, lon: SPOT.lon, radius: 150, accuracy: 24, ...opts.arm }));
    }
    events(T('14:08:30'), armed);
    events(T('14:31:53') + 882, [cev('e816', T('14:31:53') + 800, 'burst_refused', { reason: 'stale_fix',
      motion: 'unknown', lat: SPOT.lat, lon: SPOT.lon, accuracy: 24 })]);
  } catch (e) { Date.now = realNow; people.stop(); throw e; }
  const judge = (src, t) => { at(t); return new HaMqttPublisher(cfg(), src, () => {}, () => new FakeClient(), () => clock.t).judge('vida'); };
  return { people, open, at, fix, events, judge, clock,
    done: () => { Date.now = realNow; people.stop(); rmSync(dir, { recursive: true, force: true }); } };
}
const AT_FLIP = T('15:32:02') + 700;
const CONTACT = T('14:31:53') + 882;

test('departure hold: Vida 2026-12-04 — armed at the last fix, quiet → still ok/not_home at 15:32:02.7', () => {
  const r = vidaRig('vida');
  try {
    assert.equal(r.people.lastContact('vida'), CONTACT, 'precondition: contact is the 14:31:53.882 wake');
    const j = r.judge(r.people, AT_FLIP);
    assert.equal(j.reason, 'ok', 'the phone is vouching through its departure geofence');
    assert.equal(j.held_by, 'departure');
    assert.equal(j.presence.home, false, 'state stays not_home');
    assert.equal(j.presence.place_name, null, 'no made-up place');
    assert.equal(j.presence.fix_ts, T('14:06:11'));
    // The health endpoint explains itself.
    const pub = new HaMqttPublisher(cfg({ people: ['vida'] }), r.people, () => {}, () => new FakeClient(), () => r.clock.t);
    assert.equal(pub.health().people[0].held_by, 'departure');
  } finally { r.done(); }
});

test('departure hold positive control: no departure_armed → stale exactly 60 min after contact, as before', () => {
  const r = vidaRig('ctl', { armed: false });
  try {
    assert.equal(r.people.presence('vida', 'casa:ios').held, false);
    assert.equal(r.judge(r.people, CONTACT + 3600_000 - 1000).reason, 'ok', '59:59 after contact: ok');
    const j = r.judge(r.people, AT_FLIP);
    assert.equal(j.reason, 'stale', 'the 15:32:02.7 flip is reproduced without the arm');
    assert.equal(j.held_by, null);
  } finally { r.done(); }
});

test('departure hold: bounded by heldSec from the last contact — genuine 12 h silence still goes unavailable', () => {
  const r = vidaRig('12h');
  try {
    assert.equal(r.judge(r.people, CONTACT + 12 * 3600_000 - 1000).reason, 'ok', 'contact + 12 h − 1 s');
    assert.equal(r.judge(r.people, CONTACT + 12 * 3600_000 + 1000).reason, 'stale', 'contact + 12 h + 1 s');
    assert.equal(r.judge(r.people, T('14:08:27') + 12.5 * 3600_000).reason, 'stale', 'arm + 12.5 h');
  } finally { r.done(); }
});

test('departure hold: a restart (fresh People on the same DB) keeps it — nothing lives only in memory', () => {
  const r = vidaRig('restart');
  try {
    r.people.stop();
    r.at(T('15:00:00'));
    const fresh = r.open();
    try {
      const j = r.judge(fresh, AT_FLIP);
      assert.equal(j.reason, 'ok');
      assert.equal(j.held_by, 'departure');
      assert.equal(r.judge(fresh, CONTACT + 12 * 3600_000 + 1000).reason, 'stale');
    } finally { fresh.stop(); }
  } finally { r.done(); }
});

test('departure hold: anything after the arm that says she moved ends it → the 60 min rule', () => {
  const after = T('14:31:53') + 850; // phone clock, in the 14:31:53 upload
  const cases = [
    ['departure_exit edge', [cev('c1', after, 'edge', { reason: 'departure_exit', radius: 150 })]],
    ['exit edge (any place)', [cev('c1', after, 'edge', { reason: 'exit', place: 'wolffs' })]],
    ['burst_start', [cev('c1', after, 'burst_start', { reason: 'motion_automotive' })]],
    ['departure_unarmed', [cev('c1', after, 'departure_unarmed', { reason: 'anchor_inaccurate' })]],
    ['collector stood down', [cev('c1', after, 'burst_end', { reason: 'stopped' }), cev('c2', after + 1, 'session_released')]],
  ];
  for (const [what, evs] of cases) {
    const r = vidaRig('clear');
    try {
      r.events(CONTACT, evs);
      assert.equal(r.people.presence('vida', 'casa:ios').held, false, what);
      assert.equal(r.judge(r.people, AT_FLIP).reason, 'stale', what);
    } finally { r.done(); }
  }
});

test('departure hold: fixes after the arm — a moving one or one outside the circle ends it; a resting one inside keeps it', () => {
  // Moving, though still inside the circle.
  let r = vidaRig('moving');
  try {
    r.fix(T('14:31:53'), SPOT.lat, SPOT.lon + 0.0005, { accuracy: 10, speed: 9 });
    assert.equal(r.people.presence('vida', 'casa:ios').held, false, 'a moving fix');
    assert.equal(r.judge(r.people, AT_FLIP).reason, 'stale');
  } finally { r.done(); }
  // Outside the 150 m circle, at rest.
  r = vidaRig('outside');
  try {
    r.fix(T('14:31:53'), SPOT.lat, SPOT.lon + 0.004, { accuracy: 10, speed: 0 }); // ~320 m
    assert.equal(r.people.presence('vida', 'casa:ios').held, false, 'outside the circle');
  } finally { r.done(); }
  // An earlier moving fix after the arm, even if the newest is back inside.
  r = vidaRig('moved-back');
  try {
    r.fix(T('14:20:00'), SPOT.lat, SPOT.lon + 0.004, { accuracy: 10, speed: 9 });
    r.fix(T('14:31:53'), SPOT.lat, SPOT.lon, { accuracy: 10, speed: 0 });
    assert.equal(r.people.presence('vida', 'casa:ios').held, false, 'left and came back without a new arm');
  } finally { r.done(); }
  // Resting inside: still the same stop.
  r = vidaRig('resting');
  try {
    r.fix(T('14:31:53'), SPOT.lat, SPOT.lon + 0.0003, { accuracy: 12, speed: 0 }); // ~24 m
    const p = r.people.presence('vida', 'casa:ios');
    assert.equal(p.held_by, 'departure');
    assert.equal(r.judge(r.people, AT_FLIP).reason, 'ok');
  } finally { r.done(); }
});

test('departure hold: the arm must belong to the same stop, with sane data', () => {
  const notHeld = (name, opts, why) => {
    const r = vidaRig(name, opts);
    try {
      assert.equal(r.people.presence('vida', 'casa:ios').held, false, why);
      assert.equal(r.judge(r.people, AT_FLIP).reason, 'stale', why);
    } finally { r.done(); }
  };
  notHeld('far', { arm: { lon: SPOT.lon + 0.0125 } }, 'armed ~1 km from the last fix');
  notHeld('noradius', { arm: { radius: null } }, 'no radius');
  notHeld('hugeradius', { arm: { radius: 5000 } }, 'radius past what the phone sends');
  notHeld('noanchoracc', { arm: { accuracy: null } }, 'anchor accuracy unknown');
  notHeld('badanchoracc', { arm: { accuracy: 350 } }, 'anchor too coarse');
  notHeld('badfixacc', { lastFix: { accuracy: 300 } }, 'a last fix with bad accuracy is not a hold');
  notHeld('nullfixacc', { lastFix: { accuracy: null } }, 'a last fix with no accuracy is not a hold');
  notHeld('movingfix', { lastFix: { speed: 6 } }, 'the last fix was moving');
  notHeld('future', { arm: { ts_ms: T('16:30:00') } }, 'an arm stamped in the future is not trusted');
  // Armed BEFORE the last fix at an older spot: the drive since is moving fixes.
  const r = vidaRig('older');
  try {
    r.events(T('14:40:00'), [cev('o1', T('13:44:00'), 'departure_armed', { lat: WOLFFS.lat, lon: WOLFFS.lon, radius: 150, accuracy: 10 })]);
    // The newest arm by phone clock is still 14:08 (held); an arm stamped
    // later at Wolffs replaces it and does not match the fix.
    assert.equal(r.people.presence('vida', 'casa:ios').held_by, 'departure', 'an older arm received late does not displace the newer one');
    r.events(T('14:41:00'), [cev('o2', T('14:40:59'), 'departure_armed', { lat: WOLFFS.lat, lon: WOLFFS.lon, radius: 150, accuracy: 10 })]);
    assert.equal(r.people.presence('vida', 'casa:ios').held, false, 'the newest arm is 7 km from the last fix');
  } finally { r.done(); }
});

test('departure hold: paused is never held, and a pause ends the hold until the phone arms again', () => {
  const r = vidaRig('pause');
  try {
    r.at(T('14:50:00'));
    r.people.pause('vida', null, 'vida');
    assert.equal(r.people.presence('vida', 'casa:ios').held, false, 'paused: never held');
    assert.equal(r.judge(r.people, T('14:55:00')).reason, 'paused');
    r.at(T('15:00:00'));
    r.people.resume('vida', 'vida');
    assert.equal(r.people.presence('vida', 'casa:ios').held, false, 'an exit during the pause would not have been stored');
    assert.equal(r.judge(r.people, AT_FLIP).reason, 'stale');
    // A new arm after the pause, at the same spot, holds again.
    r.events(T('15:10:00'), [cev('p1', T('15:09:59'), 'departure_armed', { lat: SPOT.lat, lon: SPOT.lon, radius: 150, accuracy: 24 })]);
    assert.equal(r.people.presence('vida', 'casa:ios').held_by, 'departure');
  } finally { r.done(); }
});

test('departure hold: a saved place still wins (held_by place), and the place exit rule is unchanged', () => {
  const r = vidaRig('place');
  try {
    r.at(T('14:09:00'));
    r.people.upsertPlace({ name: 'Bend City', lat: SPOT.lat, lon: SPOT.lon, icon: 'pin' });
    r.fix(T('14:10:00'), SPOT.lat, SPOT.lon, { accuracy: 8 });
    const p = r.people.presence('vida', 'casa:ios');
    assert.equal(p.place_name, 'Bend City');
    assert.equal(p.held_by, 'place');
  } finally { r.done(); }
});

// ---- the Map payload agrees with the publisher (People.one): held = not greyed ----

const oneAt = (r, t) => { r.at(t); return r.people.one('vida'); };

test('map payload: Vida parked at an unsaved stop, armed → held, NOT stale at 15:32 (looks normal)', () => {
  const r = vidaRig('map');
  try {
    const v = oneAt(r, AT_FLIP);
    assert.equal(v.held, true);
    assert.equal(v.held_by, 'departure');
    assert.equal(v.stale, false, 'the 45 min fuse no longer greys a held person');
    assert.equal(v.gap, false);
    assert.equal(v.place_id, null, 'no made-up place');
    assert.equal(v.rest_since_ms, T('14:01:10'), 'resting since the first fix of the unbroken run in the circle');
    assert.equal(v.last_ms, T('14:06:11'), 'last fix time stays honest');
    // Hours later, still inside the limit counted from last contact: no "no data" gap either.
    const late = oneAt(r, CONTACT + 5 * 3600_000);
    assert.equal(late.stale, false);
    assert.equal(late.gap, false);
    assert.equal(late.state, 'away');
  } finally { r.done(); }
});

test('map payload: without the arm she is stale after the normal fuse (fail visibly)', () => {
  const r = vidaRig('map-ctl', { armed: false });
  try {
    const v = oneAt(r, AT_FLIP);
    assert.equal(v.held, false);
    assert.equal(v.held_by, null);
    assert.equal(v.rest_since_ms, null);
    assert.equal(v.stale, true);
    assert.equal(oneAt(r, T('14:06:11') + 40 * 60_000).stale, false, 'inside 45 min: fresh');
  } finally { r.done(); }
});

test('map payload: the limit counts from last contact — contact+12h−1s held, +1s stale (same as HA)', () => {
  const r = vidaRig('map-12h');
  try {
    assert.equal(oneAt(r, CONTACT + 12 * 3600_000 - 1000).stale, false);
    assert.equal(oneAt(r, CONTACT + 12 * 3600_000 + 1000).stale, true);
    // And it always agrees with the publisher's verdict.
    for (const t of [AT_FLIP, CONTACT + 12 * 3600_000 - 1000, CONTACT + 12 * 3600_000 + 1000]) {
      const one = oneAt(r, t);
      assert.equal(one.stale, r.judge(r.people, t).reason === 'stale', `map and HA agree at ${new Date(t).toISOString()}`);
    }
  } finally { r.done(); }
});

test('map payload: a departure exit or movement ends the hold at once; paused stays paused', () => {
  const r = vidaRig('map-exit');
  try {
    r.events(T('15:00:00'), [cev('z1', T('14:59:59'), 'edge', { reason: 'departure_exit' })]);
    const v = oneAt(r, AT_FLIP);
    assert.equal(v.held, false);
    assert.equal(v.stale, true, 'moving/left and silent: grey after the normal fuse');
  } finally { r.done(); }
  const p = vidaRig('map-pause');
  try {
    p.at(T('14:50:00'));
    p.people.pause('vida', null, 'vida');
    const v = oneAt(p, AT_FLIP);
    assert.equal(v.held, false);
    assert.ok(v.paused);
  } finally { p.done(); }
});

test('map payload: a saved place hold is unchanged (held_by place, no rest_since)', () => {
  const r = vidaRig('map-place');
  try {
    r.at(T('14:09:00'));
    r.people.upsertPlace({ name: 'Bend City', lat: SPOT.lat, lon: SPOT.lon, icon: 'pin' });
    r.fix(T('14:10:00'), SPOT.lat, SPOT.lon, { accuracy: 8 });
    const v = oneAt(r, T('15:32:00'));
    assert.equal(v.held_by, 'place');
    assert.equal(v.rest_since_ms, null);
    assert.equal(v.stale, false);
    assert.equal(oneAt(r, CONTACT + 12 * 3600_000 + 1000).stale, true);
  } finally { r.done(); }
});
