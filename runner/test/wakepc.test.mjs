/*
 * wake_pc (src/wakepc.mjs) and the LAN probe (src/wake.mjs probeHost, op
 * probe, feature probe1). casa is a scripted fake `call`; sockets are fakes.
 * Nothing here touches the network.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { probeHost, PROBE_PORTS } from '../src/wake.mjs';
import { wakePc, WAKE_PC_DEFAULT_S } from '../src/wakepc.mjs';
import { Team } from '../src/team.mjs';
import { RUNNER_FEATURES } from '../src/runner.mjs';
import { fakeSdk, fakeZ } from './fake-sdk.mjs';

function connector(byPort) {
  return (port) => {
    const s = new EventEmitter();
    s.destroy = () => {};
    const what = byPort[port] ?? 'silent';
    setImmediate(() => { if (what === 'open') s.emit('connect'); else if (what === 'refused') s.emit('error', Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })); else if (what === 'unreach') s.emit('error', Object.assign(new Error('x'), { code: 'EHOSTUNREACH' })); });
    return s;
  };
}

test('probeHost: an accepted or refused TCP handshake means the OS is up; timeouts and unreachable mean nothing', async () => {
  assert.ok(RUNNER_FEATURES.includes('probe1'));
  const up = await probeHost({ ip: '192.168.12.122', timeout_ms: 200 }, { connect: connector({ 3389: 'open', 445: 'refused' }) });
  assert.deepEqual(up, { ip: '192.168.12.122', up: true, open: [3389], refused: [445], silent: PROBE_PORTS.filter((p) => p !== 3389 && p !== 445) });
  const down = await probeHost({ ip: '192.168.12.122', timeout_ms: 200 }, { connect: connector({ 3389: 'unreach' }) });
  assert.equal(down.up, false); assert.deepEqual(down.silent, [...PROBE_PORTS]);
  await assert.rejects(probeHost({ ip: 'evil; rm' }), /IPv4/);
  await assert.rejects(probeHost({ ip: '10.0.0.1', ports: [0] }), /ports/);
});

/** A fake casa: `script(path, n)` answers the n-th call to that path. */
function casa(script) {
  const seen = [];
  const n = {};
  const call = async (_b, _a, method, path, { json }) => {
    seen.push({ method, path, json });
    n[path] = (n[path] ?? 0) + 1;
    return script(path, n[path]);
  };
  let t = 0;
  return { seen, call, now: () => t, sleep: async (ms) => { t += ms; } };
}
const ok = (body) => ({ status: 200, body });
const base = { base: 'https://casa', auth: 'A', sid: 'S0000000', pollMs: 5000 };

test('wake_pc: already up says so and sends nothing', async () => {
  const c = casa((p) => (p.endsWith('/status') ? ok({ runner: 'homepc', machine: 'Home PC', online: true, comfy: true, host: null }) : ok({ runner: 'homepc', already_online: true, wake: null })));
  const r = await wakePc({ ...base, ...c, args: { machine: 'Home PC' } });
  assert.match(r.text, /^Home PC \(homepc\) is already up: its casa runner is connected and ComfyUI is up\. Nothing was sent\./);
  assert.deepEqual(c.seen.map((x) => x.json), [{ sid: 'S0000000', machine: 'Home PC' }, { sid: 'S0000000', machine: 'Home PC' }]);
});

test('wake_pc: woke, with each step timed (packet, OS up, runner, ComfyUI)', async () => {
  const states = [
    { online: false, host: { up: false, open: [], refused: [] } },
    { online: false, host: { up: true, open: [3389], refused: [] } },
    { online: true, host: null, comfy: false },
    { online: true, host: null, comfy: true },
  ];
  const c = casa((p, i) => (p.endsWith('/status') ? ok({ runner: 'homepc', machine: 'Home PC', wake: { waker: 'ct105' }, ...states[Math.min(i - 1, 3)] }) : ok({ runner: 'homepc', already_online: false, wake: { sent: 6 } })));
  const r = await wakePc({ ...base, ...c, args: { machine: 'homepc' } });
  assert.equal(r.result.state, 'woke');
  assert.equal(r.text, 'Home PC (homepc) woke in 15 s.\n0 s: magic packet sent (6 datagrams, by ct105)\n5 s: its OS answers on the LAN (TCP 3389)\n10 s: casa runner connected\n15 s: ComfyUI up');
});

