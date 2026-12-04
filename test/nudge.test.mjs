/*
 * casa's own push to an open Map, and the filter in front of it.
 *
 * WHY THIS EXISTS AT ALL. `WS /api/v1/stream` carries Home Assistant states
 * filtered by role and no People/Map data of any kind, and the browser leans on
 * that: map-view.js re-reads /api/v1/people 250 ms after a `person.*` or
 * `device_tracker.*` frame and otherwise waits out a twenty-second timer. Two
 * holes made that useless for casa's own collector — `device_tracker` is not
 * readable by the `member` role, and a `casa:ios` point never passes through
 * Home Assistant at ALL — so during a drive the dot moved on the timer and
 * nothing else. src/nudge.ts closes that without widening anybody's policy.
 *
 * FOUR THINGS ARE ASSERTED, and each one is a way this could be wrong:
 *
 *  1. THE VISIBILITY FILTER FILTERS. Tested with the REAL policy and the REAL
 *     roster, through `fanOut` — the same function src/server.ts calls — and in
 *     BOTH directions: the member who may not see somebody is not told about
 *     them, and the admin who may is. A filter handed nothing returns an empty
 *     list and reads exactly like a filter that works, which is the bug class
 *     this repo keeps paying for, so every negative here is paired with a
 *     positive control through the identical call.
 *  2. ONE NUDGE, NOT TWO HUNDRED. A phone draining a backlog calls touch()
 *     once per point inside a single request.
 *  3. THE TIMER IS STILL THE FLOOR. The push is an optimisation; nothing in the
 *     browser may now DEPEND on a frame arriving.
 *  4. THE LAUNCH PATH IS REALLY WIRED TO IT, in src/server.ts and in
 *     web/assets/app.js — a tested helper nothing calls is a test that passes
 *     while the dot sits still.
 *
 * No lock, cover, alarm or rack-power entity is named anywhere in this file,
 * and the fake Home Assistant throws if anything reaches for a service call.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

// Before any dist/ import: config.js reads process.env once, at module load.
process.env.CASA_POLICY = join(root, 'config', 'policy.example.yaml');
process.env.CASA_LAB = join(root, 'config', 'lab.example.yaml');
process.env.CASA_HOUSE = join(root, 'config', 'critical.example.yaml');
process.env.CASA_HOME = join(root, 'config', 'home.example.yaml');
process.env.CASA_USERS = join(root, 'config', 'users.example.yaml');
process.env.CASA_PEOPLE_PATH = join(root, 'config', 'people.example.yaml');
process.env.CASA_LOCATION_MIN_METRES = '25';
process.env.CASA_LOCATION_MIN_SEC = '60';
process.env.CASA_LOCATION_KEEP_DAYS = '0';
process.env.CASA_LOCATION_BACKFILL_DAYS = '0';
process.env.CASA_LOCATION_PUSH_HA = 'false';
process.env.CASA_HA_URL = '';
process.env.CASA_HA_TOKEN = '';

const { MapNudge, NUDGE_COALESCE_MS, fanOut, nudgeFor } = await import('../dist/nudge.js');
const { People } = await import('../dist/people.js');
const { loadPolicy } = await import('../dist/config.js');
const { canRead, canSurface } = await import('../dist/policy.js');

const policy = loadPolicy();

/**
 * A roster with an ASYMMETRY in it, which is the whole point: `private_one` is
 * visible to admin only. The example config in this repo is symmetric, so a
 * test that used it could not tell a working filter from no filter.
 */
const ROSTER = [
  { key: 'person_one', name: 'Person One', ha_person: 'person.person_one',
    trackers: ['device_tracker.person_one_phone'], battery: null, geocode: null,
    collector: 'casa', visible_to: ['admin', 'member'] },
  { key: 'private_one', name: 'Private One', ha_person: 'person.private_one',
    trackers: ['device_tracker.private_one_phone'], battery: null, geocode: null,
    visible_to: ['admin'] },
  { key: 'pet', name: 'Pet', trackers: ['device_tracker.pet_collar'],
    battery: null, geocode: null, visible_to: ['admin', 'member'] },
];

const fakeHa = () => ({
  states: new Map(),
  onState() { return () => {}; },
  areaOf: () => null,
  callService() { throw new Error('a test called an HA service — see hard rule 2'); },
});

const dirs = [];
process.on('exit', () => {
  for (const d of dirs) { try { rmSync(d, { recursive: true, force: true }); } catch { /* temp */ } }
});

function store() {
  const dir = mkdtempSync(join(tmpdir(), 'casa-nudge-'));
  dirs.push(dir);
  return new People(dir, ROSTER.map((p) => ({ ...p })), fakeHa(), () => {});
}

