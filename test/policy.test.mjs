import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import YAML from 'yaml';
import {
  assistantNever, canRead, canWrite, canSurface, stepUpRequired,
  filterStates, validatePolicy, domainOf,
} from '../dist/policy.js';

const here = dirname(fileURLToPath(import.meta.url));
const policy = YAML.parse(readFileSync(join(here, '..', 'config', 'policy.yaml'), 'utf8'));
const entityIds = JSON.parse(readFileSync(join(here, 'fixtures', 'entities.json'), 'utf8'));
const states = entityIds.map((id) => ({ entity_id: id, state: 'unknown', attributes: {} }));

const GARAGE = 'cover.garage_door';
const LOCKS = ['lock.front_door', 'lock.back_door'];
const CAMERAS = ['camera.front_door', 'camera.back_door'];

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
  // switch.rack_power kills mains to the rack: HA, cameras, network services and
  // this app. It was writable by member with no confirmation until 2026-11-25.
  assert.equal(stepUpRequired(policy, 'switch.rack_power'), true);
  assert.equal(canRead(policy, 'member', 'switch.rack_power').allow, false);
  assert.equal(canWrite(policy, 'member', 'switch.rack_power').allow, false);
  const admin = canWrite(policy, 'admin', 'switch.rack_power');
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
  for (const id of [...LOCKS, GARAGE, 'switch.rack_power', 'alarm_control_panel.house']) {
    assert.equal(assistantNever(policy, id), true, id);
  }
  for (const id of ['light.living_room', 'vacuum.downstairs', 'climate.thermostat']) {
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
  assert.deepEqual(gated, ['switch.rack_power']);
  assert.equal(stepUpRequired(policy, 'switch.rack_power'), true);
});

test('member sees both exterior cameras and nothing else camera-shaped', () => {
  for (const id of CAMERAS) {
    assert.equal(canRead(policy, 'member', id).allow, true, id);
  }
  assert.equal(canRead(policy, 'member', 'camera.bedroom').allow, false);
  assert.equal(canRead(policy, 'member', 'camera.anything_new').allow, false,
    'a camera added later must be denied until it is added to her allowlist');
});

test('member sees no homelab telemetry, admin still does', () => {
  const infra = [
    'sensor.app_cpu_usage',
    'sensor.dns_memory_usage_percentage',
    'sensor.drive_x_free_gb',
    'sensor.hypervisor_cpu_usage',
    'sensor.downloader_download_speed',
    'sensor.frigate_detection_fps',
  ];
  for (const id of infra) {
    assert.equal(canRead(policy, 'member', id).allow, false, `member saw ${id}`);
    assert.equal(canRead(policy, 'admin', id).allow, true, `admin lost ${id}`);
  }
});

test('member is read-only where she should be', () => {
  // She can read household sensors but never call services on them.
  assert.equal(canRead(policy, 'member', 'sensor.washer_state').allow, true);
  assert.equal(canWrite(policy, 'member', 'sensor.washer_state').allow, false);
  // Automations are admin-only in both directions.
  assert.equal(canRead(policy, 'member', 'automation.cozy_mode').allow, false);
  assert.equal(canWrite(policy, 'member', 'automation.cozy_mode').allow, false);
});

test('filtering the real 947-entity inventory leaks nothing', () => {
  const memberVisible = filterStates(policy, 'member', states).map((s) => s.entity_id);
  const adminVisible = filterStates(policy, 'admin', states).map((s) => s.entity_id);

  assert.ok(!memberVisible.includes(GARAGE));
  for (const id of memberVisible) {
    assert.equal(canRead(policy, 'member', id).allow, true, `${id} leaked into the member view`);
    if (domainOf(id) === 'camera') assert.ok(CAMERAS.includes(id), `unexpected camera ${id}`);
  }
  // Her view must be a strict subset of admin's, and meaningfully smaller.
  for (const id of memberVisible) assert.ok(adminVisible.includes(id), `${id} not in admin view`);
  assert.ok(memberVisible.length < adminVisible.length * 0.75,
    `member view is suspiciously large: ${memberVisible.length} of ${adminVisible.length}`);
  assert.ok(memberVisible.length > 50, `member view is uselessly small: ${memberVisible.length}`);

  console.log(`      inventory ${states.length} · admin sees ${adminVisible.length} · member sees ${memberVisible.length}`);
});