test('wake_pc: OS answering but no runner = the PC IS awake and its runner is not running (no resend)', async () => {
  const c = casa((p) => (p.endsWith('/status') ? ok({ runner: 'homepc', machine: 'Home PC', online: false, last_seen: null, host: { up: true, open: [3389, 5357], refused: [] } }) : ok({ runner: 'homepc', already_online: false, wake: { sent: 6 } })));
  await assert.rejects(wakePc({ ...base, ...c, args: { machine: 'homepc', wait_s: 60 } }),
    /Home PC \(homepc\) IS awake: its OS answers on the LAN, but its casa runner did not connect in 60 s \(casa last heard its runner never since casa last restarted\)\. Its casa runner is not running: on Windows it starts at Devon.s logon.*Waking cannot fix that: Devon must sign in/);
  assert.equal(c.seen.filter((x) => x.path === '/api/v1/claude/agent/wake').length, 1);
});

test('wake_pc: nothing answers -> resent at 30 s and 90 s, then "hibernating or shut down: press the power button"', async () => {
  const c = casa((p) => (p.endsWith('/status') ? ok({ runner: 'homepc', machine: 'Home PC', online: false, last_seen: 0, host: { up: false, open: [], refused: [] } }) : ok({ runner: 'homepc', already_online: false, wake: { sent: 6 } })));
  const e = await wakePc({ ...base, ...c, args: { machine: 'homepc' } }).catch((x) => x);
  assert.match(e.message, new RegExp(`did not wake in ${WAKE_PC_DEFAULT_S} s and nothing answers on the LAN .*hibernating, shut down or without power.*press its power button`));
  assert.match(e.message, /30 s: nothing answering yet: magic packet sent again\n90 s: nothing answering yet: magic packet sent again/);
  assert.equal(c.seen.filter((x) => x.path === '/api/v1/claude/agent/wake').length, 3);
});

test('wake_pc: casa refusals and an old casa fail with the reason', async () => {
  const c = casa(() => ({ status: 404, body: { error: 'unknown_machine', reason: 'casa knows no machine "nas"; machines casa can wake: homepc (Home PC)' } }));
  await assert.rejects(wakePc({ ...base, ...c, args: { machine: 'nas' } }), /casa knows no machine "nas"; machines casa can wake: homepc/);
  const old = casa(() => ({ status: 404, body: { error: 'not_found' } }));
  await assert.rejects(wakePc({ ...base, ...old, args: { machine: 'homepc' } }), /casa does not offer wake_pc yet/);
  await assert.rejects(wakePc({ ...base, ...old, args: {} }), /machine is required/);
});

test('team: wake_pc on every manager and worker when the runner can; failures read "Not woken: <why>"', async () => {
  const team = new Team({ sdk: fakeSdk(), z: fakeZ, wt: {}, launch: () => {}, live: () => null, sendDurable: () => {}, emit: () => {}, casaFeatures: () => ['team1'], machine: 'HomeLab',
    wakePc: async (_n, a) => { if (a.machine === 'x') throw new Error('nothing answers'); return { text: 'woke' }; } });
  const wkr = { sid: 'wkr00000', role: 'worker', project: 'Casa', cwd: '/p/w', parent: 'mgr00000', depth: 1, scope: ['docs'], budget: { minutes: 30, units: 100000 }, branch: 'b', usage: {} };
  team.nodes.set(wkr.sid, wkr);
  const x = team.extrasFor(wkr.sid);
  assert.ok(x.allowedTools.includes('mcp__casa__wake_pc'));
  const tool = x.tools.find((t) => t.name === 'wake_pc');
  assert.equal((await tool.handler({ machine: 'homepc' })).content[0].text, 'woke');
  assert.equal((await tool.handler({ machine: 'x' })).content[0].text, 'Not woken: nothing answers');
});
