/*
 * The runner host: owns this machine's sessions and answers casa's requests.
 *
 * Everything with a side effect is injected (the SDK, zod, the link, the file
 * reads), so test/runner.test.mjs drives the whole request surface with fakes.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { appendFileSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { buildSdkEnv, checkAccount, checkInit } from './safety.mjs';
import { MODES, RunnerSession } from './session.mjs';
import { classify, listProjectSessions, liveRegistry, lookupOptions, tagTranscripts, transcriptFolders } from './external.mjs';
import { normalizeStored } from './normalize.mjs';
import { withinProjects, loadConfig } from './config.mjs';
import { APPROVAL_CEILINGS, APPROVAL_HOURS, addProject, applyLimits, checkLimits, checkProject, loadLimits, mergeLimits, saveLimits } from './projects.mjs';
import { listDirs, makeDir } from './browse.mjs';
import { ACTIVE, DEFAULT_MANAGER_MODEL, MANAGER_MODE, PAUSE_DETAIL, Team, TEAM_DEFAULTS, textOfContent } from './team.mjs';
import { Worktrees, slug as wtSlug, gitTimeouts } from './worktree.mjs';
import { worktreeLock } from './repofiles.mjs';
import { AGGRESSIVE_GAP_MS, DISK_TICK_MS, CLEANUP_DIR, DiskGuard, FINISHED, JANITOR_START_DELAY_MS, Janitor, fmtGB, hygieneTiming, janitorMode, releaseWorktree } from './hygiene.mjs';
import { digest, gitState, saveDoc } from './handoff.mjs';
import { HeavyGuard, HeavySlots, heavyConfig } from './heavy.mjs';
import { MemCaps, MemGuard, memcapConfig } from './memcap.mjs';
import { LoadMonitor } from './load.mjs';
import { ancestorsIn, listProcesses, makeSpawner, pickVictims, reapWorker, workerPriority } from './procguard.mjs';
import { spawnCounter } from './spawns.mjs';
import { samePath } from './worktree.mjs';
import { AccountBook } from './accounts.mjs';
import { overageOf, windowsOf } from './normalize.mjs';
import { EXIT_UPDATED, UpdateRefused } from './update.mjs';
import { probeHost, sendWake } from './wake.mjs';
import { comfyCall, generateImage, runWorkflow, imageStatus } from './comfy.mjs';
import { wakePc } from './wakepc.mjs';
import { machineLock } from './machine-lock.mjs';
import { harnessCall, HARNESS_TOOLS } from './harness.mjs';
import { LONG_HOLD_MS, sessionWork } from './awake.mjs';
import { compactAtFor, compactEnv, contextConfig, kTok, kindOf } from './context.mjs';
import { AutoResume, CONTINUE_TEXT, SWITCH_TEXT } from './autoresume.mjs';
import { saveToLibrary, libraryList, libraryGet, libraryDelete, libraryShare, libraryRevoke } from './library-save.mjs';
import { LOCK_SCRIPT_SRC, VaultRelay, installCli, sessionVaultEnv, vaultAdd, vaultSearch } from './vault.mjs';

/**
 * Feature flags this runner speaks beyond protocol v1 (sent in hello).
 * `team1` only while teams are on; `handoff1` always (the Hand off procedure's
 * ops: git_state, handoff_save, transcript_digest, handoff_team, and `bare`
 * on start). `accounts1`: several accounts on one machine (src/accounts.mjs):
 * the `accounts` frame and op `worker_account`, and `usage` frames for any of
 * them — sent only to a casa that welcomed `accounts1`.
 *
 * `retire1`: ops `stop_manager` (stop a top manager, its active workers, and
 * mark the team retired so nothing resumes it) and `unretire`; the `account`
 * event names the account a session runs on (`name`). (A message from casa
 * once ended an in-flight wait_for_workers; there is no blocking wait now.)
 *
 * `update1` (only when an Updater is wired in, src/update.mjs): op
 * `self_update {force?}` and ephemeral `update` progress frames; the hello's
 * `code` names this checkout's commit.
 *
 * `wake1`: op `wake {mac, broadcast, ip?}` sends a Wake-on-LAN magic packet
 * for a sleeping machine casa cannot reach (src/wake.mjs).
 * `probe1`: op `probe {ip, ports?}` says whether that machine's OS answers TCP
 * on the LAN (awake but no runner vs asleep/off; src/wake.mjs).
 * `comfy1`: op `comfy {method, path, json?}` calls the ComfyUI on this machine
 * at 127.0.0.1:8188 for casa's image generator (src/comfy.mjs, allowed routes only).
 * `harness1`: op `harness {method, path, json?, body_b64?, timeout_ms?}` calls
 * harnessd on this machine at 127.0.0.1:8189 with its local token
 * (CASA_HARNESS_TOKEN_FILE) for casa's image & 3D harness (src/harness.mjs,
 * allow-listed calls only, 8 MB chunks). Always listed: with no daemon every
 * call answers the plain reason.
 *
 * `projects1` (only when the runner knows its config file's path): op
 * `add_project {name, path}` adds a project live, written to the config file
 * (src/projects.mjs); the reply and a `projects` frame (to a casa that
 * welcomed `projects1`) carry the new list.
 *
 * `browse1`: op `list_dirs {path?}` names the sub-folders of one folder under
 * the user's home (or a configured projectRoot), for the New project folder
 * picker (src/browse.mjs).
 *
 * `mkdir1`: op `make_dir {parent, name}` creates one empty folder inside a
 * folder list_dirs may show (same roots, never inside the runner's own
 * folders, never over anything that exists) and answers with its listing.
 *
 * `resume1`: a session whose turn ended on the usage limit is resumed by
 * itself after the reset (src/autoresume.mjs); its stream carries
 * `autoresume` events, and op `autoresume_cancel {sid}` turns it off.
 *
 * `drain1`: op `drain {on, update?}`. While on, NEW top-level sessions
 * (`start`) and new workers (start_worker) are refused with
 * `runner_draining: …`; sends into existing sessions go on as usual. With
 * `update`, the first moment no session is mid-turn the runner runs
 * self_update {force} in the same synchronous step. The hello's `drain` and
 * `drain` frames (to a casa that welcomed `drain1`) carry the state. Held in
 * memory only: a restart clears it.
 *
 * `pause1` (only with an updater): op `pause {on, update, minutes?, by}`, the
 * gentler "Update when idle". Every session mid-turn is told (a queued
 * message, never an interrupt) to commit, note its state and end its turn;
 * nothing is refused. The update runs at the FIRST moment no session is
 * mid-turn, or at the deadline, when the ones still mid-turn are stopped at a
 * safe point (the running tool call may finish, up to PAUSE_GRACE_MS) and
 * resumed after the restart. The hello's `pause` and `pause` frames (to a
 * casa that welcomed `pause1`) carry the state. Held in memory only.
 *
 * `limits1` (only with a live limits file, config `projectLimitsFile`): op
 * `project_limits {name, limits}` sets a project's team limits live
 * (src/projects.mjs); the hello's `project_limits` lists every project's.
 *
 * `disk1`: disk hygiene (src/hygiene.mjs). The hello's `disk` (free space on
 * the volumes holding the worktree root and the runner's data, the floor,
 * state ok|low|critical|unknown, the refusal) and `worktrees` (bytes and
 * count per project under the worktree root, the janitor's mode and last
 * run); `disk` frames (to a casa that welcomed `disk1`) carry both after
 * every measurement. Below the floor new sessions and workers are refused.
 */
export const RUNNER_FEATURES = Object.freeze(['team1', 'handoff1', 'accounts1', 'retire1', 'update1', 'wake1', 'probe1', 'projects1', 'browse1', 'resume1', 'mkdir1', 'comfy1', 'harness1', 'drain1', 'limits1', 'pause1', 'disk1', 'lost1', 'rworker1', 'rwonce1']);

/** A team node in one of these is finished or put away: an auto-resume never wakes it. */
/** main.mjs waits this long after start-up before resuming the workers the last process lost. */
export const RESTART_RESUME_DELAY_MS = 15_000;
export const NO_RESUME_STATES = Object.freeze(['stopped', 'rotated', 'rotating', 'done', 'failed', 'blocked']);

/** The usage check's whole session: one Haiku turn, no tools, no settings, not persisted. */
export const PROBE_PROMPT = 'Reply with the single word OK.';
export const PROBE_TIMEOUT_MS = 90_000;
/** A new phone session or manager waits at most this long for stale accounts' usage checks before it picks its account. */
export const PICK_WAIT_MS = 20_000;
/** How often the runner looks for a token file that appeared or changed. */
export const ACCOUNT_TICK_MS = 60_000;

/**
 * The throwaway session that writes a terminal session's handoff from its
 * transcript: no tools at all (the SDK's `tools: []`), no show_user, nothing
 * to approve. Its whole input is the prompt casa sends.
 */
export const WRITER_APPEND = 'You are a short-lived helper started by casa (Devon\'s home app) to write a handoff document from another session\'s transcript, which is in the prompt. You have no tools. Answer only from the transcript; never invent facts; mark anything uncertain as unverified.';
export const WRITER_EXTRAS = Object.freeze({ tools: [], allowedTools: [], builtins: [], disallowedTools: [], systemAppend: WRITER_APPEND, keepBase: false, hidesShowUser: true });

/** git's environment: a locale, a home for its config, a PATH. No secrets. */
export function gitEnv(parent) {
  const env = {};
  for (const k of ['PATH', 'Path', 'HOME', 'LANG', 'LC_ALL', 'USER', 'LOGNAME', 'TMPDIR', 'SystemRoot', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'ComSpec', 'PATHEXT', 'HOMEDRIVE', 'HOMEPATH']) {
    if (parent[k]) env[k] = String(parent[k]);
  }
  env.GIT_TERMINAL_PROMPT = '0';
  return env;
}

export const VERSION = '0.1.0';

/**
 * A session in one of these is in the middle of a turn: closing it would cut
 * off a reply the model is writing. An update never does (see selfUpdate).
 */
export const MID_TURN = Object.freeze(['starting', 'running', 'waiting']);

/**
 * The refusal while an update is in flight. casa recognises it (and an older
 * runner's "updating itself") as RETRYABLE: it holds the message and delivers
 * it when this runner says hello again.
 */
export const UPDATING_ERROR = 'runner_updating: this runner is updating itself; casa will deliver this when it is back';
export class UpdatingError extends Error { constructor() { super(UPDATING_ERROR); this.code = 'runner_updating'; } }

/**
 * The refusal of a NEW session or worker while the runner drains (op drain).
 * A manager reads it from start_worker verbatim; casa treats it as "not now".
 */
export const DRAINING_ERROR = 'runner_draining: this runner is draining for an update and starts no new sessions or workers until it has restarted; existing sessions carry on';
export class DrainingError extends Error { constructor() { super(DRAINING_ERROR); this.code = 'runner_draining'; } }
/** While draining with update, how often the runner re-checks for the idle moment besides every status change. */
export const DRAIN_POLL_MS = 2_000;

/** Op pause (pause1): the default and the bounds of the wait before the update goes in anyway, in minutes. */
export const PAUSE_DEFAULT_MIN = 10;
export const PAUSE_MAX_MIN = 120;
/** At the deadline, how long a session's running tool call may take to finish before its turn is stopped. */
export const PAUSE_GRACE_MS = 30_000;
/** Why a session or worker was stopped at a pause's deadline (team.mjs PAUSE_DETAIL). */
export const PAUSE_REASON = PAUSE_DETAIL;
/** What every session mid-turn reads when a pause starts (and any that starts a turn during it). */
export function pauseNotice(mins) {
  return `[runner update] The runner updates in ~${Math.max(1, Math.round(mins))} min. Commit and push your work-in-progress, write down your state, `
    + 'and end your turn when you reach a safe point. You will be resumed automatically afterwards.';
}
/** A worker or session that STARTED during the pause: it may work, and is stopped and resumed like any other if still running at the deadline. */
export function pauseYoungNotice(mins) {
  return `[runner update] The runner updates in ~${Math.max(1, Math.round(mins))} min. Start your task as usual and commit as you go: if you are still `
    + 'working then, your turn is stopped at a safe point and you are resumed automatically afterwards.';
}
/** A manager or session whose turn a pause's deadline stopped, resumed after the restart. */
export function pauseResumeText(at) {
  return `[runner update] The casa runner on this machine updated${at ? ` (${new Date(at).toISOString()})` : ''}; your turn was stopped at a safe point for it `
    + `(${PAUSE_REASON}). You have been resumed automatically: continue where you left off. Background jobs and shells you had started are gone; `
    + 'check the current state first (git status, files) and do not redo steps that are already finished.';
}
/** A refusal while a drain or a pause is already under way. */
const PAUSE_DRAIN_CLASH = 'a drain is on for this runner; cancel it first (drain {on:false})';
const DRAIN_PAUSE_CLASH = 'a pause for an update is on for this runner; cancel it first (pause {on:false})';

/** How long an update waits for casa to ack every queued event before the tree changes, and before it exits. */
export const FLUSH_MS = 10_000;

/** While draining, a heartbeat `update` frame this often: casa reads 20 min of silence as a failed update. */
export const DRAIN_TICK_MS = 5 * 60_000;
/** A turn still running after this is named as overdue in the update status. It is never interrupted. */
export const DRAIN_WARN_MS = 45 * 60_000;

/** A file name safe to write: no separators, no leading dots, bounded. */
export function safeName(name) {
  const base = basename(String(name ?? '')).replace(/[^\w.\- ()]+/g, '_').replace(/^\.+/, '').slice(0, 120);
  return base || 'upload';
}

