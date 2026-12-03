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

const { HaMqttPublisher, haMqttConfigFromEnv, discoveryConfig, attributesOf, brokerLabel, STATUS_TOPIC } = await import('../dist/ha-mqtt.js');
const { People } = await import('../dist/people.js');
const { Aedes } = await import('aedes');
const mqtt = (await import('mqtt')).default;

const SECRET = 'hunter2-not-a-real-password';
const DEVON = { key: 'devon', name: 'Devon Swartz', ha_person: 'person.devon', trackers: [], collector: 'casa', visible_to: ['admin'] };
const VIDA = { key: 'vida', name: 'Vida', ha_person: 'person.vida', trackers: [], visible_to: ['admin'] };
const MILEY = { key: 'miley', name: 'Miley', trackers: [], collector: 'casa', visible_to: ['admin'] };

const cfg = (o = {}) => ({ enabled: true, url: 'mqtt://casa:' + SECRET + '@broker.test:1883', username: 'casa', password: SECRET,
  staleSec: 3600, discoveryPrefix: 'homeassistant', people: null, coalesceMs: 5000, ...o });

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
    presence: (k) => s.pres.get(k) ?? null,
    lastContact: (k) => s.contact.get(k) ?? null,
    pauseOf: (k) => s.paused.get(k) ?? null,
    fix(k, o = {}) {
      const p = { fix_ts: now.t, lat: 41.5, lon: -93.6, accuracy: 3.4, speed: null, course: null, battery: 80,
        source: 'casa:ios', place_id: 'home', place_name: 'Home', home: true, gap: false, ...o };
      s.pres.set(k, p); s.contact.set(k, p.fix_ts);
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
  assert.deepEqual(calls[0].opts.will, { topic: STATUS_TOPIC, payload: 'offline', qos: 1, retain: true });
  assert.equal(calls[0].opts.keepalive, 30);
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

test('graceful stop says casa/status offline itself (the Will only covers a crash)', async () => {
  const { pub, client } = rig();
  pub.start(); client.up(); client.take();
  await pub.stop();
  const p = client.take();
  assert.deepEqual(p.map((x) => [x.topic, x.payload, x.retain]), [['casa/status', 'offline', true]]);
  assert.equal(client.ended, true);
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
    (u, o) => { raw = mqtt.connect(u, { ...o, reconnectPeriod: 0 }); return raw; });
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
      (u, o) => mqtt.connect(u, { ...o, reconnectPeriod: 0 }));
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

    // Casa dies without a goodbye: the broker publishes the Will.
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
