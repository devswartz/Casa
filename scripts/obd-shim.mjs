#!/usr/bin/env node
/*
 * OBD SHIM (CT105): makes Devon's OBDLink MX+, which is connected over BLE to
 * the Casa iOS app, look like a local ELM327 on tcp://127.0.0.1:35000.
 *
 *   tool (elm_probe.py, pyserial socket://, python-OBD, socat pty)
 *     <-> this shim (TCP, ELM text)
 *     <-> wss://home.devswartz.com/api/v1/obd/shim   (CASA_OBD_SHIM_TOKEN)
 *     <-> Casa iOS app (BLE)  <->  adapter
 *
 * The SERVER and the PHONE enforce the read-only allowlist (src/obd-gate.ts,
 * docs/obd-bridge.md). The shim adds no permissions and decides nothing: it
 * frames lines, relays them one at a time, and logs ALL traffic with the
 * verdict the server or phone returned.
 *
 * ELM semantics, as a serial client sees them:
 *   · a command ends at CR (LF is treated the same); one in flight at a time,
 *     the next is not read until the '>' prompt has been written;
 *   · the adapter's own output is passed through verbatim (its echo, CRs and
 *     the '>' prompt come from the real adapter);
 *   · any byte arriving while a command runs aborts it (what stops ATMA/STM)
 *     and is swallowed, as on the real chip;
 *   · lines the shim answers itself (refusals, errors) are framed like an ELM
 *     reply: echo if ATE1 is in effect, the message, a blank line, '>';
 *   · an EMPTY line is never forwarded (on an ELM it repeats the previous
 *     command): it gets a bare prompt.
 *
 * Usage:
 *   CASA_OBD_SHIM_TOKEN=… node scripts/obd-shim.mjs [--url https://home.devswartz.com]
 *       [--listen 127.0.0.1:35000] [--log-dir /home/agent/Silverado/logs]
 * The token may instead be in a file: --token-file ~/.config/casa/obd-shim.token
 * Env equivalents: CASA_URL, OBD_SHIM_LISTEN, OBD_SHIM_LOG_DIR, CASA_OBD_SHIM_TOKEN_FILE.
 * On start it prints "obd-shim: listening on <host>:<port>" (port 0 = any free port).
 */
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';

const args = process.argv.slice(2);
const opt = (name, envName, dflt) => {
  const i = args.indexOf(`--${name}`);
  if (i >= 0 && args[i + 1] !== undefined) return args[i + 1];
  return process.env[envName] ?? dflt;
};

const BASE = opt('url', 'CASA_URL', 'https://home.devswartz.com').replace(/\/+$/, '');
const WS_URL = BASE.replace(/^http/, 'ws') + '/api/v1/obd/shim';
const [HOST, PORT] = (() => {
  const l = opt('listen', 'OBD_SHIM_LISTEN', '127.0.0.1:35000');
  const i = l.lastIndexOf(':');
  return [l.slice(0, i) || '127.0.0.1', Number(l.slice(i + 1))];
})();
const LOG_DIR = opt('log-dir', 'OBD_SHIM_LOG_DIR', '/home/agent/Silverado/logs');
const CMD_TIMEOUT_MS = Number(opt('timeout-ms', 'OBD_SHIM_TIMEOUT_MS', '30000'));
const MONITOR = /^(ATMA|ATMR[0-9A-F]{2}|ATMT[0-9A-F]{2}|ATMP[0-9A-F]+|STM|STMA)$/;

function readToken() {
  const file = opt('token-file', 'CASA_OBD_SHIM_TOKEN_FILE', '');
  if (file) return fs.readFileSync(file, 'utf8').trim();
  return (process.env.CASA_OBD_SHIM_TOKEN ?? '').trim();
}
const TOKEN = readToken();
if (!TOKEN) {
  console.error('obd-shim: no token (set CASA_OBD_SHIM_TOKEN or --token-file). Refusing to start.');
  process.exit(2);
}

