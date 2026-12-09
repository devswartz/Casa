/*
 * Last-gasp logging: every way this process ends leaves a line in runner.log.
 *
 * Work PC, 2026-12-07 and 2026-12-08: "the runner exited 1 after 88700s" /
 * "after 5612s" with NOTHING from node before it, although these handlers
 * were installed and node's own stderr reached the log (a Node warning did,
 * minutes earlier). So the process did not die through JavaScript at all:
 *
 *   uncaughtException / unhandledRejection   FATAL line with the stack, exit 1
 *   'exit' (process.exit, natural end)        "process exit: code N" — every
 *                                             in-process exit, deliberate or not
 *   a fatal V8 error (heap out of memory)     node prints "FATAL ERROR" to stderr
 *                                             (the supervisor logs it), and a
 *                                             diagnostic report is written beside
 *                                             the log; the periodic memory line
 *                                             shows the heap climbing before it
 *   killed from outside (TerminateProcess)    NO line from node: the supervisor
 *                                             notices the missing exit line and
 *                                             says so. On Windows a kill by
 *                                             `taskkill /F` or by any Node/libuv
 *                                             process.kill() exits with code 1.
 *
 * Lines go synchronously to the file the supervisor names in CASA_RUNNER_LOG
 * (retried briefly: PowerShell's Add-Content can hold it for a moment), and
 * to stderr only when there is no such file or it could not be written; on
 * Windows the supervisor copies stderr into the same file, so writing both
 * doubled every line. Linux/systemd has no CASA_RUNNER_LOG: stderr -> journal.
 */
import { appendFileSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import { getHeapStatistics } from 'node:v8';

export function formatCrash(kind, err, now = new Date()) {
  const body = err instanceof Error ? (err.stack || `${err.name}: ${err.message}`) : `non-Error value: ${safeString(err)}`;
  return `${now.toISOString()} [runner] FATAL ${kind}: ${body}`;
}

function safeString(v) { try { return typeof v === 'string' ? v : JSON.stringify(v) ?? String(v); } catch { return String(v); } }

const BUSY = new Set(['EBUSY', 'EPERM', 'EACCES', 'EAGAIN']);
const pause = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* no wait available */ } };

/**
 * One line, synchronously: to `logFile` (a few tries while another writer
 * holds it), else to stderr (fd 2, a synchronous write: it is not lost when
 * the process exits right after). Returns where it went.
 */
export function lastGasp(line, { logFile = process.env.CASA_RUNNER_LOG, stderr = (s) => writeSync(2, s), tries = 5 } = {}) {
  if (logFile) {
    for (let i = 0; i < tries; i++) {
      try { appendFileSync(logFile, line + '\n'); return 'log'; } catch (e) {
        if (!BUSY.has(e?.code) || i === tries - 1) break;
        pause(20 * (i + 1));
      }
    }
  }
  try { stderr(line + '\n'); return 'stderr'; } catch { return null; }
}

const MB = (n) => `${Math.round(n / 1048576)} MB`;

/** One line of memory use; `warnings` counts process warnings by name (a MaxListenersExceededWarning is a leak sign). */
export function memoryLine({ mem = process.memoryUsage(), heap = getHeapStatistics(), uptime = process.uptime(), warnings = new Map() } = {}) {
  const pct = heap.heap_size_limit ? Math.round((100 * mem.heapUsed) / heap.heap_size_limit) : null;
  const w = [...warnings].map(([k, n]) => `${k} x${n}`).join(', ');
  return `memory: rss ${MB(mem.rss)}, heap ${MB(mem.heapUsed)} of ${MB(mem.heapTotal)} (limit ${MB(heap.heap_size_limit)}${pct === null ? '' : `, ${pct}%`}), external ${MB(mem.external)}; up ${Math.round(uptime)} s${w ? `; warnings: ${w}` : ''}`;
}

export const MEMORY_EVERY_MS = 10 * 60_000;
/** Past this share of the heap limit the memory line is a warning. */
export const HEAP_WARN = 0.8;

/**
 * @param {object} [o]
 * @param {NodeJS.Process} [o.proc]  process-like: on(), exit()
 * @param {string} [o.logFile]       default process.env.CASA_RUNNER_LOG
 * @param {(s: string) => void} [o.stderr]
 * @param {() => Date} [o.now]
 * @param {number|false} [o.memoryEveryMs]   the memory line's period; false: none (tests)
 * @param {(m: string) => void} [o.log]      where the memory line goes (stdout: the supervisor logs it)
 */
export function installCrashHandlers(o = {}) {
  const proc = o.proc ?? process;
  const logFile = o.logFile ?? process.env.CASA_RUNNER_LOG;
  const out = { logFile, stderr: o.stderr ?? ((s) => writeSync(2, s)) };
  const now = o.now ?? (() => new Date());
  const say = (line) => lastGasp(line, out);
  let dying = null;
  const die = (kind) => (err) => {
    if (!dying) { dying = kind; say(formatCrash(kind, err, now())); }
    proc.exit(1);
  };
  proc.on('uncaughtException', die('uncaughtException'));
  proc.on('unhandledRejection', die('unhandledRejection'));
  // Every in-process exit, whatever called it. Its absence before the
  // supervisor's "exited N" line means the process was ended from outside.
  proc.on('exit', (code) => say(`${now().toISOString()} [runner] process exit: code ${code}${dying ? ` (after ${dying})` : ''} (pid ${proc.pid ?? '?'})`));
  // Node prints a warning to stderr itself; here they are only counted, for the memory line.
  const warnings = new Map();
  proc.on('warning', (w) => { const k = w?.code ?? w?.name ?? 'Warning'; warnings.set(k, (warnings.get(k) ?? 0) + 1); });
  // A closed stdout/stderr pipe (the supervisor went away) must not kill the
  // runner through an unhandled 'error' event; it is noted once.
  let piped = false;
  for (const name of ['stdout', 'stderr']) {
    proc[name]?.on?.('error', (e) => { if (!piped) { piped = true; lastGasp(`${now().toISOString()} [runner] ${name} failed (${e?.code ?? e?.message}); output to it is dropped from now on`, { logFile, stderr: () => {} }); } });
  }
  // A fatal V8 error (out of memory) writes a diagnostic report beside the log.
  if (proc === process && process.report) {
    try { process.report.reportOnFatalError = true; if (logFile) process.report.directory = dirname(logFile); } catch { /* older node */ }
  }
  const every = o.memoryEveryMs ?? MEMORY_EVERY_MS;
  let timer = null;
  if (every) {
    const log = o.log ?? ((m) => console.log(`[runner] ${m}`));
    timer = setInterval(() => {
      const heap = getHeapStatistics();
      const used = process.memoryUsage().heapUsed;
      const line = memoryLine({ heap, warnings });
      log(heap.heap_size_limit && used > HEAP_WARN * heap.heap_size_limit ? `WARNING ${line}: the heap is near its limit (a crash on "heap out of memory" follows)` : line);
    }, every);
    timer.unref?.();
  }
  return { warnings, stop: () => clearInterval(timer) };
}
