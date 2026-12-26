/*
 * KILL GUARD. A PreToolUse hook on every session this runner hosts.
 *
 * Why: Claude worker sessions have run `taskkill //F //IM node.exe` to clear a
 * stuck dev server. That kills EVERY node.exe on the machine, the runner and
 * all its sessions included; the Work PC runner "exited 1" three times that
 * way (2026-12-07, 12-08, 12-09). So a shell command that kills processes by
 * image name (node, claude, ...) or that kills the runner's own pid / its
 * parent supervisor / its ancestors is denied, with a message that says what
 * to do instead. Killing some other specific PID stays allowed.
 *
 * Conservative on purpose: only the COMMAND position of each pipeline segment
 * is looked at (after env assignments and wrappers such as sudo, cmd /c,
 * bash -c, powershell -Command), so `git commit -m "taskkill note"`,
 * `grep taskkill x` and `echo pkill node` are untouched. It is a speed bump
 * for a well-meaning model, not a sandbox: `node -e process.kill(...)` or a
 * script that kills for it is out of scope.
 */
import { ancestorsIn, listProcesses } from './procguard.mjs';

const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
/** Image names whose death takes the runner (or its supervisor) with it. */
const PROTECTED = ['node', 'nodejs', 'claude', 'npm', 'npx', 'tsx', 'bun', 'deno', 'powershell', 'pwsh'];
const WRAPPERS = new Set(['sudo', 'env', 'nohup', 'command', 'exec', 'time', 'nice', 'builtin', 'call', 'start']);
const KILLERS = new Set(['taskkill', 'stop-process', 'spps', 'kill', 'pkill', 'killall', 'skill', 'kill-port', 'fkill', 'fuser', 'wmic']);
const LOOKUPS = new Set(['get-process', 'gps', 'pgrep', 'pidof', 'ps', 'tasklist', 'lsof', 'ss', 'netstat']);