export class Runner {
  /**
   * @param {object} o
   * @param {object} o.config      parsed runner config
   * @param {object} o.sdk         the Agent SDK module (or a fake)
   * @param {object} o.z           zod
   * @param {object} o.link        a Link (or a fake with sendDurable/send/on)
   * @param {(account?: string) => string} o.readToken   the account's token (the name is required: there is no default account)
   * @param {Record<string,string|undefined>} o.parentEnv   the runner's own env, read-only; sessions' env is built from it
   * @param {Record<string,string|undefined>} [o.gitParentEnv]   the same with the PATH for the runner's own git (src/gitexe.mjs); default parentEnv
   * @param {string} [o.sdkVersion]
   * @param {(m:string) => void} [o.log]
   * @param {import('./update.mjs').Updater} [o.updater]   remote self-update (feature update1)
   * @param {object} [o.code]       this checkout's commit (Updater.version()), for the hello
   * @param {(code:number) => void} [o.exit]   ends the process after an update; the supervisor restarts it
   * @param {string} [o.configPath]   the config file, for add_project (feature projects1)
   * @param {{base: string, auth: string}} [o.casaHttp]   casa's https origin and this runner's bearer, for save_to_library
   * @param {(node, args, signal) => Promise<{text:string}>} [o.saveToLibrary]   replaces the HTTPS save (tests)
   * @param {{update: (busy: boolean) => void}} [o.awake]   keeps the PC awake while a session works (src/awake.mjs; Windows only)
   */
  constructor(o) {
    this.o = o;
    this.c = o.config;
    this.sessions = new Map();
    this.fault = null;
    this.usage = null;
    this.models = [];
    this.commands = [];
    this.log = o.log ?? ((m) => console.log(`[runner] ${m}`));
    this.configDir = this.c.configDir ?? join(o.parentEnv.HOME ?? homedir(), '.claude');
    this.casaFeatures = [];
    this.bare = new Set();   // writer sessions: no tools, now and at every resume
    this.code = o.code ?? null;
    this.updating = null;    // the self_update in flight: nothing new starts meanwhile
    this.draining = null;    // {since}: the update waits for turns to end; each session closes as its turn ends
    // Op drain (drain1): {since, update, by, timer, key}. Refuses new sessions and workers; never persisted.
    this.drainState = null;
    this.drainError = null;  // why the last drain ended without an update (refused), for the hello
    // Op pause (pause1): {since, deadline, minutes, by, timer, poll, key, told, known}. Nothing refused; never persisted.
    this.pauseState = null;
    // The update a pause started: {reason, by, told, stopping, entries, queued}, until the exit or endUpdate.
    this.pauseRun = null;
    this.pauseError = null;  // why the last pause ended without an update (refused), for the hello
    // Managers and sessions a pause's deadline stopped mid-turn: resumed by the next process.
    this.pausedPath = (this.c.teamStateFile ?? this.c.resumeStateFile) ? `${String(this.c.teamStateFile ?? this.c.resumeStateFile).replace(/\.json$/, '')}-paused.json` : null;
    // Live per-project team limits (limits1, src/projects.mjs), from their own file, never config.jsonc.
    this.liveLimits = {};
    this.limitsError = null;
    if (this.c.projectLimitsFile) {
      try { this.liveLimits = loadLimits(this.c.projectLimitsFile); } catch (e) {
        this.limitsError = e.message;
        (o.log ?? ((m) => console.log(`[runner] ${m}`)))(`live project limits NOT loaded: ${e.message}`);
      }
    }
    // A manager's "[team]" delivery that arrived while updating: kept on disk, delivered by the next process (deliverHeld).
    this.heldPath = this.c.teamStateFile ? `${String(this.c.teamStateFile).replace(/\.json$/, '')}-held.json` : null;
    const accounts = this.c.accounts ?? [{ name: this.c.account, tokenFile: this.c.tokenFile }];
    // NOT a default (Devon, 2026-12-04: "No PC should have a default -
    // accounts should be picked by availability"). Only what a casa that
    // predates accounts1 needs: it files everything under this one account,
    // and before 2026-12-04 it also checked it in the hello. Every session is
    // routed by availability (src/accounts.mjs) whenever casa speaks accounts1.
    this.legacy = this.c.legacyAccount ?? this.c.account ?? accounts[0].name;
    this.book = new AccountBook({
      accounts,
      readToken: (name) => this.o.readToken(name),
      statePath: this.c.accountStateFile ?? null,
      probe: (name) => (this.o.probeAccount ?? ((n) => this.probeAccount(n)))(name),
      now: this.o.now,
      tz: this.c.tz,
      log: this.log,
      changed: () => this.sendAccounts(),
      // Demand for the router: sessions mid-turn on each account right now.
      busy: (name) => [...(this.sessions?.values() ?? [])].filter((s) => (s.o.account ?? this.legacy) === name && MID_TURN.includes(s.status)).length,
    });
    this.resumer = new AutoResume({
      statePath: this.c.resumeStateFile ?? null,
      now: this.o.now, random: this.o.random, cap: this.c.autoResumeCap,
      emit: (sid, e) => this.emitFor(sid)(e),
      check: (e) => this.resumeCheck(e),
      resume: (e) => this.resumeNow(e),
      elsewhere: (e) => this.switchTarget(e.account ?? this.legacy),
      log: this.log,
    });
    o.link.on('frame', (f) => { if (f.type === 'req') this.onRequest(f); else if (f.type === 'project_msg_result') this.team?.projectResult(f);
      // rworker1: start_worker {machine} (team.mjs "workers elsewhere").
      else if (f.type === 'remote_worker_result') this.team?.remoteResult(f);
      else if (f.type === 'remote_team') this.team?.remoteIn(f); });
    o.link.on('ready', (w) => {
      this.casaFeatures = Array.isArray(w?.features) ? w.features.map(String) : [];
      this.sendAccounts();
      // Every account checked once at start-up (later readies: only changed tokens).
      if (this.o.checkAccountsOnReady !== false) this.checkAccounts();
    });
    // Context control (src/context.mjs): where each kind of session compacts,
    // and when a manager is told its context is large.
    this.ctxCfg = contextConfig(this.o.parentEnv, this.c, (m) => this.log(`WARNING ${m}`));
    this.log(`context: workers compact at ${this.ctxCfg.workerAt ? kTok(this.ctxCfg.workerAt) : 'Claude Code default'}, managers at ${this.ctxCfg.managerAt ? kTok(this.ctxCfg.managerAt) : 'Claude Code default'}, phone sessions at ${this.ctxCfg.phoneAt ? kTok(this.ctxCfg.phoneAt) : 'Claude Code default'}; managers nudged ${this.ctxCfg.nudgeAt ? `from ${kTok(this.ctxCfg.nudgeAt)}, every ${kTok(this.ctxCfg.nudgeEvery)}` : 'never'}; idle managers compacted ${this.ctxCfg.idleCompactAt && this.ctxCfg.idleCompactMin ? `from ${kTok(this.ctxCfg.idleCompactAt)} after ${this.ctxCfg.idleCompactMin} min` : 'never'}; told to rotate after ${this.ctxCfg.rotateHours || '∞'} h or ${this.ctxCfg.rotateCompactions || '∞'} compactions`);
    // casa-vault (src/vault.mjs): the 127.0.0.1 relay behind casa-vault, for team sessions. Started by startVault().
    this.vault = o.vaultRelay !== undefined ? o.vaultRelay : (o.casaHttp ? new VaultRelay({
      casa: () => ({ base: o.casaHttp.base, auth: o.casaHttp.auth }), log: this.log, valid: (sid) => this.tokenValid(sid),
      portFile: this.o.configPath ? join(dirname(this.o.configPath), 'relay-port') : null,
    }) : null);
    this.team = this.c.teams !== false ? this.makeTeam() : null;
    this.makeHygiene();
    this.makeProcGuard();
    // The manager hold also changes with no session event (archived, resumed, a
    // restart that finds managers on disk), so look again now and every minute.
    // It also re-checks stalled turns and long holds, and the local harness /
    // ComfyUI job watch (src/awake.mjs JobWatch) calls it when that changes.
    if (this.o.awake) {
      this.awakeBook = new Map();   // sid -> {since, stalled, noted} (noteBusy)
      this.jobWatch = this.c.keepAwakeJobs ? (this.o.jobWatch ?? null) : null;
      if (this.jobWatch) { this.jobWatch.onChange = () => this.noteBusy(); this.jobWatch.start?.(); }
      this.noteBusy();
      const t = setInterval(() => this.noteBusy(), 60_000);
      t.unref?.();
    }
  }

  // --------------------------------------------------- worker processes ---
  /**
   * Worker priority, heavy-command slots, the reaper and the CPU monitor
   * (src/procguard.mjs, src/heavy.mjs, src/load.mjs). Slots live in
   * `heavy-slots/` beside the runner's data (config "heavyDir"); without a
   * data dir, or with heavySlots 0, there is no heavy guard.
   */
  makeProcGuard() {
    const warn = (m) => this.log(`WARNING ${m}`);
    this.workerPriority = workerPriority(this.o.parentEnv, this.c, warn);
    const hc = heavyConfig(this.o.parentEnv, this.c, warn);
    this.heavyWaitMs = hc.waitMs;
    const dataDir = this.o.configPath ? dirname(this.o.configPath) : this.c.teamStateFile ? dirname(String(this.c.teamStateFile)) : null;
    const dir = this.c.heavyDir ?? (dataDir ? join(dataDir, 'heavy-slots') : null);
    this.heavy = null;
    if (dir && hc.slots > 0) {
      try {
        this.heavy = new HeavySlots({ dir, slots: hc.slots, log: this.log });
        this.heavy.list();   // drops slots a previous runner process left
      } catch (e) { warn(`heavy guard off: ${e.message}`); this.heavy = null; }
    }
    this.workerPids = new Map();   // sid -> pid of its Claude Code process (workers only)
    this.workerTimes = new Map();  // that pid -> { since, until }: started, and seen gone (the reaper tells a reused pid by them)
    // Memory caps (src/memcap.mjs): probed in startHygiene. Under `node --test`
    // never a real probe or sweep (it would stop the live runner's scopes).
    const mc = memcapConfig(this.o.parentEnv, this.c, { warn });
    const realProbe = !process.env.NODE_TEST_CONTEXT;
    this.memcaps = this.o.memCaps ?? new MemCaps({
      config: mc, stateDir: dataDir ? join(dataDir, 'memcap') : null, log: this.log, env: this.o.parentEnv,
      emit: (sid, e) => { try { this.emitFor(sid)(e); } catch { /* bookkeeping only */ } },
      onChange: () => this.sendDisk(),
      ...(realProbe ? {} : { probe: async () => ({ ok: false, why: 'under node --test' }) }),
      ...(this.o.memCapsOpts ?? {}),
    });
    spawnCounter.start();
    this.loadMon = new LoadMonitor({ log: this.log, onChange: () => this.sendDisk(), onSample: () => this.sendDisk(), ...(this.o.loadMonitor ?? {}) });
    this.log(`worker processes: priority ${this.workerPriority}; heavy slots ${this.heavy ? `${hc.slots} (wait ${Math.round(hc.waitMs / 1000)} s)` : 'off'}`);
  }

  /** A worker (not a manager, not a phone chat) of this runner's team. */
  workerNode(sid) {
    const n = this.team?.get(sid);
    return n && n.parent && n.role !== 'manager' ? n : null;
  }

  /** For the hello and `disk` frames: CPU, load, node processes, heavy slots, worker priority, memory caps and pressure, process starts by command. */
  loadView() {
    return { ...this.loadMon.view(), heavy: this.heavy?.view() ?? null, priority: this.workerPriority, memory: this.memcaps?.view() ?? null, spawns: spawnCounter.view() };
  }

  /**
   * Kill what a worker left running (src/procguard.mjs reapWorker): its
   * session is closed first (up to 8 s), then the tree of its Claude Code
   * process, its process group, and (with `sweep`) whatever runs in its
   * worktree and was started before its work ended. Never the runner, its
   * ancestors, another session's tree, anything in the main checkout, or
   * anything by folder in a locked worktree. Never throws.
   */
  async reapNode(n, { sweep = true } = {}) {
    try {
      const s = this.live(n.sid);
      if (s) s.reaped = true;   // its session end need not reap again
      if (s && !s.closed) {
        s.close('closed');
        await Promise.race([s.done, new Promise((r) => { const t = setTimeout(r, this.o.reapCloseMs ?? 8000); t.unref?.(); })]);
      }
      const pid = this.workerPids.get(n.sid) ?? null;
      const dir = sweep && n.worktree && !worktreeLock(n.worktree) && !(n.repo && samePath(n.worktree, n.repo)) && !(this.c.projects ?? []).some((p) => samePath(p.path, n.worktree)) ? n.worktree : null;
      if (!pid && !dir) return null;
      const r = await this.reap({ pid, self: true, dir, ended: this.endedAt(n) });
      if (pid) this.workerPids.delete(n.sid);
      return r;
    } catch (e) { this.log(`reap ${n.sid.slice(0, 8)} failed: ${e?.message ?? e}`); return null; }
  }

  /** When a finished worker's work ended (its last sign of life where that was not recorded); null while it is not finished. */
  endedAt(n) { return FINISHED.includes(n.state) ? n.ended ?? Math.max(n.updated ?? 0, n.lastTs ?? 0) : null; }

  /** The runner's other children (managers, phone chats, other workers): with their trees, never `pid`'s to reap. */
  otherSessions(procs, pid = null) {
    const own = [...this.workerPids.entries()].filter(([sid, p]) => p !== pid && this.live(sid) && !this.live(sid).closed).map(([, p]) => p);
    return [...new Set([...procs.filter((p) => p.ppid === process.pid && p.pid !== pid).map((p) => p.pid), ...own])];
  }

  /** reapWorker with the runner's protections: itself, its ancestors, and every other session's process tree. */
  reap(o) {
    return (this.o.reap ?? reapWorker)({
      pidMatch: /claude/i,   // a pid reused by something else since is not ours
      ...this.workerTimes.get(o.pid),
      ...o,
      // This runner and its ancestors, from the same process list; a list without them stops the reap.
      protect: (procs) => ancestorsIn(procs),
      others: (procs) => this.otherSessions(procs, o.pid),
      list: (a) => this.processList(a),
      log: this.log,
    });
  }

  /**
   * The janitor's reap of one idle worktree. Only what is shown to be its
   * finished worker's own is killed: its process tree, and what runs in the
   * folder since before its work ended. Anything else there (all of it in an
   * orphan's) belongs to someone else, whether or not its parents can still be
   * followed to a session: nothing is killed and the worktree is in use, said
   * by returning { inUse }. One process list per pass answers this for every
   * worktree (on Windows each list starts a PowerShell).
   */
  async janitorReap(dir, node, pass = {}) {
    const procs = await (pass.procs ??= this.processList({ platform: this.o.platform }));
    const platform = this.o.platform ?? process.platform;
    const here = pickVictims(procs, { dir, platform });
    const pid = (node && this.workerPids.get(node.sid)) ?? null;
    if (!here.size && !pid) return null;
    const own = node ? pickVictims(procs, { dir, pid, self: true, pidMatch: /claude/i, ...this.workerTimes.get(pid), ended: this.endedAt(node), others: (ps) => this.otherSessions(ps, pid), platform }) : new Set();
    const other = procs.find((p) => here.has(p.pid) && !own.has(p.pid));
    if (other) return { inUse: `in use by a process its worker did not start: ${other.pid} ${String(other.cmd ?? '').slice(0, 100)}` };
    return this.reapNode({ ...node, worktree: dir });
  }

  /** One process list serves every reap within 10 s. */
  processList(a) {
    const now = Date.now();
    if (!a?.fresh && this.procCache && now - this.procCache.at < 10_000) return this.procCache.list;
    const list = (this.o.listProcesses ?? listProcesses)(a);
    this.procCache = { at: now, list };
    list.catch(() => { if (this.procCache?.list === list) this.procCache = null; });
    return list;
  }

  // ------------------------------------------------------ disk hygiene ---
  /**
   * Git's time limits, with the config file read again so a change needs no
   * restart. A file that no longer parses keeps what this process started
   * with, and says so.
   */
  gitTimeouts() {
    return gitTimeouts(this.o.parentEnv, this.freshConfig());
  }

  /** Is the project at (or inside) the repository `top` set to `lfs: "skip"`? Re-read like the time limits. */
  skipLfs(top) {
    return (this.freshConfig().lfsSkip ?? []).some((path) => {
      const rel = relative(top, path);
      return !isAbsolute(rel) && rel.split(/[\\/]/)[0] !== '..';
    });
  }

  /** The config file as it is now, else what this process started with. */
  freshConfig() {
    let config = this.c;
    if (this.o.configPath) {
      try { config = loadConfig(this.o.configPath); this.gitTimeoutsError = null; } catch (e) {
        if (this.gitTimeoutsError !== e.message) this.log(`WARNING git settings: the config file was not re-read, keeping the ones from start-up: ${e.message}`);
        this.gitTimeoutsError = e.message;
      }
    }
    return config;
  }

  /** The disk guard and the worktree janitor (src/hygiene.mjs). Measuring starts with startHygiene (main.mjs). */
  makeHygiene() {
    const root = this.worktreeRoot ?? this.c.worktreeRoot ?? join(this.o.parentEnv.HOME ?? homedir(), '.casa-runner', 'worktrees');
    this.worktreeRoot ??= root;
    const dataDir = this.o.configPath ? dirname(this.o.configPath) : this.c.teamStateFile ? dirname(String(this.c.teamStateFile)) : null;
    this.hygieneMode = janitorMode(this.o.parentEnv, this.c, (m) => this.log(`WARNING ${m}`));
    this.disk = new DiskGuard({
      paths: [root, dataDir].filter(Boolean), env: this.o.parentEnv, config: this.c, log: this.log, measure: this.o.measureDisk, platform: this.o.platform,
      // Which disk alerts were already raised (once per trip, also across restarts).
      statePath: this.o.diskAlertFile !== undefined ? this.o.diskAlertFile : dataDir ? join(dataDir, 'disk-alert.json') : null,
    });
    this.hygieneTiming = hygieneTiming(this.o.parentEnv, (m) => this.log(`WARNING ${m}`));
    const wt = this.team?.o.wt ?? this.o.worktrees ?? new Worktrees({ root, env: gitEnv(this.o.gitParentEnv ?? this.o.parentEnv), timeouts: () => this.gitTimeouts(), skipLfs: (top) => this.skipLfs(top) });
    this.hygieneWt = wt;
    this.janitor = new Janitor({
      root, wt, mode: () => this.hygieneMode, log: this.log, now: this.o.now, graceMs: this.o.janitorGraceMs,
      releaseAfterMs: this.o.janitorRecentMs ?? this.hygieneTiming.releaseAfterMs, buildCleanAfterMs: this.hygieneTiming.buildCleanAfterMs,
      // The runner's own temp entries in the shared temp dir (never anyone else's).
      tmpDir: this.o.tmpDir !== undefined ? this.o.tmpDir : tmpdir(), tmpPrefixes: this.hygieneTiming.tmpPrefixes, tmpMaxAgeMs: this.hygieneTiming.tmpMaxAgeMs,
      // The team's per-worktree locks: a janitor release and a worker's launch never overlap.
      locks: this.team?.locks,
      nodes: () => (this.team ? [...this.team.nodes.values()] : []),
      isLive: (sid) => !!this.live(sid),
      liveDirs: () => [...this.sessions.values()].filter((s) => !s.closed).map((s) => s.o.cwd).filter(Boolean),
      reap: (dir, node, pass) => this.janitorReap(dir, node, pass),
      onReleased: (n, r) => { n.worktreeGone = true; n.released = { at: Date.now(), freed: r.freed ?? 0 }; this.team?.save(); },
      projects: () => this.c.projects, slug: (name) => wtSlug(name, 40),
    });
    this.diskWarnedCritical = false;
    this.lastAggressive = 0;
  }

  /** Measure now and every DISK_TICK_MS; the janitor at start (after a delay) and every hour (CASA_RUNNER_JANITOR_EVERY_MIN). */
  async startHygiene() {
    this.hygieneOn = true;
    // Memory caps first: the probe, and the sweep of scopes a previous runner
    // process left, before any session starts (main.mjs: before the link).
    try { await this.memcaps?.start(); } catch (e) { this.log(`WARNING memory caps: start failed: ${e.message}`); }
    await this.diskTick();
    this.diskTimer = setInterval(() => { this.diskTick(); }, this.o.diskTickMs ?? DISK_TICK_MS);
    this.diskTimer.unref?.();
    this.janitorTimer = setTimeout(() => {
      this.runJanitor('runner start');
      this.janitorTimer = setInterval(() => this.runJanitor('periodic'), this.hygieneTiming.everyMs);
      this.janitorTimer.unref?.();
    }, this.o.janitorDelayMs ?? JANITOR_START_DELAY_MS);
    this.janitorTimer.unref?.();
    this.loadMon.start(this.o.loadSampleMs);
    this.spawnTimer = setInterval(() => { const l = spawnCounter.line(10); if (l) this.log(l); }, 600_000);
    this.spawnTimer.unref?.();
  }

  stopHygiene() { clearInterval(this.diskTimer); clearInterval(this.spawnTimer); clearTimeout(this.janitorTimer); clearInterval(this.janitorTimer); this.loadMon?.stop(); this.memcaps?.stop(); this.hygieneOn = false; }

