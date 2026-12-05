/*
 * The OBD bridge, end to end, with no hardware:
 *   TCP client (an ELM tool)  <->  scripts/obd-shim.mjs  <->  ObdBridge (src/obd-bridge.ts)
 *     <->  fake phone (tools/obd-sim/fake-phone.mjs, its own gate)  <->  simulated adapter.
 * Plus the gate's shared vector table (test/fixtures/obd-gate-vectors.json),
 * which the Swift port is checked against too.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';
import { tmpDir } from './tmp.mjs';
import { ObdGate, classify, normalize, splitLines, OBD_MAX_LINE } from '../dist/obd-gate.js';
import { ObdBridge, shimTokenOk, shimTokenFromEnv, OBD_MAX_WRITE_MS } from '../dist/obd-bridge.js';
import { ElmSim } from '../tools/obd-sim/elm-sim.mjs';
import { FakePhone } from '../tools/obd-sim/fake-phone.mjs';

const V = JSON.parse(fs.readFileSync(new URL('./fixtures/obd-gate-vectors.json', import.meta.url), 'utf8'));
const TOKEN = 'test-shim-token-0123456789abcdef0123456789';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- the gate --------------------------------------------------------------

test('gate: every shared vector case', () => {
  assert.ok(V.cases.length >= 120, 'the table shrank');
  for (const c of V.cases) {
    const v = new ObdGate().check(c.line, c.write);
    assert.equal(v.ok ? 'allow' : 'deny', c.expect, `${JSON.stringify(c.line)} write=${c.write}: ${v.reason}`);
    assert.equal(v.cls, c.cls, `${JSON.stringify(c.line)} class`);
  }
});

test('gate: stateful sequences (ATCAF0 raw framing, resets)', () => {
  for (const s of V.sequences) {
    const g = new ObdGate();
    s.steps.forEach((st, i) => {
      const v = g.check(st.line, st.write);
      assert.equal(v.ok ? 'allow' : 'deny', st.expect, `${s.name} step ${i} ${st.line}`);
    });
  }
});

test('gate: line splitting never yields an empty (repeat-last) line', () => {
  for (const s of V.split) assert.deepEqual(splitLines(s.text), s.lines);
});

test('gate: everything elm_probe.py allows is read-class; its self-test refusals are refused', () => {
  // AT_ALLOW and OBD_RE from /home/agent/Silverado/tools/elm_probe.py, verbatim.
  const AT_ALLOW = ['ATZ', 'ATI', 'STI', 'STDI', 'ATRV', 'ATDP', 'ATE0', 'ATL0', 'ATS0', 'ATH1', 'ATH0', 'ATSP0', 'ATDPN'];
  for (const c of AT_ALLOW) assert.equal(classify(c), 'read', c);
  for (let pid = 0; pid < 256; pid++) assert.equal(classify('01' + pid.toString(16).toUpperCase().padStart(2, '0')), 'read');
  for (const c of ['0900', '0902']) assert.equal(classify(c), 'read');
  for (const c of ['2F', 'AT PP 0C SV 00', 'ATMA', '0100;2E']) {
    // elm_probe asserts these are not allowed. ATMA is the one deliberate
    // widening (monitors are listen-only; docs/obd-bridge.md).
    const v = new ObdGate().check(c, false);
    if (c === 'ATMA') assert.equal(v.ok, true); else assert.equal(v.ok, false, c);
  }
  // Every blocked prefix elm_probe names stays refused in read-only mode,
  // except 22 (ReadDataByIdentifier), which the bridge brief names as a read.
  for (const p of ['2E', '2F', '31', '34', '35', '36', '27', '10', '11', '14', '04', '08', '3E', 'AE', '23', '3D', '85', '28']) {
    assert.equal(new ObdGate().check(p + '0101', false).ok, false, p);
  }
  assert.equal(new ObdGate().check('22F190', false).ok, true);
});

test('gate: normalisation and limits', () => {
  assert.equal(normalize(' at sh 7e0 '), 'ATSH7E0');
  assert.equal(new ObdGate().check('0'.repeat(OBD_MAX_LINE + 1), true).ok, false);
  for (const bad of ['0100\u0000', '01 00', '０１００', '0100​', '01-00', '01_00', '"0100"']) {
    assert.equal(new ObdGate().check(bad, true).ok, false, JSON.stringify(bad));
  }
});

test('shim token: constant-time match, minimum length', () => {
  assert.equal(shimTokenOk(`Bearer ${TOKEN}`, TOKEN), true);
  assert.equal(shimTokenOk(`bearer ${TOKEN}`, TOKEN), true);
  assert.equal(shimTokenOk(`Bearer ${TOKEN}x`, TOKEN), false);
  assert.equal(shimTokenOk(undefined, TOKEN), false);
  assert.equal(shimTokenOk(`Bearer ${TOKEN}`, ''), false);
  assert.equal(shimTokenFromEnv({}).token, null);
  assert.match(shimTokenFromEnv({ CASA_OBD_SHIM_TOKEN: 'short' }).reason, /shorter/);
  assert.equal(shimTokenFromEnv({ CASA_OBD_SHIM_TOKEN: TOKEN }).token, TOKEN);
});

// ---- the chain ---------------------------------------------------------------

async function harness(t, { now } = {}) {
  const logs = [];
  const audits = [];
  const bridge = new ObdBridge({ log: (l, m) => logs.push([l, m]), audit: (...a) => audits.push(a), cmdTimeoutMs: 3000, now });
  const wss = new WebSocketServer({ noServer: true });
  const srv = http.createServer((req, res) => {
    if (req.url === '/api/v1/obd/status') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(bridge.status())); return; }
    res.statusCode = 404; res.end();
  });
  srv.on('upgrade', (req, sock, head) => {
    const p = req.url.split('?')[0];
    if (p === '/api/v1/obd/shim' && shimTokenOk(req.headers.authorization, TOKEN)) return wss.handleUpgrade(req, sock, head, (ws) => bridge.attachShim(ws));
    if (p === '/api/v1/obd/phone' && req.headers.authorization === 'Bearer phone-ok') return wss.handleUpgrade(req, sock, head, (ws) => bridge.attachPhone(ws, 'devon'));
    sock.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); sock.destroy();
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const sim = new ElmSim({ chunk: 20 });
  const phone = new FakePhone({ url: `ws://127.0.0.1:${port}/api/v1/obd/phone`, headers: { authorization: 'Bearer phone-ok' }, sim });
  await phone.connect();

  const logDir = join(tmpDir('casa-obd-'), 'logs');
  const shim = spawn(process.execPath, ['scripts/obd-shim.mjs', '--url', `http://127.0.0.1:${port}`, '--listen', '127.0.0.1:0', '--log-dir', logDir],
    { env: { ...process.env, CASA_OBD_SHIM_TOKEN: TOKEN }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  shim.stdout.on('data', (d) => { out += d; });
  shim.stderr.on('data', (d) => { out += d; });
  const deadline = Date.now() + 5000;
  while (!(/listening on [\d.]+:(\d+)/.test(out) && /connected to casa/.test(out))) {
    if (Date.now() > deadline) throw new Error(`shim did not start: ${out}`);
    await sleep(20);
  }
  const tcpPort = Number(/listening on [\d.]+:(\d+)/.exec(out)[1]);
  // Wait for the bridge to see the shim.
  while (!bridge.status().shim.connected) await sleep(10);

  const sock = net.connect(tcpPort, '127.0.0.1');
  await new Promise((r) => sock.on('connect', r));
  let rx = '';
  sock.on('data', (d) => { rx += d.toString('latin1'); });
  /** Like elm_probe.Probe.send: write cmd + CR, read until the buffer ends with '>'. */
  const cmd = async (line, ms = 4000) => {
    rx = '';
    sock.write(line + '\r');
    const end = Date.now() + ms;
    while (!rx.endsWith('>')) {
      if (Date.now() > end) throw new Error(`no prompt after ${JSON.stringify(line)}; got ${JSON.stringify(rx)}`);
      await sleep(5);
    }
    return rx;
  };
  t.after(async () => {
    sock.destroy(); phone.close(); shim.kill('SIGTERM');
    await new Promise((r) => shim.on('exit', r));
    bridge.close(); wss.close(); srv.close();
  });
  return { bridge, phone, sim, sock, cmd, logs, audits, logDir, port, get rx() { return rx; }, raw: (s) => { rx = ''; sock.write(s); } };
}

