/*
 * The runner's local, box-only config. Never committed: it names this
 * machine's directories and the paths of its two secrets.
 *
 * JSONC — `//` line comments are allowed, so the example can explain itself.
 * See runner.config.example.jsonc.
 */
import { readFileSync } from 'node:fs';
import { isAbsolute, normalize, relative } from 'node:path';

export function stripComments(text) {
  return String(text).split(/\r?\n/).filter((l) => !/^\s*\/\//.test(l)).join('\n');
}

export function parseConfig(text) {
  const c = JSON.parse(stripComments(text));
  const need = (k) => { if (!c[k]) throw new Error(`runner config: "${k}" is required`); return c[k]; };
  need('runner'); need('account'); need('machine'); need('casa'); need('secretFile'); need('tokenFile');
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
  return {
    runner: String(c.runner),
    account: String(c.account),
    machine: String(c.machine),
    casa: String(c.casa),
    secretFile: String(c.secretFile),
    tokenFile: String(c.tokenFile),
    configDir: c.configDir ? String(c.configDir) : null,
    projects,
    idleMinutes: Number.isFinite(c.idleMinutes) ? c.idleMinutes : 20,
    maxFileMB: Number.isFinite(c.maxFileMB) ? c.maxFileMB : 25,
    uploadDir: c.uploadDir ? String(c.uploadDir) : '.casa-uploads',
    extraEnv: c.extraEnv && typeof c.extraEnv === 'object' ? c.extraEnv : {},
    // The usage scanner (src/scanner.mjs): on unless turned off. Its offsets
    // persist beside the config file unless scanStateFile says otherwise.
    scan: c.scan !== false,
    scanStateFile: c.scanStateFile ? String(c.scanStateFile) : null,
    scanIntervalSec: Number.isFinite(c.scanIntervalSec) && c.scanIntervalSec >= 2 ? c.scanIntervalSec : 15,
  };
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
