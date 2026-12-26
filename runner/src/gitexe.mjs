/*
 * Windows: the real git.exe instead of Git for Windows' wrapper.
 *
 * `Git\cmd\git.exe` (what PATH normally finds; `Git\bin\git.exe` is the same)
 * only sets a few variables and starts `Git\mingw64\bin\git.exe`: two process
 * starts for each git command (README "Process spawn load"). With the real
 * one's folder first on PATH, the runner's own git calls and those of the
 * Claude SDK inside this process are one start each.
 *
 * What the wrapper adds is kept: `Git\usr\bin` (sh.exe, which LFS filters, credential
 * helpers and hooks run through) is on that PATH too. Before the switch the real
 * git.exe must prove, on this PC, that its shell finds the very same tools as the
 * wrapper's does and that it reads exactly the wrapper's configuration. On any
 * doubt PATH stays as it is and git works as before, through the wrapper.
 *
 * SESSIONS KEEP THE ORIGINAL PATH (sessionParent): Claude Code finds bash.exe from
 * where git.exe is, and `Git\mingw64\bin\git.exe` would lead it to a bash that is
 * not there.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { win32 } from 'node:path';

const PROBE_MS = 10_000;
/** Which tools git's shell finds: an alias like this runs through sh, as filters, helpers and hooks do. */
export const SHELL_PROBE = ['-c', 'alias.casaprobe=!for c in sh bash ssh find sort gpg git-lfs; do command -v $c; done; echo casa ok', 'casaprobe'];

function run(file, args, { env, cwd }) {
  return new Promise((res) => {
    execFile(file, args, { env, cwd, timeout: PROBE_MS, windowsHide: true, maxBuffer: 4 << 20 }, (err, stdout) => res(err ? null : String(stdout)));
  });
}

/** The real git.exe behind this PATH's wrapper, with the PATHs that put it first (to try in this order), or `{ why }`. Files only; starts nothing. */
export function realGitPath(path, exists = existsSync) {
  const dirs = String(path ?? '').split(';').map((d) => d.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean);
  const dir = dirs.find((d) => win32.isAbsolute(d) && exists(win32.join(d, 'git.exe')));
  if (!dir) return { why: 'no git.exe on PATH' };
  const wrapper = win32.join(dir, 'git.exe');
  const top = win32.dirname(win32.normalize(dir).replace(/\\+$/, ''));
  if (!/\\(cmd|bin)\\*$/i.test(win32.normalize(dir))) return { why: `${wrapper} is not Git for Windows' wrapper` };
  const usr = win32.join(top, 'usr', 'bin');
  const bin = ['mingw64', 'clangarm64', 'mingw32'].map((m) => win32.join(top, m, 'bin')).find((b) => exists(win32.join(b, 'git.exe')));
  if (!bin) return { why: `no real git.exe beside ${wrapper}` };
  if (!exists(win32.join(usr, 'sh.exe'))) return { why: `no sh.exe in ${usr}` };
  return { wrapper, git: win32.join(bin, 'git.exe'), paths: [[bin, usr, path].join(';'), [bin, path, usr].join(';')] };
}

/**
 * The PATH to use for the runner's own git, or null to leave it alone; `note` says which, for the log.
 * @param {(path: string) => Record<string,string>} o.envFor   git's environment with that PATH
 */
export async function pickGit({ platform = process.platform, path, envFor, cwd, exists = existsSync, exec = run }) {
  if (platform !== 'win32') return { path: null, note: null };
  try {
    const r = realGitPath(path, exists);
    if (r.why) return { path: null, note: `git: PATH left as it is (${r.why})` };
    const keep = (why) => ({ path: null, note: `git: using the wrapper ${r.wrapper} (${why})` });
    const old = envFor(path);
    // Compared, never logged: a configuration can hold credentials.
    const [tools, config] = await Promise.all([exec(r.wrapper, SHELL_PROBE, { env: old, cwd }), exec(r.wrapper, ['config', '--list'], { env: old, cwd })]);
    if (!tools?.trim().endsWith('casa ok') || config == null) return keep('the check of the wrapper itself failed');
    let why = '';
    for (const p of r.paths) {
      const env = envFor(p);
      if (await exec(r.git, SHELL_PROBE, { env, cwd }) !== tools) { why = `the shell of ${r.git} finds other tools`; continue; }
      if (await exec(r.git, ['config', '--list'], { env, cwd }) !== config) { why = `${r.git} reads another configuration`; continue; }
      return { path: p, note: `git: ${r.git} directly, not through ${r.wrapper} (one process start per command, not two)` };
    }
    return keep(why);
  } catch (e) {
    return { path: null, note: `git: PATH left as it is (${e?.message ?? e})` };
  }
}

/** The runner's environment as sessions must see it: `env`, live, but with this PATH. Read it by name; a spread would copy only the PATH. */
export function sessionParent(env, path) {
  const own = { value: path, enumerable: true };
  return Object.create(env, { PATH: own, Path: own });
}
