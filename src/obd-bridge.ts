import { createHash, timingSafeEqual } from 'node:crypto';
import type { WebSocket as WS } from 'ws';
import { ObdGate, splitLines, OBD_MAX_LINE, type ObdClass } from './obd-gate.js';

/*
 * THE OBD BRIDGE: Devon's OBDLink MX+ (BLE, in the truck) <-> the Casa iOS
 * app <-> this relay <-> the shim on CT105 (scripts/obd-shim.mjs), which
 * presents the adapter to tools there as an ELM327 on tcp://127.0.0.1:35000.
 * docs/obd-bridge.md has the picture and the security model.
 *
 * This file is the server's half of the defence in depth:
 *   · every command line from the shim goes through ObdGate (src/obd-gate.ts)
 *     before it is relayed; refusals go back to the shim as an error line and
 *     into the recent log and the server log;
 *   · write-class lines pass ONLY while the PHONE has reported write mode on
 *     with a deadline that has not passed. Nothing else can turn it on: there
 *     is no API for it, and the shim's socket cannot send a mode frame;
 *   · one phone and one shim at a time; one command in flight; a rate limit.
 * The phone re-checks every line with its own gate and its own write-mode
 * state, whatever this side says.
 *
 * Wire protocol (JSON text frames):
 *   shim  -> server  {t:"cmd", id, line}            one command line
 *                    {t:"interrupt", id}            stop a monitor (ATMA, STM…)
 *   server -> shim   {t:"rx", id, text, end}        adapter output, verbatim
 *                    {t:"deny", id, reason, cls}    refused by the gate
 *                    {t:"err", id, reason}          not relayed / failed
 *                    {t:"status", …}                on every change
 *   server -> phone  {t:"hello", maxLine}
 *                    {t:"cmd", id, line}            normalised, gated
 *                    {t:"interrupt", id}
 *   phone -> server  {t:"adapter", connected, name, id, firmware}
 *                    {t:"mode", write, remainingMs}
 *                    {t:"rx", id, text, end}
 *                    {t:"err", id, reason}
 */

/** Longest a write-mode window may be, whatever the phone reports. */
export const OBD_MAX_WRITE_MS = 30 * 60_000;
/** How long the server waits for the phone to finish one command. */
export const OBD_CMD_TIMEOUT_MS = 25_000;
/** Recent-traffic ring size (status endpoint and web page). */
export const OBD_RECENT = 200;

const MONITOR = /^(ATMA|ATMR[0-9A-F]{2}|ATMT[0-9A-F]{2}|ATMP[0-9A-F]+|STM|STMA)$/;

export type ObdDir = 'tx' | 'rx' | 'deny' | 'err' | 'info';
export interface ObdRecent { at: number; dir: ObdDir; text: string }

export interface ObdBridgeOpts {
  now?: () => number;
  /** Server log; never handed a secret. */
  log?: (level: 'info' | 'warn', msg: string) => void;
  /** Audit trail for connections and write-mode changes. */
  audit?: (method: string, who: string, decision: 'allow' | 'deny', reason?: string) => void;
  cmdTimeoutMs?: number;
  /** Token bucket: burst size and refill per second. */
  rate?: { burst: number; perSec: number };
}

interface PhoneLink {
  ws: WS;
  who: string;
  since: number;
  adapter: { connected: boolean; name: string | null; id: string | null; firmware: string | null };
  writeUntil: number | null;
}
interface ShimLink { ws: WS; since: number }
interface Inflight { id: number; line: string; cls: ObdClass; at: number; monitor: boolean; buf: string; timer: NodeJS.Timeout | null }

const clip = (s: string, n = 300): string => (s.length > n ? s.slice(0, n) + '…' : s);
/** Printable form of adapter output for the recent log: CR/LF shown as " | ". */
const flat = (s: string): string => s.replace(/\r\n|\r|\n/g, ' | ').replace(/[^\x20-\x7e]/g, '·');
const send = (ws: WS | undefined, msg: unknown): void => {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
};

