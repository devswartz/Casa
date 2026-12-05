/*
 * THE OBD COMMAND GATE: what may reach Devon's OBDLink MX+ through Casa.
 *
 * One source of truth for the rules, mirrored line for line in Swift
 * (ios/Casa/ObdGate.swift) and checked against ONE shared table of cases
 * (test/fixtures/obd-gate-vectors.json) by both the Node tests and the Swift
 * runner. The server applies it to every line the CT105 shim sends; the phone
 * applies it again before a byte goes to the adapter. Neither trusts the other.
 *
 * Reference: /home/agent/Silverado/tools/elm_probe.py (`AT_ALLOW`, `OBD_RE`,
 * `BLOCKED_PREFIX`, `allowed()`). Everything elm_probe allows is allowed here
 * (READ class); every command its self-test refuses is refused here unless
 * Devon's bridge brief widened it on purpose: Mode 02/03/06/07/0A, Mode 22
 * and 1A (ReadDataByIdentifier / readEcuIdentification) and STN monitor and
 * receive-filter commands are reads too. docs/obd-bridge.md has the table.
 *
 * Classes:
 *   read    allowed always.
 *   write   allowed ONLY while the phone reports write mode active (Devon's
 *           in-app toggle, auto-expiring). Every recognisable service the
 *           read rules do not name, every raw frame (STPX, data lines while
 *           CAN auto-formatting is off), and every AT/ST command not on the
 *           read list. Default deny means "write class", never "read".
 *   never   refused even in write mode: commands that would cut the bridge
 *           itself (baud changes, low power / sleep) or rewrite the adapter's
 *           persistent configuration.
 *   invalid not a command at all: bad characters, too long, empty.
 *
 * Normalisation mirrors the ELM327's own: spaces are ignored and case does
 * not matter. The line FORWARDED to the adapter is the normalised one, so the
 * adapter executes exactly the string that was validated. Characters outside
 * [A-Za-z0-9 @:,] are refused outright rather than stripped: the ELM ignores
 * control characters, so stripping them would let "2\x00E" pass as something
 * other than what the adapter sees.
 */

export type ObdClass = 'read' | 'write' | 'never' | 'invalid';

export interface ObdVerdict {
  ok: boolean;
  /** The normalised line to send to the adapter (only meaningful when ok). */
  line: string;
  cls: ObdClass;
  reason: string;
}

/** Longest line accepted, before normalisation. STPX with a full ISO-TP payload fits. */
export const OBD_MAX_LINE = 96;

const CHARSET = /^[A-Za-z0-9 @:,]*$/;
const HEX = /^[0-9A-F]+$/;

/* elm_probe.py AT_ALLOW, verbatim. */
const ELM_PROBE_AT = ['ATZ', 'ATI', 'STI', 'STDI', 'ATRV', 'ATDP', 'ATE0', 'ATL0', 'ATS0', 'ATH1', 'ATH0', 'ATSP0', 'ATDPN'];

/* Widened read set: adapter identification, display formatting, protocol
   selection, timing, receive-side filters and monitors. None of these puts a
   byte on the vehicle bus that the read services below would not. */
const READ_EXACT = new Set<string>([
  ...ELM_PROBE_AT,
  'ATWS', 'ATD', 'AT@1', 'AT@2', 'ATE1', 'ATL1', 'ATS1', 'ATPC', 'ATCAF1', 'ATCFC1',
  'ATAL', 'ATNL', 'ATAT0', 'ATAT1', 'ATAT2', 'ATR0', 'ATR1', 'ATCS', 'ATRD', 'ATKW0', 'ATKW1', 'ATKW',
  'ATD0', 'ATD1', 'ATM0', 'ATCSM1', 'ATMA', 'ATBD', 'ATIGN', 'ATSI', 'ATFI', 'ATCRA', 'ATAR', 'ATDM1',
  'ATJE', 'ATJS', 'ATJHF0', 'ATJHF1',
  'STSN', 'STMFR', 'STPRS', 'STM', 'STMA', 'STPO', 'STPC',
  // Receive filter clears (STN legacy and current names).
  'STFCP', 'STFPC', 'STFCB', 'STFBC', 'STFAC',
]);

const READ_PATTERNS: ReadonlyArray<RegExp> = [
  /^AT(SP|TP)A?[0-9A-C]$/,            // protocol select / try
  /^ATST[0-9A-F]{2}$/,                // response timeout
  /^ATSH([0-9A-F]{3}|[0-9A-F]{6}|[0-9A-F]{8})$/, // header (addressing only; data is still gated per line)
  /^ATCRA([0-9A-FX]{3}|[0-9A-FX]{8})$/, // receive address filter
  /^ATC[FM]([0-9A-F]{3}|[0-9A-F]{8})$/, // CAN receive filter / mask
  /^ATSR[0-9A-F]{2}$/,                // receive address
  /^ATTA[0-9A-F]{2}$/,                // tester address
  /^ATIIA[0-9A-F]{2}$/,               // ISO init address
  /^ATIB(10|48|96)$/,                 // ISO baud (bus side)
  /^ATM[RT][0-9A-F]{2}$/,             // monitor for receiver / transmitter
  /^ATMP[0-9A-F]{4}([0-9A-F]{2})?[1-9A-F]?$/, // J1939 monitor PGN
  /^STP[0-9]{1,3}$/,                  // STN protocol select
  // STN receive pass/block filters, legacy (STFAP/STFAB) and current (STFPA/STFBA) names.
  /^ST(FAP|FPA|FAB|FBA)[0-9A-F]{3,8},[0-9A-F]{3,8}$/,
];