test('chain: reads pass end to end with ELM framing and echo', async (t) => {
  const h = await harness(t);
  const z = await h.cmd('ATZ');
  assert.match(z, /^ATZ\r/, 'echo from the adapter');
  assert.match(z, /ELM327 v1\.4b\r\r>$/);
  assert.match(await h.cmd('ATI'), /ELM327/);
  assert.equal(await h.cmd('ATE0'), 'ATE0\rOK\r\r>');
  assert.equal(await h.cmd('0100'), '41 00 BE 1F A8 13\r\r>');
  const vin = await h.cmd('0902');
  assert.match(vin, /^014\r0: 49 02 01/);
  assert.match(await h.cmd('STI'), /STN2255/);
  assert.match(await h.cmd('22 F1 90'), /^62 F1 90/);
  assert.deepEqual(h.sim.received, ['ATZ', 'ATI', 'ATE0', '0100', '0902', 'STI', '22F190']);
  const s = h.bridge.status();
  assert.equal(s.phone.connected, true);
  assert.equal(s.phone.adapter.name, 'OBDLink MX+ (simulated)');
  assert.equal(s.write.active, false);
  assert.ok(s.recent.some((r) => r.dir === 'tx' && r.text === '0100'));
  assert.ok(s.recent.some((r) => r.dir === 'rx' && /41 00 BE/.test(r.text)));
});

