/*
 * A SIMULATED ELM327 / STN2255 adapter (OBDLink MX+-like), for tests and for
 * running the whole bridge on Linux with no hardware and no vehicle.
 *
 * It speaks the ELM text protocol the way the real adapter does over its BLE
 * UART: bytes in, bytes out in small chunks (default 20, the BLE ATT payload
 * of a minimum MTU), CR-terminated commands, spaces ignored, echo while ATE1,
 * the '>' prompt when ready, an empty CR repeats the previous command, any
 * character aborts a running monitor. It answers a fixed, plausible set of
 * Mode 01/03/09/22 reads and records EVERY command it executed in `received`,
 * so tests can prove a refused write never reached it.
 *
 * Nothing here talks to hardware.
 */
export const SIM_VIN = '1GCUYDED5MZ000000';

export class ElmSim {
  constructor({ chunk = 20, delayMs = 0, monitorMs = 30 } = {}) {
    this.chunk = chunk;
    this.delayMs = delayMs;
    this.monitorMs = monitorMs;
    this.received = [];
    this.listeners = [];
    this.buf = '';
    this.last = '';
    this.monitor = null;
    this.reset();
  }

  reset() {
    this.echo = true;
    this.lf = false;
    this.spaces = true;
    this.headers = false;
    this.caf = true;
  }

  onData(cb) { this.listeners.push(cb); }

  emit(text) {
    const go = () => {
      for (let i = 0; i < text.length; i += this.chunk) {
        const part = text.slice(i, i + this.chunk);
        for (const l of this.listeners) l(part);
      }
    };
    if (this.delayMs) setTimeout(go, this.delayMs); else go();
  }

  /** Bytes arriving from the host (the phone's BLE write). */
  write(text) {
    for (const ch of String(text)) {
      if (this.monitor) { this.stopMonitor(); continue; } // any char aborts; swallowed
      if (ch === '\r') { this.exec(this.buf); this.buf = ''; continue; }
      if (ch === '\n' || ch === ' ' || ch.charCodeAt(0) < 0x20) continue;
      this.buf += ch;
    }
  }

  get eol() { return this.lf ? '\r\n' : '\r'; }

  fmt(hex) {
    const bytes = hex.match(/../g) ?? [];
    let s = this.spaces ? bytes.join(' ') : bytes.join('');
    if (this.headers) s = (this.spaces ? `7E8 ${(bytes.length).toString(16).toUpperCase().padStart(2, '0')} ` : `7E8${(bytes.length).toString(16).toUpperCase().padStart(2, '0')}`) + s;
    return s;
  }

  stopMonitor() {
    clearInterval(this.monitor);
    this.monitor = null;
    this.emit(this.eol + '>');
  }

  exec(raw) {
    let c = raw.toUpperCase();
    if (c === '') c = this.last;          // ELM: empty CR repeats the last command
    else this.last = c;
    const echo = this.echo ? raw + this.eol : '';
    if (c === '') { this.emit(echo + '?' + this.eol + this.eol + '>'); return; }
    this.received.push(c);
    const out = (lines) => this.emit(echo + lines.map((l) => l + this.eol).join('') + this.eol + '>');

    if (c === 'ATZ' || c === 'ATWS' || c === 'ATD') {
      this.reset();
      return out(c === 'ATD' ? ['OK'] : ['', 'ELM327 v1.4b']);
    }
    if (c === 'ATE0') { this.echo = false; return out(['OK']); }
    if (c === 'ATE1') { this.echo = true; return out(['OK']); }
    if (c === 'ATL0' || c === 'ATL1') { this.lf = c === 'ATL1'; return out(['OK']); }
    if (c === 'ATS0' || c === 'ATS1') { this.spaces = c === 'ATS1'; return out(['OK']); }
    if (c === 'ATH0' || c === 'ATH1') { this.headers = c === 'ATH1'; return out(['OK']); }
    if (c === 'ATCAF0' || c === 'ATCAF1') { this.caf = c === 'ATCAF1'; return out(['OK']); }
    if (c === 'ATI') return out(['ELM327 v1.4b']);
    if (c === 'AT@1') return out(['OBDLink MX+']);
    if (c === 'STI') return out(['STN2255 v5.10.3']);
    if (c === 'STDI') return out(['OBDLink MX+ r1.2']);
    if (c === 'STSN') return out(['000000000000']);
    if (c === 'ATRV') return out(['12.6V']);
    if (c === 'ATDP') return out(['AUTO, ISO 15765-4 (CAN 11/500)']);
    if (c === 'ATDPN') return out(['A6']);
    if (c === 'ATMA' || c === 'STM' || c === 'STMA' || /^ATM[RT]/.test(c)) {
      this.emit(echo);
      let n = 0;
      this.monitor = setInterval(() => { this.emit(`7E8 03 41 0D ${(n++ % 200).toString(16).toUpperCase().padStart(2, '0')}` + this.eol); }, this.monitorMs);
      return;
    }
    if (c.startsWith('AT') || c.startsWith('ST')) return out(['OK']);
    if (!/^[0-9A-F]+$/.test(c)) return out(['?']);

    const svc = c.slice(0, 2);
    const map = {
      '0100': '4100BE1FA813', '0120': '412080018001', '0140': '4140FED00400',
      '010C': '410C1AF8', '010D': '410D00', '0105': '41057B', '0111': '411120',
    };
    const req = c.length % 2 ? c.slice(0, -1) : c; // drop the response-count nibble
    if (map[req]) return out([this.fmt(map[req])]);
    if (svc === '01') return out(['NO DATA']);
    if (req === '0902') {
      const vin = [...SIM_VIN].map((ch) => ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')).join('');
      const body = '490201' + vin;                       // 20 bytes
      const b = body.match(/../g);
      const sp = (a) => (this.spaces ? a.join(' ') : a.join(''));
      return out(['014', `0: ${sp(b.slice(0, 6))}`, `1: ${sp(b.slice(6, 13))}`, `2: ${sp(b.slice(13, 20))}`]);
    }
    if (req === '0900') return out([this.fmt('4900' + '55400000')]);
    if (req === '03' || req === '07' || req === '0A') return out([this.fmt(((parseInt(svc, 16) + 0x40).toString(16).toUpperCase()) + '00')]);
    if (svc === '22') return out([this.fmt('62' + req.slice(2, 6) + '00')]);
    // Anything else: the ECU says "service not supported in active session".
    return out([this.fmt('7F' + svc + '7F')]);
  }
}
