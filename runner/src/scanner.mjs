/*
 * The usage scanner: every Claude Code transcript on THIS machine, not only
 * the sessions casa started.
 *
 * Why every transcript: on CT105 the tmux agent fleet, Remote Control and the
 * `claude -p` scripts all run on the same personal subscription, and casa's
 * own sessions are a small part of it. The limit is shared, so the view has
 * to be too.
 *
 * What it reads: `<configDir>/projects/**\/*.jsonl` (Claude Code's own
 * transcripts; a subagent's live under `<session>/subagents/agent-*.jsonl`).
 * Plain Node path handling, so the same code runs on the Windows work PC
 * (`%USERPROFILE%\.claude\projects`).
 *
 * What it extracts, per model RESPONSE (an assistant `message.id`):
 *   ts, session, model, the four token types (cache writes split 5m/1h when
 *   the transcript says), context size (input + cache_read + cache_write),
 *   tool_use names, subagent (agentId, isSidechain, attributionAgent), cwd,
 *   and Claude Code's `entrypoint`.
 *
 * DEDUPE BY message.id. Claude Code writes one transcript line per content
 * block, each repeating the message's usage — 16,723 raw usage lines on CT105
 * were only 8,223 responses. The copies are not even identical: the first
 * block of a streamed response carries the output count so far (1 token), a
 * later one the final count (338). So duplicates merge by PER-FIELD MAXIMUM
 * (order-independent, so it holds across batches too — casa merges the same
 * way) and tool names merge as a union, since each line names only its own
 * block's tool.
 *
 * Incremental: a state file keeps each transcript's byte offset, size and
 * mtime. A rescan stats every file and reads only what was appended, and only
 * up to the last complete line. A file that shrank is read again from 0 (the
 * dedupe makes that harmless). Offsets are committed only after casa ACKS the
 * batch, so a crash or a dropped link re-sends rather than loses.
 *
 * SOURCE TAGGING (provisional here; casa's own session index is authoritative
 * and overrides it):
 *   casa         the session id is one this runner started for casa
 *   cron         the session's `entrypoint` is anything but `cli`:
 *                `sdk-cli` is `claude -p` (print mode: cron lines, scripts,
 *                smoke tests), `sdk-ts`/`sdk-py` are Agent SDK programs
 *   interactive  `entrypoint: cli` — the TUI: tmux agents, Remote Control
 * Verified on CT105 2026-12-01: 109 transcripts `cli`, 7 `sdk-cli` (all
 * `claude -p` smoke tests), 2 `sdk-ts` (casa-runner end-to-end tests).
 *
 * This module reads transcripts and nothing else. It never calls a model.
 */