  /** One measurement: low disk starts an aggressive janitor; critical warns every live manager once. */
  async diskTick() {
    let v;
    try { v = await this.disk.check(); } catch (e) { this.log(`WARNING disk check failed: ${e.message}`); return null; }
    if (v.state === 'low' || v.state === 'critical') {
      this.log(`DISK ${v.state.toUpperCase()}: ${this.disk.refusal()}`);
      if (this.hygieneMode !== 'off' && Date.now() - this.lastAggressive > (this.o.aggressiveGapMs ?? AGGRESSIVE_GAP_MS)) {
        this.lastAggressive = Date.now();
        this.runJanitor('disk low', true).then(() => this.disk.check()).then(() => this.sendDisk()).catch(() => {});
      }
    }
    if (v.state === 'critical') {
      if (!this.diskWarnedCritical) {
        this.diskWarnedCritical = true;
        const low = v.volumes.filter((x) => x.state === 'critical').map((x) => `${fmtGB(x.free)} free on ${x.volume}`).join(', ');
        const k = this.team?.warnManagers(`Disk CRITICAL on ${this.c.machine}: ${low}. This runner refuses new sessions and workers until there is room; running sessions continue. Free space: merge or stop finished workers, delete build outputs, or ask Devon.`) ?? 0;
        this.log(`disk critical: warned ${k} live manager(s)`);
      }
    } else if (v.state === 'ok' || v.state === 'low') this.diskWarnedCritical = false;
    this.sendDisk();
    return v;
  }

  runJanitor(reason, aggressive = false) {
    // Memory scopes are not in this process's cgroup: any whose session is not live here is stopped by unit name.
    this.memSweep(reason);
    return this.janitor.run({ reason, aggressive })
      .then((r) => { this.sendDisk(); return r; })
      .catch((e) => { this.log(`janitor failed: ${e?.stack ?? e}`); return null; });
  }

  /** Stop every casa-sess-* / casa-job-* scope whose session is not live in this process. */
  memSweep(reason) {
    if (!this.memcaps?.active) return Promise.resolve([]);
    const live = new Set([...this.sessions.entries()].filter(([, s]) => !s.closed).map(([sid]) => String(sid).replace(/-/g, '').slice(0, 8).toLowerCase()));
    return this.memcaps.sweep(reason, (sid8) => live.has(sid8)).catch((e) => { this.log(`memory caps: sweep failed: ${e.message}`); return []; });
  }

  /**
   * The disk guard before a NEW session or worker: { refuse, warn }.
   * `cleanup`: a cleanup worker, refused only below the hard floor.
   */
  async diskCheck({ cleanup = false } = {}) {
    if (this.hygieneOn && (!this.disk.view || Date.now() - this.disk.view.at > 60_000)) await this.diskTick();
    const refuse = this.disk.refusal({ cleanup });
    if ((refuse || (cleanup && this.disk.refusal())) && this.hygieneMode !== 'off' && Date.now() - this.lastAggressive > (this.o.aggressiveGapMs ?? AGGRESSIVE_GAP_MS)) {
      this.lastAggressive = Date.now();
      this.runJanitor('disk low (a start was refused)', true).then(() => this.disk.check()).then(() => this.sendDisk()).catch(() => {});
    }
    return { refuse, warn: refuse ? null : this.disk.view?.warning ?? null };
  }

  /** Disk hygiene for one finished or stopped worker (Team o.release). null when off. */
  async releaseNode(n, cleanup = null) {
    // Leftover processes first, whatever the janitor mode: they eat CPU and, on Windows, lock files the removal needs.
    if (this.hygieneMode === 'off') { await this.reapNode(n); return null; }
    return releaseWorktree(this.hygieneWt, { dir: n.worktree, branch: n.branch, targets: [n.target], top: n.repo, cleanup, reap: () => this.reapNode(n), dry: this.hygieneMode === 'dry', log: this.log });
  }

  /** For the hello and `disk` frames. */
  diskView() {
    const v = this.disk.view;
    if (!v) return null;
    return {
      at: v.at, state: v.state, critical: v.critical, cleanupFloor: this.disk.cleanupFloor(), warning: v.warning, refusal: this.disk.refusal(),
      // The open disk alert: casa pushes Devon once per id.
      alert: this.disk.alert(),
      volumes: v.volumes.map(({ volume, free, total, need, soft, state, error }) => ({ volume, free, total, need, soft, state, error })),
    };
  }

  sendDisk() {
    if (!this.casaFeatures.includes('disk1')) return;
    try { this.o.link.send({ type: 'disk', disk: this.diskView(), worktrees: this.janitor.view(), load: this.loadView() }); } catch { /* the next hello carries it */ }
  }

  makeTeam() {
    // main.mjs defaults this to `worktrees/` beside the runner's config file.
    const root = this.c.worktreeRoot ?? join(this.o.parentEnv.HOME ?? homedir(), '.casa-runner', 'worktrees');
    this.worktreeRoot = root;
    return new Team({
      sdk: this.o.sdk, z: this.o.z,
      context: this.ctxCfg,
      wt: this.o.worktrees ?? new Worktrees({ root, env: gitEnv(this.o.gitParentEnv ?? this.o.parentEnv), timeouts: () => this.gitTimeouts(), skipLfs: (top) => this.skipLfs(top) }),
      launch: (node, content, { resume, account }) => this.launch(node, content, resume, account),
      live: (sid) => this.live(sid),
      sendDurable: (f) => this.o.link.sendDurable(f),
      emit: (sid, e) => this.emitFor(sid)(e),
      casaFeatures: () => this.casaFeatures,
      accountUsage: () => this.book.summary(),
      // Only a casa that speaks accounts1 can record a worker on another
      // account; an older one would file it under its one account.
      pickAccount: async () => (this.casaFeatures.includes('accounts1') ? this.book.choose() : { account: this.legacy, reason: null }),
      limits: this.c.teamLimits,
      // The config's per-project teamLimits, then the live ones (op project_limits): read at every start_worker.
      projectLimits: (name) => ({ ...(this.c.projectLimits?.[name] ?? {}), ...(this.liveLimits[name] ?? {}) }),
      // request_more_workers: Devon's answer sets a temporary higher cap (setApproval).
      approveWorkers: (project, ceiling, why, hours) => this.setApproval(project, ceiling, why, hours),
      draining: () => (this.drainState ? DRAINING_ERROR : null),
      // Disk hygiene (src/hygiene.mjs): a finished/stopped worker's worktree, and the guard before a new worker.
      release: (n, { cleanup } = {}) => this.releaseNode(n, cleanup),
      diskCheck: (o) => this.diskCheck(o),
      diskHint: () => this.janitor?.hint() ?? null,
      cleanupRoot: () => join(this.worktreeRoot, CLEANUP_DIR),
      // A pause (op pause) holds a worker's turn end: never nudged, failed or finished; resumed after the update.
      updateHold: () => !!(this.pauseState || this.pauseRun),
      updating: () => !!this.updating,
      statePath: this.c.teamStateFile ?? null,
      machine: this.c.machine,
      runner: this.c.runner,
      log: this.log,
      // A manager waiting for its limit to reset is not woken by its workers' news: it would only hit the limit again.
      limitWait: (sid) => this.resumer.get(sid)?.state === 'scheduled',
      // save_to_library: over HTTPS to the host the link dials, with the link's own credential.
      saveToLibrary: this.o.saveToLibrary ?? (this.o.casaHttp
        ? (node, args, signal) => saveToLibrary({ ...this.o.casaHttp, sid: node.sid, cwd: node.cwd, args, signal })
        : null),
      libraryOps: this.o.libraryOps ?? (this.o.casaHttp ? Object.fromEntries(Object.entries({ list: libraryList, get: libraryGet, delete: libraryDelete, share: libraryShare, revoke: libraryRevoke })
        .map(([k, fn]) => [k, (node, args, signal) => fn({ ...this.o.casaHttp, sid: node.sid, cwd: node.cwd, args, signal })])) : null),
      // generate_image: casa runs the job on its image machine (any runner may ask) and saves the result in the Library.
      generateImage: this.o.generateImage ?? (this.o.casaHttp
        ? (node, args, signal) => generateImage({ ...this.o.casaHttp, sid: node.sid, cwd: node.cwd, args, signal,
          download: (g) => libraryGet({ ...this.o.casaHttp, sid: node.sid, cwd: node.cwd, args: g, signal }) })
        : null),
      imageOps: this.o.imageOps ?? (this.o.casaHttp ? Object.fromEntries(Object.entries({ run: runWorkflow, status: imageStatus })
        .map(([k, fn]) => [k, (node, args, signal) => fn({ ...this.o.casaHttp, sid: node.sid, cwd: node.cwd, args, signal })])) : null),
      // harness_*: casa relays to harnessd on its harness machine (docs/image-3d-harness.md §10.3).
      harnessOps: this.o.harnessOps ?? (this.o.casaHttp ? Object.fromEntries(Object.entries(HARNESS_TOOLS)
        .map(([k, fn]) => [k, (node, args, signal) => fn({ ...this.o.casaHttp, sid: node.sid, cwd: node.cwd, args, signal })])) : null),
      // wake_pc: casa's Wake path (src/wake-agent.ts), then watch the machine come up.
      wakePc: this.o.wakePc ?? (this.o.casaHttp ? (node, args, signal) => wakePc({ ...this.o.casaHttp, sid: node.sid, args, signal }) : null),
      // machine_lock (src/machine-lock.mjs): a PC's screen, GPU or the whole quiet PC; casa keeps the line.
      machineLock: this.o.machineLock ?? (this.o.casaHttp ? (node, args, signal) => machineLock({ ...this.o.casaHttp, sid: node.sid, args, signal }) : null),
      // vault_search (src/vault.mjs): managers only; names and ids, never values.
      vaultSearch: this.o.vaultSearch ?? (this.o.casaHttp ? (node, args, signal) => vaultSearch({ ...this.o.casaHttp, sid: node.sid, args, signal }) : null),
      // vault_add: managers only; casa generates the password (no secret in the transcript).
      vaultAdd: this.o.vaultAdd ?? (this.o.casaHttp ? (node, args, signal) => vaultAdd({ ...this.o.casaHttp, sid: node.sid, args, signal }) : null),
      wakeDebounceMs: this.o.wakeDebounceMs,
      gateSettleMs: this.o.gateSettleMs,
      gateGraceMs: this.o.gateGraceMs,
    });
  }

  /**
   * A team node's session: a manager in MANAGER_MODE whatever casa's row says (its
   * tools are read-only, so it never needs a prompt), a worker in bypassPermissions. Either way it is an
   * ordinary RunnerSession: the same env builder, the same two gates.
   */
  launch(node, content, resume, fixed) {
    const prev = this.reusable(node.sid);
    if (prev) { prev.push(content); return prev; }
    // Updating: no session may start, at any level of a team. The start is
    // held (null) and delivered after the restart, or when the update ends
    // without one.
    if (this.updating) return this.hold(node, content, resume);
    const mode = node.role === 'manager' ? MANAGER_MODE : node.parent ? 'bypassPermissions' : (MODES.includes(node.mode) ? node.mode : this.fallbackMode());
    const s = this.newSession({ sid: node.sid, cwd: node.cwd, mode, model: node.model, title: resume ? undefined : node.title ?? undefined, resume, account: node.account ?? undefined, fixed });
    s.push(content);
    return s;
  }

  /** Only if casa sent no valid mode: this machine's default, else casa's. */
  fallbackMode() { return this.c.defaultMode ?? 'bypassPermissions'; }

  makeEnv(account, compactAt = 0, sid = null) {
    if (!account) throw new Error('makeEnv: an account is required (there is no default account)');
    const env = buildSdkEnv({
      parent: this.o.parentEnv,
      token: this.o.readToken(account),
      configDir: this.c.configDir ?? undefined,
      // The session's compaction point (src/context.mjs); config extraEnv wins.
      extra: { ...compactEnv(compactAt), ...this.c.extraEnv },
    });
    // A team session gets casa-vault: the relay's address, its own token, <config dir>/bin first on PATH (src/vault.mjs).
    return sid && this.vault && this.team?.get(sid) ? sessionVaultEnv(env, this.vault.envFor(sid), { binDir: this.vaultBin }) : env;
  }

  /**
   * May this session's shell still use casa-vault and casa-lock? As long as
   * the team has it: a process that ended (idle, an update, a restart) is not
   * its end, and a command it left running may hold a machine lock.
   */
  tokenValid(sid) {
    const n = this.team?.get(sid);
    return !!n && (this.sessions.has(sid) || (!n.retired && (n.state === 'lost' || !FINISHED.includes(n.state))));
  }

  /** The relay of casa-vault and casa-lock; a failure is logged and leaves sessions without casa-vault (it says so), never stops the runner. */
  async startVault() {
    if (!this.vault) return;
    try { await this.vault.start(); } catch (e) { this.log(`casa-vault relay did not start: ${String(e?.message ?? e)}`); return; }
    // The script, alone, beside the runner's config (or in the temp dir): <dir>/bin/casa-vault, first on team sessions' PATH.
    const dir = join(this.o.configPath ? dirname(this.o.configPath) : join(tmpdir(), `casa-runner-${this.c.runner}`), 'bin');
    try { this.vaultBin = await installCli(dir); } catch (e) { this.log(`casa-vault not installed in ${dir}: ${String(e?.message ?? e)}`); }
    try { this.vaultBin = await installCli(dir, { src: LOCK_SCRIPT_SRC, name: 'casa-lock' }); } catch (e) { this.log(`casa-lock not installed in ${dir}: ${String(e?.message ?? e)}`); }
  }

  /**
   * Where session `sid` compacts (tokens; 0 = Claude Code's default), by kind:
   * worker/deploy, manager, or plain phone session. A
   * CLAUDE_CODE_AUTO_COMPACT_WINDOW in config extraEnv overrides it (0 here:
   * the runner then neither sets nor checks it).
   */
  compactAt(sid, extras) {
    if (this.c.extraEnv?.CLAUDE_CODE_AUTO_COMPACT_WINDOW != null) return 0;
    const kind = extras === WRITER_EXTRAS ? 'phone' : kindOf(this.team?.get(sid));
    return compactAtFor(kind, this.ctxCfg ?? {});
  }

  hello() {
    return {
      // `account`: legacy, for a casa before 2026-12-04 (it checked it); current casa only checks it is one of this runner's.
      runner: this.c.runner, account: this.legacy, machine: this.c.machine,
      platform: process.platform, version: VERSION, sdk: this.o.sdkVersion ?? null,
      projects: this.c.projects, models: this.models, commands: this.commands,
      fault: this.fault,
      defaultMode: this.c.defaultMode ?? null,
      usage: this.usage ?? null,
      accounts: this.accountsSummary(),
      features: RUNNER_FEATURES.filter((f) => (f !== 'team1' && f !== 'lost1' && f !== 'rworker1' && f !== 'rwonce1' || this.team) && (f !== 'update1' || this.o.updater) && (f !== 'projects1' || this.o.configPath) && (f !== 'limits1' || this.c.projectLimitsFile) && (f !== 'pause1' || this.o.updater)),
      code: this.code,
      updating: this.updating,
      drain: this.drainView(),
      pause: this.pauseView(),
      disk: this.diskView(),
      // How long `git worktree add` may take here: casa waits longer than this for a worker started from elsewhere.
      ...(this.team ? { worktree_add_ms: this.gitTimeouts().worktreeAdd } : {}),
      worktrees: this.janitor?.view() ?? null,
      load: this.loadMon ? this.loadView() : null,
      ...(this.c.projectLimitsFile ? { project_limits: this.projectLimitsList() } : {}),
      live: [...this.sessions.values()].filter((s) => !s.closed).map((s) => ({
        sid: s.sid, status: s.status, mode: s.mode, model: s.model, asks: s.pendingAsks(),
      })),
    };
  }

  /**
   * At start-up: the same free preflight a session runs, plus the model and
   * command lists for the phone's pickers. A failure here is a RUNNER fault,
   * shown on the Claude page, and every start is refused until it clears.
   */
  async probe() {
    const cwd = this.c.projects[0].path;
    let release;
    const hold = new Promise((r) => { release = r; });
    async function* never() { await hold; }
    let q;
    try {
      // There is no default account: preflight on the first account this PC
      // holds a readable token for (main.mjs has already refused to start
      // with none). Calling makeEnv() bare read the token of `undefined`.
      const account = this.book.names.find((n) => { try { this.o.readToken(n); return true; } catch { return false; } });
      if (!account) throw new Error(`no usable Claude token on this machine (${this.book.names.join(', ')})`);
      q = this.o.sdk.query({ prompt: never(), options: { cwd, env: this.makeEnv(account), permissionMode: 'default', settingSources: ['user', 'project', 'local'] } });
      const info = await q.accountInfo();
      const f = checkAccount(info);
      this.fault = f;
      if (!f) {
        this.models = (await q.supportedModels()).map((m) => ({ value: m.value, label: m.displayName ?? m.value, description: m.description ?? '' }));
        this.commands = (await q.supportedCommands()).map((c) => ({ name: c.name, description: String(c.description ?? '').slice(0, 200), hint: c.argumentHint ?? '' }));
      }
    } catch (e) {
      this.fault = { code: 'preflight_failed', detail: String(e?.message ?? e).slice(0, 4000) };
    } finally {
      release();
      try { await q?.interrupt?.(); } catch { /* not started */ }
      try { q?.return?.(); } catch { /* gone */ }
    }
    await this.checkTeams();
    if (this.fault) this.log(`PREFLIGHT FAULT ${this.fault.code}: ${this.fault.detail}`);
    else this.log(`preflight ok: ${this.models.length} models, ${this.commands.length} commands`);
    return this.fault;
  }

