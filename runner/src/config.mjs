/*
 * The runner's local, box-only config. Never committed: it names this
 * machine's directories and the paths of its two secrets.
 *
 * JSONC — `//` line comments are allowed, so the example can explain itself.
 * See runner.config.example.jsonc.
 */
import { readFileSync } from 'node:fs';
import { isAbsolute, normalize, relative } from 'node:path';
import { stripJsonc } from './jsonc.mjs';
import { MODES } from './session.mjs';
import { ACCOUNT_NAME } from './accounts.mjs';

export function stripComments(text) {
  return String(text).split(/\r?\n/).filter((l) => !/^\s*\/\//.test(l)).join('\n');
}

export function parseConfig(text) {
  const c = JSON.parse(stripJsonc(text));
  const need = (k) => { if (!c[k]) throw new Error(`runner config: "${k}" is required`); return c[k]; };
  need('runner'); need('machine'); need('casa'); need('secretFile');
  const deprecated = [];
  const accounts = parseAccounts(c, deprecated);
  if (!/^wss?:\/\//.test(c.casa)) throw new Error('runner config: "casa" must be a ws:// or wss:// URL');
  // Optional fallback URL(s), tried in order when "casa" cannot be reached
  // (src/link.mjs). ct105: LAN primary, the public tunnel as fallback.
  const casaFallback = c.casaFallback == null ? [] : [].concat(c.casaFallback);
  for (const u of casaFallback) if (typeof u !== 'string' || !/^wss?:\/\//.test(u)) throw new Error('runner config: "casaFallback" must be a ws:// or wss:// URL or a list of them');
  if (!Array.isArray(c.projects) || c.projects.length === 0) throw new Error('runner config: list at least one project');
  const seen = new Set();
  const projectLimits = {};
  // Projects whose worktrees are made without downloading LFS content (src/worktree.mjs addWorktree).
  const lfsSkip = [];
  const projects = c.projects.map((p) => {
    if (!p?.name || !p?.path) throw new Error('runner config: each project needs a name and a path');
    if (!isAbsolute(p.path)) throw new Error(`runner config: project ${p.name} path must be absolute`);
    if (seen.has(p.name)) throw new Error(`runner config: duplicate project name ${p.name}`);
    seen.add(p.name);
    if (p.teamLimits != null) projectLimits[String(p.name)] = teamLimits(p.teamLimits, `project ${p.name} teamLimits`);
    if (p.lfs != null && p.lfs !== 'skip' && p.lfs !== 'full') throw new Error(`runner config: project ${p.name} "lfs" must be "full" or "skip"`);
    if (p.lfs === 'skip') lfsSkip.push(normalize(p.path));
    return { name: String(p.name), path: normalize(p.path) };
  });
  if (c.defaultMode != null && !MODES.includes(c.defaultMode)) throw new Error(`runner config: "defaultMode" must be one of ${MODES.join(', ')}`);
  if (c.handoffDir && !isAbsolute(String(c.handoffDir))) throw new Error('runner config: "handoffDir" must be absolute');
  if (c.worktreeRoot && !isAbsolute(String(c.worktreeRoot))) throw new Error('runner config: "worktreeRoot" must be absolute');
  if (c.projectRoots != null && (!Array.isArray(c.projectRoots) || !c.projectRoots.every((r) => typeof r === 'string' && isAbsolute(r)))) throw new Error('runner config: "projectRoots" must be a list of absolute paths');
  return {
    runner: String(c.runner),
    // Every account this machine has a token for. There is NO default
    // (Devon, 2026-12-04): every session is routed by availability
    // (src/accounts.mjs); the order here means nothing.
    accounts,
    // Only for a casa that predates several accounts (runner.mjs `legacy`):
    // the deprecated "account" when given, else the first account.
    legacyAccount: c.account != null && accounts.some((a) => a.name === String(c.account)) ? String(c.account) : accounts[0].name,
    // One line each for main.mjs to log; never an error.
    deprecated,
    machine: String(c.machine),
    casa: String(c.casa),
    casaFallback: casaFallback.map(String),
    secretFile: String(c.secretFile),
    accountStateFile: c.accountStateFile ? String(c.accountStateFile) : null,
    tz: c.tz ? String(c.tz) : 'America/Chicago',
    configDir: c.configDir ? String(c.configDir) : null,
    projects,
    // Where casa may add a project live (src/projects.mjs), besides the
    // runner user's home folder, which is always allowed.
    projectRoots: (c.projectRoots ?? []).map((r) => normalize(r)),
    idleMinutes: Number.isFinite(c.idleMinutes) ? c.idleMinutes : 20,
    maxFileMB: Number.isFinite(c.maxFileMB) ? c.maxFileMB : 25,
    uploadDir: c.uploadDir ? String(c.uploadDir) : '.casa-uploads',
    // Overrides casa's own default permission mode (CASA_CLAUDE_DEFAULT_MODE,
    // itself bypassPermissions) for NEW sessions on this machine. null = casa's.
    defaultMode: c.defaultMode ?? null,
    extraEnv: c.extraEnv && typeof c.extraEnv === 'object' ? c.extraEnv : {},
    // The usage scanner (src/scanner.mjs): on unless turned off. Its offsets
    // persist beside the config file unless scanStateFile says otherwise.
    scan: c.scan !== false,
    // Hold a Windows PC awake while any manager session is open or resumable (src/awake.mjs). Default on.
    keepAwakeManagers: c.keepAwakeManagers !== false,
    // ...and while a harness or ComfyUI job runs or waits on this PC (local /v1/lock, /v1/jobs, /queue polled every 30 s). Default on.
    keepAwakeJobs: c.keepAwakeJobs !== false,
    // A turn with no tool in flight, no background task and nothing from Claude Code for this long is dead: it stops holding the PC (said in the session). 0 = never.
    keepAwakeStallMinutes: Number.isFinite(c.keepAwakeStallMinutes) && c.keepAwakeStallMinutes >= 0 ? c.keepAwakeStallMinutes : 30,
    scanStateFile: c.scanStateFile ? String(c.scanStateFile) : null,
    scanIntervalSec: Number.isFinite(c.scanIntervalSec) && c.scanIntervalSec >= 2 ? c.scanIntervalSec : 15,
    // Manager/worker teams (src/team.mjs). Worktrees live in a runner-owned
    // directory, never inside a project; both default beside the config file.
    teams: c.teams !== false,
    worktreeRoot: c.worktreeRoot ? normalize(String(c.worktreeRoot)) : null,
    teamStateFile: c.teamStateFile ? String(c.teamStateFile) : null,
    teamLimits: teamLimits(c.teamLimits),
    // Git time limits (src/worktree.mjs gitTimeouts): re-read from the file at each git call, so no restart. null = default.
    gitTimeoutSeconds: seconds(c, 'gitTimeoutSeconds'),
    worktreeAddTimeoutSeconds: seconds(c, 'worktreeAddTimeoutSeconds'),
    // Per-project overrides of teamLimits (a project entry's own "teamLimits"), by project name. Kept off the project objects: those are advertised to casa.
    projectLimits,
    lfsSkip,
    // LIVE per-project limits set from casa (op project_limits, src/projects.mjs): their own file, never this one. Default beside it (main.mjs).
    projectLimitsFile: c.projectLimitsFile ? String(c.projectLimitsFile) : null,
    // The Hand off procedure (src/handoff.mjs): documents land here, on the
    // machine a session is handed TO. Default: ~/handoffs (main.mjs).
    handoffDir: c.handoffDir ? normalize(String(c.handoffDir)) : null,
    // Auto-resume after a usage limit (src/autoresume.mjs): at most this many
    // per session per 24 h (default 3); its state beside the config file.
    autoResumeCap: Number.isInteger(c.autoResumeCap) && c.autoResumeCap >= 0 ? c.autoResumeCap : 3,
    resumeStateFile: c.resumeStateFile ? String(c.resumeStateFile) : null,
    // Disk hygiene (src/hygiene.mjs). "janitor": off|dry|on (env
    // CASA_RUNNER_JANITOR wins); "minFreeGB": the floor below which new
    // sessions and workers are refused (env CASA_RUNNER_MIN_FREE_GB wins;
    // default max(20 GB, 8% of the volume)); "criticalFreeGB" (default 5):
    // every live manager is warned once.
    janitor: c.janitor != null ? String(c.janitor) : null,
    minFreeGB: Number.isFinite(c.minFreeGB) && c.minFreeGB >= 0 ? c.minFreeGB : null,
    criticalFreeGB: Number.isFinite(c.criticalFreeGB) && c.criticalFreeGB >= 0 ? c.criticalFreeGB : null,
    // Worker processes (src/procguard.mjs, src/heavy.mjs). "workerPriority":
    // normal|belownormal|low (env CASA_RUNNER_WORKER_PRIORITY wins; default
    // belownormal). "heavySlots": heavy runs at once on this machine (env
    // CASA_RUNNER_HEAVY_SLOTS; default max(1, cpus/4); 0 = no heavy guard).
    // "heavyWaitSeconds" (env CASA_RUNNER_HEAVY_WAIT_SECONDS; default 90).
    // "heavyDir": the slot lock files (default heavy-slots/ beside this file).
    workerPriority: c.workerPriority != null ? String(c.workerPriority) : null,
    heavySlots: c.heavySlots ?? null,
    heavyWaitSeconds: c.heavyWaitSeconds ?? null,
    heavyDir: c.heavyDir ? normalize(String(c.heavyDir)) : null,
    // Memory caps (src/memcap.mjs; Linux with systemd --user only): every
    // session in its own scope, media jobs in their own. Read by memcapConfig;
    // absent = the defaults (worker/manager Max 40 % of RAM, High Max - 2 GB;
    // job Max 30 %). Env CASA_RUNNER_MEMCAP=off|on wins over "enabled".
    memoryCaps: c.memoryCaps && typeof c.memoryCaps === 'object' ? c.memoryCaps : null,
    // Context control (src/context.mjs; README "Context control"):
    // { workerAt, managerAt, phoneAt, nudgeAt, nudgeEvery } in tokens, 0 =
    // Claude Code's default / never. Env CASA_COMPACT_* / CASA_MANAGER_NUDGE_* win.
    compact: c.compact && typeof c.compact === 'object' ? c.compact : null,
  };
}

/**
 * The accounts, in config order (which means nothing: no default). The old
 * single-account form (`account` + `tokenFile`) is a one-entry list. With
 * `accounts`, an `account` key (it named the default, before 2026-12-04) and
 * a matching top-level `tokenFile` are IGNORED with a deprecation line pushed
 * on `deprecated`, so an old config still loads.
 */
export function parseAccounts(c, deprecated = []) {
  let list;
  if (c.accounts != null) {
    if (!Array.isArray(c.accounts) || !c.accounts.length) throw new Error('runner config: "accounts" must be a non-empty list');
    list = c.accounts.map((a) => {
      if (!a?.name || !a?.tokenFile) throw new Error('runner config: each account needs a name and a tokenFile');
      return { name: String(a.name), tokenFile: String(a.tokenFile), ...(a.allowSharedReset === true ? { allowSharedReset: true } : {}), ...(a.fiveHourLimit === false ? { fiveHourLimit: false } : {}) };
    });
    checkAccounts(list);
    if (c.account != null) deprecated.push(`runner config: "account": ${JSON.stringify(String(c.account)).slice(0, 40)} is deprecated and ignored: there is no default account, every session is picked by availability (remove the key)`);
    if (c.tokenFile != null) {
      if (!list.some((a) => a.tokenFile === String(c.tokenFile))) throw new Error('runner config: with "accounts", give each account its own tokenFile, not a top-level "tokenFile"');
      deprecated.push('runner config: top-level "tokenFile" is ignored with "accounts" (remove it)');
    }
    return list;
  }
  if (!c.account) throw new Error('runner config: "account" is required');
  if (!c.tokenFile) throw new Error('runner config: "tokenFile" is required');
  list = [{ name: String(c.account), tokenFile: String(c.tokenFile) }];
  checkAccounts(list);
  return list;
}

function checkAccounts(list) {
  const names = new Set();
  const files = new Set();
  for (const a of list) {
    if (!ACCOUNT_NAME.test(a.name)) throw new Error(`runner config: account name ${a.name} must be lowercase letters, digits and dashes`);
    if (names.has(a.name)) throw new Error(`runner config: duplicate account ${a.name}`);
    if (files.has(a.tokenFile)) throw new Error(`runner config: two accounts share the token file ${a.tokenFile}`);
    names.add(a.name); files.add(a.tokenFile);
  }
}

/** An optional time limit in seconds a timer can hold; a bad one fails loudly. */
function seconds(c, key) {
  const v = c[key];
  if (v == null) return null;
  if (!Number.isFinite(v) || v < 1 || v > 2_147_483) throw new Error(`runner config: "${key}" must be a number of seconds from 1 to 2147483`);
  return v;
}

/** Only known, positive, finite numbers; anything else falls back to the default. A project's own block must be an object (a typo fails loudly). */
function teamLimits(t, what) {
  if (what && (!t || typeof t !== 'object' || Array.isArray(t))) throw new Error(`runner config: ${what} must be an object`);
  const out = {};
  for (const k of ['maxDepth', 'maxWorkers', 'selfMax', 'budgetMinutes', 'budgetUnits']) {
    const v = t?.[k];
    if (Number.isFinite(v) && v > 0) out[k] = v;
  }
  return out;
}

export function loadConfig(path) {
  return parseConfig(readFileSync(path, 'utf8'));
}

/** Is `dir` one of the advertised projects, or inside one? */
export function withinProjects(dir, projects) {
  const d = normalize(String(dir));
  return projects.some((p) => {
    const r = relative(p.path, d);
    return r === '' || (!r.startsWith('..') && !isAbsolute(r));
  });
}

export function readSecret(path) {
  const s = readFileSync(path, 'utf8').trim();
  if (s.length < 32) throw new Error(`runner secret in ${path} is shorter than 32 characters`);
  return s;
}