// ---- traffic log: one file per TCP client session, plus one at start ---------
fs.mkdirSync(LOG_DIR, { recursive: true });
let logStream = null;
let logPath = '';
const stamp = (d = new Date()) => {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};
function rotate(why) {
  logStream?.end();
  let base = path.join(LOG_DIR, `obd-${stamp()}`);
  logPath = `${base}.log`;
  for (let n = 2; fs.existsSync(logPath); n++) logPath = `${base}-${n}.log`;
  logStream = fs.createWriteStream(logPath, { flags: 'a', mode: 0o640 });
  log('INFO', '-', `log opened (${why}); casa ${WS_URL}`);
}
/** One line: ISO time, direction, verdict, then the text JSON-quoted (CR/LF visible). Never the token. */
function log(dir, verdict, text) {
  logStream?.write(`${new Date().toISOString()}\t${dir}\t${verdict}\t${JSON.stringify(String(text))}\n`);
}
rotate('shim start');

// ---- link to Casa ---------------------------------------------------------
let ws = null;
let backoff = 1000;
let casaUp = false;
let lastStatus = null;

function connect() {
  ws = new WebSocket(WS_URL, { headers: { authorization: `Bearer ${TOKEN}` }, handshakeTimeout: 15_000 });
  ws.on('open', () => {
    casaUp = true;
    backoff = 1000;
    log('INFO', '-', 'connected to casa');
    console.log('obd-shim: connected to casa');
  });
  ws.on('unexpected-response', (_req, res) => {
    log('INFO', 'error', `casa refused the link: HTTP ${res.statusCode}`);
    console.error(`obd-shim: casa refused the link: HTTP ${res.statusCode}${res.statusCode === 404 ? ' (bridge disabled on the server?)' : ''}`);
  });
  ws.on('message', (d) => {
    let m;
    try { m = JSON.parse(String(d)); } catch { return; }
    fromCasa(m);
  });
  ws.on('close', () => {
    if (casaUp) { log('INFO', '-', 'casa link closed'); console.error('obd-shim: casa link closed'); }
    casaUp = false;
    ws = null;
    if (current) finish(`CASA ERROR: link to Casa lost`, 'error');
    const wait = Math.min(backoff, 30_000) * (0.75 + Math.random() * 0.5);
    backoff = Math.min(backoff * 2, 30_000);
    setTimeout(connect, wait).unref?.();
  });
  ws.on('error', () => { /* close follows */ });
}

function fromCasa(m) {
  if (m.t === 'status') {
    const s = `phone ${m.phone ? 'connected' : 'NOT connected'}; adapter ${m.adapter?.connected ? (m.adapter.name ?? 'connected') : 'not connected'}; write mode ${m.write?.active ? `ON (${m.write.remainingS}s left)` : 'off'}`;
    if (s !== lastStatus) { log('INFO', '-', s); lastStatus = s; }
    return;
  }
  const f = current;
  if (!f || m.id !== f.id) return;
  if (m.t === 'rx') {
    f.got = true;
    log('RX', 'allowed', m.text);
    client?.sock.write(m.text);
    if (m.end) done(true);
    return;
  }
  if (m.t === 'deny') return finish(`CASA DENIED: ${m.reason}`, `denied:${m.cls}`);
  if (m.t === 'err') return finish(`CASA ERROR: ${m.reason}`, /refused on the phone/.test(m.reason) ? 'denied:phone' : 'error');
}

// ---- the TCP side: one client at a time, ELM framing ------------------------
let client = null;     // { sock, buf, queue, echo, lf }
let current = null;    // { id, line, timer, got }
let nextId = 1;

function reply(c, line, text) {
  const eol = c.lf ? '\r\n' : '\r';
  c.sock.write((c.echo ? line + eol : '') + text + eol + eol + '>');
}

/** End the current command with a locally framed message (refusal / error). */
function finish(text, verdict) {
  const f = current;
  if (!f) return;
  log(verdict.startsWith('denied') ? 'DENY' : 'ERR', verdict, `${f.line} -> ${text}`);
  if (client && !f.got) reply(client, f.line, text);
  else if (client) client.sock.write('\r' + text + '\r\r>');
  done();
}