import { open, readdir, readFile, rename, stat, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { randomUUID } from 'node:crypto';

/** Version of the `scan` frame's row shape. */
export const SCAN_V = 1;
/** casa advertises this in `welcome.features` when it can store scan frames. */
export const SCAN_FEATURE = 'scan1';

const CHUNK = 4 * 1024 * 1024;
const NL = 0x0a;

/** Every *.jsonl under `root`, as absolute paths. A missing root is an empty list. */
export async function listTranscripts(root) {
  const out = [];
  async function walk(dir) {
    let ents;
    try { ents = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = join(dir, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile() && e.name.endsWith('.jsonl')) out.push(p);
    }
  }
  await walk(root);
  return out.sort();
}

const n = (x) => (Number.isFinite(x) && x > 0 ? x : 0);

/**
 * One parsed transcript record -> a response row, a title, or null.
 * Rows with no usage at all (local slash-command output, `<synthetic>` error
 * messages) are not responses and are dropped.
 */
export function extract(d) {
  if (!d || typeof d !== 'object') return null;
  if (d.type === 'assistant') {
    const m = d.message;
    if (!m || typeof m !== 'object' || !m.usage || !m.id) return null;
    const u = m.usage;
    const cc = u.cache_creation && typeof u.cache_creation === 'object' ? u.cache_creation : null;
    const row = {
      id: String(m.id),
      sid: String(d.sessionId ?? d.session_id ?? ''),
      agent: d.agentId ? String(d.agentId) : null,
      side: d.isSidechain === true ? 1 : 0,
      atype: d.isSidechain === true && d.attributionAgent ? String(d.attributionAgent) : null,
      ts: Date.parse(d.timestamp) || 0,
      model: String(m.model ?? ''),
      in: n(u.input_tokens),
      out: n(u.output_tokens),
      cr: n(u.cache_read_input_tokens),
      cw: n(u.cache_creation_input_tokens),
      // null = the transcript did not break the write down (counted as 1h).
      w1h: cc && Number.isFinite(cc.ephemeral_1h_input_tokens) ? n(cc.ephemeral_1h_input_tokens) : null,
      w5m: cc && Number.isFinite(cc.ephemeral_5m_input_tokens) ? n(cc.ephemeral_5m_input_tokens) : null,
      tools: Array.isArray(m.content) ? [...new Set(m.content.filter((b) => b?.type === 'tool_use' && b.name).map((b) => String(b.name)))] : [],
      cwd: d.cwd ? String(d.cwd) : null,
      ent: d.entrypoint ? String(d.entrypoint) : null,
    };
    if (!row.sid || row.in + row.out + row.cr + row.cw === 0) return null;
    return { kind: 'resp', row };
  }
  const sid = d.sessionId ?? d.session_id;
  if (!sid) return null;
  if (d.type === 'custom-title' && d.customTitle) return { kind: 'title', sid: String(sid), field: 'custom', value: String(d.customTitle).slice(0, 200) };
  if (d.type === 'agent-name' && d.agentName) return { kind: 'title', sid: String(sid), field: 'agent', value: String(d.agentName).slice(0, 200) };
  if (d.type === 'ai-title' && d.aiTitle) return { kind: 'title', sid: String(sid), field: 'ai', value: String(d.aiTitle).slice(0, 200) };
  return null;
}

/** Two sightings of one response -> one. Per-field max; tools union; first identity wins. */
export function mergeRow(a, b) {
  if (!a) return b;
  if (!b) return a;
  const mx = (x, y) => (x == null ? y : y == null ? x : Math.max(x, y));
  return {
    ...a,
    ts: a.ts && b.ts ? Math.min(a.ts, b.ts) : a.ts || b.ts,
    in: Math.max(a.in, b.in), out: Math.max(a.out, b.out), cr: Math.max(a.cr, b.cr), cw: Math.max(a.cw, b.cw),
    w1h: mx(a.w1h, b.w1h), w5m: mx(a.w5m, b.w5m),
    tools: [...new Set([...(a.tools ?? []), ...(b.tools ?? [])])],
    model: a.model || b.model, cwd: a.cwd ?? b.cwd, ent: a.ent ?? b.ent, atype: a.atype ?? b.atype,
  };
}

/** The provisional source tag. See the header for the heuristic. */
export function sourceOf(sid, entrypoint, casaIds) {
  if (casaIds?.has?.(sid)) return 'casa';
  if (entrypoint && entrypoint !== 'cli') return 'cron';
  return 'interactive';
}

const NEEDLES = ['"usage"', '"custom-title"', '"agent-name"', '"ai-title"'].map((s) => Buffer.from(s));

/**
 * Read `path` from byte `offset` to `size`, handing each COMPLETE line's
 * parsed record to `each`. Returns the offset just past the last complete line
 * consumed. `each` returning true stops early (after that line).
 */
export async function readLines(path, offset, size, each) {
  const fh = await open(path, 'r');
  let pos = offset;
  let consumed = offset;
  let carry = Buffer.alloc(0);
  try {
    while (pos < size) {
      const want = Math.min(CHUNK, size - pos);
      const buf = Buffer.allocUnsafe(want);
      const { bytesRead } = await fh.read(buf, 0, want, pos);
      if (bytesRead <= 0) break;
      pos += bytesRead;
      const data = carry.length ? Buffer.concat([carry, buf.subarray(0, bytesRead)]) : buf.subarray(0, bytesRead);
      const base = pos - data.length;
      let start = 0;
      let idx;
      let stop = false;
      while ((idx = data.indexOf(NL, start)) !== -1) {
        const line = data.subarray(start, idx);
        start = idx + 1;
        consumed = base + start;
        if (!NEEDLES.some((nd) => line.includes(nd))) continue;
        let d;
        try { d = JSON.parse(line.toString('utf8')); } catch { continue; }
        if (each(d)) { stop = true; break; }
      }
      if (stop) break;
      carry = Buffer.from(data.subarray(start));
    }
  } finally {
    await fh.close();
  }
  return consumed;
}

export class Scanner {
  /**
   * @param {object} o
   * @param {string} o.root           `<claude config dir>/projects`
   * @param {string|null} o.statePath where offsets persist (null = in memory only, the dry run)
   * @param {() => Set<string>} [o.casaIds]  session ids this runner started for casa
   */
  constructor(o) {
    this.o = o;
    this.state = { v: 1, files: {}, casa: [] };
    this.loaded = false;
  }

  async load() {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.o.statePath) return;
    try {
      const j = JSON.parse(await readFile(this.o.statePath, 'utf8'));
      if (j?.v === 1 && j.files && typeof j.files === 'object') this.state = { v: 1, files: j.files, casa: Array.isArray(j.casa) ? j.casa : [] };
    } catch { /* first run: backfill everything */ }
  }

  /** Remember a session this runner started, so its rows tag as casa. */
  noteCasa(sid) {
    if (!this.state.casa.includes(sid)) { this.state.casa.push(sid); if (this.state.casa.length > 5000) this.state.casa.shift(); }
  }

  casaSet() {
    return new Set([...this.state.casa, ...(this.o.casaIds?.() ?? [])]);
  }

  /**
   * Read what is new, up to `maxRows` responses. Nothing is committed: pass
   * the returned `cursor` to commit() once casa has stored the batch.
   */
  async scanOnce({ maxRows = 2000 } = {}) {
    await this.load();
    const files = await listTranscripts(this.o.root);
    const rows = new Map();
    const meta = new Map();
    const cursor = {};
    const errors = [];
    let pendingBytes = 0;
    let full = false;
    const metaOf = (sid) => {
      if (!meta.has(sid)) meta.set(sid, { sid, ent: null, cwd: null, first: null, last: null, custom: null, agent: null, ai: null, n: 0 });
      return meta.get(sid);
    };
    for (const path of files) {
      const key = relative(this.o.root, path).split(sep).join('/');
      let st;
      try { st = await stat(path); } catch (e) { errors.push(`${key}: ${e.code ?? e.message}`); continue; }
      const prev = this.state.files[key];
      let offset = prev && prev.size <= st.size ? prev.offset : 0;
      if (prev && prev.offset === st.size && prev.mtimeMs === st.mtimeMs) continue;
      if (full) { pendingBytes += st.size - offset; continue; }
      try {
        const end = await readLines(path, offset, st.size, (d) => {
          const x = extract(d);
          if (!x) return false;
          if (x.kind === 'title') { metaOf(x.sid)[x.field] = x.value; return false; }
          const r = x.row;
          rows.set(r.id, mergeRow(rows.get(r.id), r));
          const m = metaOf(r.sid);
          m.n += 1;
          if (!r.side) { m.ent = m.ent ?? r.ent; m.cwd = m.cwd ?? r.cwd; }
          if (r.ts) { m.first = m.first ? Math.min(m.first, r.ts) : r.ts; m.last = Math.max(m.last ?? 0, r.ts); }
          return rows.size >= maxRows;
        });
        cursor[key] = { offset: end, size: st.size, mtimeMs: end === st.size ? st.mtimeMs : 0 };
        if (end < st.size) { pendingBytes += st.size - end; if (rows.size >= maxRows) full = true; }
      } catch (e) {
        errors.push(`${key}: ${String(e?.message ?? e).slice(0, 160)}`);
      }
    }
    const casa = this.casaSet();
    const sessions = [...meta.values()].map((m) => ({ ...m, source: sourceOf(m.sid, m.ent, casa) }));
    return { rows: [...rows.values()], sessions, cursor, files: files.length, errors, pendingBytes, more: full || pendingBytes > 0 };
  }

  async commit(cursor) {
    Object.assign(this.state.files, cursor);
    if (!this.o.statePath) return;
    await mkdir(dirname(this.o.statePath), { recursive: true });
    const tmp = `${this.o.statePath}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(this.state), { mode: 0o600 });
    await rename(tmp, this.o.statePath);
  }
}

/**
 * Drives a Scanner over the runner's link: one batch in flight at a time,
 * the next only after casa acks, and only if casa advertised `scan1` in its
 * welcome. An older casa never acks a frame it does not know, so it is simply
 * not sent one.
 */
export class ScanPublisher {
  /**
   * @param {object} o
   * @param {Scanner} o.scanner
   * @param {object} o.link       a Link: sendDurable, on('ready'|'acked'|'down')
   * @param {string} o.account
   * @param {number} [o.intervalMs]   how often to look for new lines (default 15 s)
   * @param {number} [o.heartbeatMs]  an empty frame at least this often (default 5 min)
   * @param {number} [o.maxRows]
   * @param {(m:string) => void} [o.log]
   */
  constructor(o) {
    this.o = o;
    this.inflight = null;
    this.enabled = false;
    this.timer = null;
    this.lastSent = 0;
    this.busy = false;
    this.stopped = false;
    this.log = o.log ?? (() => {});
    o.link.on('ready', (welcome) => {
      const ok = Array.isArray(welcome?.features) && welcome.features.includes(SCAN_FEATURE);
      if (ok !== this.enabled) this.log(ok ? 'usage scanner on (casa accepts scan frames)' : 'usage scanner idle: this casa does not accept scan frames yet');
      this.enabled = ok;
      if (ok) this.kick(0);
    });
    o.link.on('acked', (id) => { if (this.inflight?.id === id) void this.onAck(); });
  }

  kick(ms = this.o.intervalMs ?? 15_000) {
    if (this.stopped) return;
    clearTimeout(this.timer);
    // Deliberately NOT unref'd, but never the only thing alive either: the
    // link's own reconnect timer is what keeps the process up (a5e2ad2).
    this.timer = setTimeout(() => void this.tick(), ms);
  }

  async onAck() {
    const f = this.inflight;
    this.inflight = null;
    try { await this.o.scanner.commit(f.cursor); } catch (e) { this.log(`scan state not saved: ${e.message}`); }
    this.kick(f.more ? 0 : undefined);
  }

  async tick() {
    // In flight: the ack schedules the next. Disabled: the next welcome does.
    if (this.stopped || !this.enabled || this.inflight || this.busy) return;
    this.busy = true;
    try {
      const r = await this.o.scanner.scanOnce({ maxRows: this.o.maxRows ?? 2000 });
      const changed = Object.keys(r.cursor).length > 0;
      const beat = Date.now() - this.lastSent > (this.o.heartbeatMs ?? 300_000);
      if (!r.rows.length && !r.sessions.length && !beat && !r.errors.length) {
        if (changed) await this.o.scanner.commit(r.cursor);
        this.kick();
        return;
      }
      const id = randomUUID();
      this.inflight = { id, cursor: r.cursor, more: r.more };
      this.lastSent = Date.now();
      this.o.link.sendDurable({
        type: 'scan', id, v: SCAN_V, account: this.o.account,
        rows: r.rows, sessions: r.sessions,
        stats: { at: Date.now(), files: r.files, errors: r.errors.slice(0, 20), pending_bytes: r.pendingBytes, more: r.more },
      });
    } catch (e) {
      this.log(`usage scan failed: ${e.message}`);
      this.kick();
    } finally {
      this.busy = false;
    }
  }

  stop() { this.stopped = true; clearTimeout(this.timer); }
}
