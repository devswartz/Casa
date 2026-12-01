/*
 * The runner's half of casa's Hand off procedure (feature `handoff1`).
 *
 * casa drives the procedure (src/handoff.ts): quiesce, write, self-check,
 * store, archive, start. Everything here is mechanical and calls no model:
 *
 *   gitState()     what a move to another machine would leave behind: the
 *                  repo, branch, upstream, unpushed commits, dirty files.
 *   digest()       a terminal session's transcript as compact text, for the
 *                  short throwaway session that writes its handoff.
 *   saveDoc()      the handoff document, written under this machine's
 *                  handoffs directory (`~/handoffs/` unless configured).
 *
 * Nothing here moves or deletes a transcript file. Ever.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runGit } from './worktree.mjs';

const clip = (s, n) => { const t = String(s ?? ''); return t.length > n ? `${t.slice(0, n)}…[${t.length - n} more chars]` : t; };

/**
 * Git facts about `cwd` for a cross-machine move. Never throws; a directory
 * that is not a repository says so.
 * @returns {{ repo: string|null, branch: string|null, head: string|null, upstream: string|null,
 *            remote: string|null, ahead: number|null, dirty: string[], error?: string }}
 */
export async function gitState(cwd, { git = runGit, env } = {}) {
  const g = (...args) => git(args, { cwd, env });
  const top = await g('rev-parse', '--show-toplevel');
  if (top.code !== 0) return { repo: null, branch: null, head: null, upstream: null, remote: null, ahead: null, dirty: [] };
  const repo = top.stdout.trim();
  const branch = (await g('symbolic-ref', '--quiet', '--short', 'HEAD')).stdout.trim() || null;
  const head = (await g('rev-parse', '--short=10', 'HEAD')).stdout.trim() || null;
  const up = await g('rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}');
  const upstream = up.code === 0 ? up.stdout.trim() : null;
  let remote = null;
  const remoteName = upstream ? upstream.split('/')[0] : 'origin';
  const ru = await g('remote', 'get-url', remoteName);
  if (ru.code === 0) remote = ru.stdout.trim().replace(/\/\/[^@/]+@/, '//'); // never a credential embedded in a URL
  let ahead = null;
  if (upstream) {
    const c = await g('rev-list', '--count', `${upstream}..HEAD`);
    if (c.code === 0) ahead = Number(c.stdout.trim());
  }
  const st = await g('status', '--porcelain=v1', '-uall');
  const dirty = st.code === 0 ? st.stdout.split('\n').filter(Boolean).map((l) => l.slice(3)).slice(0, 200) : [];
  return { repo, branch, head, upstream, remote, ahead, dirty };
}

/** One SDK transcript message as zero or more short lines. */
function lines(m) {
  const out = [];
  const content = m?.message?.content;
  const role = m?.type === 'assistant' ? 'ASSISTANT' : 'USER';
  if (typeof content === 'string') { if (content.trim()) out.push(`${role}: ${clip(content.trim(), role === 'USER' ? 3000 : 4000)}`); return out; }
  for (const b of Array.isArray(content) ? content : []) {
    if (b.type === 'text' && b.text?.trim()) out.push(`${role}: ${clip(b.text.trim(), role === 'USER' ? 3000 : 4000)}`);
    else if (b.type === 'tool_use') {
      const i = b.input ?? {};
      const what = i.command ?? i.file_path ?? i.pattern ?? i.url ?? i.description ?? JSON.stringify(i);
      out.push(`TOOL ${b.name}: ${clip(String(what).replace(/\s+/g, ' '), 400)}`);
    } else if (b.type === 'tool_result') {
      const t = typeof b.content === 'string' ? b.content : (Array.isArray(b.content) ? b.content.filter((x) => x.type === 'text').map((x) => x.text).join('\n') : '');
      if (t.trim()) out.push(`${b.is_error ? 'ERROR' : 'RESULT'}: ${clip(t.trim().replace(/\n{2,}/g, '\n'), b.is_error ? 800 : 300)}`);
    }
  }
  return out;
}

/**
 * The transcript as text, bounded to `maxChars`. When it is too long the
 * start (where the goal is stated) and the end (where the state is) are kept,
 * with a marker saying how much was left out, so nothing is silently dropped.
 */
export function digest(messages, maxChars = 150_000) {
  const all = [];
  for (const m of messages ?? []) {
    if (m?.parent_tool_use_id) continue; // a subagent's inner steps; its report arrives as a result
    all.push(...lines(m));
  }
  const total = all.reduce((n, l) => n + l.length + 1, 0);
  if (total <= maxChars) return { text: all.join('\n'), lines: all.length, omitted: 0 };
  const headBudget = Math.floor(maxChars * 0.15);
  const head = [];
  let used = 0;
  for (const l of all) { if (used + l.length + 1 > headBudget) break; head.push(l); used += l.length + 1; }
  const tail = [];
  used = 0;
  for (let i = all.length - 1; i >= head.length; i--) {
    const l = all[i];
    if (used + l.length + 1 > maxChars - headBudget) break;
    tail.unshift(l);
    used += l.length + 1;
  }
  const omitted = all.length - head.length - tail.length;
  return { text: [...head, `[… ${omitted} transcript lines omitted here to fit; the start and the most recent part are kept …]`, ...tail].join('\n'), lines: all.length, omitted };
}

/** A file name: letters, digits and dashes, bounded. */
export function docFileName(name) {
  const base = String(name ?? '').replace(/\.md$/i, '').replace(/[^\w.-]+/g, '-').replace(/^[-.]+|-+$/g, '').slice(0, 100) || 'handoff';
  return `${base}.md`;
}

/** Writes the document without ever overwriting one (a clash gets -2, -3, …). */
export async function saveDoc(dir, name, text) {
  await mkdir(dir, { recursive: true });
  const file = docFileName(name);
  for (let n = 1; n < 50; n++) {
    const path = join(dir, n === 1 ? file : file.replace(/\.md$/, `-${n}.md`));
    try {
      await writeFile(path, text, { flag: 'wx', mode: 0o644 });
      return path;
    } catch (e) {
      if (e?.code !== 'EEXIST') throw e;
    }
  }
  throw new Error(`could not find a free file name for ${file} in ${dir}`);
}
