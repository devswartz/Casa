/*
 * Which commit casa was built from, and the commits before it: what each
 * runner's checkout is compared against on the Usage page's Machines section.
 *
 * WHY THE IMAGE, not /opt/casa's checkout or GitHub. The image cannot see a
 * checkout at all (.git is in .dockerignore, and node:24-slim has no git), and
 * reading /opt/casa through a mount would need a git binary or a pack parser
 * in the container, and would report whatever the box's tree says even when
 * the running build is older. GitHub is a network dependency for a number
 * casa already knows. So scripts/deploy.sh hands the build the commit it just
 * pulled (= origin/main at that deploy) and the last HISTORY commits as build
 * args, and the Dockerfile writes them to /app/build-info.json. It cannot
 * drift from the code that is actually running, and "N commits behind" is an
 * index into that list, no git needed.
 *
 * A build without the args (a hand-run `docker compose build`) has no head:
 * the page says so instead of guessing.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface BuildInfo {
  /** origin/main's head when casa was deployed; null when the build had no args. */
  commit: string | null;
  /** Newest first, history[0] = commit. `t` = committer time, unix seconds. */
  history: { c: string; t: number }[];
}

/** The runner's checkout as its hello reports it (runner/src/update.mjs version()). */
export interface RunnerCode {
  commit: string | null; short?: string | null; branch?: string | null; date?: number | null;
  dirty?: boolean | null; dirtyFiles?: string[]; error?: string;
}

export interface CodeStatus {
  /**
   * current: the same commit as casa's build. behind: `behind` commits older.
   * ahead: newer than casa's build (origin/main moved since the last deploy).
   * far: older than every commit casa knows. off_main: not in main's history.
   * unknown: the runner predates version reporting. no_head: casa's build
   * does not know its own commit.
   */
  state: 'current' | 'behind' | 'ahead' | 'far' | 'off_main' | 'unknown' | 'no_head';
  behind: number | null;
  head: string | null;
  known: number;
}

const SHA = /^[0-9a-f]{40}$/;
export const DEFAULT_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'build-info.json');

/** "sha:time sha:time …" (scripts/deploy.sh's `git log --format=%H:%ct`), newest first. */
export function parseHistory(s: unknown): BuildInfo['history'] {
  const out: BuildInfo['history'] = [];
  for (const x of String(s ?? '').split(/[\s,]+/)) {
    const [c, t] = x.split(':');
    if (c && SHA.test(c)) out.push({ c, t: Number(t) || 0 });
  }
  return out;
}

export function buildInfoFrom(raw: unknown): BuildInfo {
  const o = (raw && typeof raw === 'object' ? raw : {}) as { commit?: unknown; history?: unknown };
  const commit = typeof o.commit === 'string' && SHA.test(o.commit) ? o.commit : null;
  let history = Array.isArray(o.history) ? (o.history as { c: string; t: number }[]).filter((h) => SHA.test(String(h?.c))) : parseHistory(o.history);
  if (commit && history[0]?.c !== commit) history = [{ c: commit, t: 0 }, ...history.filter((h) => h.c !== commit)];
  return { commit, history: commit ? history : [] };
}

/** Never throws: a missing or broken file is a build with no head. */
export function loadBuildInfo(path = DEFAULT_PATH): BuildInfo {
  try { return buildInfoFrom(JSON.parse(readFileSync(path, 'utf8'))); } catch { return { commit: null, history: [] }; }
}

export function codeStatus(code: RunnerCode | null | undefined, build: BuildInfo): CodeStatus {
  const head = build.commit;
  const base = { head, known: build.history.length };
  if (!code?.commit) return { state: 'unknown', behind: null, ...base };
  if (!head) return { state: 'no_head', behind: null, ...base };
  const i = build.history.findIndex((h) => h.c === code.commit);
  if (i === 0) return { state: 'current', behind: 0, ...base };
  if (i > 0) return { state: 'behind', behind: i, ...base };
  // Not in the list. Commit dates place it: after casa's head means main moved
  // on since the deploy; before the oldest known means it is simply far behind.
  const headT = build.history[0]?.t ?? 0;
  const oldest = build.history.at(-1)?.t ?? 0;
  const t = Number(code.date) || 0;
  if (t && headT && t > headT && code.branch === 'main') return { state: 'ahead', behind: null, ...base };
  if (t && oldest && t < oldest) return { state: 'far', behind: null, ...base };
  return { state: 'off_main', behind: null, ...base };
}