function done(executed = false) {
  if (current?.timer) clearTimeout(current.timer);
  const f = current;
  current = null;
  // Track the adapter's echo/linefeed state from commands it executed.
  if (f && client && executed) {
    const c = f.line.replace(/ /g, '').toUpperCase();
    if (c === 'ATE0') client.echo = false;
    if (c === 'ATE1' || c === 'ATZ' || c === 'ATWS' || c === 'ATD') client.echo = true;
    if (c === 'ATL1') client.lf = true;
    if (c === 'ATL0' || c === 'ATZ' || c === 'ATWS' || c === 'ATD') client.lf = false;
  }
  setImmediate(pump);
}

function pump() {
  const c = client;
  if (!c || current) return;
  const line = c.queue.shift();
  if (line === undefined) return;
  log('TCP>', '-', line);
  if (line.trim() === '') {
    // On an ELM an empty line repeats the previous command. Never forwarded.
    log('INFO', 'local', 'empty line: not forwarded (would repeat the last command)');
    c.sock.write('>');
    return setImmediate(pump);
  }
  if (!casaUp) {
    log('ERR', 'error', `${line} -> not connected to Casa`);
    reply(c, line, 'CASA ERROR: not connected to Casa');
    return setImmediate(pump);
  }
  const id = nextId++;
  const norm = line.replace(/ /g, '').toUpperCase();
  current = { id, line, got: false, timer: null, monitor: MONITOR.test(norm) };
  if (!current.monitor) current.timer = setTimeout(() => finish(`CASA ERROR: no answer in ${CMD_TIMEOUT_MS / 1000} s`, 'error'), CMD_TIMEOUT_MS);
  ws.send(JSON.stringify({ t: 'cmd', id, line }));
}

function onBytes(c, data) {
  for (const ch of data.toString('latin1')) {
    if (current) {
      // ELM: any character while busy aborts the operation and is swallowed.
      if (!current.interrupted) {
        current.interrupted = true;
        log('TCP>', 'interrupt', ch);
        ws?.send(JSON.stringify({ t: 'interrupt', id: current.id }));
      }
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      // CRLF from a client is one line end, not an empty second command.
      if (ch === '\n' && c.lastCh === '\r') { c.lastCh = ch; continue; }
      c.queue.push(c.buf);
      c.buf = '';
    } else if (c.buf.length < 512) {
      c.buf += ch;
    }
    c.lastCh = ch;
  }
  pump();
}

const server = net.createServer((sock) => {
  if (client) {
    sock.end('CASA ERROR: another client is connected\r\r>');
    log('INFO', 'refused', `second TCP client from ${sock.remoteAddress}:${sock.remotePort}`);
    return;
  }
  rotate(`tcp client ${sock.remoteAddress}:${sock.remotePort}`);
  const c = { sock, buf: '', queue: [], echo: true, lf: false, lastCh: '' };
  client = c;
  sock.setNoDelay(true);
  sock.on('data', (d) => onBytes(c, d));
  const gone = () => {
    if (client !== c) return;
    client = null;
    log('INFO', '-', 'tcp client disconnected');
    if (current) {
      if (current.monitor) ws?.send(JSON.stringify({ t: 'interrupt', id: current.id }));
      if (current.timer) clearTimeout(current.timer);
      current = null;
    }
  };
  sock.on('close', gone);
  sock.on('error', gone);
});

server.listen(PORT, HOST, () => {
  const a = server.address();
  console.log(`obd-shim: listening on ${a.address}:${a.port}; logging to ${LOG_DIR}`);
  log('INFO', '-', `listening on ${a.address}:${a.port}`);
});
connect();

const stop = () => { log('INFO', '-', 'shim stopping'); logStream?.end(); server.close(); ws?.close(); setTimeout(() => process.exit(0), 200).unref(); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