  /**
   * Worktrees must never land inside a committed tree: if the worktree root
   * sits inside any project's repository, teams are turned off, loudly.
   */
  async checkTeams() {
    if (!this.team) return;
    for (const p of this.c.projects) {
      const repo = await this.team.o.wt.repoOf(p.path).catch(() => null);
      if (repo && withinProjects(this.worktreeRoot, [{ name: p.name, path: repo.top }])) {
        this.log(`TEAMS OFF: worktreeRoot ${this.worktreeRoot} is inside the git repository ${repo.top} (project ${p.name}); set "worktreeRoot" elsewhere`);
        this.team = null;
        return;
      }
    }
  }

  // ------------------------------------------------------------ frames ---
  /**
   * Tells the keep-awake whether anything here is working (src/awake.mjs):
   * a session's turn in progress (no time limit), a question waiting, its
   * background tasks still running, or a harness/ComfyUI job on this PC. A
   * turn that is clearly dead (sessionWork 'stalled') does not hold the PC,
   * and the session is told so; a session holding the PC for LONG_HOLD_MS is
   * told that too (and again each period), so a hung job stays visible.
   */
  noteBusy() {
    if (!this.o.awake) return;
    const now = Date.now();
    const book = this.awakeBook ?? (this.awakeBook = new Map());
    const why = [];
    for (const [sid, s] of this.sessions) {
      const n = this.team?.nodes.get(sid);
      const finished = !!n && (n.retired || NO_RESUME_STATES.includes(n.state) || n.state === 'merged');
      const w = sessionWork(s, { now, stallMs: this.c.keepAwakeStallMinutes * 60_000, finished });
      let b = book.get(sid);
      if (!w) { book.delete(sid); continue; }
      if (!b) { b = { since: now, stalled: false, noted: 0 }; book.set(sid, b); }
      const who = `${n?.role ?? 'session'} ${sid.slice(0, 8)}`;
      if (w.kind === 'stalled') {
        if (!b.stalled) {
          b.stalled = true;
          const min = Math.round(w.quietMs / 60_000);
          this.log(`WARNING keep-awake: ${who} looks stuck (running, no tool call in progress, nothing from Claude Code for ${min} min); it no longer keeps this PC awake`);
          this.emitFor(sid)({ k: 'note', level: 'warn', text: `This turn looks stuck: nothing from Claude Code for ${min} min and no tool call in progress, so it no longer keeps ${this.c.machine} awake. Interrupt it or send a message.` });
        }
        continue;
      }
      if (b.stalled) { b.stalled = false; b.since = now; b.noted = 0; }
      why.push(`${who}: ${w.what}`);
      // Long holds: said in the session every LONG_HOLD_MS (waiting for an answer is already shown as such).
      const held = now - b.since;
      if (w.kind !== 'waiting' && held >= (b.noted + 1) * LONG_HOLD_MS) {
        b.noted = Math.floor(held / LONG_HOLD_MS);
        const h = Math.round(held / 3600_000);
        this.log(`keep-awake: ${who} has kept this PC awake for ${h} h (${w.what})`);
        this.emitFor(sid)({ k: 'note', level: 'warn', text: `Still keeping ${this.c.machine} awake after ${h} h (${w.what}). Expected for a long job; if it is stuck, stop it.` });
      }
    }
    for (const sid of book.keys()) if (!this.sessions.has(sid)) book.delete(sid);
    if (this.jobWatch?.what) why.push(this.jobWatch.what);
    // Its sessions are closed by then, and an install can outlast the 2 min grace.
    if (this.updating) why.push('a runner update');
    this.o.awake.update(why.length > 0, this.managerOpen(), why.join('; ').slice(0, 400));
  }

  /**
   * A manager (no parent) is open here, or resumable: its team node is not
   * archived or finished, so a message from Devon would continue it. Only when
   * config keepAwakeManagers is on. Called on every status change, so cheap.
   */
  managerOpen() {
    if (!this.c.keepAwakeManagers || !this.team) return false;
    for (const n of this.team.nodes.values()) {
      if (n.role === 'manager' && !n.parent && !n.retired && !['stopped', 'rotated', 'done', 'failed', 'merged'].includes(n.state)) return true;
    }
    return false;
  }

  emitFor(sid) {
    return (e) => {
      // Text from a manager answers Devon (team.mjs replied / reply_first).
      if (e?.k === 'text' && String(e.text ?? '').trim()) this.team?.replied(sid);
      if (e?.k === 'status') this.noteBusy();
      this.o.link.sendDurable({ type: 'ev', id: randomUUID(), sid, ts: Date.now(), e });
      // A team node put away (stopped, retired, finished) has nothing left to resume.
      if (e?.k === 'team' && (e.retired === true || NO_RESUME_STATES.includes(e.state))) this.resumer?.clear(sid, e.retired ? 'it was archived' : `it is ${e.state}`);
      // Draining: the turn is over, so the session closes NOW, before anything
      // (a team nudge, a background task's self-resume) can start another one.
      // Its events are already in the outbox, ahead of the close; the update
      // flushes the outbox before the tree changes and before the exit.
      if (e?.k === 'status' && this.draining && !MID_TURN.includes(e.status)) this.live(sid)?.close('closed');
      // Op drain: a turn ended (or began). The idle moment is acted on here, synchronously.
      if (e?.k === 'status' && this.drainState) this.drainCheck();
      // Op pause: a session starting a turn is told (once); the idle moment is acted on here, synchronously.
      if (e?.k === 'status' && this.pauseState) this.pauseSeen(sid, e.status);
    };
  }

  upload(sid) {
    return ({ name, mime, data }) => {
      const fid = randomUUID();
      this.o.link.sendDurable({ type: 'file', id: randomUUID(), fid, sid, name: safeName(name), mime, data: data.toString('base64') });
      return fid;
    };
  }

  newSession({ sid, cwd, mode, model, title, resume, extras, account, fixed }) {
    // An update swaps node_modules (and, on Windows, a live claude.exe would lock it).
    if (this.updating) throw new UpdatingError();
    // The account (accountFor: sticky, moves only off an account at its
    // limit), unless the caller just chose it (a new worker, with a reason).
    const before = this.book.sessionAccount(sid) ?? account ?? null;
    const pick = fixed && this.book.names.includes(fixed) ? { account: fixed, reason: null } : this.accountFor(before);
    const acct = pick.account;
    if (before && !this.book.names.includes(before)) {
      this.emitFor(sid)({ k: 'note', level: 'warn', text: `Account ${before} is no longer configured on this machine; this session now runs on ${acct}.` });
    } else if (resume && before && before !== acct) {
      this.emitFor(sid)({ k: 'note', text: `Continuing on the ${acct} account (was ${before})${pick.reason ? `: ${pick.reason}` : ''}.` });
      this.log(`session ${String(sid).slice(0, 8)} moves from ${before} to ${acct}`);
    }
    // A pick among several accounts is said on the session's own stream: which one, and why.
    if (pick.reason && !(resume && before && before !== acct)) this.emitFor(sid)({ k: 'note', ...(pick.warn ? { level: 'warn' } : {}), text: `Running on the ${acct} account: ${pick.reason}.` });
    this.book.setSessionAccount(sid, acct);
    this.team?.setAccount?.(sid, acct, pick.reason);
    // A worker: lower priority, its pid known to the reaper, the heavy guard on its shell commands.
    const wn = extras === WRITER_EXTRAS ? null : this.workerNode(sid);
    // Every session (worker, manager, phone chat) in its own memory-cap scope (src/memcap.mjs).
    const role = wn ? 'worker' : 'manager';
    const owner = wn ? `${wn.project ?? 'worker'} ${sid.slice(0, 8)}` : `${this.team?.get(sid)?.role ?? 'session'} ${sid.slice(0, 8)}`;
    const capped = !!this.memcaps?.active;
    const wrap = capped ? () => this.memcaps.wrapSession(sid, role, owner) : null;
    const onExit = (pid, code, sig, at) => { const t = this.workerTimes.get(pid); if (t) t.until = at; };
    const onSpawn = (pid, w, since) => {
      if (wn) { s.pid = pid; this.workerPids.set(sid, pid); this.workerTimes.set(pid, { since, until: null }); }
      if (w) this.memcaps.sessionPid(w.unit, pid, role);
    };
    const spawner = (wn || capped) && !this.o.noSpawner
      ? makeSpawner({ level: wn ? this.workerPriority : 'normal', detach: !!wn, wrap, log: this.log, onSpawn, onExit, onProc: (info) => { s.proc = info; } })
      : null;
    // A team node with a parent (a worker or sub-manager): its worktree is
    // made sure of before its process spawns (team.mjs prepareLaunch: waits
    // for an in-flight release, restores a released one). Registered NOW,
    // synchronously, so no release can start in between.
    const tn = extras === WRITER_EXTRAS ? null : this.team?.get(sid);
    // A manager with no model chosen runs the manager default (Opus), not the CLI's own (Sonnet).
    if (!model && tn?.role === 'manager') model = DEFAULT_MANAGER_MODEL;
    if (tn) this.team.setModel?.(tn, model);
    const prepare = tn?.parent ? () => this.team.prepareLaunch(tn, { resume: !!resume }) : null;
    const compactAt = this.compactAt(sid, extras);
    const heavy = wn && this.heavy ? new HeavyGuard({ slots: this.heavy, sid, owner, waitMs: this.heavyWaitMs, log: this.log, learned: this.memcaps?.learned ?? null, cwd }) : null;
    // The memory guard: job scopes and kill reports for workers; for others the
    // kill report and retry stop only (no job scopes: worker: false).
    const mem = this.memcaps && (wn || capped) ? new MemGuard({ caps: this.memcaps, sid, owner, cwd, worker: !!wn }) : null;
    const s = new RunnerSession({
      spawner, heavy, mem, prepare, retryMs: this.o.launchRetryMs,
      sid, cwd, mode, model, title, resume,
      extras: extras ?? this.team?.extrasFor(sid) ?? null,
      sdk: this.o.sdk, z: this.o.z, log: this.log,
      makeEnv: () => this.makeEnv(acct, compactAt, sid),
      compactAt,
      emit: this.emitFor(sid),
      usage: (windows) => this.noteUsage(windows, acct, sid),
      spent: (wu) => this.book.spend(acct, wu),
      onFault: (f) => this.accountFault(acct, f),
      limited: (l) => this.onLimited(sid, s, l),
      turnOk: () => this.resumer.clear(sid, 'its next turn finished normally'),
      delta: (text) => this.o.link.send({ type: 'delta', sid, text }),
      upload: this.upload(sid),
      workChanged: () => this.noteBusy(),
      idleMs: this.c.idleMinutes * 60_000,
      maxFileBytes: this.c.maxFileMB * 1024 * 1024,
      account: acct, accountReason: pick.reason ?? null, machine: this.c.machine,
    });
    this.sessions.set(sid, s);
    this.loadMon.touch?.();
    this.noteBusy();   // 'starting' is set without a status event
    this.o.onSession?.(sid);
    s.start(null).finally(() => {
      // A process replaced by a relaunch on another account (reusable) is not
      // the session ending: the new one carries on under the same sid.
      const current = this.sessions.get(sid) === s;
      if (current) this.sessions.delete(sid);
      this.noteBusy();
      if (current) this.team?.sessionEnded(sid, s.status, { fault: s.faulted ?? null, detail: s.statusDetail ?? null });
      // Its memory scopes go (whatever the reap below misses inside them).
      if (current) this.memcaps?.sessionEnded(sid)?.catch?.(() => {});
      this.loadMon.touch?.();
      // A worker's process is gone: what it left running in its process tree
      // or group goes too; its worktree as well once the worker is finished.
      const pid = s.pid ?? null;
      if (pid && !s.reaped) {
        const n = this.team?.get(sid);
        // Under its worktree's lock, and only if nothing is starting in it meanwhile (a resume, continueFresh's successor).
        if (current && n && FINISHED.includes(n.state)) {
          const key = this.team.lockKey(n);
          this.team.locks.run(key, () => (this.team.locks.pending(key) || !FINISHED.includes(n.state) ? this.reapNode(n, { sweep: false }) : this.reapNode(n))).catch(() => {});
        }
        else this.reap({ pid, self: true }).then(() => { if (this.workerPids.get(sid) === pid) this.workerPids.delete(sid); }).catch(() => {});
      }
    }).catch((e) => this.log(`session ${String(sid).slice(0, 8)}: its end was not handled: ${e?.stack ?? e}`));
    return s;
  }

  /**
   * The account a process launched now runs on: { account, reason }.
   * STICKY (Devon, 2026-12-04: "I don't want constant switching"): a session
   * that already ran on an account stays on it, because a move re-reads its
   * whole context uncached. It moves only when that account is at its limit
   * (or excluded) and another has room. A session with no account yet picks
   * by the router's rule (src/accounts.mjs): availability only, no default.
   * With one account it is that one; with a casa that does not know accounts1
   * (it files every session under one account) it stays on `prev`, else that
   * one. When no account can take it, it stays on `prev`, else goes to the
   * account whose limit resets first, SAID on its stream (`warn`): the turn
   * then meets the limit visibly and auto-resume waits for the reset. With
   * no usable token at all it throws.
   */
  accountFor(prev) {
    const known = prev && this.book.names.includes(prev) ? prev : null;
    if (this.book.names.length < 2) return { account: this.book.names[0], reason: null };
    if (!this.casaFeatures.includes('accounts1')) return { account: known ?? this.legacy, reason: null };
    if (known && !this.book.atLimit(known)) return { account: known, reason: null };
    this.book.freshenStale();
    try {
      // `known` is here only when it is at its limit: carry it on wherever there is room (even under a pin).
      const p = this.book.pickNow({ failover: !!known });
      if (known && this.book.atLimit(p.account)) return { account: known, reason: null };
      return p;
    } catch (e) {
      const to = known ?? this.book.soonest();
      if (!to) throw new Error(`no account can take this session: ${e.message.replace(/^no account can take a session: /, '')}`);
      return { account: to, reason: `no account has room (${e.message.replace(/^no account can take a session: /, '')}); staying on ${to}${known ? '' : ', the first to reset'}, so this turn will likely stop at its limit`, warn: true };
    }
  }

  /** The account summary for casa. `default` is legacy, for a casa before 2026-12-04 (it checked it); current casa ignores it. */
  accountsSummary() {
    return { ...this.book.summary(), default: this.legacy };
  }

  /**
   * Before a NEW session picks its account (phone or manager start): probe
   * the accounts whose numbers are stale or unchecked, waiting at most
   * PICK_WAIT_MS, so the pick is by real availability rather than guesswork.
   */
  async freshenForPick() {
    if (this.book.names.length < 2 || !this.casaFeatures.includes('accounts1')) return;
    await this.book.freshenStale(this.o.pickWaitMs ?? PICK_WAIT_MS);
  }

  /**
   * Another account to carry a session on `acct` on, if `acct` is at its
   * limit and one has KNOWN room (fresh numbers; a move re-reads the whole
   * context uncached, so never onto a guess); else null. accountFor starts
   * probes of stale accounts, so the next look can see them.
   */
  switchTarget(acct) {
    if (!this.book.atLimit(acct)) return null;
    let next;
    try { next = this.accountFor(acct).account; } catch { return null; }
    if (next === acct || this.book.atLimit(next)) return null;
    return this.book.evaluateNow(next).fresh ? next : null;
  }

  /**
   * Usage checks of every account, at start-up (casa welcomed accounts1) and
   * whenever a token file appears or changes (polled every ACCOUNT_TICK_MS).
   */
  checkAccounts() {
    if (this.book.names.length < 2 || !this.casaFeatures.includes('accounts1')) return Promise.resolve([]);
    return this.book.checkAccounts().catch((e) => { this.log(`accounts: check failed: ${e.message}`); return []; });
  }

  /** Start the account watcher (main.mjs; stopped by stopAccountTimer). */
  startAccountTimer() {
    if (this.accountTimer) return;
    this.accountTimer = setInterval(() => { this.checkAccounts(); }, ACCOUNT_TICK_MS);
    this.accountTimer.unref?.();
  }

  stopAccountTimer() { clearInterval(this.accountTimer); this.accountTimer = null; }

  /**
   * The live process for `sid` to push into, or null to launch a new one.
   * A process sitting between turns on an account at its limit is shut down
   * when another account has room, so the relaunch carries the conversation
   * on there instead of hitting the same limit (Devon, 2026-12-04).
   */
  reusable(sid) {
    const s = this.live(sid);
    if (!s || MID_TURN.includes(s.status)) return s;
    const to = this.switchTarget(s.o.account ?? this.legacy);
    if (!to) return s;
    this.log(`session ${String(sid).slice(0, 8)}: ${s.o.account ?? this.legacy} is at its limit; relaunching on ${to}`);
    s.shutdown();
    return null;
  }

  /**
   * A usage reading for one account, from a session's rate_limit_event (or a
   * probe). The book checks it against the other accounts' fingerprints
   * first: a reading that carries another account's weekly reset faults the
   * session that produced it and is not recorded (src/accounts.mjs).
   * Published to casa ephemerally now; every account's last reading also
   * rides the hello's account summary (and `usage`, legacy, the one an older
   * casa files everything under), so a casa restart shows them at once.
   */
  noteUsage(windows, account = this.legacy, sid = null) {
    windows = this.book.strip5(account, windows);
    const r = this.book.note(account, windows);
    if (r.mismatch) {
      const s = sid ? this.live(sid) : null;
      s?.fault({ code: 'account_mismatch', detail: r.detail });
      return;
    }
    const u = { windows, at: Date.now() };
    if (account === this.legacy) this.usage = u;
    // An older casa (no accounts1) stores every usage frame under its one account.
    if (account === this.legacy || this.casaFeatures.includes('accounts1')) this.o.link.send({ type: 'usage', account, ...u });
  }

