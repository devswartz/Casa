import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import YAML from 'yaml';
import {
  assistantNever, canRead, canWrite, canSurface, stepUpRequired,
  filterStates, validatePolicy, domainOf,
} from '../dist/policy.js';

const here = dirname(fileURLToPath(import.meta.url));

/**
 * Real config if it is here, the committed example otherwise.
 *
 * The repo is public; the real policy, the real 947-entity inventory and the
 * ids of the two door locks are not in it. They sit beside the examples on the
 * deployment, so the image build there still validates exactly what ships —
 * the gate did not move when the repo opened up. A clone runs these same
 * assertions against the examples and proves the engine.
 */
const pick = (...candidates) => {
  for (const c of candidates) if (existsSync(c)) return c;
  throw new Error(`none of these exist: ${candidates.join(', ')}`);
};
const cfg = (name) => pick(join(here, '..', 'config', `${name}.yaml`),
                           join(here, '..', 'config', `${name}.example.yaml`));

const policyPath = cfg('policy');
const policy = YAML.parse(readFileSync(policyPath, 'utf8'));
const critical = YAML.parse(readFileSync(cfg('critical'), 'utf8'));
const entityIds = JSON.parse(readFileSync(
  pick(join(here, 'fixtures', 'entities.json'),
       join(here, 'fixtures', 'entities.example.json')), 'utf8'));
const states = entityIds.map((id) => ({ entity_id: id, state: 'unknown', attributes: {} }));

const GARAGE = critical.garage;
const LOCKS = critical.locks;
const CAMERAS = critical.cameras;
// The cameras member may read: her allowlist, which can be narrower than the
// house's cameras (Devon, 2026-12-02: Vida gets Home, Media and Map only, so
// none). Absent means all of them, as before that.
const MEMBER_CAMERAS = critical.member_cameras ?? CAMERAS;
const RACK = critical.rack_power;
const ALARM = critical.alarm;

console.log(`      policy: ${policyPath.endsWith('.example.yaml') ? 'example' : 'REAL'} · ${entityIds.length} entities`);

test('the policy file is internally consistent', () => {
  assert.deepEqual(validatePolicy(policy), []);
});

test('deny by default: an unmatched domain is refused for every role', () => {
  for (const role of Object.keys(policy.roles)) {
    assert.equal(canRead(policy, role, 'nonexistent_domain.thing').allow, false);
    assert.equal(canRead(policy, role, 'not-an-entity-id').allow, false);
  }
});

test('an unknown role can see nothing at all', () => {
  assert.equal(canRead(policy, 'guest', 'light.kitchen').allow, false);
  assert.equal(canWrite(policy, 'guest', 'light.kitchen').allow, false);
  assert.equal(canSurface(policy, 'guest', 'home').allow, false);
  assert.equal(filterStates(policy, 'guest', states).length, 0);
});

test('member cannot read or operate the garage door', () => {
  const read = canRead(policy, 'member', GARAGE);
  assert.equal(read.allow, false, 'member must not see the garage');
  const write = canWrite(policy, 'member', GARAGE);
  assert.equal(write.allow, false, 'member must not operate the garage');
});

test('nobody can cut rack power without a fresh ceremony, and member cannot at all', () => {
  // The rack power switch kills mains to the whole rack: the automation hub,
  // the cameras, the network services and this app. It was writable by member
  // with no confirmation at all until 2026-11-25.
  assert.equal(stepUpRequired(policy, RACK), true);
  assert.equal(canRead(policy, 'member', RACK).allow, false);
  assert.equal(canWrite(policy, 'member', RACK).allow, false);
  const admin = canWrite(policy, 'admin', RACK);
  assert.equal(admin.allow, true);
  assert.equal(admin.stepup, true, 'admin must still step up to cut rack power');
});

test('member cannot reach finance, metrics or the audit log', () => {
  for (const surface of ['finance', 'metrics', 'audit']) {
    assert.equal(canSurface(policy, 'member', surface).allow, false, surface);
  }
});

