import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import YAML from 'yaml';
import { canSurface, validatePolicy } from '../dist/policy.js';

/*
 * The agent's own login: the control that renews CT105's Claude Code
 * credential from Devon's phone.
 *
 * Three properties are worth asserting and one of them is a safety property:
 *
 *  1. The surface is admin-only, and it is DENIED to a member and to an
 *     unknown role — this is the control plane of the box, not a house light.
 *  2. The whole thing is absent unless the service is configured, which is
 *     what keeps it off the public reviewer instance (asserted from the other
 *     side in demo.test.mjs: the demo must not carry the secret).
 *  3. `describe()` warns early. The number exists to be legible a week before
 *     it matters, not on the morning Remote Control stops working.
 */

const here = dirname(fileURLToPath(import.meta.url));
const pick = (...c) => { for (const x of c) if (existsSync(x)) return x; throw new Error('no config'); };
const policyPath = pick(join(here, '..', 'config', 'policy.yaml'),
                        join(here, '..', 'config', 'policy.example.yaml'));
const policy = YAML.parse(readFileSync(policyPath, 'utf8'));
// Both files carry the surface, so a clone proves the engine and the box
// proves what actually ships — the same arrangement as policy.test.mjs.
assert.deepEqual(validatePolicy(policy), [], 'the policy file must be consistent');

test('the agent surface exists and is admin-only', () => {
  assert.equal(canSurface(policy, 'admin', 'agent').allow, true, 'admin must reach it');
  assert.equal(canSurface(policy, 'member', 'agent').allow, false, 'member must not');
  assert.equal(canSurface(policy, 'guest', 'agent').allow, false, 'guest must not');
  assert.equal(canSurface(policy, 'nonsense', 'agent').allow, false, 'unknown roles must not');
});

test('a surface nobody declared is still denied (the deny-by-default control)', () => {
  // Proves the assertion above is testing the policy and not a permissive
  // default: the same call for a surface that does not exist must refuse.
  assert.equal(canSurface(policy, 'admin', 'agent_not_a_real_surface').allow, false);
});

/* ---------------------------------------------------------------- client --- */

process.env.CASA_RELOGIN_URL = '';
process.env.CASA_RELOGIN_TOKEN = '';
const agent = await import('../dist/agentlogin.js');

test('with nothing configured the feature is simply absent', () => {
  assert.equal(agent.enabled(), false);
});

test('describe() reads an unknown or unreadable credential as a fault, not as fine', () => {
  for (const login of [null,
                       { readable: false, ends: null, days_left: null, expired: false,
                         subscription: null, remote_control_capable: false },
                       { readable: true, ends: null, days_left: null, expired: false,
                         subscription: 'max', remote_control_capable: true }]) {
    assert.equal(agent.describe(login).state, 'bad',
      'an absent answer must look bad, never ok');
  }
});

test('describe() escalates as the expiry approaches, and agrees with the push threshold', () => {
  const at = (days, expired = false) => agent.describe({
    readable: true, ends: new Date(Date.now() + days * 86400e3).toISOString(),
    days_left: days, expired, subscription: 'max', remote_control_capable: true,
  });
  assert.equal(at(30).state, 'ok');
  assert.equal(at(9.49).state, 'ok');       // the real reading on 2026-11-29
  assert.equal(at(8).state, 'ok');
  // 7 days is where check_claude_login.py starts pushing to his phone; the
  // card must not still be calm while the phone is buzzing.
  assert.equal(at(7).state, 'warn');
  assert.equal(at(4).state, 'warn');
  assert.equal(at(3).state, 'bad');
  assert.equal(at(0.5).state, 'bad');
  assert.equal(at(12, true).state, 'bad', 'expired beats any days_left');
});

test('describe() says the number in words a phone can show', () => {
  const v = (days) => agent.describe({
    readable: true, ends: '2026-12-09T15:45:08.949Z', days_left: days,
    expired: false, subscription: 'max', remote_control_capable: true,
  }).value;
  assert.equal(v(9.49), '9 days');
  assert.equal(v(1.9), '1 day');
  assert.equal(v(0.4), 'today');
  assert.equal(agent.describe({
    readable: true, ends: null, days_left: -1, expired: true,
    subscription: 'max', remote_control_capable: true,
  }).value, 'expired');
});

/* ------------------------------------------------------- the actions row --- */

const view = await import('../web/assets/lab-view.js?v=21');

test('the two kinds of Lab action render as their own kind', () => {
  const html = view.labActionsHtml([
    { entity_id: 'script.summon', service: 'turn_on', label: 'Start an agent', icon: 'bolt', sub: 'a' },
    { goto: 'agent', surface: 'agent', label: 'Renew the Claude login', icon: 'update', sub: 'b' },
  ]);
  // A goto action must carry NO entity id: app.js checks data-labgoto first,
  // but a button carrying both would be one refactor away from calling
  // act(undefined) and reporting "that did not start" on a page that works.
  const buttons = html.split('<button').slice(1);
  assert.equal(buttons.length, 2);
  assert.match(buttons[0], /data-labact="script\.summon"/);
  assert.ok(!buttons[0].includes('data-labgoto'), 'a service action must not look like a link');
  assert.match(buttons[1], /data-labgoto="agent"/);
  assert.ok(!buttons[1].includes('data-labact'), 'a goto action must not carry an entity id');
  assert.ok(!buttons[1].includes('data-service'), 'a goto action must not carry a service');
  assert.match(buttons[1], /Renew the Claude login/);
});

test('an empty action list renders nothing at all, not an empty bar', () => {
  assert.equal(view.labActionsHtml([]), '');
  assert.equal(view.labActionsHtml(undefined), '');
});

test('the flow no longer offers to restart the agent', () => {
  // Two restarts on 2026-11-29 each handed `main` a new Remote Control link
  // and disconnected Devon's phone — the exact connection this page exists to
  // restore. The button is gone and must stay gone.
  const html = view.agentFlowHtml({ flowState: null });
  assert.ok(!/data-arestart/.test(html), 'the restart button must not come back');
  assert.ok(!/Restart the agent/.test(html));
  assert.match(html, /data-astart/);
  assert.match(html, /data-acode/);
});
