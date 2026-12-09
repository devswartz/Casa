/*
 * The CPU monitor (src/load.mjs): percent from a delta of os.cpus() times
 * (Windows has no load average), hot after 5 min above 85%, node count.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HOT_MS, LoadMonitor, countNode, cpuPercent } from '../src/load.mjs';

const snap = (busy, idle) => [{ times: { user: busy, nice: 0, sys: 0, irq: 0, idle } }, { times: { user: busy, nice: 0, sys: 0, irq: 0, idle } }];

test('cpuPercent: busy share of the elapsed time across cores', () => {
  assert.equal(cpuPercent(snap(0, 0), snap(90, 10)), 90);
  assert.equal(cpuPercent(snap(100, 100), snap(110, 190)), 10);
  assert.equal(cpuPercent(snap(1, 1), snap(1, 1)), null);
});

test('LoadMonitor: hot only after 5 minutes above 85%; back to normal at once; works without loadavg (Windows)', async () => {
  let t = 0;
  let busy = 0;
  let idle = 0;
  const changes = [];
  const m = new LoadMonitor({ cpus: () => snap(busy, idle), loadavg: () => [0, 0, 0], count: async () => 7, now: () => t, platform: 'win32', onChange: (v) => changes.push(v.hot) });
  await m.sample();
  assert.equal(m.view().cpu, null);
  for (let i = 0; i <= HOT_MS / 30_000; i++) {
    t += 30_000; busy += 95; idle += 5;
    await m.sample();
    if (i < HOT_MS / 30_000 - 1) assert.equal(m.view().hot, false, `sample ${i}`);
  }
  assert.equal(m.view().hot, true);
  assert.equal(m.view().cpu, 95);
  assert.equal(m.view().load1, null, 'no load average on Windows');
  assert.equal(m.view().nodeProcs, 7);
  assert.equal(m.view().cores, 2);
  t += 30_000; busy += 20; idle += 80;
  await m.sample();
  assert.equal(m.view().hot, false);
  assert.deepEqual(changes, [true, false]);
});

test('countNode: counts this very process on this box; the Windows path parses tasklist CSV', async () => {
  if (process.platform === 'linux') assert.ok((await countNode()) >= 1);
  const n = await countNode({ platform: 'win32', exec: async () => ({ code: 0, stdout: '"node.exe","123","Console","1","50,000 K"\r\n"node.exe","456","Console","1","9 K"\r\n', stderr: '' }) });
  assert.equal(n, 2);
  await assert.rejects(countNode({ platform: 'win32', exec: async () => ({ code: 1, stdout: '', stderr: 'denied' }) }), /tasklist exited 1: denied/);
  assert.equal(await countNode({ platform: 'win32', exec: async () => ({ code: 0, stdout: 'INFO: No tasks are running which match the specified criteria.\r\n', stderr: '' }) }), 0);
});

test('LoadMonitor: the second sample gives a CPU %, every sample is pushed, failures say why (not blank)', async () => {
  let t = 1_000_000; let busy = 0; let idle = 0; let fail = false;
  const pushed = [];
  const m = new LoadMonitor({ cpus: () => (fail ? [] : snap(busy, idle)), loadavg: () => [1.234, 0, 0], count: async () => { if (fail) throw new Error('tasklist exited 1: denied'); return 3; }, now: () => t, platform: 'linux', onSample: (v) => pushed.push(v) });
  await m.sample();
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0].cpu, null);
  assert.deepEqual(pushed[0].errors, {}, 'first 30 s: measuring, not an error');
  assert.equal(pushed[0].nodeProcs, 3);
  assert.equal(pushed[0].load1, 1.23);
  t += 30_000; busy += 50; idle += 50;
  await m.sample();
  assert.equal(pushed.length, 2);
  assert.equal(pushed[1].cpu, 50);
  fail = true; t += 150_000;
  await m.sample();
  const v = pushed[2];
  assert.equal(v.cpu, null);
  assert.match(v.errors.cpu, /os\.cpus\(\) returned nothing/);
  assert.match(v.errors.nodeProcs, /tasklist exited 1/);
  fail = false; t += 150_000;
  await m.sample(); t += 30_000; busy += 10; idle += 90; await m.sample();
  assert.deepEqual(pushed[4].errors, {});
  assert.equal(pushed[4].cpu, 10);
});

test('LoadMonitor.start: samples on its timer and pushes each one', async () => {
  let n = 0;
  const m = new LoadMonitor({ cpus: () => snap(n * 10, n * 10), loadavg: () => [0, 0, 0], count: async () => 1, platform: 'win32', onSample: () => { n++; } });
  m.start(10);
  await new Promise((r) => setTimeout(r, 120));
  m.stop();
  assert.ok(n >= 5, `pushed ${n}`);
  assert.equal(m.view().noLoadAvg, true);
});