  /** A session's billing fault says something about its ACCOUNT too: overage keeps workers off it for a while. */
  accountFault(account, f) {
    if (f.code !== 'overage_in_use') return;
    const r5 = this.book.usage.get(account)?.windows?.five_hour?.resetsAt;
    const until = Number.isFinite(r5) && r5 * 1000 > Date.now() ? r5 * 1000 : Date.now() + 3_600_000;
    this.book.fault(account, 'overage', f.detail, { until });
  }

  // ------------------------------------------------------- auto-resume ---
  /** A turn ended on the usage limit: schedule its resume (src/autoresume.mjs). */
  onLimited(sid, s, l) {
    if (s.faulted) return;
    this.book.noteLimit(s.o.account ?? this.legacy, l ?? {});
    this.resumer.limited(sid, l, {
      cwd: s.o.cwd, mode: s.mode, model: s.choice, account: s.o.account ?? this.legacy,
      bare: this.bare.has(sid), team: !!this.team?.get(sid),
    });
  }

  /**
   * Is a due resume still wanted, and does its account have room? Never for
   * a session Devon archived/stopped or a worker that finished; never while
   * its account's own readings say a window is still at its limit (then it
   * moves to that window's reset). The account checked is the one the
   * resume will run on: its live process's, else the one a launch picks now,
   * so a session limited on one account resumes on another with room.
   */
  async resumeCheck(e) {
    if (this.updating || this.draining) return { wait: 'the runner is updating' };
    if (this.fault) return { wait: `runner preflight fault: ${this.fault.code}` };
    const n = this.team?.get(e.sid);
    if (e.team && !n) return { skip: 'its team no longer knows it' };
    if (n?.retired) return { skip: 'it was archived' };
    if (n && NO_RESUME_STATES.includes(n.state)) return { skip: `it is ${n.state}` };
    const s = this.live(e.sid);
    if (s?.faulted) return { skip: 'it faulted' };
    if (s && MID_TURN.includes(s.status)) return { skip: 'it is already running again' };
    let acct;
    try { acct = s ? (this.switchTarget(s.o.account ?? this.legacy) ?? s.o.account ?? this.legacy) : this.accountFor(e.account).account; } catch (x) { return { skip: x.message }; }
    const f = this.book.activeFault(acct);
    if (f) return f.until ? { later: f.until, why: `its account ${acct} is excluded until then: ${f.detail}` } : { skip: `its account ${acct} is excluded: ${f.detail}` };
    const now = this.o.now?.() ?? Date.now();
    const w = this.book.usage.get(acct)?.windows ?? {};
    const full = Object.entries(w).filter(([, x]) => x && Number.isFinite(x.resetsAt) && x.resetsAt * 1000 > now && (x.status === 'rejected' || x.utilization >= 1));
    if (full.length) {
      const [k, x] = full.reduce((a, b) => (b[1].resetsAt > a[1].resetsAt ? b : a));
      // Every account is at its limit: try again when the FIRST of them resets.
      const others = this.book.names.length > 1 && this.casaFeatures.includes('accounts1')
        ? this.book.names.filter((n) => n !== acct).map((n) => ({ n, l: this.book.limitOf(n) })).filter((o) => o.l && o.l.resetsAt < x.resetsAt * 1000)
        : [];
      if (others.length) {
        const o = others.reduce((a, b) => (b.l.resetsAt < a.l.resetsAt ? b : a));
        return { later: o.l.resetsAt, why: `every account is at its limit; ${o.n} resets first` };
      }
      return { later: x.resetsAt * 1000, why: `${acct}'s ${k.replace('_', '-')} window is still at its limit; moved to its reset` };
    }
    return { go: true };
  }

  /** Send the "carry on" message: into the live process, through the team for a node, or by resuming the transcript. */
  resumeNow(e) {
    const text = e.switchTo ? SWITCH_TEXT : CONTINUE_TEXT;
    const content = [{ type: 'text', text }];
    const n = this.team?.get(e.sid);
    this.emitFor(e.sid)({ k: 'user', text, by: 'autoresume' });
    if (n) {
      // A worker the last runner process left 'lost' is working again.
      if (n.parent && n.state === 'lost') this.team.setState(n, 'working', null);
      this.launch(n, content, true);
      return;
    }
    const s = this.reusable(e.sid);
    if (s) { s.push(content); return; }
    const mode = MODES.includes(e.mode) ? e.mode : this.fallbackMode();
    this.newSession({ sid: e.sid, cwd: e.cwd, mode, model: e.model ?? undefined, resume: true, account: e.account ?? undefined, extras: e.bare ? WRITER_EXTRAS : undefined }).push(content);
  }

  /** Every account's state to casa (only one that understands it). */
  sendAccounts() {
    if (!this.casaFeatures.includes('accounts1')) return;
    try { this.o.link.send({ type: 'accounts', ...this.accountsSummary() }); } catch { /* the next hello carries it */ }
  }

