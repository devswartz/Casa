#!/usr/bin/env node
/*
 * casa-runner — drives Claude Code sessions for casa on THIS machine, under
 * THIS machine's subscription token, which never leaves it.
 *
 *   node runner/src/main.mjs --config /path/to/runner.config.jsonc
 *   (or CASA_RUNNER_CONFIG=/path/to/runner.config.jsonc)
 *
 * Plain cross-platform Node: no shell, no systemd assumptions. On CT105 a
 * systemd unit runs it (runner/casa-runner.service); on Windows, the
 * supervisor runner/windows/casa-runner.ps1 under a logon task does. Both
 * start it again after it exits 42 following a self-update (src/update.mjs).
 */
// First: every way this process ends leaves a line in runner.log (src/crash.mjs).
import './early.mjs';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { forbiddenInParent, parseTokenFile } from './safety.mjs';
import { loadConfig, readSecret } from './config.mjs';
import { Link, authHeader } from './link.mjs';
import { httpBase } from './library-save.mjs';
import { Runner, RESTART_RESUME_DELAY_MS } from './runner.mjs';
import { Scanner, ScanPublisher } from './scanner.mjs';
import { Updater, makeRun, updateEnv } from './update.mjs';
import { gitEnv } from './runner.mjs';
import { pickGit, sessionParent } from './gitexe.mjs';
import { JobWatch, keepAwakeFor } from './awake.mjs';
import { harnessCall } from './harness.mjs';
import { comfyCall } from './comfy.mjs';

// LOCK 1. Before anything else is even loaded: an Anthropic credential in
// this process's own environment is a misconfiguration we refuse to run with,
// whatever buildSdkEnv() would have done with it.
const bad = forbiddenInParent(process.env);
if (bad.length) {
  console.error(`casa-runner: REFUSING TO START — the environment carries ${bad.join(', ')}.`);
  console.error('This runner bills a subscription only. Remove those variables from its environment.');
  process.exit(78);
}

const argi = process.argv.indexOf('--config');
const configPath = argi > -1 ? process.argv[argi + 1] : process.env.CASA_RUNNER_CONFIG;
if (!configPath) {
  console.error('casa-runner: pass --config <file> or set CASA_RUNNER_CONFIG');
  process.exit(64);
}
const config = loadConfig(configPath);
{
  // Team worktrees and state live beside the runner's own config: a
  // runner-owned directory, never inside a project's committed tree.
  const { dirname: d, join: j } = await import('node:path');
  config.worktreeRoot ??= j(d(configPath), 'worktrees');
  config.teamStateFile ??= j(d(configPath), 'team-state.json');
  const { homedir: hd } = await import('node:os');
  config.handoffDir ??= j(process.env.HOME ?? hd(), 'handoffs');
  config.accountStateFile ??= j(d(configPath), 'accounts-state.json');
  config.resumeStateFile ??= j(d(configPath), 'resume-state.json');
  config.projectLimitsFile ??= j(d(configPath), 'project-limits.json');
}
const secret = readSecret(config.secretFile);
for (const d of config.deprecated ?? []) console.warn(`[runner] ${d}`);
// Every token is re-read at each session start, so a renewed file is picked up
// without a restart. A missing token is not an error: a PC may hold only some
// of the accounts, and that account is simply unavailable here (shown as "no
// token on this PC"). With NO usable token at all the runner cannot run a
// session, so it stops now, saying why.
const tokenFiles = new Map(config.accounts.map((a) => [a.name, a.tokenFile]));
const readToken = (name) => {
  const f = tokenFiles.get(name);
  if (!f) throw new Error(`unknown account ${name}`);
  return parseTokenFile(readFileSync(f, 'utf8'));
};
{
  const bad = [];
  for (const a of config.accounts) { try { readToken(a.name); } catch (e) { bad.push(`${a.name}: ${e.code === 'ENOENT' ? 'no token on this PC' : e.message}`); } }
  if (bad.length === config.accounts.length) throw new Error(`no usable Claude token on this machine (${bad.join('; ')})`);
  for (const b of bad) console.warn(`[runner] account ${b}; it is unavailable here`);
}

const sdk = await import('@anthropic-ai/claude-agent-sdk');
const { z } = await import('zod');
const require = createRequire(import.meta.url);
let sdkVersion = null;
// The package's `exports` hide package.json, so find it beside the entry point.
try {
  const { dirname, join } = await import('node:path');
  sdkVersion = JSON.parse(readFileSync(join(dirname(require.resolve('@anthropic-ai/claude-agent-sdk')), 'package.json'), 'utf8')).version;
} catch { /* shown as unknown on the page */ }

// Windows: git without its wrapper, for this process (its git calls and the
// SDK's) only. Sessions keep the PATH the runner was started with (src/gitexe.mjs).
let parentEnv = process.env;
{
  const { dirname } = await import('node:path');
  const path = process.env.PATH;
  const g = await pickGit({ path, envFor: (p) => gitEnv(sessionParent(process.env, p)), cwd: dirname(configPath) });
  if (g.path) { parentEnv = sessionParent(process.env, path); process.env.PATH = g.path; }
  if (g.note) console.log(`[runner] ${g.note}`);
}

