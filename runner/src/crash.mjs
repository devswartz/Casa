/*
 * Last-gasp logging. A runner that dies on an uncaught exception or an
 * unhandled rejection used to leave nothing in runner.log (workpc, 2026-12-07:
 * "the runner exited 1 after 88700s", no stack): the trace went to stderr
 * only, and the supervisor's pipe did not carry it into the log. These
 * handlers write the stack synchronously, to stderr AND straight to the log
 * file the supervisor names in CASA_RUNNER_LOG, then exit 1 so the supervisor
 * still restarts the runner.
 */
import { appendFileSync } from 'node:fs';

export function formatCrash(kind, err, now = new Date()) {
  const body = err instanceof Error ? (err.stack || `${err.name}: ${err.message}`) : `non-Error value: ${safeString(err)}`;
  return `${now.toISOString()} [runner] FATAL ${kind}: ${body}`;
}

function safeString(v) { try { return typeof v === 'string' ? v : JSON.stringify(v) ?? String(v); } catch { return String(v); } }

/**
 * @param {object} [o]
 * @param {NodeJS.Process} [o.proc]  process-like: on(), exit()
 * @param {string} [o.logFile]       default process.env.CASA_RUNNER_LOG
 * @param {(s: string) => void} [o.stderr]
 */
export function installCrashHandlers(o = {}) {
  const proc = o.proc ?? process;
  const logFile = o.logFile ?? process.env.CASA_RUNNER_LOG;
  const stderr = o.stderr ?? ((s) => { try { process.stderr.write(s); } catch { /* closed */ } });
  let dying = false;
  const die = (kind) => (err) => {
    const line = formatCrash(kind, err);
    if (!dying) {
      dying = true;
      stderr(line + '\n');
      if (logFile) { try { appendFileSync(logFile, line + '\n'); } catch { /* the log is unwritable: stderr had it */ } }
    }
    proc.exit(1);
  };
  proc.on('uncaughtException', die('uncaughtException'));
  proc.on('unhandledRejection', die('unhandledRejection'));
}