  /**
   * The usage check (src/accounts.mjs): the smallest turn Claude Code can
   * make on `account` — Haiku, no tools, no settings, one turn, not
   * persisted — through the same three billing gates as every session.
   * Resolves with the windows from its rate_limit_event; throws otherwise.
   */
  async probeAccount(account) {
    if (this.updating) throw new Error('the runner is updating itself');
    let release;
    const hold = new Promise((r) => { release = r; });
    let opened = false;
    async function* input() {
      await hold;
      opened = true;
      yield { type: 'user', message: { role: 'user', content: PROBE_PROMPT }, parent_tool_use_id: null, session_id: '' };
    }
    const q = this.o.sdk.query({
      prompt: input(),
      options: {
        cwd: this.c.projects[0].path, env: this.makeEnv(account), model: 'haiku', maxTurns: 1,
        tools: [], allowedTools: [], settingSources: [], persistSession: false, permissionMode: 'default',
        systemPrompt: 'You are a usage check. Reply with OK.',
      },
    });
    let timer;
    const work = (async () => {
      const f1 = checkAccount(await q.accountInfo());
      if (f1) throw new Error(`${f1.code}: ${f1.detail}`);
      release();
      let windows = null;
      for await (const m of q) {
        if (m.type === 'system' && m.subtype === 'init') {
          const f2 = checkInit(m, null);
          if (f2) throw new Error(`${f2.code}: ${f2.detail}`);
        } else if (m.type === 'rate_limit_event') {
          if (overageOf(m.rate_limit_info)) throw new Error('the subscription reports paid overage in use');
          windows = windowsOf(m.rate_limit_info) ?? windows;
        } else if (m.type === 'result') break;
      }
      if (!windows) throw new Error('the check finished without usage numbers');
      return windows;
    })();
    try {
      return await Promise.race([work, new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`no answer in ${PROBE_TIMEOUT_MS / 1000}s`)), PROBE_TIMEOUT_MS); })]);
    } finally {
      clearTimeout(timer);
      if (!opened) release();
      try { await q.interrupt?.(); } catch { /* finished */ }
      try { q.return?.(); } catch { /* gone */ }
      work.catch(() => {});
    }
  }

  live(sid) {
    const s = this.sessions.get(sid);
    return s && !s.closed ? s : null;
  }

  /**
   * casa's "New project" (op add_project): checked, written to the config
   * file, then live. Sessions are untouched; the list rides the reply, a
   * `projects` frame and every later hello.
   */
  async addProject(a) {
    if (!this.o.configPath) throw new Error('this runner does not know its config file; add the project by hand');
    const home = this.o.parentEnv.HOME ?? this.o.parentEnv.USERPROFILE ?? homedir();
    const o = { roots: [home, ...(this.c.projectRoots ?? [])], avoid: [this.worktreeRoot, dirname(this.o.configPath)] };
    // Teams put worker worktrees under worktreeRoot, which must never sit
    // inside a project's repository (checkTeams turns teams off for that at
    // start-up). Refuse such a project rather than let it break teams later.
    if (this.team && this.worktreeRoot) {
      const p = checkProject(a, this.c.projects, o);
      const repo = await this.team.o.wt.repoOf(p.path).catch(() => null);
      if (repo && withinProjects(this.worktreeRoot, [{ path: repo.top }])) throw new Error(`${p.path} is in the git repository ${repo.top}, which holds this runner's worktrees (${this.worktreeRoot})`);
    }
    const r = addProject(this.o.configPath, { name: a.name, path: a.path }, o);
    this.c.projects = r.projects;
    this.log(`project ${r.project.name} added live: ${r.project.path}`);
    if (this.casaFeatures.includes('projects1')) this.o.link.send({ type: 'projects', projects: this.c.projects });
    return r;
  }

  /** Where New project's folder picker may look and create: the user's home, then config "projectRoots". */
  browseRoots() {
    return [this.o.parentEnv.HOME ?? this.o.parentEnv.USERPROFILE ?? homedir(), ...(this.c.projectRoots ?? [])];
  }

  // ---------------------------------------------------------- requests ---
  async onRequest(f) {
    const reply = (ok, data) => this.o.link.send({ type: 'reply', rid: f.rid, ok, ...(ok ? { data } : { error: String(data) }) });
    try { reply(true, await this.handle(f.op, f.args ?? {})); } catch (e) { reply(false, e?.message ?? e); }
  }

  checkCwd(cwd) {
    const roots = this.worktreeRoot ? [...this.c.projects, { name: '(worktrees)', path: this.worktreeRoot }] : this.c.projects;
    if (!withinProjects(cwd, roots)) throw new Error(`${cwd} is not one of this runner's projects`);
  }

  /** casa's `team` argument on start/send, checked. Only a top manager comes from casa. */
  teamArg(a) {
    const t = a.team;
    if (!t) return null;
    if (!this.team) throw new Error('this runner has teams turned off');
    if (t.role !== 'manager') throw new Error('casa can only start or resume a top manager');
    return { askDeploy: t.ask_deploy === true, models: t.models && typeof t.models === 'object' ? t.models : null };
  }

  /** Worker sessions take input only from their manager, never from casa. */
  refuseWorker(sid, what) {
    if (this.team?.isWorker(sid)) throw new Error(`${what} refused: worker sessions answer only to their manager`);
  }

  async handle(op, a) {
    switch (op) {
      case 'start': {
        if (this.updating) throw new UpdatingError();
        if (this.drainState) throw new DrainingError();
        if (this.fault) throw new Error(`runner preflight fault: ${this.fault.code} — ${this.fault.detail}`);
        const disk = await this.diskCheck();
        if (disk.refuse) throw new Error(disk.refuse);
        const p = this.c.projects.find((x) => x.name === a.project);
        if (!p) throw new Error(`unknown project ${a.project}`);
        if (!MODES.includes(a.mode)) throw new Error(`unknown mode ${a.mode}`);
        if (this.sessions.has(a.sid)) throw new Error('session already running');
        const t = this.teamArg(a);
        if (t && a.bare) throw new Error('a bare session cannot be a manager');
        if (t) await this.team.addManager({ sid: a.sid, project: p.name, cwd: p.path, fresh: true, ...t });
        if (a.bare) this.bare.add(a.sid);
        // Picked by availability: stale or unchecked accounts are probed first (bounded wait).
        await this.freshenForPick();
        const s = this.newSession({ sid: a.sid, cwd: p.path, mode: t ? MANAGER_MODE : a.mode, model: a.model, title: a.title, resume: false, extras: a.bare ? WRITER_EXTRAS : undefined });
        s.push(a.content);
        if (disk.warn) this.emitFor(a.sid)({ k: 'note', level: 'warn', text: disk.warn });
        // Devon's first message: he is owed a reply before any tool call.
        if (t && fromDevon(a)) this.team.userArrived(a.sid, { busy: false, text: textOfContent(a.content) });
        const node = t ? this.team.get(a.sid) : null;
        return { cwd: p.path, ...(node ? { team: { repo: !!node.repo, branch: node.branch } } : {}) };
      }
      case 'send': {
        // Not even into a live session: nothing may start a turn while the
        // tree is about to change. casa holds the message (retryable).
        if (this.updating) throw new UpdatingError();
        this.refuseWorker(a.sid, 'a message from casa');
        this.resumer.clear(a.sid, fromDevon(a) ? 'Devon wrote to it' : 'casa sent it a message', fromDevon(a) ? 'devon' : 'casa');
        const t = this.teamArg(a);
        let s = this.reusable(a.sid);
        let resumed = !s;
        // Mid-turn, the model only sees this at its next tool result.
        const busy = !!s && !s.closed && ['running', 'starting', 'waiting'].includes(s.status);
        if (!s) {
          // Resume. casa passes what it knows; the runner re-checks the cwd.
          if (this.fault) throw new Error(`runner preflight fault: ${this.fault.code}`);
          this.checkCwd(a.cwd);
          if (a.takeover) await this.assertNotLive(a.sid);
          if (t) {
            // casa's project for this session wins when its folder sits inside
            // the session's cwd (a session moved to a project after it started).
            const named = this.c.projects.find((x) => x.name === a.project && withinProjects(x.path, [{ path: a.cwd }]));
            const p = named ?? this.c.projects.find((x) => withinProjects(a.cwd, [x]));
            await this.team.addManager({ sid: a.sid, project: p?.name ?? a.project ?? '', cwd: a.cwd, path: named?.path ?? null, ...t });
          }
          // Another send may have resumed it during the awaits above: one process per session.
          s = this.reusable(a.sid);
          resumed = !s;
          s ??= this.newSession({ sid: a.sid, cwd: a.cwd, mode: t ? MANAGER_MODE : MODES.includes(a.mode) ? a.mode : this.fallbackMode(), model: a.model, resume: true, extras: this.bare.has(a.sid) || a.bare ? WRITER_EXTRAS : undefined });
        } else if (t) this.team.setSettings(a.sid, t);
        const cmd = compactCommand(a.content);
        if (cmd) {
          // Never with a notice in front (it would not be a command any more): that rides the next message.
          const skipped = s.compact({ text: cmd });
          if (skipped) {
            this.log(`session ${String(a.sid).slice(0, 8)}: /compact not sent: ${skipped}`);
            if (a.from !== 'casa') this.emitFor(a.sid)({ k: 'note', text: `/compact not sent: ${skipped}` });
          }
          return { resumed, ...(skipped ? { skipped } : {}) };
        }
        // A setting Devon changed while the manager was busy rides his next message.
        const note = this.team?.takeNotices(a.sid);
        s.push(note ? [{ type: 'text', text: note }, ...(typeof a.content === 'string' ? [{ type: 'text', text: a.content }] : a.content)] : a.content);
        // Devon is owed a reply: until the manager writes text, every tool
        // call it makes is refused (team.mjs gate). Not for casa's own
        // prompts (the Hand off procedure, /compact).
        if (fromDevon(a)) this.team?.userArrived(a.sid, { busy, text: textOfContent(a.content) });
        return { resumed };
      }
      case 'worker_account': {
        // Devon's Auto / <account> choice for NEW workers on this machine.
        return this.book.setMode(String(a.mode ?? ''));
      }
      case 'stop_worker': {
        const n = this.team?.get(a.sid);
        if (!n || !n.parent) throw new Error('not a worker session');
        this.resumer.clear(a.sid, 'Devon stopped it', 'devon');
        return await this.team.stopNode(n, { why: 'Devon stopped it from his phone', by: 'devon' });
      }
      case 'stop_manager': {
        // Archive: the top manager, its active workers, and a retired mark so
        // wake()/kick() never resume it. A manager the team does not know
        // (teams off, state lost) is just closed.
        this.refuseWorker(a.sid, 'stop_manager');
        this.resumer.clear(a.sid, 'Devon archived it', 'devon');
        if (this.team?.get(a.sid)) return await this.team.retire(a.sid, { why: String(a.why ?? 'archived by Devon').slice(0, 200) });
        const s = this.live(a.sid);
        if (s) s.close('closed');
        return { known: false, stopped: 0, closed: !!s };
      }
      case 'unretire': {
        this.refuseWorker(a.sid, 'unretire');
        return this.team?.get(a.sid) ? this.team.unretire(a.sid) : { known: false };
      }
      case 'team_settings': {
        if (!this.team) throw new Error('this runner has teams turned off');
        return this.team.setSettings(a.sid, { askDeploy: typeof a.ask_deploy === 'boolean' ? a.ask_deploy : undefined, models: a.models });
      }
      case 'answer': {
        this.refuseWorker(a.sid, 'an approval answer from casa');
        const s = this.live(a.sid);
        if (!s || !s.answer(a.rid, a.answer ?? {})) throw new Error('that request is no longer waiting');
        return { ok: true };
      }
      case 'autoresume_cancel': {
        // Devon's "Don't resume" on the chat or its overview row. Allowed for a
        // worker too: it sends the worker nothing, it only stops a resume.
        return { cancelled: this.resumer.clear(a.sid, 'Devon cancelled the auto-resume', 'devon') };
      }
      case 'interrupt': { this.refuseWorker(a.sid, 'an interrupt from casa'); this.resumer.clear(a.sid, 'Devon interrupted it', 'devon'); const s = this.live(a.sid); if (s) await s.interrupt(); return { live: !!s }; }
      case 'mode': {
        this.refuseWorker(a.sid, 'a mode change from casa');
        if (!MODES.includes(a.mode)) throw new Error(`unknown mode ${a.mode}`);
        const s = this.live(a.sid);
        return { mode: s ? await s.setMode(a.mode) : a.mode, live: !!s };
      }
      case 'model': { this.refuseWorker(a.sid, 'a model change from casa'); const s = this.live(a.sid); if (s) await s.setModel(a.model); const n = this.team?.get(a.sid); if (n) this.team.setModel(n, a.model); return { live: !!s }; }
      case 'close': { this.refuseWorker(a.sid, 'a close from casa (use stop_worker)'); this.resumer.clear(a.sid, 'Devon closed it', 'devon'); const s = this.live(a.sid); if (s) s.close('closed'); return { live: !!s }; }
      case 'rename': {
        try { await this.o.sdk.renameSession?.(a.sid, String(a.title).slice(0, 200), { dir: a.cwd }); } catch { /* casa's title is authoritative */ }
        return { ok: true };
      }
      case 'upload': {
        this.checkCwd(a.cwd);
        const data = Buffer.from(String(a.data ?? ''), 'base64');
        if (data.length > this.c.maxFileMB * 1024 * 1024) throw new Error('file too large');
        const dir = join(a.cwd, this.c.uploadDir);
        await mkdir(dir, { recursive: true });
        const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
        const name = `${stamp}-${safeName(a.name)}`;
        await writeFile(join(dir, name), data, { flag: 'wx' });
        return { path: `${this.c.uploadDir}/${name}`, size: data.length };
      }
      case 'external_list': {
        // EVERY transcript in every project, then paged here: a per-project
        // limit hid older sessions (11 on HomeLab), and probe sessions ate the
        // slots. casa passes the ids it owns AND the ones it archived, so
        // neither takes a place on a page; `older` says whether more exist.
        const owned = new Set([...(a.owned ?? []), ...(a.hidden ?? []), ...this.sessions.keys()]);
        const infos = [];
        const seen = new Set();
        for (const p of this.c.projects) {
          try { infos.push(...await listProjectSessions(this.o.sdk, p.path, seen)); } catch { /* no transcripts */ }
        }
        const uniq = [...new Map(infos.map((s) => [s.sessionId, s])).values()];
        const all = classify(uniq, await liveRegistry(this.configDir), owned);
        // headless / entrypoint / continued_from are read from the transcript's
        // head, for the page being returned only (a few KB each, cached).
        const known = uniq.map((s) => s.sessionId);
        if (a.page === undefined) return await tagTranscripts(all.slice(0, Math.min(500, Number(a.limit) || 60)), known, this.configDir);
        const limit = Math.min(500, Math.max(1, Number(a.limit) || 60));
        const offset = Math.max(0, Number(a.offset) || 0);
        return { sessions: await tagTranscripts(all.slice(offset, offset + limit), known, this.configDir), total: all.length, offset, older: offset + limit < all.length };
      }
      case 'external_info': {
        // Title and cwd for transcripts casa holds only an id for (rows archived
        // without a body). Unknown ids are simply absent from the answer.
        const out = [];
        const items = (Array.isArray(a.items) ? a.items : []).slice(0, 100);
        const folders = await transcriptFolders(this.configDir, items.map((e) => String(e?.id ?? '')));
        for (const e of items) {
          const id = String(e?.id ?? '');
          if (!id) continue;
          try {
            const info = await this.o.sdk.getSessionInfo?.(id, lookupOptions(id, e.cwd, folders));
            if (info?.sessionId) out.push({ id, title: String(info.customTitle || info.summary || info.firstPrompt || '(untitled)').slice(0, 120), cwd: info.cwd ?? null, last: info.lastModified ?? null });
          } catch { /* not on this machine */ }
        }
        return { items: out };
      }
      case 'external_read': {
        const msgs = await this.o.sdk.getSessionMessages(a.id, await this.lookup(a.id, a.cwd));
        const events = [];
        for (const m of msgs.slice(-600)) events.push(...await normalizeStored(m));
        // Same evidence as a take-over: the registry AND the transcript's mtime
        // (fetched here; casa does not know it), so "watch only" is accurate.
        const cls = await this.liveness(a.id, a.cwd);
        return { events: events.slice(-400), live: cls?.live ?? true, why: cls?.why ?? null };
      }
      case 'takeover_check': { await this.assertNotLive(a.id); return { ok: true }; }
      // ------------------------------------------- Hand off (handoff1) ---
      case 'git_state': {
        this.checkCwd(a.cwd);
        return await gitState(a.cwd, { env: gitEnv(this.o.gitParentEnv ?? this.o.parentEnv), git: this.o.git });
      }
      case 'handoff_save': {
        const text = String(a.text ?? '');
        if (!text.trim() || text.length > 200_000) throw new Error('a handoff document must be 1 to 200000 characters');
        const dir = this.c.handoffDir ?? join(this.o.parentEnv.HOME ?? homedir(), 'handoffs');
        return { path: await saveDoc(dir, a.name, text) };
      }
      case 'transcript_digest': {
        // A terminal session: refused while anything may still be writing it.
        const cls = await this.liveness(a.id, a.cwd);
        if (cls?.live) throw new Error(`refused: that session may still be live (${cls.why}); stop it there first`);
        const msgs = await this.o.sdk.getSessionMessages(a.id, await this.lookup(a.id, a.cwd));
        if (!msgs?.length) throw new Error('that transcript has no messages to hand off');
        const d = digest(msgs, Math.min(400_000, Math.max(10_000, Number(a.max) || 150_000)));
        return { ...d, messages: msgs.length };
      }
      case 'handoff_team': {
        // A top manager handed off by casa's procedure: the team moves to the
        // new session (casa already holds its row), which starts now.
        if (!this.team) throw new Error('this runner has teams turned off');
        if (this.updating) throw new UpdatingError();
        const n = this.team.get(a.sid);
        if (!n || n.parent) throw new Error('not a top manager on this runner');
        if (this.live(a.new_sid) || this.team.get(a.new_sid)) throw new Error('the new session id is already in use');
        const t = this.teamArg({ team: a.team ?? { role: 'manager' } });
        return this.team.transfer(n, { sid: String(a.new_sid), content: a.content, settings: t, title: a.title ?? null, model: a.model ?? null });
      }
      case 'add_project': return this.addProject(a);
      case 'list_dirs': return listDirs(a.path, { roots: this.browseRoots() });
      case 'make_dir': {
        const r = makeDir(a.parent, a.name, { roots: this.browseRoots(), avoid: [this.worktreeRoot, this.o.configPath ? dirname(this.o.configPath) : null].filter(Boolean) });
        this.log(`folder created for New project: ${r.path}`);
        return r;
      }
      case 'self_update': return await this.selfUpdate(a);
      case 'drain': return await this.setDrain(a);
      case 'pause': return await this.setPause(a);
      case 'project_limits': return this.setProjectLimits(a);
      case 'lost_workers': return await this.lostWorkers(a);
      case 'resume_lost': {
        if (!this.team) throw new Error('this runner has no teams');
        if (this.updating || this.drainState) throw new Error('the runner is updating; try again when it is back');
        return this.team.resumeLostByDevon(String(a.sid ?? ''));
      }
      case 'start_remote_worker': {
        // rworker1: a manager on another runner starts a worker HERE (casa checked the project and woke this machine).
        if (!this.team) throw new Error('this runner has teams turned off');
        const name = String(a.project ?? '').trim().toLowerCase();
        const p = this.c.projects.find((x) => String(x.name).trim().toLowerCase() === name);
        if (!p) throw new Error(`project "${a.project}" is not registered on ${this.c.runner}`);
        return await this.team.startForRemote({ manager: a.manager ?? {}, project: { name: p.name, path: p.path }, args: a.args ?? {}, request: a.request ? String(a.request) : null });
      }
      case 'remote_worker_op': {
        if (!this.team) throw new Error('this runner has teams turned off');
        return await this.team.remoteOpHere(a);
      }
      case 'wake': return await (this.o.wake ?? sendWake)({ mac: a.mac, broadcast: a.broadcast, ip: a.ip });
      case 'probe': return await (this.o.probe ?? probeHost)({ ip: a.ip, ports: a.ports, timeout_ms: a.timeout_ms });
      case 'comfy': return await (this.o.comfy ?? comfyCall)({ method: a.method, path: a.path, json: a.json, upload: a.upload });
      case 'harness': return await (this.o.harness ?? harnessCall)({ method: a.method, path: a.path, json: a.json, body_b64: a.body_b64, timeout_ms: a.timeout_ms });
      default: throw new Error(`unknown op ${op}`);
    }
  }

  // ------------------------------------------------ update (update1) ---
  /** Every process this runner holds open: phone sessions, managers and workers. */
  liveList() {
    return [...this.sessions.values()].filter((s) => !s.closed).map((s) => {
      const n = this.team?.get(s.sid);
      return { sid: s.sid, status: s.status, role: n ? (n.parent ? 'worker' : 'manager') : 'session' };
    });
  }

  /**
   * casa's Update button (src/update.mjs). Answers at once — refused, or
   * started — and streams the rest as ephemeral `update` frames; an update
   * takes minutes and casa's request would time out. On success the process
   * exits EXIT_UPDATED for its supervisor.
   *
   * NEVER interrupts a turn. 2026-12-02 03:xx: an update forced "while
   * sessions looked idle" landed 4 s after Devon wrote, and closing the
   * session cut off the reply the manager was writing. So, in ONE synchronous
   * step with no await anywhere in it:
   *   1. any open session without force -> refused, `live` (casa offers
   *      Update anyway). Mid-turn ones are listed too: draining holds every
   *      message to this machine until they finish, Devon's call to make;
   *   2. otherwise `updating` is set (start/send/resume now answer
   *      runner_updating, which casa holds and delivers after the restart),
   *      the idle sessions are closed right there, and any mid-turn ones are
   *      DRAINED: each finishes its turn and is closed the moment it ends
   *      (emitFor), then the tree changes. A turn still running after
   *      DRAIN_WARN_MS is named as overdue in the status, and still waited for.
   * Events are already in the link's outbox; it is drained (acked by casa)
   * before the tree changes and again before the exit.
   *
   * Busy machines are the norm with parallel workers (2026-12-02: a worker
   * watched CI for 1.5 h and no update went in for hours); refusing `busy`
   * kept fixes off the runners, so force drains instead.
   */
  async selfUpdate(a) {
    const up = this.o.updater;
    if (!up) throw new Error('this runner cannot update itself (no updater configured)');
    if (this.updating) throw new Error('an update is already running on this runner');
    const force = a.force === true;
    // ---- atomic: check, mark, close. No await until `updating` is set. ----
    const live = this.liveList();
    if (live.length && !force) return { started: false, refused: 'live', live };
    const id = randomUUID();
    this.updating = id;
    // An update under way ends any drain (op drain): it is what the drain waited for.
    this.stopDrain();
    // ...and any pause (op pause). Started some other way (Update), the turns
    // the pause held are still carried on if no restart follows (endUpdate).
    if (this.pauseState) {
      const p = this.pauseState;
      this.stopPause();
      this.pauseRun ??= { reason: PAUSE_REASON, by: p.by, told: p.told, stopping: [], entries: [], queued: {} };
      this.sendPause();
    }
    const send = (f) => { try { this.o.link.send({ type: 'update', id, at: Date.now(), ...f }); } catch { /* casa re-reads the commit at the next hello */ } };
    const open = [...this.sessions.values()].filter((s) => !s.closed);
    const idle = open.filter((s) => !MID_TURN.includes(s.status));
    for (const s of idle) s.close('closed');
    if (open.length > idle.length) this.draining = { since: Date.now() };
    // ---- end of the atomic part ----
    if (idle.length) this.log(`update: closed ${idle.length} idle session${idle.length === 1 ? '' : 's'} (Update anyway)`);
    const waiting = this.waitingList();
    if (waiting.length) this.log(`update: draining, waiting for ${waiting.length} turn${waiting.length === 1 ? '' : 's'} to end`);
    let v;
    try { v = await up.check(); } catch (e) {
      this.endUpdate(`The runner update was refused (${String(e?.message ?? e).slice(0, 200)})`);
      throw e instanceof UpdateRefused ? e : new Error(`update check failed: ${e?.message ?? e}`);
    }
    this.code = v;
    // Started by a drain (op drain, update): said first, so the card shows why.
    if (typeof a.drained === 'string') send({ state: 'running', step: 'start', text: a.drained, from: v.commit });
    if (idle.length) send({ state: 'running', step: 'stop', text: `Ended ${idle.length} idle session${idle.length === 1 ? '' : 's'} (Update anyway)${waiting.length ? '' : '; none was mid-turn'}`, from: v.commit });
    const work = async () => {
      if (this.draining) await this.drainTurns(send, v.commit);
      const r = await up.apply({
        from: v.commit,
        progress: (p) => send({ state: 'running', ...p, from: v.commit }),
        beforeChange: async () => {
          await this.flush();
          // Their claude processes must be gone before npm replaces node_modules (Windows locks a running .exe).
          const t0 = Date.now();
          while ([...this.sessions.values()].some((s) => !s.closed) && Date.now() - t0 < 15_000) await new Promise((res) => setTimeout(res, 100));
        },
      });
      if (r.ok && r.changed) {
        // A deliberate restart: workers carried over say "runner updated; resumed" and use the update allowance, not the crash cap.
        const marked = this.team?.markUpdateRestart(this.pauseRun ? PAUSE_REASON : 'runner update') ?? 0;
        if (marked) this.log(`update: ${marked} active worker${marked === 1 ? '' : 's'} will be resumed after the restart`);
        send({ state: 'done', step: 'restart', text: 'Restarting on the new code', from: r.from, to: r.to, commits: r.commits ?? null });
        this.log(`updated ${r.from.slice(0, 7)} -> ${r.to.slice(0, 7)}; exiting ${EXIT_UPDATED} for the supervisor to restart`);
        await this.flush();
        // Let the frame and the reply leave before the socket closes.
        setTimeout(() => (this.o.exit ?? ((c) => process.exit(c)))(EXIT_UPDATED), this.o.exitDelayMs ?? 1500);
        return;
      }
      this.endUpdate(r.ok ? 'The runner was already up to date, so it did not restart' : 'The runner update failed and was rolled back, so it did not restart');
      if (r.ok) send({ state: 'done', step: 'current', text: 'Already up to date', from: r.from, to: r.to, commits: 0 });
      else {
        this.logUpdateFailure(r);
        this.code = await up.version();
        // rolled_back: the machine is back where it was (casa's card says "Rollback failed" only for false).
        send({ state: 'failed', step: 'failed', text: r.error, error: String(r.error).slice(0, 1500), from: r.from, to: r.from, rolled_back: !r.rollbackError, rollback_error: r.rollbackError });
      }
    };
    work().catch((e) => { this.endUpdate('The runner update failed, so it did not restart'); send({ state: 'failed', step: 'failed', text: String(e?.message ?? e), error: String(e?.message ?? e), from: v.commit, to: v.commit }); });
    return { started: true, id, from: v.commit, short: v.short, ended: idle.length, draining: waiting };
  }

  /**
   * A failed update, in runner.log for whoever reads it at the machine: the
   * error, the rollback's outcome, and npm's last 40 lines (2026-12-09 the Work
   * PC's log had no line at all, and npm's own debug log had rotated away).
   * Written straight to the supervisor's log file (CASA_RUNNER_LOG, as
   * src/crash.mjs does) as well as through the usual log.
   */
  logUpdateFailure(r) {
    const head = `update FAILED (${r.rollbackError ? `ROLLBACK FAILED: ${r.rollbackError}` : 'nothing left changed: old commit and node_modules checked'}): ${String(r.error).split('\n')[0]}`;
    this.log(head);
    const body = [head, ...(r.output ? ['npm said:', ...String(r.output).split('\n').map((l) => `  [npm] ${l}`)] : [])];
    const file = this.o.updateLogFile ?? process.env.CASA_RUNNER_LOG;
    if (file) { try { appendFileSync(file, body.map((l) => `${new Date().toISOString()} [runner] ${l}`).join('\n') + '\n'); return; } catch { /* unwritable: fall through */ } }
    for (const l of body.slice(1)) this.log(l);
  }

  // ------------------------------------------------- drain (drain1) ---
  /**
   * Op drain {on, update?}: Devon's "Update when idle" for a machine whose
   * team is never idle all at once (workpc's Notivelo team). While on:
   *   - `start` (a new top-level session) and start_worker answer
   *     runner_draining (DrainingError); a manager reads it verbatim;
   *   - sends into existing sessions, resumes and team nudges carry on, so
   *     running turns finish and the team winds down by itself;
   *   - with `update`, the FIRST moment no session is mid-turn (MID_TURN, the
   *     same predicate selfUpdate's check uses) the runner calls
   *     selfUpdate({force}) in the same synchronous step as the check (from
   *     emitFor on every status event, and a poll as a safety net): the idle
   *     sessions are closed (resumable) and `updating` set before any message
   *     can arrive. Success exits 42 as usual. A refusal (dirty checkout, not
   *     on main...) turns the drain OFF and is reported: the reply (when it
   *     fired at once), an `update` frame with state failed, and the hello's
   *     `drain.error`.
   * `on: false` cancels. In memory only: a restart (or any update) clears it.
   */
  async setDrain(a) {
    if (a?.on !== false && this.pauseState) throw new Error(DRAIN_PAUSE_CLASH);
    if (a?.on === false) {
      const was = !!this.drainState;
      this.stopDrain();
      this.drainError = null;
      if (was) { this.log('drain: cancelled'); this.sendDrain(); }
      return { cancelled: was, drain: this.drainView() };
    }
    if (this.updating) throw new Error('an update is already running on this runner');
    const update = a?.update === true;
    if (update && !this.o.updater) throw new Error('this runner cannot update itself (no updater configured)');
    // A checkout the update would refuse (dirty, not on main) is said NOW, not hours later at the idle moment.
    if (update) {
      try { await this.o.updater.check(); } catch (e) { throw new Error(`drain not started: the update would be refused: ${e?.message ?? e}`); }
      if (this.updating) throw new Error('an update is already running on this runner');
    }
    const prev = this.drainState;
    clearInterval(prev?.timer);
    this.drainState = { since: prev?.since ?? Date.now(), update, by: typeof a?.by === 'string' ? a.by.slice(0, 60) : prev?.by ?? null, timer: null, key: null };
    this.drainError = null;
    this.log(`drain: on${update ? '; updating at the first moment no session is mid-turn' : ''} (${this.waitingList().length} mid-turn now)`);
    if (update) {
      const t = setInterval(() => this.drainCheck(), this.o.drainPollMs ?? DRAIN_POLL_MS);
      t.unref?.();
      this.drainState.timer = t;
    }
    // Nothing mid-turn right now: the update starts in this same step.
    const fired = this.drainCheck();
    if (!fired) return { drain: this.drainView() };
    const r = await fired;
    if (r.error) throw new Error(`drain is off: the update was refused: ${r.error}`);
    return { drain: null, update: r.update };
  }

  /**
   * Called on every status event while draining (and by the poll). No await
   * between the mid-turn check and selfUpdate's own check-mark-close.
   * @returns {Promise<{update?: object, error?: string}>|null}   the update's start, when it fired
   */
  drainCheck() {
    const d = this.drainState;
    if (!d) return null;
    const waiting = this.waitingList();
    if (!waiting.length && d.update && !this.updating) return this.drainFire(d);
    const key = waiting.map((w) => w.sid).join(',');
    if (key !== d.key) { d.key = key; this.sendDrain(); }
    return null;
  }

  drainFire(d) {
    const mins = Math.max(0, Math.round((Date.now() - d.since) / 60_000));
    const text = `Drain: no session was mid-turn after ${mins} min; updating now${d.by ? ` (asked by ${d.by})` : ''}`;
    this.log(text);
    // selfUpdate's synchronous part runs inside this call: it marks
    // `updating` and stops the drain before returning its promise.
    const p = this.selfUpdate({ force: true, drained: text });
    // casa's card stops saying "Draining" (the update's own frames take over).
    this.sendDrain();
    return p.then((update) => ({ update }), (e) => {
      const error = String(e?.message ?? e);
      this.stopDrain();
      this.drainError = { at: Date.now(), error: error.slice(0, 500) };
      this.log(`drain: the update was REFUSED (${error}); drain is off`);
      try { this.o.link.send({ type: 'update', id: null, at: Date.now(), state: 'failed', step: 'failed', text: `Drain ended: the update was refused: ${error}`, error: error.slice(0, 1500), from: this.code?.commit ?? null, to: this.code?.commit ?? null }); } catch { /* the hello carries drain.error */ }
      this.sendDrain();
      return { error };
    });
  }

  stopDrain() {
    if (!this.drainState) return;
    clearInterval(this.drainState.timer);
    this.drainState = null;
  }

  /** For the hello and `drain` frames: on, and how many sessions are still mid-turn; or the last refusal; else null. */
  drainView() {
    const d = this.drainState;
    if (!d) return this.drainError ? { on: false, error: this.drainError.error, at: this.drainError.at } : null;
    const waiting = this.waitingList();
    return { on: true, update: d.update, since: d.since, by: d.by, waiting: waiting.length, sessions: waiting.slice(0, 20) };
  }

  sendDrain() {
    if (!this.casaFeatures.includes('drain1')) return;
    try { this.o.link.send({ type: 'drain', drain: this.drainView() }); } catch { /* the next hello carries it */ }
  }

  // ------------------------------------------------- pause (pause1) ---
  /**
   * Op pause {on, update, minutes?, by}: Devon's "Update when idle", the
   * gentle way (a drain refuses new work and can wait forever; this does
   * neither):
   *   - NOTICE: every session mid-turn now, and every one that starts a turn
   *     during the pause, gets a queued message (it reaches the model at its
   *     next tool result; nothing is interrupted): commit and push, write
   *     down your state, end your turn at a safe point. One that STARTED
   *     during the pause (not open and not a team node when it began) is
   *     "young": it is told to work as usual and commit as it goes. An idle
   *     session is not messaged (that would start a turn).
   *   - NOTHING REFUSED: new sessions, workers and messages go in as usual.
   *     A worker's turn end is held (team updateHold): never nudged, failed
   *     or marked done; it waits, still working, for the update.
   *   - BOUNDED: the update runs at the FIRST moment no session is mid-turn
   *     (selfUpdate's own predicate, in the same synchronous step, as drain
   *     does), or at the deadline. Then the sessions still mid-turn are
   *     stopped at a safe point (pauseStop) and the update proceeds
   *     (force: idle sessions closed, exit 42).
   *   - AFTER THE RESTART: workers resume through Team.resumeLost ("runner
   *     updated; resumed", its own allowance, not the crash cap); a manager
   *     or session stopped at the deadline resumes too (resumePaused).
   *   - Refused at once if the update would be (dirty, not on main) or a
   *     drain is on. `on: false` cancels: whoever was told or held is told to
   *     carry on. In memory only: a restart (or any update) clears it.
   */
  async setPause(a) {
    if (a?.on === false) {
      const p = this.pauseState;
      if (!p) { this.pauseError = null; return { cancelled: false, pause: this.pauseView() }; }
      this.stopPause();
      this.pauseError = null;
      this.log('pause: cancelled');
      this.pauseRelease({ told: p.told, stopping: [], entries: [], queued: {} }, '[runner update] The runner update was cancelled. Carry on with your task where you left off.');
      this.sendPause();
      return { cancelled: true, pause: this.pauseView() };
    }
    if (this.updating) throw new Error('an update is already running on this runner');
    if (this.drainState) throw new Error(PAUSE_DRAIN_CLASH);
    if (a?.update === false) throw new Error('pause is only for an update (update: true); use drain to hold new sessions without one');
    if (!this.o.updater) throw new Error('this runner cannot update itself (no updater configured)');
    if (this.pauseState) return { pause: this.pauseView(), already: true };
    const minutes = a?.minutes === undefined || a?.minutes === null ? PAUSE_DEFAULT_MIN : Number(a.minutes);
    if (!Number.isFinite(minutes) || minutes < 1 || minutes > PAUSE_MAX_MIN) throw new Error(`minutes must be between 1 and ${PAUSE_MAX_MIN}`);
    // A checkout the update would refuse (dirty, not on main) is said NOW, not at the deadline.
    try { await this.o.updater.check(); } catch (e) { throw new Error(`pause not started: the update would be refused: ${e?.message ?? e}`); }
    if (this.updating) throw new Error('an update is already running on this runner');
    if (this.drainState) throw new Error(PAUSE_DRAIN_CLASH);
    if (this.pauseState) return { pause: this.pauseView(), already: true };
    const since = Date.now();
    const ms = minutes * (this.o.pauseMinuteMs ?? 60_000);
    const known = new Set([...this.sessions.keys(), ...(this.team ? [...this.team.nodes.keys()] : [])]);
    this.pauseState = { since, deadline: since + ms, minutes, by: typeof a?.by === 'string' ? a.by.slice(0, 60) : null, timer: null, poll: null, key: null, told: new Set(), known };
    this.pauseError = null;
    const p = this.pauseState;
    p.timer = setTimeout(() => { if (this.pauseState === p && !this.updating) this.pauseFire('deadline'); }, ms);
    p.timer.unref?.();
    p.poll = setInterval(() => this.pauseCheck(), this.o.drainPollMs ?? DRAIN_POLL_MS);
    p.poll.unref?.();
    const waiting = this.waitingList();
    this.log(`pause: on; updating at the first moment no session is mid-turn, or in ${minutes} min at the latest (${waiting.length} mid-turn now)`);
    // Nothing mid-turn right now: the update starts in this same step.
    const fired = this.pauseCheck();
    if (!fired) {
      for (const w of waiting) { p.told.add(w.sid); this.pauseTell(w.sid); }
      this.sendPause();
      return { pause: this.pauseView() };
    }
    const r = await fired;
    if (r.error) throw new Error(`pause is off: the update was refused: ${r.error}`);
    return { pause: null, update: r.update };
  }

  /** A status event while pausing: tell a session that starts a turn (once), then look for the idle moment. */
  pauseSeen(sid, status) {
    const p = this.pauseState;
    if (MID_TURN.includes(status) && !p.told.has(sid)) {
      p.told.add(sid);
      // Not inside the status event: the notice's own push sets the status again.
      queueMicrotask(() => { if (this.pauseState === p) this.pauseTell(sid); });
    }
    this.pauseCheck();
  }

  /** The notice, as a queued message (the model reads it at its next tool result), and on the session's stream. */
  pauseTell(sid) {
    const p = this.pauseState;
    const s = this.live(sid);
    if (!p || !s || !MID_TURN.includes(s.status)) return;
    const left = Math.max(0, p.deadline - Date.now()) / (this.o.pauseMinuteMs ?? 60_000);
    const text = p.known.has(sid) ? pauseNotice(left) : pauseYoungNotice(left);
    this.emitFor(sid)({ k: 'user', text, by: 'runner' });
    s.push([{ type: 'text', text }]);
  }

  /**
   * Called on every status event while pausing (and by the poll). No await
   * between the mid-turn check and selfUpdate's own check-mark-close.
   * @returns {Promise<{update?: object, error?: string}>|null}
   */
  pauseCheck() {
    const p = this.pauseState;
    if (!p || this.updating) return null;
    const waiting = this.waitingList();
    if (!waiting.length) return this.pauseFire('idle');
    const key = waiting.map((w) => w.sid).join(',');
    if (key !== p.key) { p.key = key; this.sendPause(); }
    return null;
  }

  /**
   * The update, now: at the idle moment, or at the deadline with sessions
   * still mid-turn (each stopped at a safe point once the update's check has
   * passed; the update's drain waits for them and closes each as it stops).
   */
  pauseFire(kind) {
    const p = this.pauseState;
    this.stopPause();
    const mins = Math.max(0, Math.round((Date.now() - p.since) / 60_000));
    const waiting = kind === 'deadline' ? this.waitingList() : [];
    const by = p.by ? ` (asked by ${p.by})` : '';
    const text = kind === 'idle'
      ? `Pause: no session was mid-turn after ${mins} min; updating now${by}`
      : `Pause: the ${p.minutes}-min deadline passed with ${waiting.length} session${waiting.length === 1 ? '' : 's'} mid-turn; stopping ${waiting.length === 1 ? 'it' : 'them'} at a safe point and updating now${by}`;
    this.log(text);
    const run = { reason: PAUSE_REASON, by: p.by, told: p.told, stopping: waiting.map((w) => w.sid), entries: [], queued: {} };
    this.pauseRun = run;
    // selfUpdate's synchronous part runs inside this call: `updating` is set before it returns.
    const pr = this.selfUpdate({ force: true, drained: text });
    this.sendPause();
    return pr.then((update) => {
      for (const sid of run.stopping) {
        const s = this.live(sid);
        if (s) this.pauseStop(s, run).catch((e) => this.log(`pause: stopping ${sid.slice(0, 8)} failed: ${e?.message ?? e}`));
      }
      return { update };
    }, (e) => {
      const error = String(e?.message ?? e);
      this.pauseError = { at: Date.now(), error: error.slice(0, 500) };
      this.log(`pause: the update was REFUSED (${error}); pause is off`);
      try { this.o.link.send({ type: 'update', id: null, at: Date.now(), state: 'failed', step: 'failed', text: `Pause ended: the update was refused: ${error}`, error: error.slice(0, 1500), from: this.code?.commit ?? null, to: this.code?.commit ?? null }); } catch { /* the hello carries pause.error */ }
      this.sendPause();
      return { error };
    });
  }

  /**
   * A session still mid-turn at the deadline: its running tool call may
   * finish (up to PAUSE_GRACE_MS; a stop never lands mid-write), then the
   * turn is interrupted through the SDK. What it had queued, and who it is,
   * are written down first (synchronously: an exit follows) so the next
   * process resumes it. A turn that ends by itself meanwhile is left alone.
   */
  async pauseStop(s, run) {
    const grace = this.o.pauseGraceMs ?? PAUSE_GRACE_MS;
    const t0 = Date.now();
    while (!s.closed && MID_TURN.includes(s.status) && s.tools.size && Date.now() - t0 < grace) await new Promise((r) => setTimeout(r, Math.min(250, Math.max(5, grace / 20))));
    if (s.closed || !MID_TURN.includes(s.status)) return false;
    const n = this.team?.get(s.sid) ?? null;
    const queued = s.queue.map((m) => m.message?.content).flatMap((c) => (typeof c === 'string' ? [{ type: 'text', text: c }] : Array.isArray(c) ? c : []))
      .filter((b) => !(b?.type === 'text' && String(b.text ?? '').startsWith('[runner update]')));
    run.queued[s.sid] = queued;
    run.entries = run.entries.filter((e) => e.sid !== s.sid);
    run.entries.push({ sid: s.sid, kind: n ? (n.parent ? 'worker' : 'manager') : 'session', cwd: s.o.cwd, mode: s.mode, model: s.choice, account: s.o.account ?? null, bare: this.bare.has(s.sid), queued, at: Date.now() });
    this.savePaused(run);
    const late = s.tools.size > 0;
    this.log(`pause: stopping ${s.sid.slice(0, 8)} at the deadline${late ? ` (its tool call ran past ${Math.round(grace / 1000)} s)` : ' between tool calls'}`);
    this.emitFor(s.sid)({ k: 'note', level: 'warn', text: `Stopped for the runner update (${PAUSE_REASON}); it is resumed automatically after the update.` });
    await s.interrupt();
    return true;
  }

  /**
   * Carry on what a pause told, held or stopped, when no restart follows
   * (cancelled, the update refused, already current, failed): held and
   * stopped workers, stopped managers and sessions, and every live session
   * that was told to stop. With `closedManagers`, a told top manager whose
   * process the update closed is relaunched too.
   */
  pauseRelease(run, text, { closedManagers = false } = {}) {
    const content = (sid) => [{ type: 'text', text }, ...(run.queued?.[sid] ?? [])];
    const done = new Set();
    const go = (sid, fn) => {
      if (done.has(sid)) return;
      done.add(sid);
      try { fn(); } catch (e) { this.log(`pause: carrying on ${String(sid).slice(0, 8)} failed: ${e?.message ?? e}`); }
    };
    for (const n of this.team?.pauseHeldNodes() ?? []) {
      n.pauseHeld = false;
      if (!n.parent || !ACTIVE.has(n.state) || n.retired) continue;
      go(n.sid, () => {
        if (n.detail === PAUSE_DETAIL) this.team.setState(n, 'working', null);
        this.emitFor(n.sid)({ k: 'user', text, by: 'runner' });
        this.launch(n, content(n.sid), true);
      });
    }
    for (const e of run.entries ?? []) {
      const n = this.team?.get(e.sid);
      go(e.sid, () => {
        if (n) {
          if (n.retired || NO_RESUME_STATES.includes(n.state)) return;
          this.emitFor(e.sid)({ k: 'user', text, by: 'runner' });
          this.launch(n, content(e.sid), true);
          return;
        }
        this.emitFor(e.sid)({ k: 'user', text, by: 'runner' });
        const s = this.reusable(e.sid);
        if (s) s.push(content(e.sid));
        else this.newSession({ sid: e.sid, cwd: e.cwd, mode: MODES.includes(e.mode) ? e.mode : this.fallbackMode(), model: e.model ?? undefined, resume: true, account: e.account ?? undefined, extras: e.bare ? WRITER_EXTRAS : undefined }).push(content(e.sid));
      });
    }
    for (const sid of run.told ?? []) {
      const n = this.team?.get(sid);
      const s = this.live(sid);
      if (n?.parent && !ACTIVE.has(n.state)) continue;
      if (s) go(sid, () => { this.emitFor(sid)({ k: 'user', text, by: 'runner' }); s.push(content(sid)); });
      else if (closedManagers && n && !n.parent && !n.retired && !NO_RESUME_STATES.includes(n.state)) go(sid, () => { this.emitFor(sid)({ k: 'user', text, by: 'runner' }); this.launch(n, content(sid), true); });
    }
    this.clearPaused();
    if (done.size) this.log(`pause: told ${done.size} session${done.size === 1 ? '' : 's'} to carry on`);
    return done.size;
  }

  stopPause() {
    const p = this.pauseState;
    if (!p) return;
    clearTimeout(p.timer);
    clearInterval(p.poll);
    this.pauseState = null;
  }

  /** For the hello and `pause` frames: on (with its deadline and who is still mid-turn); or the last refusal; else null. */
  pauseView() {
    const p = this.pauseState;
    if (!p) return this.pauseError ? { on: false, error: this.pauseError.error, at: this.pauseError.at } : null;
    const waiting = this.waitingList();
    return { on: true, update: true, since: p.since, deadline: p.deadline, minutes: p.minutes, by: p.by, waiting: waiting.length, sessions: waiting.slice(0, 20), told: p.told.size };
  }

  sendPause() {
    if (!this.casaFeatures.includes('pause1')) return;
    try { this.o.link.send({ type: 'pause', pause: this.pauseView() }); } catch { /* the next hello carries it */ }
  }

  savePaused(run) {
    const body = { v: 1, at: Date.now(), reason: run.reason, entries: run.entries };
    if (!this.pausedPath) { this.memPaused = body; return; }
    try {
      writeFileSync(`${this.pausedPath}.tmp`, JSON.stringify(body), { mode: 0o600 });
      renameSync(`${this.pausedPath}.tmp`, this.pausedPath);
    } catch (e) { this.log(`pause: stopped sessions NOT saved (they will not be resumed): ${e.message}`); }
  }

  clearPaused() {
    this.memPaused = null;
    if (this.pausedPath) { try { rmSync(this.pausedPath, { force: true }); } catch { /* resumed once either way */ } }
  }

  /** The last process's stopped sessions, read once and removed. */
  takePaused() {
    let j = this.memPaused ?? null;
    if (this.pausedPath) { try { j = JSON.parse(readFileSync(this.pausedPath, 'utf8')); } catch { /* none */ } }
    this.clearPaused();
    return { at: Number.isFinite(j?.at) ? j.at : null, entries: Array.isArray(j?.entries) ? j.entries.filter((e) => e && typeof e.sid === 'string') : [] };
  }

  /**
   * At start-up: a top manager or phone session the last process's pause
   * stopped mid-turn is resumed once, told why. Workers are Team.resumeLost's.
   * The same checks as an auto-resume; a refusal is said on its stream.
   */
  async resumePaused(paused) {
    const out = [];
    for (const e of paused.entries) {
      if (e.kind === 'worker') continue;
      const n = this.team?.get(e.sid) ?? null;
      const manager = e.kind === 'manager';
      let why = null;
      if (manager && (!n || n.parent)) why = 'its team no longer knows it';
      else if (manager && (n.retired || NO_RESUME_STATES.includes(n.state))) why = n.retired ? 'it was archived' : `it is ${n.state}`;
      else if (!manager && this.live(e.sid)) why = 'it is already running again';
      if (!why) {
        if (!manager) { try { this.checkCwd(e.cwd); } catch (x) { why = x.message; } }
        if (!why) {
          const r = await this.resumeCheck({ sid: e.sid, cwd: e.cwd, team: manager, account: manager ? n.account : e.account });
          if (!r.go) why = r.skip ?? r.wait ?? (r.later ? `${r.why} (until ${new Date(r.later).toISOString()})` : 'the runner cannot run it now');
        }
      }
      if (why) {
        this.log(`pause: ${e.sid.slice(0, 8)} NOT resumed after the update: ${why}`);
        this.emitFor(e.sid)({ k: 'note', level: 'warn', text: `Not resumed after the runner update: ${why}. Send a message to carry on.` });
        out.push({ sid: e.sid, resumed: false, why });
        continue;
      }
      const text = pauseResumeText(paused.at);
      const content = [{ type: 'text', text }, ...(Array.isArray(e.queued) ? e.queued : [])];
      try {
        this.emitFor(e.sid)({ k: 'user', text, by: 'restart' });
        if (manager) this.launch(n, content, true);
        else this.newSession({ sid: e.sid, cwd: e.cwd, mode: MODES.includes(e.mode) ? e.mode : this.fallbackMode(), model: e.model ?? undefined, resume: true, account: e.account ?? undefined, extras: e.bare ? WRITER_EXTRAS : undefined }).push(content);
        this.log(`pause: ${manager ? 'manager' : 'session'} ${e.sid.slice(0, 8)} resumed after the update`);
        out.push({ sid: e.sid, resumed: true });
      } catch (x) {
        this.log(`pause: resuming ${e.sid.slice(0, 8)} failed: ${x?.message ?? x}`);
        out.push({ sid: e.sid, resumed: false, why: String(x?.message ?? x) });
      }
    }
    return out;
  }

  // ------------------------------------------- live team limits (limits1) ---
  /** Every project's team limits: from config.jsonc, the live ones, and the result start_worker uses. */
  projectLimitsList() {
    const base = mergeLimits(TEAM_DEFAULTS, this.c.teamLimits);
    const now = (this.o.now ?? Date.now)();
    return this.c.projects.map((p) => {
      const config = this.c.projectLimits?.[p.name] ?? {};
      const { approved, ...live } = this.liveLimits[p.name] ?? {};
      // Devon's temporary approval (request_more_workers): shown only while it holds.
      const a = approved && approved.until > now ? { ceiling: approved.ceiling, until: approved.until, at: approved.at ?? null } : null;
      return { name: p.name, config, live, effective: mergeLimits(base, { ...config, ...live }), approved: a };
    });
  }

  /**
   * Devon approved a manager's request_more_workers (his answer on the phone,
   * through the session's own ask: no agent has another path here): `project`
   * may run up to `ceiling` (15 or 20) active workers for `hours` (4 or 24). Stored
   * with the project's live limits (an approval outlives a restart), told to
   * casa like any limits change. Asking again renews it.
   */
  setApproval(project, ceiling, why = '', hours = APPROVAL_HOURS[0]) {
    const file = this.c.projectLimitsFile;
    if (!file) throw new Error('this runner has no live limits file (config "projectLimitsFile"), so an approval cannot be kept');
    if (this.limitsError) throw new Error(`the live limits file is broken, so nothing was changed: ${this.limitsError}`);
    if (!APPROVAL_CEILINGS.includes(ceiling)) throw new Error(`ceiling must be one of ${APPROVAL_CEILINGS.join(', ')}`);
    if (!APPROVAL_HOURS.includes(hours)) throw new Error(`hours must be one of ${APPROVAL_HOURS.join(', ')}`);
    const p = this.c.projects.find((x) => x.name === project);
    if (!p) throw new Error(`no project named ${project} on this runner`);
    const now = (this.o.now ?? Date.now)();
    const approved = { ceiling, until: now + hours * 3_600_000, at: now, ...(why ? { why: String(why).slice(0, 500) } : {}) };
    const all = { ...this.liveLimits, [p.name]: { ...(this.liveLimits[p.name] ?? {}), approved } };
    saveLimits(file, all);
    this.liveLimits = all;
    this.log(`project ${p.name}: Devon approved up to ${ceiling} workers until ${new Date(approved.until).toISOString()}`);
    const list = this.projectLimitsList();
    if (this.casaFeatures.includes('limits1')) { try { this.o.link.send({ type: 'project_limits', project_limits: list }); } catch { /* the next hello carries it */ } }
    return approved;
  }

  /**
   * Op project_limits {name, limits}: set (a number) or drop (null) a
   * project's live limits. Checked (src/projects.mjs checkLimits), written to
   * the live limits file atomically, and only then live: the next
   * start_worker in that project's teams uses them. Never touches config.jsonc.
   */
  setProjectLimits(a) {
    const file = this.c.projectLimitsFile;
    if (!file) throw new Error('this runner has no live limits file (config "projectLimitsFile"); set teamLimits in its config by hand');
    if (this.limitsError) throw new Error(`the live limits file is broken, so nothing was changed: ${this.limitsError}`);
    const name = typeof a?.name === 'string' ? a.name.trim() : '';
    const p = this.c.projects.find((x) => x.name === name) ?? this.c.projects.find((x) => x.name.toLowerCase() === name.toLowerCase());
    if (!p) throw new Error(`no project named ${name || '(none)'} on this runner`);
    const patch = checkLimits(a?.limits);
    const next = applyLimits(this.liveLimits[p.name], patch);
    const all = { ...this.liveLimits };
    if (Object.keys(next).length) all[p.name] = next; else delete all[p.name];
    saveLimits(file, all);
    this.liveLimits = all;
    this.log(`project ${p.name}: live team limits now ${JSON.stringify(next)}`);
    const list = this.projectLimitsList();
    if (this.casaFeatures.includes('limits1')) { try { this.o.link.send({ type: 'project_limits', project_limits: list }); } catch { /* the next hello carries it */ } }
    return { project: p.name, limits: list.find((x) => x.name === p.name), project_limits: list };
  }

  /** The sessions an update is still waiting on: open and mid-turn. */
  waitingList() {
    return [...this.sessions.values()].filter((s) => !s.closed && MID_TURN.includes(s.status)).map((s) => {
      const n = this.team?.get(s.sid);
      return { sid: s.sid, status: s.status, role: n ? (n.parent ? 'worker' : 'manager') : 'session', title: n?.title ?? s.o.title ?? null };
    });
  }

  /**
   * Wait for every mid-turn session to end its turn (each is closed as it
   * ends, in emitFor; this loop closes any that went quiet without a status
   * event). Never interrupts. Says who it waits for whenever that changes,
   * every DRAIN_TICK_MS (casa reads silence as failure), and once a turn
   * has run past DRAIN_WARN_MS, as overdue.
   */
  async drainTurns(send, from) {
    const since = this.draining.since;
    const tick = this.o.drainTickMs ?? DRAIN_TICK_MS;
    const cap = this.o.drainWarnMs ?? DRAIN_WARN_MS;
    let said = null;
    let at = 0;
    for (;;) {
      for (const s of this.sessions.values()) if (!s.closed && !MID_TURN.includes(s.status)) s.close('closed');
      const waiting = this.waitingList();
      if (!waiting.length) break;
      const overdue = Date.now() - since >= cap;
      const key = `${overdue}|${waiting.map((w) => w.sid).join(',')}`;
      if (key !== said || Date.now() - at >= tick) {
        const names = waiting.slice(0, 4).map((w) => w.title || w.sid.slice(0, 8)).join(', ') + (waiting.length > 4 ? ` and ${waiting.length - 4} more` : '');
        const mins = Math.round((Date.now() - since) / 60_000);
        const text = overdue
          ? `Draining: still waiting for ${names} after ${mins} min; not interrupting, still waiting`
          : `Draining: waiting for ${names} to finish ${waiting.length === 1 ? 'its turn' : 'their turns'}`;
        if (key !== said) this.log(`update: ${text}`);
        send({ state: 'running', step: 'drain', text, waiting, overdue, since, from });
        said = key;
        at = Date.now();
      }
      await new Promise((r) => setTimeout(r, this.o.drainPollMs ?? 1000));
    }
    this.draining = null;
    send({ state: 'running', step: 'drained', text: `Every turn has ended (${Math.max(1, Math.round((Date.now() - since) / 60_000))} min); updating`, waiting: [], from });
  }

  /**
   * The update is over and this process carries on: take requests again,
   * deliver what was held, and carry on whatever a pause stopped or held
   * (`why` says to them why no restart followed).
   */
  endUpdate(why = null) {
    this.updating = null;
    this.draining = null;
    const run = this.pauseRun;
    this.pauseRun = null;
    if (run) this.pauseRelease(run, `[runner update] ${why ?? 'The runner update ended without a restart'}. You were paused for it: carry on with your task where you left off.`, { closedManagers: true });
    this.deliverHeld();
    this.team?.deliverHeld();
  }

  /** A team node's start while updating: on disk (synchronously, an exit follows), and said on its stream. A worker's or sub-manager's is kept on its node (Team.hold). */
  hold(node, content, resume) {
    if (node.parent) this.team.hold(node, content, resume);
    else this.holdTop(node, content, resume);
    this.log(`update: held a start for ${node.role ?? 'session'} ${node.sid.slice(0, 8)} until the runner is back`);
    this.emitFor(node.sid)({ k: 'note', level: 'warn', text: 'This runner is updating; this message is held and delivered when it is back.' });
    return null;
  }

  holdTop(node, content, resume) {
    const held = this.readHeld();
    held.push({ sid: node.sid, content, resume: !!resume, at: Date.now() });
    this.writeHeld(held);
  }

  writeHeld(held) {
    if (this.heldPath) {
      try {
        writeFileSync(`${this.heldPath}.tmp`, JSON.stringify(held), { mode: 0o600 });
        renameSync(`${this.heldPath}.tmp`, this.heldPath);
      } catch (e) { this.log(`held delivery NOT saved: ${e.message}`); }
    } else this.memHeld = held;
  }

  readHeld() {
    if (!this.heldPath) return this.memHeld ?? [];
    try { const j = JSON.parse(readFileSync(this.heldPath, 'utf8')); return Array.isArray(j) ? j : []; } catch { return []; }
  }

  /**
   * At start-up (main.mjs, a little after the link starts): workers the last
   * process left mid-task are resumed once, or left lost with the reason, and
   * their managers told (Team.resumeLost). Work PC 2026-12-08: eight workers
   * sat "lost" for 8 h after a silent exit, and nobody told their manager.
   */
  async resumeLostWorkers() {
    // What the last process's pause stopped at its deadline (managers, sessions; workers' queued messages).
    const paused = this.takePaused();
    const queued = Object.fromEntries(paused.entries.map((e) => [e.sid, Array.isArray(e.queued) ? e.queued : []]));
    let r = [];
    if (this.team) {
      // Then whatever else the update held, and news no manager had read: after the sweep, so each manager gets one message.
      try { r = await this.team.resumeLost({ check: (n) => this.restartCheck(n), extra: (n) => queued[n.sid] ?? [] }); } finally { if (!this.updating) this.team.deliverHeld(); }
      if (r.length) this.log(`after the restart: ${r.filter((x) => x.resumed).length} worker(s) resumed, ${r.filter((x) => !x.resumed).length} left lost`);
    }
    this.pausedResumed = await this.resumePaused(paused);
    return r;
  }

  /**
   * casa's "List lost workers" (op lost_workers): every worker lost here, with
   * age, reason and whether it may be auto-resumed. `sweep: true` first runs
   * the start-up sweep (Team.resumeLost) for workers nobody was told about:
   * each manager hears once; over 24 h is "needs your decision".
   */
  async lostWorkers(a = {}) {
    if (!this.team) return { swept: [], lost: [] };
    const project = a.project ? String(a.project) : null;
    const swept = a.sweep && !this.updating ? await this.team.resumeLost({ check: (n) => this.restartCheck(n), project }) : [];
    return { swept, lost: this.team.lostList(project) };
  }

  /** The runner's part of "may this lost worker carry on": the same checks as a usage-limit resume. */
  async restartCheck(n) {
    if (this.updating || this.draining) return 'the runner is updating';
    if (this.resumer.get(n.sid)?.state === 'scheduled') return 'it is waiting for its usage limit to reset; the auto-resume carries it on then';
    const r = await this.resumeCheck({ sid: n.sid, team: true, account: n.account });
    if (r.go) return null;
    if (r.later) return `${r.why} (until ${new Date(r.later).toISOString()})`;
    return r.skip ?? r.wait ?? 'the runner cannot run it now';
  }

  /**
   * Starts what hold() kept for top managers: at start-up (main.mjs, after
   * the preflight) and when an update ends without a restart. A manager since
   * retired or gone is skipped; one that cannot start stays held for the next
   * time, and its stream says so. Workers and sub-managers: Team.deliverHeld.
   */
  deliverHeld() {
    if (this.updating || this.fault || !this.team) return 0;
    const held = this.readHeld();
    if (!held.length) return 0;
    if (this.heldPath) { try { rmSync(this.heldPath, { force: true }); } catch { /* delivered once either way */ } } else this.memHeld = [];
    let n = 0;
    const failed = [];
    for (const h of held) {
      const node = this.team.get(h.sid);
      if (!node || node.parent || node.retired || ['stopped', 'rotated'].includes(node.state)) continue;
      try { this.launch(node, h.content, h.resume); n += 1; } catch (e) {
        failed.push(h);
        this.log(`held delivery to ${String(h.sid).slice(0, 8)} failed: ${e.message}`);
        this.emitFor(h.sid)({ k: 'note', level: 'warn', text: `A message held during the runner update could not be delivered (${e.message}); it is kept for the next runner start.` });
      }
    }
    if (failed.length) this.writeHeld(failed);
    if (n) this.log(`delivered ${n} held manager start${n === 1 ? '' : 's'}`);
    return n;
  }

  /**
   * Wait (bounded) until casa has acked every durable frame: the events of
   * the sessions just closed, and anything else in the outbox. An exit with
   * frames still queued would lose them (the outbox lives in this process).
   */
  async flush(ms = this.o.flushMs ?? FLUSH_MS) {
    const box = this.o.link.outbox;
    if (!box || !box.size) return true;
    const t0 = Date.now();
    while (box.size && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 25));
    if (box.size) this.log(`update: ${box.size} event${box.size === 1 ? '' : 's'} still unacked by casa after ${ms} ms`);
    return !box.size;
  }

  /** Fresh evidence every time: the registry, and the transcript's own mtime. */
  async assertNotLive(id) {
    const cls = await this.liveness(id);
    if (cls?.live) throw new Error(`refused: that session may still be live elsewhere (${cls.why})`);
  }

  /** SDK options for one transcript: its folder is named only when that is needed (external.mjs lookupOptions). */
  async lookup(id, cwd) { return cwd ? lookupOptions(id, cwd, await transcriptFolders(this.configDir, [id])) : undefined; }

  async liveness(id, dir) {
    const reg = await liveRegistry(this.configDir);
    let last = Date.now();   // unknown mtime counts as recent: fail closed
    try { const info = await this.o.sdk.getSessionInfo?.(id, await this.lookup(id, dir)); if (typeof info?.lastModified === 'number') last = info.lastModified; } catch { /* keep fail-closed */ }
    const [cls] = classify([{ sessionId: id, lastModified: last }], reg, new Set());
    return cls;
  }
}

/** The /compact a send carries (casa's own, or typed by Devon; its instructions kept), or null. */
export function compactCommand(content) {
  const text = typeof content === 'string' ? content
    : Array.isArray(content) && content.length === 1 && content[0]?.type === 'text' ? content[0].text : null;
  return typeof text === 'string' && /^\/compact(\s|$)/.test(text.trim()) ? text.trim() : null;
}

/**
 * Whether a start/send carries Devon's own words. casa marks every request
 * (`from`: 'devon', 'handoff', 'casa'); an older casa marks none, and then
 * only a slash command (its /compact) is taken as not his.
 */
export function fromDevon(a) {
  if (a?.from != null) return a.from === 'devon';
  return !(typeof a?.content === 'string' && a.content.startsWith('/'));
}
