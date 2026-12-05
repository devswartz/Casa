#!/usr/bin/env node
/*
 * A FAKE PHONE for the OBD bridge: does what the Casa iOS app does (connect to
 * /api/v1/obd/phone, gate every line with its OWN gate and its OWN write-mode
 * state, relay to the adapter, stream the adapter's text back) with the
 * simulated adapter (elm-sim.mjs) in place of BLE. Used by test/obd-bridge.test.mjs
 * and runnable by hand against a dev server:
 *
 *   CASA_DEVICE_CRED=casa1.… node tools/obd-sim/fake-phone.mjs ws://127.0.0.1:8080/api/v1/obd/phone
 *
 * Needs `npm run build` (imports the gate from dist/). Never talks to hardware.
 */
import WebSocket from 'ws';
import { ObdGate } from '../../dist/obd-gate.js';
import { ElmSim } from './elm-sim.mjs';

const MONITOR = /^(ATMA|ATMR[0-9A-F]{2}|ATMT[0-9A-F]{2}|ATMP[0-9A-F]+|STM|STMA)$/;

export class FakePhone {
  constructor({ url, headers = {}, sim = new ElmSim(), timeoutMs = 20_000 }) {
    this.url = url;
    this.headers = headers;
    this.sim = sim;
    this.timeoutMs = timeoutMs;
    this.gate = new ObdGate();
    this.writeUntil = null;      // the phone's own toggle; the server cannot set it
    this.inflight = null;
    this.log = [];
    sim.onData((text) => this.fromAdapter(text));
  }

  writeActive() { return this.writeUntil != null && Date.now() < this.writeUntil; }

  connect() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url, { headers: this.headers });
      this.ws = ws;
      ws.on('open', () => {
        this.send({ t: 'adapter', connected: true, name: 'OBDLink MX+ (simulated)', id: 'sim-0001', firmware: 'STN2255 v5.10.3' });
        resolve(this);
      });
      ws.on('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
      ws.on('error', reject);
      ws.on('message', (d) => this.fromServer(JSON.parse(String(d))));
    });
  }

  send(m) { if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(m)); }

  /** Devon's toggle. `report: false` simulates a phone that has not told the server. */
  setWrite(ms, { report = true, reportMs = ms } = {}) {
    this.writeUntil = ms > 0 ? Date.now() + ms : null;
    if (report) this.send({ t: 'mode', write: ms > 0, remainingMs: Math.max(0, reportMs) });
  }

  /** Report to the server only, without flipping the local toggle (a lying/compromised path). */
  reportOnly(write, remainingMs) { this.send({ t: 'mode', write, remainingMs }); }

  fromServer(m) {
    if (m.t === 'interrupt') {
      if (this.inflight && this.inflight.id === m.id) this.sim.write(' ');
      return;
    }
    if (m.t !== 'cmd') return;
    if (this.inflight) return this.send({ t: 'err', id: m.id, reason: 'busy' });
    const v = this.gate.check(m.line, this.writeActive());
    if (!v.ok) {
      this.log.push(['deny', m.line, v.reason]);
      return this.send({ t: 'err', id: m.id, reason: `refused on the phone: ${v.reason}` });
    }
    const f = { id: m.id, line: v.line, timer: null };
    if (!MONITOR.test(v.line)) f.timer = setTimeout(() => { if (this.inflight === f) { this.inflight = null; this.send({ t: 'err', id: f.id, reason: 'adapter timeout' }); } }, this.timeoutMs);
    this.inflight = f;
    this.log.push(['tx', v.line]);
    this.sim.write(v.line + '\r');
  }

  fromAdapter(text) {
    const f = this.inflight;
    if (!f) return;
    const end = text.includes('>');
    if (end) { clearTimeout(f.timer); this.inflight = null; }
    this.send({ t: 'rx', id: f.id, text, end });
  }

  close() { this.ws?.close(); }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const url = process.argv[2] ?? 'ws://127.0.0.1:8080/api/v1/obd/phone';
  const cred = process.env.CASA_DEVICE_CRED ?? '';
  const p = new FakePhone({ url, headers: cred ? { authorization: `Bearer ${cred}` } : {} });
  p.connect().then(() => console.log(`fake phone connected to ${url} (simulated adapter; write mode off)`))
    .catch((e) => { console.error(`fake phone: ${e.message}`); process.exit(1); });
}