/** A fake socket, shaped like the `Client` src/server.ts keeps in its set. */
const client = (role, { open = true } = {}) => ({
  principal: { role },
  frames: [],
  open,
});

/**
 * EXACTLY the closure src/server.ts hands fanOut, with the real policy and the
 * real roster behind it. The last test in this file asserts the server still
 * passes these same two things, so this cannot pass while production filters on
 * something else.
 */
const deps = (people) => ({
  ready: (c) => c.open,
  viewer: (c) => ({
    surfaceAllowed: canSurface(policy, c.principal.role, 'people').allow,
    visible: people.visibleTo(c.principal.role).map((x) => x.key),
  }),
  send: (c, frame) => c.frames.push(frame),
});

// ------------------------------------------------- the filter, both ways ---

test('a member is not told about somebody they may not see — and IS about one they may', () => {
  const people = store();
  const admin = client('admin');
  const member = client('member');
  const d = deps(people);

  /*
   * THE NEGATIVE, and the tool that produced it: `fanOut`, counting its own
   * sends. `private_one` is `visible_to: [admin]`, so the member must get
   * nothing at all — not an empty frame, no frame.
   */
  const sentPrivate = fanOut(['private_one'], [admin, member], d);
  assert.equal(member.frames.length, 0, 'a member was nudged about an admin-only person');
  assert.equal(sentPrivate, 1, 'the admin was not nudged either, so this proves nothing');
  assert.deepEqual(admin.frames.at(-1), { type: 'people', keys: ['private_one'], at: admin.frames.at(-1).at });

  /*
   * THE POSITIVE CONTROL, through the identical call. Same clients, same deps,
   * same function — only the key changes. If the assertion above were passing
   * because nothing is ever sent to a member, this fails.
   */
  const sentShared = fanOut(['person_one'], [admin, member], d);
  assert.equal(sentShared, 2);
  assert.deepEqual(member.frames.at(-1).keys, ['person_one'],
    'the member was not nudged about a person they may see');

  /* And a MIXED batch is narrowed rather than dropped or passed whole. */
  admin.frames.length = 0;
  member.frames.length = 0;
  assert.equal(fanOut(['person_one', 'private_one', 'pet'], [admin, member], d), 2);
  assert.deepEqual(admin.frames[0].keys, ['person_one', 'pet', 'private_one'].sort());
  assert.deepEqual(member.frames[0].keys, ['person_one', 'pet'].sort(),
    'the admin-only key leaked into a member frame');
});

test('a role with no people surface is told nothing, however visible the person', () => {
  /*
   * The second of the two gates. `maySeePerson()` in src/routes.ts is the
   * surface AND the roster; a nudge that checked only the roster would push to
   * a role that cannot open the Map at all.
   *
   * `guest` is not a role config/policy.example.yaml grants anything, which is
   * exactly why it is used here: deny-by-default has to hold for a role nobody
   * wrote a rule for.
   */
  const people = store();
  const d = deps(people);
  const guest = client('guest');
  assert.equal(canSurface(policy, 'guest', 'people').allow, false,
    'the example policy now grants `guest` the people surface — pick another role');
  assert.equal(fanOut(['person_one', 'pet'], [guest], d), 0);
  assert.equal(guest.frames.length, 0);

  // Positive control through the identical call: a role that DOES have it.
  const member = client('member');
  assert.equal(fanOut(['person_one', 'pet'], [member], d), 1);
  assert.equal(member.frames.length, 1);
});

test('nudgeFor is closed against everything that is not an allowed key', () => {
  const viewer = { surfaceAllowed: true, visible: ['a', 'b'] };
  assert.deepEqual(nudgeFor(['a', 'b'], viewer), ['a', 'b']);
  // Deduped and sorted, so a batch cannot send the same key twice.
  assert.deepEqual(nudgeFor(['b', 'a', 'b'], viewer), ['a', 'b']);
  // Nothing a caller can put in the list makes an unknown key pass.
  for (const bad of ['c', '', null, undefined, 0, {}, [], 'A', ' a']) {
    assert.deepEqual(nudgeFor([bad], viewer), [], `${JSON.stringify(bad)} passed the filter`);
  }
  // And the surface flag is strict: only a literal true opens it.
  for (const v of [false, undefined, null, 1, 'true']) {
    assert.deepEqual(nudgeFor(['a'], { surfaceAllowed: v, visible: ['a'] }), [],
      `surfaceAllowed=${JSON.stringify(v)} was read as allowed`);
  }
  assert.deepEqual(nudgeFor(['a'], { surfaceAllowed: true, visible: ['a'] }), ['a']);
  assert.deepEqual(nudgeFor([], viewer), []);
});