test('chain: writes are refused by default and never reach the adapter', async (t) => {
  const h = await harness(t);
  await h.cmd('ATE0');
  for (const w of ['2E F1 90 01', '27 01', '1003', '3101FF00', '04', 'STPX H:7E0, D:2EF190', 'ATCAF0', 'ATWM 81 10 F1 3E', '0x0100']) {
    const r = await h.cmd(w);
    assert.match(r, /^CASA DENIED: /, w);
    assert.match(r, /\r\r>$/);
  }
  // Concatenation: two lines in one TCP write are two commands, each gated.
  h.raw('0100\r2EF190\r');
  const end = Date.now() + 3000;
  while ((h.rx.match(/>/g) ?? []).length < 2 && Date.now() < end) await sleep(5);
  assert.match(h.rx, /41 00 BE/);
  assert.match(h.rx, /CASA DENIED/);
  // An empty line is not forwarded (it would repeat the previous command).
  h.raw('\r');
  await sleep(100);
  assert.equal(h.rx, '>');
  assert.deepEqual(h.sim.received, ['ATE0', '0100']);
  assert.ok(h.bridge.status().counts.denied >= 10);
  assert.ok(h.logs.some(([l, m]) => l === 'warn' && /refused "2EF19001"/.test(m)));
});

test('chain: write mode comes only from the phone, expires, and the phone re-checks', async (t) => {
  const h = await harness(t);
  await h.cmd('ATE0');
  // The phone turns write mode on (Devon's toggle): the write passes both gates.
  h.phone.setWrite(60_000);
  await sleep(50);
  assert.equal(h.bridge.status().write.active, true);
  assert.match(await h.cmd('2E F1 90 01'), /7F 2E 7F/);
  assert.equal(h.sim.received.at(-1), '2EF19001');
  // Toggle off: refused at the server again.
  h.phone.setWrite(0);
  await sleep(50);
  assert.match(await h.cmd('2EF19001'), /^CASA DENIED/);

  // Server told "write on" but the phone's own toggle is off: the PHONE refuses.
  h.phone.reportOnly(true, 60_000);
  await sleep(50);
  assert.equal(h.bridge.status().write.active, true);
  const r = await h.cmd('2EF19002');
  assert.match(r, /^CASA ERROR: phone: refused on the phone/);
  assert.ok(!h.sim.received.includes('2EF19002'));

  // A short window expires on its own at the server.
  h.phone.setWrite(150);
  await sleep(30);
  assert.equal(h.bridge.status().write.active, true);
  await sleep(250);
  assert.equal(h.bridge.status().write.active, false);
  assert.match(await h.cmd('2EF19003'), /^CASA DENIED/);

  // A phone reporting an absurd window is capped.
  h.phone.reportOnly(true, 10 * 24 * 3600_000);
  await sleep(50);
  assert.ok(h.bridge.status().write.remainingS <= OBD_MAX_WRITE_MS / 1000);

  // The phone disconnecting ends write mode.
  h.phone.close();
  await sleep(100);
  assert.equal(h.bridge.status().write.active, false);
  assert.equal(h.bridge.status().phone.connected, false);
  assert.match(await h.cmd('0100'), /CASA ERROR: phone not connected/);
  assert.ok(h.audits.some((a) => a[0] === 'OBD write mode' && /on/.test(a[3] ?? '')));
});

test('chain: raw framing survives write mode ending (ATCAF0 then "02 10 03")', async (t) => {
  const h = await harness(t);
  await h.cmd('ATE0');
  h.phone.setWrite(60_000);
  await sleep(50);
  assert.match(await h.cmd('ATCAF0'), /OK/);
  h.phone.setWrite(0);
  await sleep(50);
  // Looks like a Mode 02 read; with auto-formatting off it is a session-control frame.
  assert.match(await h.cmd('02 10 03'), /^CASA DENIED: CAN auto-formatting is off/);
  assert.match(await h.cmd('ATCAF1'), /OK/);
  assert.match(await h.cmd('0100'), /41 00/);
  assert.ok(!h.sim.received.includes('021003'));
});