const clean = (s) => String(s).replace(/^['"]+|['"]+$/g, '');
const baseName = (s) => clean(s).split(/[\\/]/).pop().toLowerCase().replace(/\.(exe|cmd|ps1|bat)$/, '');

/** Does an image name or glob (`node`, `node.exe`, `Node*`, `*`) name a protected process? */
export function protectedName(v) {
  const n = baseName(v);
  if (!n) return false;
  if (!n.includes('*') && !n.includes('?')) return PROTECTED.includes(n);
  const re = new RegExp(`^${n.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`);
  return PROTECTED.some((p) => re.test(p));
}

/** Split a command line into pipelines of segments of tokens; quotes group, nothing is expanded. */
export function tokenize(cmd) {
  const pipes = [[]];
  let seg = [];
  let tok = '';
  let has = false;
  let q = null;
  const push = () => { if (has) seg.push(tok); tok = ''; has = false; };
  const end = (pipe) => { push(); const p = pipes[pipes.length - 1]; if (seg.length) p.push(seg); seg = []; if (!pipe) pipes.push([]); };
  const s = String(cmd);
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === q) q = null;
      else if (c === '\\' && q === '"' && i + 1 < s.length && (s[i + 1] === '"' || s[i + 1] === '\\')) { tok += s[++i]; }
      else tok += c;
      continue;
    }
    if (c === '"' || c === "'") { q = c; has = true; continue; }
    if (c === '|') { end(true); continue; }
    if (c === '{' || c === '}') { end(true); continue; }   // a script block stays in its pipeline
    if (c === ';' || c === '&' || c === '\n' || c === '\r') { end(false); continue; }
    if (/\s|[(),`]/.test(c)) { push(); continue; }
    tok += c; has = true;
  }
  end(false);
  return pipes.filter((p) => p.length);
}

/**
 * Process ids this runner must never lose: itself, its supervisor, every
 * ancestor. One look at the process table, not one per ancestor. Throws when
 * the table cannot be read.
 */
export async function ancestorPids({ list = listProcesses } = {}) {
  return ancestorsIn(await list());
}

const WHY = 'This would kill the casa runner and every Claude session on this machine (workers, managers, phone chats), not just the process you mean.';
const HOW = 'Kill the specific PID instead: find it from the port or command line (Windows: `Get-NetTCPConnection -LocalPort N` or `netstat -ano | findstr :N`, then `taskkill /PID <pid>`; Linux/macOS: `lsof -ti :N` or `ss -ltnp`, then `kill <pid>`). Never kill by image or process name.';
const deny = (what) => `Denied by the casa runner kill guard: ${what}. ${WHY} ${HOW}`;

/** Judge one command line. Returns a reason string to deny, or null. */
export function judge(cmd, pids = [process.pid, process.ppid], depth = 0) {
  if (depth > 4) return null;
  for (const pipe of tokenize(cmd)) {
    for (let si = 0; si < pipe.length; si++) {
      const r = judgeSegment(pipe[si], pipe.slice(0, si), pids, depth);
      if (r) return r;
    }
  }
  return null;
}

function judgeSegment(seg, before, pids, depth) {
  let i = 0;
  while (i < seg.length && (/^[A-Za-z_]\w*=/.test(seg[i]) || WRAPPERS.has(baseName(seg[i])) || /^\$env:\w+=/i.test(seg[i]))) i++;
  if (baseName(seg[i] ?? '') === 'xargs') { i++; while (i < seg.length && /^-/.test(seg[i])) i++; }
  if (i >= seg.length) return null;
  const name = baseName(seg[i]);
  const raw = seg.slice(i + 1);
  const args = raw.flatMap((t) => (/\s/.test(t) ? tokenize(t).flat(2) : [t]));

  // A nested shell: look inside what it will run.
  if (['bash', 'sh', 'zsh', 'dash'].includes(name)) {
    const k = raw.findIndex((a) => /^-[a-z]*c[a-z]*$/i.test(a));
    return k >= 0 && raw[k + 1] ? judge(raw[k + 1], pids, depth + 1) : null;
  }
  if (name === 'cmd') {
    const k = raw.findIndex((a) => /^\/{1,2}[ck]$/i.test(a));
    return k >= 0 ? judge(raw.slice(k + 1).join(' '), pids, depth + 1) : null;
  }
  if (name === 'powershell' || name === 'pwsh') {
    for (let k = 0; k < raw.length; k++) {
      const a = raw[k].toLowerCase();
      if (/^-e(c|nc|ncodedcommand)?$/.test(a) && raw[k + 1]) {
        try { return judge(Buffer.from(raw[k + 1], 'base64').toString('utf16le'), pids, depth + 1); } catch { return null; }
      }
      if (/^-c(ommand)?$/.test(a)) return judge(raw.slice(k + 1).join(' '), pids, depth + 1);
    }
    return null;
  }
  if (name === 'npx' || name === 'pnpx' || name === 'bunx') {
    const k = args.findIndex((a) => !a.startsWith('-'));
    if (k >= 0 && baseName(args[k]).startsWith('kill-port')) return deny('`kill-port` kills whatever holds a port, runner included');
    return null;
  }
  if (!KILLERS.has(name)) return null;

  // Anything fed to a kill command by name (get-process node | stop-process, grep node | xargs kill, kill $(pgrep node)).
  const named = (toks) => toks.some((t) => protectedName(t) || (/node|claude/i.test(clean(t)) && !/^-/.test(t) && toks.indexOf(t) > 0 && LOOKUPS.has(baseName(toks[0]))));
  const fed = before.some((s) => named(s));
  const subst = args.some((a, k) => LOOKUPS.has(baseName(a)) && args.slice(k + 1).some(protectedName));

  if (name === 'taskkill') {
    for (let k = 0; k < args.length; k++) {
      const f = args[k].toLowerCase();
      if (/^[/-]{1,2}im$/.test(f) && args[k + 1] && protectedName(args[k + 1])) return deny(`\`taskkill /IM ${clean(args[k + 1])}\` kills every ${clean(args[k + 1])} process`);
      if (/^[/-]{1,2}fi$/.test(f) && /^imagename$/i.test(args[k + 1] ?? '') && args.slice(k + 2, k + 4).some(protectedName)) return deny('a taskkill /FI IMAGENAME filter on node/claude');
      if (/^[/-]{1,2}pid$/.test(f)) { const p = pidHit(args[k + 1], pids); if (p) return deny(p); }
    }
    return null;
  }
  if (name === 'wmic') {
    return /\bdelete\b|terminate/i.test(args.join(' ')) && args.some((x) => protectedName(x.replace(/^name\s*=\s*/i, ''))) ? deny('`wmic process ... delete` by name') : null;
  }
  if (name === 'stop-process' || name === 'spps' || (name === 'kill' && args.some((a) => /^-(name|id|inputobject)$/i.test(a)))) {
    for (let k = 0; k < args.length; k++) {
      const f = args[k].toLowerCase();
      if (f === '-name' || f === '-n') {
        for (let j = k + 1; j < args.length && !args[j].startsWith('-'); j++) if (protectedName(args[j])) return deny(`\`Stop-Process -Name ${clean(args[j])}\` kills every ${clean(args[j])} process`);
      } else if (f === '-id') {
        for (let j = k + 1; j < args.length && !args[j].startsWith('-'); j++) { const p = pidHit(args[j], pids); if (p) return deny(p); }
      }
    }
    if (fed || subst) return deny('killing processes found by name (node/claude)');
    const pos = args.filter((a) => !a.startsWith('-')).find((a) => protectedName(a));
    if (pos) return deny(`Stop-Process on ${clean(pos)}`);
    return null;
  }
  if (name === 'pkill' || name === 'killall' || name === 'skill') {
    const full = args.some((a) => /^-[a-z]*f[a-z]*$/.test(a));
    const operands = args.filter((a) => !a.startsWith('-'));
    for (const o of operands) {
      if (protectedName(o) || (full && /node|claude|casa-runner|runner/i.test(o))) return deny(`\`${name} ${clean(o)}\` kills every matching process`);
    }
    return null;
  }
  if (name === 'kill-port' || name === 'fkill') return deny(`\`${name}\` kills whatever holds a port or name, runner included`);
  if (name === 'fuser') return args.some((a) => /^-[a-z]*k/.test(a)) ? deny('`fuser -k` kills whatever holds the port, the runner included if it is one of them') : null;
  if (name === 'kill') {
    let sig = true;
    for (const a of args) {
      if (/^-\w+$/.test(a) && sig && !/^-\d+$/.test(a)) continue;
      if (sig && /^-\d+$/.test(a)) { sig = false; continue; }   // the signal
      sig = false;
      if (/^-?\d+$/.test(a)) { const p = pidHit(a, pids); if (p) return deny(p); }
    }
    if (fed || subst) return deny('killing processes found by name (node/claude)');
  }
  return null;
}