/** Constant-time comparison of a presented bearer with the configured shim token. */
export function shimTokenOk(authorization: string | undefined, expected: string): boolean {
  if (!expected) return false;
  const m = /^Bearer\s+(\S+)$/i.exec(String(authorization ?? ''));
  if (!m) return false;
  const a = createHash('sha256').update(m[1]!).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

/** The configured shim token, or null (bridge off) with the reason. */
export function shimTokenFromEnv(e: NodeJS.ProcessEnv = process.env): { token: string | null; reason: string } {
  const t = (e.CASA_OBD_SHIM_TOKEN ?? '').trim();
  if (!t) return { token: null, reason: 'CASA_OBD_SHIM_TOKEN is not set' };
  if (t.length < 32) return { token: null, reason: 'CASA_OBD_SHIM_TOKEN is shorter than 32 characters' };
  return { token: t, reason: 'ok' };
}

export class ObdBridge {
  private phone: PhoneLink | null = null;
  private shim: ShimLink | null = null;
  private inflight: Inflight | null = null;
  /*
   * ONE gate for the bridge's lifetime, not one per phone link: its state
   * (CAN auto-formatting off after an ATCAF0 in write mode) belongs to the
   * ADAPTER, which keeps it across a phone reconnect. Only ATZ/ATWS/ATD/ATCAF1
   * passing through it clears it.
   */
  private readonly gate = new ObdGate();
  private recent: ObdRecent[] = [];
  private lastActivity: number | null = null;
  private counts = { allowed: 0, denied: 0, errors: 0 };
  private bucket: { tokens: number; at: number };
  private readonly now: () => number;
  private readonly log: NonNullable<ObdBridgeOpts['log']>;
  private readonly audit: NonNullable<ObdBridgeOpts['audit']>;
  private readonly cmdTimeoutMs: number;
  private readonly rate: { burst: number; perSec: number };

  constructor(o: ObdBridgeOpts = {}) {
    this.now = o.now ?? Date.now;
    this.log = o.log ?? (() => {});
    this.audit = o.audit ?? (() => {});
    this.cmdTimeoutMs = o.cmdTimeoutMs ?? OBD_CMD_TIMEOUT_MS;
    this.rate = o.rate ?? { burst: 20, perSec: 10 };
    this.bucket = { tokens: this.rate.burst, at: this.now() };
  }

  // ---- state ---------------------------------------------------------------

  writeActive(): boolean {
    const u = this.phone?.writeUntil;
    return u != null && this.now() < u;
  }

  status() {
    const now = this.now();
    const p = this.phone;
    const active = this.writeActive();
    return {
      enabled: true,
      phone: p ? { connected: true, user: p.who, since: p.since, adapter: p.adapter } : { connected: false },
      shim: this.shim ? { connected: true, since: this.shim.since } : { connected: false },
      write: {
        active,
        untilMs: active ? p!.writeUntil : null,
        remainingS: active ? Math.ceil((p!.writeUntil! - now) / 1000) : 0,
      },
      inflight: this.inflight ? { id: this.inflight.id, line: this.inflight.line, since: this.inflight.at, monitor: this.inflight.monitor } : null,
      lastActivity: this.lastActivity,
      counts: { ...this.counts },
      recent: this.recent.slice(-100),
      maxLine: OBD_MAX_LINE,
    };
  }

  private note(dir: ObdDir, text: string): void {
    const at = this.now();
    this.lastActivity = at;
    this.recent.push({ at, dir, text: clip(text) });
    if (this.recent.length > OBD_RECENT) this.recent.splice(0, this.recent.length - OBD_RECENT);
  }

  private pushStatus(): void {
    const s = this.status();
    send(this.shim?.ws, { t: 'status', phone: s.phone.connected, adapter: this.phone?.adapter ?? null, write: s.write });
  }

  private takeToken(): boolean {
    const now = this.now();
    const b = this.bucket;
    b.tokens = Math.min(this.rate.burst, b.tokens + ((now - b.at) / 1000) * this.rate.perSec);
    b.at = now;
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  private finish(reason?: string): void {
    const f = this.inflight;
    if (!f) return;
    if (f.timer) clearTimeout(f.timer);
    this.inflight = null;
    if (f.buf.trim()) this.note('rx', flat(f.buf));
    if (reason) {
      this.counts.errors++;
      this.note('err', `${f.line}: ${reason}`);
      send(this.shim?.ws, { t: 'err', id: f.id, reason });
    }
  }

  // ---- phone ---------------------------------------------------------------

  attachPhone(ws: WS, who: string): void {
    if (this.phone) {
      this.log('warn', `obd: phone link replaced (was ${this.phone.who}, now ${who})`);
      const old = this.phone.ws;
      this.dropPhone('replaced by a newer phone connection');
      try { old.close(4000, 'replaced'); } catch { /* already gone */ }
    }
    const link: PhoneLink = {
      ws, who, since: this.now(),
      adapter: { connected: false, name: null, id: null, firmware: null }, writeUntil: null,
    };
    this.phone = link;
    this.note('info', `phone connected (${who})`);
    this.audit('WS /api/v1/obd/phone', who, 'allow');
    send(ws, { t: 'hello', maxLine: OBD_MAX_LINE });
    ws.on('message', (data, isBinary) => {
      if (this.phone !== link) return;
      if (isBinary) return this.log('warn', 'obd: binary frame from phone ignored');
      let m: any;
      try { m = JSON.parse(String(data)); } catch { return this.log('warn', 'obd: unparseable frame from phone'); }
      this.fromPhone(link, m);
    });
    const gone = () => { if (this.phone === link) this.dropPhone('phone disconnected'); };
    ws.on('close', gone);
    ws.on('error', gone);
    this.pushStatus();
  }

  private dropPhone(reason: string): void {
    const p = this.phone;
    if (!p) return;
    if (this.writeActive()) this.audit('OBD write mode', p.who, 'allow', `off: ${reason}`);
    this.phone = null;
    this.note('info', reason);
    this.finish(reason);
    this.pushStatus();
  }

  private fromPhone(p: PhoneLink, m: any): void {
    this.lastActivity = this.now();
    switch (m?.t) {
      case 'adapter': {
        const s = (v: unknown) => (typeof v === 'string' ? v.slice(0, 120) : null);
        p.adapter = { connected: m.connected === true, name: s(m.name), id: s(m.id), firmware: s(m.firmware) };
        this.note('info', p.adapter.connected ? `adapter ${p.adapter.name ?? '?'} connected${p.adapter.firmware ? ` (${p.adapter.firmware})` : ''}` : 'adapter disconnected');
        if (!p.adapter.connected) this.finish('adapter disconnected');
        this.pushStatus();
        return;
      }
      case 'mode': {
        const was = this.writeActive();
        const ms = Number(m.remainingMs);
        if (m.write === true && Number.isFinite(ms) && ms > 0) {
          p.writeUntil = this.now() + Math.min(ms, OBD_MAX_WRITE_MS);
        } else {
          p.writeUntil = null;
        }
        const is = this.writeActive();
        if (was !== is) {
          this.note('info', is ? `WRITE MODE ON (phone, ${Math.round((p.writeUntil! - this.now()) / 1000)} s)` : 'write mode off');
          this.log('warn', `obd: write mode ${is ? 'ON' : 'off'} (reported by ${p.who}'s phone)`);
          this.audit('OBD write mode', p.who, 'allow', is ? 'on (phone toggle)' : 'off');
        }
        this.pushStatus();
        return;
      }
      case 'rx': {
        const f = this.inflight;
        if (!f || m.id !== f.id || typeof m.text !== 'string') return;
        f.buf += m.text;
        // Monitors stream for as long as they run: flush the recent log per line.
        if (f.monitor && /[\r\n]/.test(f.buf) && m.end !== true) {
          const cut = Math.max(f.buf.lastIndexOf('\r'), f.buf.lastIndexOf('\n'));
          const done = f.buf.slice(0, cut);
          f.buf = f.buf.slice(cut + 1);
          if (done.trim()) this.note('rx', flat(done));
        }
        send(this.shim?.ws, { t: 'rx', id: f.id, text: m.text, end: m.end === true });
        if (m.end === true) this.finish();
        return;
      }
      case 'err': {
        const f = this.inflight;
        if (!f || m.id !== f.id) return;
        const reason = typeof m.reason === 'string' ? clip(m.reason, 200) : 'phone error';
        if (/refus|denied|write mode/i.test(reason)) this.counts.denied++;
        this.finish(`phone: ${reason}`);
        return;
      }
      default:
        this.log('warn', `obd: unknown frame type from phone: ${clip(String(m?.t), 40)}`);
    }
  }

  // ---- shim ----------------------------------------------------------------

  attachShim(ws: WS): void {
    if (this.shim) {
      this.log('warn', 'obd: shim link replaced by a newer connection');
      const old = this.shim.ws;
      this.shim = null;
      this.finish('shim replaced');
      try { old.close(4000, 'replaced'); } catch { /* already gone */ }
    }
    const link: ShimLink = { ws, since: this.now() };
    this.shim = link;
    this.note('info', 'shim connected');
    this.audit('WS /api/v1/obd/shim', 'obd-shim', 'allow');
    ws.on('message', (data, isBinary) => {
      if (this.shim !== link) return;
      if (isBinary) return;
      let m: any;
      try { m = JSON.parse(String(data)); } catch { return this.log('warn', 'obd: unparseable frame from shim'); }
      this.fromShim(m);
    });
    const gone = () => {
      if (this.shim !== link) return;
      this.shim = null;
      this.note('info', 'shim disconnected');
      // A monitor left running would stream into nothing: stop it.
      if (this.inflight?.monitor) send(this.phone?.ws, { t: 'interrupt', id: this.inflight.id });
      this.finish();
    };
    ws.on('close', gone);
    ws.on('error', gone);
    this.pushStatus();
  }

  private deny(id: number, line: string, cls: ObdClass, reason: string): void {
    this.counts.denied++;
    this.note('deny', `${clip(line, 100)}: ${reason}`);
    this.log('warn', `obd: refused ${JSON.stringify(clip(line, 100))} (${cls}): ${reason}`);
    send(this.shim?.ws, { t: 'deny', id, cls, reason });
  }

  private fromShim(m: any): void {
    if (m?.t === 'interrupt') {
      const f = this.inflight;
      if (f && f.id === m.id) send(this.phone?.ws, { t: 'interrupt', id: f.id });
      return;
    }
    if (m?.t !== 'cmd') return this.log('warn', `obd: unknown frame type from shim: ${clip(String(m?.t), 40)}`);
    const id = m.id;
    if (!Number.isSafeInteger(id) || id < 0) return this.log('warn', 'obd: shim cmd without a valid id');
    if (typeof m.line !== 'string') return this.deny(id, '', 'invalid', 'line is not text');
    if (!this.takeToken()) return this.deny(id, m.line, 'invalid', `rate limit (${this.rate.perSec}/s)`);
    // One command per frame. "0100\r2E…" is two commands, and both would
    // otherwise reach an adapter that executes each CR-terminated line.
    const lines = splitLines(m.line);
    if (lines.length !== 1) return this.deny(id, m.line, 'invalid', lines.length ? 'more than one command in a frame' : 'empty line (an ELM repeats the last command)');
    const p = this.phone;
    const v = this.gate.check(lines[0]!, this.writeActive());
    if (!v.ok) return this.deny(id, v.line || m.line, v.cls, v.reason);
    if (!p) { this.counts.errors++; this.note('err', `${v.line}: phone not connected`); return send(this.shim?.ws, { t: 'err', id, reason: 'phone not connected' }); }
    if (!p.adapter.connected) { this.counts.errors++; this.note('err', `${v.line}: adapter not connected to the phone`); return send(this.shim?.ws, { t: 'err', id, reason: 'adapter not connected to the phone' }); }
    if (this.inflight) return send(this.shim?.ws, { t: 'err', id, reason: 'busy: one command at a time' });
    const monitor = MONITOR.test(v.line);
    const f: Inflight = { id, line: v.line, cls: v.cls, at: this.now(), monitor, buf: '', timer: null };
    if (!monitor) f.timer = setTimeout(() => { if (this.inflight === f) this.finish(`no answer from the phone in ${Math.round(this.cmdTimeoutMs / 1000)} s`); }, this.cmdTimeoutMs);
    this.inflight = f;
    this.counts.allowed++;
    this.note('tx', v.cls === 'write' ? `${v.line}  [WRITE]` : v.line);
    if (v.cls === 'write') this.log('warn', `obd: WRITE-class command relayed under write mode: ${v.line}`);
    send(p.ws, { t: 'cmd', id, line: v.line });
  }

  close(): void {
    this.finish('server shutting down');
    try { this.phone?.ws.close(1001); } catch { /* */ }
    try { this.shim?.ws.close(1001); } catch { /* */ }
  }
}
