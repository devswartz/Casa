/*
 * Sessions on this machine that the runner did NOT start — tmux `agent-*`
 * sessions on CT105, a terminal on the work PC. casa lists them beside its own;
 * a live one is watch-only, a quiet one is continued by sending it a message.
 *
 * THE RULE: never resume a transcript whose session might still be live
 * somewhere else. Two writers on one transcript corrupt it, and the live one
 * would carry on from a history that no longer matches what Claude saw.
 *
 * "Might be live" is decided two ways, and EITHER is enough:
 *   1. Claude Code's own registry: `<config>/sessions/<pid>.json` names the
 *      session id of every interactive process. If that pid is alive, so is
 *      the session — however long it has been quiet. (An idle tmux agent can
 *      sit for hours without touching its transcript.)
 *   2. The transcript was written in the last LIVE_MS. Covers a process this
 *      registry does not know about.
 * Neither is proof of death, so the check runs again, fresh, at the take-over
 * (an explicit send from the phone, `confirm: true`) and at the first send.
 */
import { readdir, readFile as fsReadFile, open as fsOpen } from 'node:fs/promises';
import { join } from 'node:path';
import { insideGit, worktreesFromFiles } from './repofiles.mjs';

export const LIVE_MS = 2 * 60_000;

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; }
}

/**
 * Is `pid` STILL the Claude Code process that registered it? A pid that merely
 * exists is not enough: pids are reused, and on 2026-12-01 a registry entry
 * claiming tmux `main` (pid 144) belonged to `ollama serve`, which held its
 * session "live" for ever. On Linux the entry's `procStart` must equal the
 * process's start time (field 22 of /proc/<pid>/stat), and its command line
 * must name Claude. Elsewhere (Windows, macOS) there is no cheap equivalent,
 * so a live pid still counts: that fails CLOSED (watch-only), never open.
 */
export async function claudeAlive(pid, entry = {}, { readFile = fsReadFile, platform = process.platform, alive = pidAlive } = {}) {
  if (!alive(pid)) return false;
  if (platform !== 'linux') return true;
  let stat;
  let cmd;
  try {
    stat = await readFile(`/proc/${pid}/stat`, 'utf8');
    cmd = String(await readFile(`/proc/${pid}/cmdline`, 'utf8')).replace(/\0/g, ' ');
  } catch {
    return true; // cannot look (another pid namespace, hidepid): fail closed
  }
  if (entry.procStart != null) {
    const fields = String(stat).slice(String(stat).lastIndexOf(')') + 2).split(' ');
    if (fields[19] !== String(entry.procStart)) return false;
  }
  return /claude/i.test(cmd);
}

/** sessionId -> { pid, name, tmux } for every registered, still-running process. */
export async function liveRegistry(configDir, alive = claudeAlive) {
  const dir = join(configDir, 'sessions');
  const out = new Map();
  let names = [];
  try { names = await readdir(dir); } catch { return out; }
  for (const n of names) {
    if (!n.endsWith('.json')) continue;
    try {
      const j = JSON.parse(await fsReadFile(join(dir, n), 'utf8'));
      const pid = Number(j.pid);
      if (j.sessionId && await alive(pid, j)) out.set(j.sessionId, { pid, name: j.name ?? null, tmux: j.tmux ?? null });
    } catch { /* a half-written file is not evidence of anything */ }
  }
  return out;
}

/**
 * @param {object[]} infos      SDKSessionInfo[] from listSessions()
 * @param {Map} registry        from liveRegistry()
 * @param {Set<string>} owned   session ids this runner (or casa) already owns
 * @param {number} now
 */
export function classify(infos, registry, owned, now = Date.now()) {
  return infos
    .filter((s) => s?.sessionId && !owned.has(s.sessionId))
    .map((s) => {
      const reg = registry.get(s.sessionId);
      const recent = typeof s.lastModified === 'number' && now - s.lastModified < LIVE_MS;
      return {
        id: s.sessionId,
        title: String(s.customTitle || s.summary || s.firstPrompt || '(untitled)').slice(0, 120),
        cwd: s.cwd ?? null,
        last: s.lastModified ?? null,
        created: s.createdAt ?? null,
        live: Boolean(reg) || recent,
        why: reg ? `running as pid ${reg.pid}${reg.tmux ? ` in tmux ${String(reg.tmux).split(':')[0]}` : ''}` : recent ? 'written in the last 2 minutes' : null,
        where: reg?.name ?? null,
      };
    })
    .sort((a, b) => (b.last ?? 0) - (a.last ?? 0));
}

// ------------------------------------------------------ transcript tags ---
/*
 * What the SDK's session list cannot say: HOW a transcript was started.
 * The first records of the .jsonl carry `entrypoint` ("cli" for a person at a
 * terminal, "sdk-cli" for `claude -p`, "sdk-ts" for a program), and the first
 * prompt names the session it continues when casa's hand-off or the team's
 * manager rotation started it. Neither is in the casa-side database.
 */