function pidHit(v, pids) {
  const n = Number(clean(v ?? ''));
  if (!Number.isInteger(n)) return null;
  if (n === 0 || n === -1) return `pid ${n} signals every process you own`;
  if (pids.includes(Math.abs(n))) return `pid ${Math.abs(n)} is the casa runner or its supervisor/ancestor`;
  return null;
}

const RETRY_MS = 60_000;
let own = null;   // { pids, at, ok }: the runner's ancestry never changes while it runs, so a good answer is kept

/** The runner's ancestry, looked up once. While that fails: itself and its parent, said in the log, tried again after a minute. */
export async function ownAncestors({ log, lookup = ancestorPids, now = Date.now } = {}) {
  if (own?.ok || (own && !own.pending && now() - own.at < RETRY_MS)) return own.pids;
  if (own?.pending) return own.pending;
  const pending = Promise.resolve().then(lookup).then((pids) => { own = { pids, ok: true }; return pids; }, (e) => {
    log?.(`WARNING killguard: the runner's ancestor processes are unknown (${e.message}); only pids ${process.pid} and ${process.ppid} are guarded until the next try`);
    own = { pids: [process.pid, process.ppid], ok: false, at: now() };
    return own.pids;
  });
  own = { pending };
  return pending;
}
/** Tests only: forget the ancestry. */
export function resetOwnAncestors() { own = null; }

/**
 * The hook. `pids` lets tests pin the protected pids; the real run looks its
 * ancestry up at the first shell command (one PowerShell call on Windows).
 */
export function makeKillGuard({ log, pids } = {}) {
  const get = () => (typeof pids === 'function' ? pids() : pids ?? ownAncestors({ log }));
  return async (input = {}) => {
    const allow = { continue: true };
    if (!SHELL_TOOLS.has(input.tool_name)) return allow;
    const cmd = input.tool_input?.command;
    if (typeof cmd !== 'string') return allow;
    let reason;
    try { reason = judge(cmd, await get()); } catch (e) { log?.(`WARNING killguard: a command was not checked: ${e.message}`); return allow; }
    if (!reason) return allow;
    log?.(`killguard: denied ${input.tool_name}: ${cmd.replace(/\s+/g, ' ').slice(0, 200)}`);
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
  };
}