test('a closed socket is skipped, and a throwing one does not stop the household', () => {
  const people = store();
  const d = deps(people);
  const shut = client('admin', { open: false });
  assert.equal(fanOut(['person_one'], [shut], d), 0);
  assert.equal(shut.frames.length, 0);

  const dead = client('admin');
  const alive = client('admin');
  const sent = fanOut(['person_one'], [dead, alive], {
    ...d,
    send: (c, frame) => { if (c === dead) throw new Error('gone'); c.frames.push(frame); },
  });
  assert.equal(sent, 1, 'one dead socket took the rest of the fan-out with it');
  assert.equal(alive.frames.length, 1);
});

// ------------------------------------------------------- the coalescing ---

test('two hundred points in one batch are ONE nudge', async () => {
  const people = store();
  const nudge = new MapNudge(20);
  const flushes = [];
  nudge.onFlush((keys) => flushes.push(keys));
  people.onChange((k) => nudge.touch(k));

  /*
   * Driven through `People.ingest()` — the one write path, and the same one
   * /api/v1/ingest/location calls per point — rather than by poking touch()
   * directly, so this covers the wiring and not just the coalescer. 200 is the
   * route's INGEST_MAX_POINTS.
   */
  const base = Date.now() - 200 * 120_000;
  let stored = 0;
  for (let i = 0; i < 200; i++) {
    const out = people.ingest({
      person: 'person_one',
      ts_ms: base + i * 120_000,
      lat: 41.5,
      lon: -93.6 + i * 0.002,
      accuracy: 10, speed: null, course: null, battery: null,
      source: 'casa:ios',
    });
    if (out.stored) stored++;
  }
  // The COUNT first: a loop that stored nothing would coalesce to one nudge
  // too, and would prove the opposite of what this test claims.
  assert.equal(stored, 200, `only ${stored} of 200 points were stored`);
  assert.equal(flushes.length, 0, 'it fired during the batch instead of coalescing');
  assert.equal(nudge.pending(), 1, 'the keys did not collapse to one person');

  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(flushes, [['person_one']]);

  /* POSITIVE CONTROL: the coalescer is not simply broken-and-silent. A point
     AFTER the window produces a second flush, through the identical path. */
  people.ingest({
    person: 'person_one', ts_ms: Date.now(), lat: 41.6, lon: -93.7,
    accuracy: 10, speed: null, course: null, battery: null, source: 'casa:ios',
  });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(flushes.length, 2, 'a later point never produced its own nudge');
  nudge.stop();
});

test('two people in one window are one frame naming both', async () => {
  const nudge = new MapNudge(10);
  const flushes = [];
  nudge.onFlush((keys) => flushes.push(keys));
  nudge.touch('person_one');
  nudge.touch('pet');
  nudge.touch('person_one');
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(flushes, [['person_one', 'pet']]);
  nudge.stop();
});

test('stop() drops what is pending rather than firing into closed sockets', async () => {
  const nudge = new MapNudge(10);
  let fired = 0;
  nudge.onFlush(() => { fired++; });
  nudge.touch('person_one');
  assert.equal(nudge.pending(), 1);
  nudge.stop();
  assert.equal(nudge.pending(), 0);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(fired, 0, 'a nudge fired after stop()');
});

test('a throwing listener does not wedge the coalescer', async () => {
  const nudge = new MapNudge(10);
  let calls = 0;
  nudge.onFlush(() => { calls++; throw new Error('boom'); });
  nudge.touch('a');
  await new Promise((r) => setTimeout(r, 30));
  nudge.touch('b');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(calls, 2, 'the second nudge never scheduled after the first threw');
  nudge.stop();
});

test('an empty flush sends nothing at all', () => {
  const people = store();
  const admin = client('admin');
  assert.equal(fanOut([], [admin], deps(people)), 0);
  assert.equal(admin.frames.length, 0);
});

// ------------------------------------------------- the launch path is wired ---

test('src/server.ts really pushes, and filters on the two live gates', () => {
  const src = readFileSync(join(root, 'src', 'server.ts'), 'utf8');
  assert.match(src, /from '\.\/nudge\.js'/);
  assert.match(src, /people\.onChange\(\(person\) => nudge\.touch\(person\)\)/,
    'nothing subscribes to People, so no point ever reaches the fan-out');

  const flush = src.slice(src.indexOf('nudge.onFlush('));
  assert.ok(flush.length > 200, 'the flush handler was not found');
  const body = flush.slice(0, flush.indexOf('people.onChange'));
  assert.match(body, /canSurface\(policy, c\.principal\.role, 'people'\)\.allow/,
    'the surface gate is not applied to a nudge');
  assert.match(body, /people\.visibleTo\(c\.principal\.role\)/,
    'the per-person gate is not applied to a nudge');
  assert.ok(body.includes('fanOut('), 'the server does not use the tested fan-out');
  // The frame itself is built inside nudge.ts, so the server must not be
  // hand-rolling a second spelling of it.
  assert.ok(!body.includes("type: 'people'"),
    'the server builds its own frame instead of the one nudge.ts defines');
  // And the shutdown stops it, or a pending flush writes into closing sockets.
  assert.match(src, /nudge\.stop\(\);\s*\n\s*people\.stop\(\);/);
});