test('chain: a monitor streams until any byte arrives, like the real chip', async (t) => {
  const h = await harness(t);
  await h.cmd('ATE0');
  h.raw('ATMA\r');
  await sleep(200);
  assert.match(h.rx, /7E8 03 41 0D/);
  assert.equal(h.bridge.status().inflight?.monitor, true);
  h.sock.write('x');
  const end = Date.now() + 3000;
  while (!h.rx.endsWith('>') && Date.now() < end) await sleep(5);
  assert.ok(h.rx.endsWith('>'));
  assert.equal(h.bridge.status().inflight, null);
  assert.equal(await h.cmd('0100'), '41 00 BE 1F A8 13\r\r>');
});

test('chain: the traffic log has every line with its verdict, and no token', async (t) => {
  const h = await harness(t);
  await h.cmd('ATE0');
  await h.cmd('0100');
  await h.cmd('2EF190');
  await sleep(100);
  const files = fs.readdirSync(h.logDir).filter((f) => /^obd-\d{8}-\d{6}(-\d+)?\.log$/.test(f));
  assert.ok(files.length >= 2, `start log + session log: ${files}`);
  const all = files.map((f) => fs.readFileSync(join(h.logDir, f), 'utf8')).join('');
  assert.match(all, /\tTCP>\t-\t"0100"/);
  assert.match(all, /\tRX\tallowed\t"41 00 BE 1F A8 13\\r\\r>"/);
  assert.match(all, /\tDENY\tdenied:write\t"2EF190 -> CASA DENIED: write-class command and write mode is off"/);
  assert.ok(!all.includes(TOKEN), 'token in the log');
});

test('chain: a second shim or a bad token is handled visibly', async (t) => {
  const h = await harness(t);
  const { default: WebSocket } = await import('ws');
  const bad = new WebSocket(`ws://127.0.0.1:${h.port}/api/v1/obd/shim`, { headers: { authorization: 'Bearer nope' } });
  const code = await new Promise((r) => bad.on('unexpected-response', (_q, res) => r(res.statusCode)));
  assert.equal(code, 401);
  assert.equal(h.bridge.status().shim.connected, true);
});

// Optional: the real reference tool, elm_probe.py, against the shim + simulator.
// Skipped where its venv (pyserial) does not exist. Simulated adapter only.
const PY = '/home/agent/Silverado/.venv/bin/python';
const PROBE = '/home/agent/Silverado/tools/elm_probe.py';
test('chain: elm_probe.py runs unmodified against the shim (simulated adapter)', { skip: !(fs.existsSync(PY) && fs.existsSync(PROBE)) && 'no Silverado venv here' }, async (t) => {
  const h = await harness(t);
  const port = Number(/:(\d+)$/.exec(`${h.sock.remoteAddress}:${h.sock.remotePort}`)[1]);
  h.sock.destroy();                       // the shim takes one client at a time
  await sleep(100);
  // elm_probe opens a DEVICE PATH (serial.Serial, not serial_for_url), so it
  // goes through scripts/obd-pty.py, exactly as documented for real use.
  const dir = tmpDir('casa-obd-probe-');
  const logf = join(dir, 'probe.log');
  const link = join(dir, 'obdlink');
  const pty = spawn('python3', ['-I', 'scripts/obd-pty.py', '--tcp', `127.0.0.1:${port}`, '--link', link], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => pty.kill('SIGTERM'));
  let po = ''; pty.stdout.on('data', (d) => { po += d; }); pty.stderr.on('data', (d) => { po += d; });
  const until = Date.now() + 5000;
  while (!/obd-pty: /.test(po)) { if (Date.now() > until) throw new Error(`pty did not start: ${po}`); await sleep(20); }
  const r = await new Promise((resolve) => {
    const p = spawn(PY, ['-I', PROBE, link, '--log', logf], { stdio: ['ignore', 'pipe', 'pipe'] });
    let o = ''; p.stdout.on('data', (d) => { o += d; }); p.stderr.on('data', (d) => { o += d; });
    p.on('exit', (code) => resolve({ code, o }));
  });
  assert.equal(r.code, 0, r.o);
  assert.match(r.o, /Supported mode-01 PIDs: 01 03 04 05 06 07 0C 0D 0E 0F 10 11 13 15 1C 1F 20/);
  assert.match(r.o, /STN2255/);
  assert.ok(h.sim.received.includes('0902'));
  assert.ok(h.sim.received.every((c) => new ObdGate().check(c, false).ok), 'only reads reached the adapter');
});