// This checkout's commit rides every hello, and casa's Update button moves it
// to origin/main (src/update.mjs). git and npm get the no-secrets git env plus
// proxy/CA settings (a corporate network), nothing else.
const updater = new Updater({ run: makeRun({ env: updateEnv(gitEnv(process.env), process.env) }), configPath });
const code = await updater.version();
console.log(`[runner] pid ${process.pid}, node ${process.version}; code ${code.commit ? `${code.short} on ${code.branch}${code.dirty ? ' (MODIFIED)' : ''}` : `unknown: ${code.error}`}`);
// Installs an earlier process left behind (src/deps.mjs): deleted once nothing
// runs from them; one still held (a claude.exe) stays and is tried next start.
updater.deps.gc().then((g) => {
  if (g.removed.length) console.log(`[runner] deps: removed old install${g.removed.length === 1 ? '' : 's'} ${g.removed.join(', ')}`);
  if (g.kept.length) console.log(`[runner] deps: still in use, kept for now: ${g.kept.join(', ')}`);
}, (e) => console.warn(`[runner] deps: cleanup failed: ${e.message}`));

let runner;
const link = new Link({ url: config.casa, fallback: config.casaFallback, runnerId: config.runner, secret, hello: () => runner.hello() });
// The usage scanner reads every transcript under the Claude config dir (not
// only casa's sessions) and publishes per-response usage to casa. Read-only;
// it never calls a model. See src/scanner.mjs.
const { dirname: dn, join: jn } = await import('node:path');
const { homedir } = await import('node:os');
const scanner = config.scan ? new Scanner({
  root: jn(config.configDir ?? jn(process.env.HOME ?? homedir(), '.claude'), 'projects'),
  statePath: config.scanStateFile ?? jn(dn(configPath), 'scan-state.json'),
}) : null;
// Windows only: no idle sleep while a session works (src/awake.mjs).
const awake = keepAwakeFor(process.platform);
// ...and while a harness or ComfyUI job runs here (polled locally; config keepAwakeJobs).
const jobWatch = awake ? new JobWatch({ harness: harnessCall, comfy: comfyCall }) : null;
runner = new Runner({
  config, sdk, z, link, readToken, parentEnv, gitParentEnv: process.env, sdkVersion, onSession: (sid) => scanner?.noteCasa(sid),
  updater, code, exit: (c) => stop(c), awake, jobWatch, configPath,
  // save_to_library uploads to the host the link dials, with the link's credential (src/library-save.mjs).
  // A getter: it follows the URL the link is on now (LAN or its fallback).
  casaHttp: { get base() { return httpBase(link.url); }, auth: authHeader(config.runner, secret) },
});
const publisher = scanner ? new ScanPublisher({
  scanner, link, account: config.legacyAccount, intervalMs: config.scanIntervalSec * 1000,
  log: (m) => console.log(`[runner] ${m}`),
}) : null;

link.on('ready', () => console.log(`[runner] connected to casa at ${link.url} as ${config.runner} (${config.accounts.map((a) => a.name).join(', ')} on ${config.machine}${config.accounts.length > 1 ? '; each session picked by availability' : ''})`));
link.on('down', (c) => console.log(`[runner] link down (close ${c?.code ?? '?'}${c?.reason ? ` ${c.reason}` : ''})${link.lastError ? `: ${link.lastError}` : ''}; reconnecting`));
link.on('refused', (code) => console.error(`[runner] casa REFUSED this runner (HTTP ${code}). Check the runner id and secret on both sides.`));
link.on('unreachable', (code) => console.error(`[runner] casa unreachable (HTTP ${code} from the proxy: tunnel, network or casa down); retrying`));
link.on('rejected', (why) => console.error(`[runner] casa rejected the hello: ${why}`));
link.on('overflow', () => console.error('[runner] outbox full; the oldest undelivered event was dropped'));

// casa-vault's 127.0.0.1 relay (src/vault.mjs), before any session's environment is built.
await runner.startVault();
await runner.probe();
// Disk hygiene (src/hygiene.mjs): free space measured now, before any session
// starts, and every few minutes; the worktree janitor a little after start, then daily.
await runner.startHygiene();
link.start();
// A manager's "[team]" message that arrived while the last process drained for an update.
runner.deliverHeld();
// Sessions waiting for a usage limit to reset, including any the last process scheduled.
runner.resumer.start();
runner.startAccountTimer();
// Workers the last process left mid-task: resumed once each (or left lost,
// with the reason) and their managers told. A little later, so the link is
// up and a claude.exe the old process left behind has exited.
setTimeout(() => runner.resumeLostWorkers().catch((e) => console.error(`[runner] resuming lost workers failed: ${e?.stack ?? e}`)), RESTART_RESUME_DELAY_MS);
runner.resumer.tick().catch(() => {});

// After a self-update the code is EXIT_UPDATED (42): systemd's Restart=always
// and runner/windows/casa-runner.ps1 both start the new code.
function stop(code = 0) {
  console.log(`[runner] stopping${code ? ` (exit ${code})` : ''}`);
  process.exitCode = code;
  publisher?.stop();
  runner.resumer.stop();
  runner.stopAccountTimer();
  runner.stopHygiene();
  runner.vault?.stop();
  for (const s of runner.sessions.values()) s.close('closed');
  jobWatch?.stop();
  awake?.stop();
  link.stop();
  setTimeout(() => process.exit(code), 1500);
}
process.on('SIGTERM', () => stop(0));
process.on('SIGINT', () => stop(0));