test('the browser is wired to it, and the timer is still the floor', () => {
  const app = readFileSync(join(root, 'web', 'assets', 'app.js'), 'utf8');
  assert.match(app, /if \(m\.type === 'people'\) MAP\.onPush\(m\.keys\)/,
    'app.js ignores the push frame');

  const map = readFileSync(join(root, 'web', 'assets', 'map-view.js'), 'utf8');
  assert.match(map, /onPush\(keys\) \{/, 'map-view.js has no onPush');
  /*
   * RULE 3: the push is an optimisation, not a dependency. The twenty-second
   * interval has to still be there — a client whose socket is down, or that
   * missed a frame, converges on that and nothing else.
   */
  assert.match(map, /if \(visible\(\)\) await load\(\); else paint\(\);/,
    'the poll no longer reloads, so a missed frame is now a stuck dot');
  /* The floor is twenty seconds while nobody is moving and five while
     somebody is (docs/live-tracking.md): a missed push mid-drive costs one
     short tick. */
  assert.match(map, /export const POLL_MS = 20_000;/, 'the 20-second floor is gone');
  assert.match(map, /export const POLL_MOVING_MS = 5_000;/, 'the moving floor is gone');
  assert.match(map, /anyMoving\(\) \? POLL_MOVING_MS : POLL_MS/, 'the poll does not pick its floor');
});

test('the rejected fix stayed rejected: member still cannot read a tracker', () => {
  /*
   * Widening `device_tracker` into the member role's `allow_domains` was the
   * obvious way to make a member's Map live, and it was rejected: it would hand
   * every member a pile of raw tracker entities on /api/v1/states and on the
   * live stream to fix a repaint. Asserted through `canRead` — the SAME call
   * the stream filter makes, not a grep over the yaml — so this cannot pass
   * because a text slice missed the block.
   */
  assert.equal(canRead(policy, 'member', 'device_tracker.person_one_phone').allow, false,
    'device_tracker was widened into the member role after all');
  // Positive control through the identical call: the domain does exist and the
  // role check is really being applied.
  assert.equal(canRead(policy, 'admin', 'device_tracker.person_one_phone').allow, true,
    'nobody can read a tracker, so the line above proves nothing');
  // And `person.*`, which members CAN read, is what the old path leaned on.
  assert.equal(canRead(policy, 'member', 'person.person_one').allow, true);
});

test('the one-time import does not nudge, but the points held behind it do', () => {
  /*
   * The backfill walks ten days of recorder rows through `ingest()` in a tight
   * loop. Announcing each would tell every open tab to re-read the map for the
   * whole of a boot, which is a self-inflicted version of the problem this
   * feature exists to fix.
   *
   * Asserted against the SOURCE because `backfilling` is private and standing
   * up a real recorder import here would be more scaffolding than the thing it
   * guards. The ordering inside `drainQueue()` is the half that matters: the
   * flag is cleared BEFORE the held live points are replayed, so those still
   * announce as the live fixes they are.
   */
  const src = readFileSync(join(root, 'src', 'people.ts'), 'utf8');
  const announce = src.slice(src.indexOf('private announce(person: string)'));
  const body = announce.slice(0, announce.indexOf('\n  }'));
  assert.ok(body.includes('if (this.backfilling) return;'),
    'the historic import now nudges every open Map for the whole of a boot');

  const drain = src.slice(src.indexOf('private drainQueue()'));
  const drainBody = drain.slice(0, drain.indexOf('\n  }'));
  assert.ok(drainBody.indexOf('this.backfilling = false') < drainBody.indexOf('this.ingest(p)'),
    'the held live points are replayed while the import flag is still set, so they go unannounced');
});

test('the coalescing window is short enough to be invisible and long enough to batch', () => {
  // Not a magic number nobody can see: the browser debounces another 250 ms on
  // top of this, so the sum has to stay well inside the 20-second floor.
  assert.ok(NUDGE_COALESCE_MS >= 100 && NUDGE_COALESCE_MS <= 2000, NUDGE_COALESCE_MS);
});