test('admin reaches finance with the ordinary session, no second passkey', () => {
  // Changed 2026-11-27 at Devon's instruction. Signing in IS a passkey; the
  // surface step-up on top of it was the thing he did not want. If this is
  // ever reinstated, flip the assertion here first and let the config follow.
  const d = canSurface(policy, 'admin', 'finance');
  assert.equal(d.allow, true);
  assert.equal(d.stepup ?? false, false, 'Money must not demand a second passkey');
});

test('no SURFACE demands a step-up any more — only entities do', () => {
  for (const surface of Object.keys(policy.surfaces)) {
    assert.equal(canSurface(policy, 'admin', surface).stepup ?? false, false, surface);
  }
});

test('the doors need no second passkey, and are still reachable', () => {
  // Changed 2026-11-27 at Devon's instruction, along with Money. The test
  // states the intent and the config follows it, not the other way round.
  // The UI still confirms every open and every unlock; what went is the
  // ceremony on top of the session.
  for (const id of [...LOCKS, GARAGE]) {
    assert.equal(stepUpRequired(policy, id), false, id);
  }
  for (const id of LOCKS) {
    const admin = canWrite(policy, 'admin', id);
    assert.equal(admin.allow, true);
    assert.equal(admin.stepup, false, `${id} must not demand a second passkey`);
    // member keeps the locks she already had, now without the ceremony.
    assert.equal(canWrite(policy, 'member', id).allow, true, id);
  }
});

test('the assistant may never touch a door, passkey or no passkey', () => {
  // The guard in chat.ts used to ask stepUpRequired(). When the doors left
  // the step-up list on 2026-11-27 that would have silently made them
  // callable by the model. These are two different questions and two
  // different lists; this test is what keeps them from merging again.
  for (const id of [...LOCKS, GARAGE, RACK, ALARM]) {
    assert.equal(assistantNever(policy, id), true, id);
  }
  for (const id of critical.assistant_may) {
    assert.equal(assistantNever(policy, id), false, id);
  }
  // And the human's own path is unaffected by that list.
  assert.equal(canWrite(policy, 'admin', GARAGE).allow, true);
});

test('a policy with no assistant_never list is invalid', () => {
  const { assistant_never: _gone, ...without } = policy;
  assert.ok(validatePolicy(without).some((p) => p.includes('assistant_never')),
    'an empty list must fail the build, not default to "anything goes"');
});

test('rack power is the last thing standing behind a fresh ceremony', () => {
  // If this list ever empties, the step-up path stops being exercised at all
  // and will rot. It is deliberately not the doors any more.
  const gated = (policy.stepup || []).filter((p) => !p.startsWith('alarm_control_panel'));
  assert.deepEqual(gated, [RACK]);
  assert.equal(stepUpRequired(policy, RACK), true);
});

test('member sees exactly her allowed cameras and nothing else camera-shaped', () => {
  for (const id of CAMERAS) {
    assert.equal(canRead(policy, 'member', id).allow, MEMBER_CAMERAS.includes(id), id);
  }
  assert.equal(canRead(policy, 'member', critical.camera_absent).allow, false);
  assert.equal(canRead(policy, 'member', 'camera.invented_' + 'later').allow, false,
    'a camera added later must be denied until it is added to her allowlist');
});

test('member sees no infrastructure telemetry, admin still does', () => {
  for (const id of critical.infra) {
    assert.equal(canRead(policy, 'member', id).allow, false, `member saw ${id}`);
    assert.equal(canRead(policy, 'admin', id).allow, true, `admin lost ${id}`);
  }
});

test('member is read-only where she should be', () => {
  // She can read household sensors but never call services on them.
  assert.equal(canRead(policy, 'member', critical.household_sensor).allow, true);
  assert.equal(canWrite(policy, 'member', critical.household_sensor).allow, false);
  // Automations are admin-only in both directions.
  assert.equal(canRead(policy, 'member', critical.automation).allow, false);
  assert.equal(canWrite(policy, 'member', critical.automation).allow, false);
});