const HEAD_BYTES = 96 * 1024;
const CONT_RES = [
  /\[Hand off\][^"]*"[^"]*"\s*\(([0-9a-f]{8})\b/i,
  /earlier manager session \(([0-9a-f]{8})\)/i,
];

/** Claude Code names a project folder after its cwd: every non-alphanumeric becomes "-". */
export const projectDirName = (cwd) => String(cwd ?? '').replace(/[^a-zA-Z0-9]/g, '-');

/**
 * A project's transcripts, its git worktrees' included: what
 * `listSessions({ dir })` gives, without the `git worktree list` the SDK
 * starts for it each time. The worktree paths come from git's files, and the
 * SDK is asked per path. When the files are unusual the SDK does it its way.
 * `seen` (paths already listed) is shared by projects of one repository.
 */
export async function listProjectSessions(sdk, dir, seen = new Set()) {
  // Without a repository around it a folder has no worktrees to add; unusual repositories go to the SDK.
  const trees = worktreesFromFiles(dir) ?? (insideGit(dir) ? null : []);
  if (!trees) return sdk.listSessions({ dir });
  const out = new Map();
  for (const path of [dir, ...trees.map((t) => t.path)]) {
    const key = process.platform === 'win32' ? path.replace(/\\/g, '/').toLowerCase() : path;
    if (seen.has(key)) continue;
    seen.add(key);
    for (const s of await sdk.listSessions({ dir: path, includeWorktrees: false })) {
      if ((out.get(s.sessionId)?.lastModified ?? -1) < (s.lastModified ?? 0)) out.set(s.sessionId, s);
    }
  }
  return [...out.values()];
}

/**
 * The options for the SDK's calls about ONE transcript. With a `dir` they
 * start `git worktree list`; without one they search every project folder,
 * which finds the same file unless several folders hold that id. Only then is
 * the folder named. `folders` is transcriptFolders()'s answer.
 */
export function lookupOptions(id, cwd, folders) {
  return cwd && (!folders || (folders.get(id) ?? 0) > 1) ? { dir: cwd } : undefined;
}

/** How many project folders hold each of these transcript ids; null when they cannot be read. */
export async function transcriptFolders(configDir, ids) {
  const want = new Set(ids.map((id) => `${id}.jsonl`));
  const out = new Map();
  try {
    const base = join(configDir, 'projects');
    for (const d of await readdir(base, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      for (const f of await readdir(join(base, d.name))) if (want.has(f)) out.set(f.slice(0, -6), (out.get(f.slice(0, -6)) ?? 0) + 1);
    }
  } catch { return null; }
  return out;
}

/** Pure: entrypoint, first prompt text and continuation prefix out of a transcript's first bytes. */
export function parseHead(text) {
  let entrypoint = null;
  let prompt = null;
  const lines = String(text).split('\n');
  lines.pop(); // the last line may be cut mid-record
  for (const line of lines) {
    let j;
    try { j = JSON.parse(line); } catch { continue; }
    if (!entrypoint && typeof j?.entrypoint === 'string') entrypoint = j.entrypoint;
    if (prompt === null && j?.type === 'user' && !j.isSidechain) {
      const c = j.message?.content;
      const t = typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => (b?.type === 'text' ? b.text : '')).join(' ') : '';
      if (t.trim() && !t.startsWith('<local-command')) prompt = t.slice(0, 2000);
    }
    if (entrypoint && prompt !== null) break;
  }
  let continuedPrefix = null;
  for (const re of CONT_RES) { const m = prompt?.match(re); if (m) { continuedPrefix = m[1].toLowerCase(); break; } }
  return { entrypoint, prompt, continuedPrefix };
}

export const isHeadless = (entrypoint) => typeof entrypoint === 'string' && entrypoint.startsWith('sdk');

/** Reads the head of a transcript wherever Claude Code filed it. null when it cannot be found. */
export async function readTranscriptHead(configDir, id, cwd, { readdir: rd = readdir, open: op = fsOpen } = {}) {
  if (!/^[\w-]+$/.test(String(id))) return null;
  const roots = join(configDir, 'projects');
  const tryDirs = [];
  if (cwd) tryDirs.push(projectDirName(cwd));
  for (let pass = 0; pass < 2; pass++) {
    for (const d of tryDirs) {
      let fh;
      try {
        fh = await op(join(roots, d, `${id}.jsonl`), 'r');
        const buf = Buffer.alloc(HEAD_BYTES);
        const { bytesRead } = await fh.read(buf, 0, HEAD_BYTES, 0);
        const eof = bytesRead < HEAD_BYTES;
        const txt = buf.subarray(0, bytesRead).toString('utf8');
        return parseHead(eof && !txt.endsWith('\n') ? `${txt}\n` : txt);
      } catch { /* not in this folder */ } finally { await fh?.close().catch(() => {}); }
    }
    if (pass === 0) { try { const all = await rd(roots); tryDirs.length = 0; tryDirs.push(...all); } catch { return null; } }
  }
  return null;
}

const headCache = new Map();

/**
 * Adds `headless`, `entrypoint` and `continued_from` to the listed sessions.
 * `knownIds` is every transcript id on this machine, to resolve a continuation's
 * 8-character prefix to a full id; an ambiguous or unknown prefix is left null.
 * A transcript that cannot be read gets `headless: null` (unknown), never false.
 */
export async function tagTranscripts(sessions, knownIds, configDir, reader = readTranscriptHead) {
  const byPrefix = new Map();
  for (const id of knownIds) { const p = String(id).slice(0, 8).toLowerCase(); byPrefix.set(p, byPrefix.has(p) ? null : id); }
  return Promise.all(sessions.map(async (s) => {
    let h = headCache.get(s.id);
    if (!h) {
      h = await reader(configDir, s.id, s.cwd).catch(() => null);
      if (h) { headCache.set(s.id, h); if (headCache.size > 4000) headCache.delete(headCache.keys().next().value); }
    }
    const cont = h?.continuedPrefix ? byPrefix.get(h.continuedPrefix) ?? null : null;
    return { ...s, entrypoint: h?.entrypoint ?? null, headless: h ? (h.entrypoint ? isHeadless(h.entrypoint) : null) : null, continued_from: cont && cont !== s.id ? cont : null };
  }));
}
