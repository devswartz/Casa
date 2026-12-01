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
import { readdir, readFile as fsReadFile } from 'node:fs/promises';
import { join } from 'node:path';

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