test('filtering the whole entity inventory leaks nothing', () => {
  const memberVisible = filterStates(policy, 'member', states).map((s) => s.entity_id);
  const adminVisible = filterStates(policy, 'admin', states).map((s) => s.entity_id);

  assert.ok(!memberVisible.includes(GARAGE));
  for (const id of memberVisible) {
    assert.equal(canRead(policy, 'member', id).allow, true, `${id} leaked into the member view`);
    if (domainOf(id) === 'camera') assert.ok(MEMBER_CAMERAS.includes(id), `unexpected camera ${id}`);
  }
  // Her view must be a strict subset of admin's, and meaningfully smaller.
  for (const id of memberVisible) assert.ok(adminVisible.includes(id), `${id} not in admin view`);
  assert.ok(memberVisible.length < adminVisible.length * 0.75,
    `member view is suspiciously large: ${memberVisible.length} of ${adminVisible.length}`);
  assert.ok(memberVisible.length > 50, `member view is uselessly small: ${memberVisible.length}`);

  console.log(`      inventory ${states.length} · admin sees ${adminVisible.length} · member sees ${memberVisible.length}`);
});

/* ----------------------------------------------------------- people ------
 * The family map. Added 2026-11-28 with the People feature.
 */

test('the people surface is symmetric: admin and member both reach it', () => {
  // Deliberate, and the reason the surface exists at all: a family map only
  // one person can open is not a replacement for Life360. Per-PERSON
  // visibility is the finer gate and lives in config/people.yaml
  // (`visible_to`), so narrowing this is a one-line change here.
  for (const role of ['admin', 'member']) {
    assert.equal(canSurface(policy, role, 'people').allow, true, role);
  }
});

test('an unknown role reaches the map no more than anything else', () => {
  assert.equal(canSurface(policy, 'guest', 'people').allow, false);
  assert.equal(canSurface(policy, '', 'people').allow, false);
  assert.equal(canSurface(policy, 'admin', 'people_places').allow, false,
    'there is no second places surface — place writes are a role check in routes.ts');
});

test('the map demands no second passkey', () => {
  // Same decision as Money on 2026-11-27: signing in to casa IS a passkey
  // ceremony, and a map you cannot open with your own session is a map
  // nobody opens. (The loop above over every surface covers this too; it is
  // stated here so a future edit to policy.yaml fails on the specific line.)
  assert.equal(canSurface(policy, 'admin', 'people').stepup ?? false, false);
  assert.equal(canSurface(policy, 'member', 'people').stepup ?? false, false);
});

test('People added nothing to the step-up or assistant_never lists', () => {
  // Those two lists answer questions about doors and mains power. Location
  // is a READ surface with one admin-only write, and a `person.*` or
  // `device_tracker.*` pattern appearing in either list would mean somebody
  // had reached for the wrong mechanism.
  for (const pattern of [...(policy.stepup ?? []), ...(policy.assistant_never ?? [])]) {
    assert.ok(!/^(person|device_tracker|zone)\./.test(pattern),
      `${pattern} does not belong in an entity gate — people.yaml is the gate`);
  }
});

test('People did not widen any role’s raw entity access', () => {
  // The server reads positions from its own in-process HA state cache, so the
  // per-user entity filter never runs on the People routes and nothing needed
  // widening. `device_tracker` staying out of member is the specific thing:
  // adding it would hand her 18 router-based trackers of pure noise and
  // silently broaden her raw /states view, which is exactly the "tidy-up"
  // the comments in policy.yaml warn about.
  assert.equal(policy.roles.member.ha.allow_domains.includes('device_tracker'), false,
    'member must not gain device_tracker for the People feature');
  assert.equal(policy.roles.admin.ha.allow_domains.includes('device_tracker'), true);
  // Positions are read, never written back: HA stays authoritative for
  // presence because six automations key off it and one opens a garage door.
  for (const role of Object.keys(policy.roles)) {
    for (const domain of ['person', 'device_tracker', 'zone']) {
      assert.equal(policy.roles[role].ha.write_domains.includes(domain), false,
        `${role} must not be able to write ${domain}`);
    }
  }
});
