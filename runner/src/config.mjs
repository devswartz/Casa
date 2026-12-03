/*
 * The runner's local, box-only config. Never committed: it names this
 * machine's directories and the paths of its two secrets.
 *
 * JSONC — `//` line comments are allowed, so the example can explain itself.
 * See runner.config.example.jsonc.
 */
import { readFileSync } from 'node:fs';
import { isAbsolute, normalize, relative } from 'node:path';
import { MODES } from './session.mjs';
import { ACCOUNT_NAME } from './accounts.mjs';

export function stripComments(text) {
  return String(text).split(/\r?\n/).filter((l) => !/^\s*\/\//.test(l)).join('\n');
}

export function parseConfig(text) {
  const c = JSON.parse(stripComments(text));
  const need = (k) => { if (!c[k]) throw new Error(`runner config: "${k}" is required`); return c[k]; };
  need('runner'); need('machine'); need('casa'); need('secretFile');
  const accounts = parseAccounts(c);
  if (!/^wss?:\/\//.test(c.casa)) throw new Error('runner config: "casa" must be a ws:// or wss:// URL');
  if (!Array.isArray(c.projects) || c.projects.length === 0) throw new Error('runner config: list at least one project');
  const seen = new Set();
  const projects = c.projects.map((p) => {
    if (!p?.name || !p?.path) throw new Error('runner config: each project needs a name and a path');
    if (!isAbsolute(p.path)) throw new Error(`runner config: project ${p.name} path must be absolute`);
    if (seen.has(p.name)) throw new Error(`runner config: duplicate project name ${p.name}`);
    seen.add(p.name);
    return { name: String(p.name), path: normalize(p.path) };
  });
  if (c.defaultMode != null && !MODES.includes(c.defaultMode)) throw new Error(`runner config: "defaultMode" must be one of ${MODES.join(', ')}`);
  if (c.handoffDir && !isAbsolute(String(c.handoffDir))) throw new Error('runner config: "handoffDir" must be absolute');
  if (c.worktreeRoot && !isAbsolute(String(c.worktreeRoot))) throw new Error('runner config: "worktreeRoot" must be absolute');
  if (c.projectRoots != null && (!Array.isArray(c.projectRoots) || !c.projectRoots.every((r) => typeof r === 'string' && isAbsolute(r)))) throw new Error('runner config: "projectRoots" must be a list of absolute paths');
  return {
    runner: String(c.runner),
    // The DEFAULT account: managers and phone sessions run on it, and casa
    // pins it per runner. `accounts` lists every account this machine has a
    // token for (the default first); workers are routed among them.
    account: accounts[0].name,
    accounts,
    machine: String(c.machine),
    casa: String(c.casa),
    secretFile: String(c.secretFile),
    tokenFile: accounts[0].tokenFile,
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
    scanStateFile: c.scanStateFile ? String(c.scanStateFile) : null,
    scanIntervalSec: Number.isFinite(c.scanIntervalSec) && c.scanIntervalSec >= 2 ? c.scanIntervalSec : 15,
    // Manager/worker teams (src/team.mjs). Worktrees live in a runner-owned
    // directory, never inside a project; both default beside the config file.
    teams: c.teams !== false,
    worktreeRoot: c.worktreeRoot ? normalize(String(c.worktreeRoot)) : null,
    teamStateFile: c.teamStateFile ? String(c.teamStateFile) : null,
    teamLimits: teamLimits(c.teamLimits),
    // The Hand off procedure (src/handoff.mjs): documents land here, on the
    // machine a session is handed TO. Default: ~/handoffs (main.mjs).
    handoffDir: c.handoffDir ? normalize(String(c.handoffDir)) : null,
    // Auto-resume after a usage limit (src/autoresume.mjs): at most this many
    // per session per 24 h (default 3); its state beside the config file.
    autoResumeCap: Number.isInteger(c.autoResumeCap) && c.autoResumeCap >= 0 ? c.autoResumeCap : 3,
    resumeStateFile: c.resumeStateFile ? String(c.resumeStateFile) : null,
  };
}

/**
 * The accounts, default first. The old single-account form
 * (`account` + `tokenFile`) is a one-entry list. With `accounts`, `account`
 * names the default (else the first entry is), and a top-level `tokenFile`
 * is not needed.
 */
export function parseAccounts(c) {
  let list;
  if (c.accounts != null) {
    if (!Array.isArray(c.accounts) || !c.accounts.length) throw new Error('runner config: "accounts" must be a non-empty list');
    list = c.accounts.map((a) => {
      if (!a?.name || !a?.tokenFile) throw new Error('runner config: each account needs a name and a tokenFile');
      return { name: String(a.name), tokenFile: String(a.tokenFile), ...(a.allowSharedReset === true ? { allowSharedReset: true } : {}) };
    });
    if (c.account != null && !list.some((a) => a.name === String(c.account))) throw new Error(`runner config: the default "account" ${c.account} is not in "accounts"`);
    checkAccounts(list);
    if (c.tokenFile != null && c.account == null) throw new Error('runner config: with "accounts", give each account its own tokenFile (and "account" for the default), not a top-level "tokenFile"');
    if (c.tokenFile != null) {
      const d = list.find((a) => a.name === String(c.account));
      if (d.tokenFile !== String(c.tokenFile)) throw new Error(`runner config: top-level "tokenFile" disagrees with account ${d.name}'s`);
    }
    checkAccounts(list);
    const def = c.account != null ? String(c.account) : list[0].name;
    return [list.find((a) => a.name === def), ...list.filter((a) => a.name !== def)];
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

/** Only known, positive, finite numbers; anything else falls back to the default. */
function teamLimits(t) {
  const out = {};
  for (const k of ['maxDepth', 'maxWorkers', 'budgetMinutes', 'budgetUnits']) {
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