/* Read services, as whole-line shapes. A trailing single nibble 1-F is the
   ELM "expected responses" hint. Mode 01 may name up to six PIDs. */
const READ_DATA: ReadonlyArray<RegExp> = [
  /^01([0-9A-F]{2}){1,6}[1-9A-F]?$/,  // current data
  /^02([0-9A-F]{4}){1,3}[1-9A-F]?$/,  // freeze frame: PID + frame number
  /^0[37A][1-9A-F]?$/,                // stored / pending / permanent DTCs
  /^06[0-9A-F]{2}[1-9A-F]?$/,         // on-board monitoring results
  /^09[0-9A-F]{2}[1-9A-F]?$/,         // vehicle information (VIN etc.)
  /^22([0-9A-F]{4}){1,4}[1-9A-F]?$/,  // UDS ReadDataByIdentifier
  /^1A[0-9A-F]{2}[1-9A-F]?$/,         // KWP2000 readEcuIdentification
];

/* Refused even in write mode. Prefix match on the normalised line. */
const NEVER_PREFIX = [
  'ATPP',             // programmable parameters: persistent adapter config
  'ATBRD', 'ATBRT',   // host baud rate: would cut the BLE UART
  'ATLP',             // low power: the adapter goes to sleep, the bridge dies
  'ATSD',             // save a byte to adapter EEPROM
  'ATCV',             // recalibrate the voltage reading (persistent)
  'STSBR', 'STBR', 'STWBR', // STN baud changes
  'STSL',             // STN sleep / wake configuration (STSLEEP, STSLX, STSLU…)
];

/** Commands after which the adapter is back at its defaults (CAN auto-format on). */
const RESETS = new Set(['ATZ', 'ATWS', 'ATD']);

export function normalize(raw: string): string {
  return raw.replace(/ /g, '').toUpperCase();
}

/** Classify one normalised line without regard to state. */
export function classify(c: string): ObdClass {
  if (c === '') return 'invalid';
  if (NEVER_PREFIX.some((p) => c.startsWith(p))) return 'never';
  if (READ_EXACT.has(c) || READ_PATTERNS.some((r) => r.test(c))) return 'read';
  if (HEX.test(c)) return READ_DATA.some((r) => r.test(c)) ? 'read' : 'write';
  if (c.startsWith('AT') || c.startsWith('ST')) return 'write';
  return 'invalid';
}

/**
 * Split what arrived into lines. CR and LF both end a line (the ELM ends a
 * command on CR; LF is treated the same so "0100\n2E…" cannot hide a second
 * command). Empty lines are dropped HERE, never forwarded: an empty line to
 * an ELM repeats the previous command, which may have been a write.
 */
export function splitLines(text: string): string[] {
  return text.split(/[\r\n]/).filter((l) => l.trim() !== '');
}

/**
 * Stateful gate. One per adapter session (the server keeps one per phone
 * link; the phone one per BLE connection). State tracked: whether CAN
 * auto-formatting has been turned off, because then a data line is a raw
 * frame whose first byte is a PCI, not a service: "021003" would be a
 * diagnostic-session request disguised as a Mode 02 read.
 */
export class ObdGate {
  rawFraming = false;

  check(raw: string, writeActive: boolean): ObdVerdict {
    if (typeof raw !== 'string') return { ok: false, line: '', cls: 'invalid', reason: 'not text' };
    if (raw.length > OBD_MAX_LINE) return { ok: false, line: '', cls: 'invalid', reason: `line longer than ${OBD_MAX_LINE} characters` };
    if (!CHARSET.test(raw)) return { ok: false, line: '', cls: 'invalid', reason: 'character outside A-Z 0-9 space @ : ,' };
    const c = normalize(raw);
    let cls = classify(c);
    if (cls === 'invalid') return { ok: false, line: c, cls, reason: c === '' ? 'empty line (an ELM repeats the last command)' : 'not an AT/ST command or hex request' };
    if (cls === 'never') return { ok: false, line: c, cls, reason: 'never allowed: would cut the bridge or rewrite adapter configuration' };
    if (cls === 'read' && this.rawFraming && HEX.test(c)) cls = 'write';
    if (cls === 'write' && !writeActive) {
      return {
        ok: false, line: c, cls,
        reason: this.rawFraming && HEX.test(c)
          ? 'CAN auto-formatting is off (ATCAF0): data lines are raw frames; write mode is off'
          : 'write-class command and write mode is off',
      };
    }
    // Allowed: track what it does to the adapter's framing.
    if (RESETS.has(c) || c === 'ATCAF1') this.rawFraming = false;
    else if (c === 'ATCAF0') this.rawFraming = true;
    return { ok: true, line: c, cls, reason: cls === 'read' ? 'read' : 'write mode active' };
  }
}
