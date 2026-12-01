/*
 * The runner host: owns this machine's sessions and answers casa's requests.
 *
 * Everything with a side effect is injected (the SDK, zod, the link, the file
 * reads), so test/runner.test.mjs drives the whole request surface with fakes.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { homedir } from 'node:os';
import { buildSdkEnv, checkAccount } from './safety.mjs';
import { MODES, RunnerSession } from './session.mjs';
import { classify, liveRegistry } from './external.mjs';
import { normalizeStored } from './normalize.mjs';
import { withinProjects } from './config.mjs';

export const VERSION = '0.1.0';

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
   * @param {() => string} o.readToken
   * @param {Record<string,string|undefined>} o.parentEnv   the runner's own env, read-only
   * @param {string} [o.sdkVersion]
   * @param {(m:string) => void} [o.log]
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
    o.link.on('frame', (f) => { if (f.type === 'req') this.onRequest(f); });
  }

  makeEnv() {
    return buildSdkEnv({
      parent: this.o.parentEnv,
      token: this.o.readToken(),
      configDir: this.c.configDir ?? undefined,
      extra: this.c.extraEnv,
    });
  }

  hello() {
    return {
      runner: this.c.runner, account: this.c.account, machine: this.c.machine,
      platform: process.platform, version: VERSION, sdk: this.o.sdkVersion ?? null,
      projects: this.c.projects, models: this.models, commands: this.commands,
      fault: this.fault,
      usage: this.usage ?? null,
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
      q = this.o.sdk.query({ prompt: never(), options: { cwd, env: this.makeEnv(), permissionMode: 'default', settingSources: ['user', 'project', 'local'] } });
      const info = await q.accountInfo();
      const f = checkAccount(info);
      this.fault = f;
      if (!f) {
        this.models = (await q.supportedModels()).map((m) => ({ value: m.value, label: m.displayName ?? m.value, description: m.description ?? '' }));
        this.commands = (await q.supportedCommands()).map((c) => ({ name: c.name, description: String(c.description ?? '').slice(0, 200), hint: c.argumentHint ?? '' }));
      }
    } catch (e) {
      this.fault = { code: 'preflight_failed', detail: String(e?.message ?? e).slice(0, 300) };
    } finally {
      release();
      try { await q?.interrupt?.(); } catch { /* not started */ }
      try { q?.return?.(); } catch { /* gone */ }
    }
    if (this.fault) this.log(`PREFLIGHT FAULT ${this.fault.code}: ${this.fault.detail}`);
    else this.log(`preflight ok: ${this.models.length} models, ${this.commands.length} commands`);
    return this.fault;
  }

  // ------------------------------------------------------------ frames ---
  emitFor(sid) {
    return (e) => this.o.link.sendDurable({ type: 'ev', id: randomUUID(), sid, ts: Date.now(), e });
  }

  upload(sid) {
    return ({ name, mime, data }) => {
      const fid = randomUUID();
      this.o.link.sendDurable({ type: 'file', id: randomUUID(), fid, sid, name: safeName(name), mime, data: data.toString('base64') });
      return fid;
    };
  }

  newSession({ sid, cwd, mode, model, title, resume }) {
    const s = new RunnerSession({
      sid, cwd, mode, model, title, resume,
      sdk: this.o.sdk, z: this.o.z,
      makeEnv: () => this.makeEnv(),
      emit: this.emitFor(sid),
      usage: (windows) => this.noteUsage(windows),
      delta: (text) => this.o.link.send({ type: 'delta', sid, text }),
      upload: this.upload(sid),
      idleMs: this.c.idleMinutes * 60_000,
      maxFileBytes: this.c.maxFileMB * 1024 * 1024,
      account: this.c.account, machine: this.c.machine,
    });
    this.sessions.set(sid, s);
    this.o.onSession?.(sid);
    s.start(null).finally(() => { if (this.sessions.get(sid) === s) this.sessions.delete(sid); });
    return s;
  }

  /**
   * The account's latest usage windows, cached per runner (one account each)
   * and published to casa — ephemerally now, and in every hello so a casa
   * restart shows it without waiting for the next turn.
   */
  noteUsage(windows) {
    this.usage = { windows, at: Date.now() };
    this.o.link.send({ type: 'usage', account: this.c.account, ...this.usage });
  }

  live(sid) {
    const s = this.sessions.get(sid);
    return s && !s.closed ? s : null;
  }

  // ---------------------------------------------------------- requests ---
  async onRequest(f) {
    const reply = (ok, data) => this.o.link.send({ type: 'reply', rid: f.rid, ok, ...(ok ? { data } : { error: String(data) }) });
    try { reply(true, await this.handle(f.op, f.args ?? {})); } catch (e) { reply(false, e?.message ?? e); }
  }

  checkCwd(cwd) {
    if (!withinProjects(cwd, this.c.projects)) throw new Error(`${cwd} is not one of this runner's projects`);
  }

  async handle(op, a) {
    switch (op) {
      case 'start': {
        if (this.fault) throw new Error(`runner preflight fault: ${this.fault.code} — ${this.fault.detail}`);
        const p = this.c.projects.find((x) => x.name === a.project);
        if (!p) throw new Error(`unknown project ${a.project}`);
        if (!MODES.includes(a.mode)) throw new Error(`unknown mode ${a.mode}`);
        if (this.sessions.has(a.sid)) throw new Error('session already running');
        const s = this.newSession({ sid: a.sid, cwd: p.path, mode: a.mode, model: a.model, title: a.title, resume: false });
        s.push(a.content);
        return { cwd: p.path };
      }
      case 'send': {
        let s = this.live(a.sid);
        const resumed = !s;
        if (!s) {
          // Resume. casa passes what it knows; the runner re-checks the cwd.
          if (this.fault) throw new Error(`runner preflight fault: ${this.fault.code}`);
          this.checkCwd(a.cwd);
          if (a.takeover) await this.assertNotLive(a.sid);
          s = this.newSession({ sid: a.sid, cwd: a.cwd, mode: MODES.includes(a.mode) ? a.mode : 'default', model: a.model, resume: true });
        }
        s.push(a.content);
        return { resumed };
      }
      case 'answer': {
        const s = this.live(a.sid);
        if (!s || !s.answer(a.rid, a.answer ?? {})) throw new Error('that request is no longer waiting');
        return { ok: true };
      }
      case 'interrupt': { const s = this.live(a.sid); if (s) await s.interrupt(); return { live: !!s }; }
      case 'mode': {
        if (!MODES.includes(a.mode)) throw new Error(`unknown mode ${a.mode}`);
        const s = this.live(a.sid);
        return { mode: s ? await s.setMode(a.mode) : a.mode, live: !!s };
      }
      case 'model': { const s = this.live(a.sid); if (s) await s.setModel(a.model); return { live: !!s }; }
      case 'close': { const s = this.live(a.sid); if (s) s.close('closed'); return { live: !!s }; }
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
        const owned = new Set([...(a.owned ?? []), ...this.sessions.keys()]);
        const infos = [];
        for (const p of this.c.projects) {
          try { infos.push(...await this.o.sdk.listSessions({ dir: p.path, limit: 30 })); } catch { /* no transcripts */ }
        }
        const uniq = [...new Map(infos.map((s) => [s.sessionId, s])).values()];
        return classify(uniq, await liveRegistry(this.configDir), owned);
      }
      case 'external_read': {
        const msgs = await this.o.sdk.getSessionMessages(a.id, a.cwd ? { dir: a.cwd } : undefined);
        const events = [];
        for (const m of msgs.slice(-600)) events.push(...await normalizeStored(m));
        // Same evidence as a take-over: the registry AND the transcript's mtime
        // (fetched here; casa does not know it), so "watch only" is accurate.
        const cls = await this.liveness(a.id, a.cwd);
        return { events: events.slice(-400), live: cls?.live ?? true, why: cls?.why ?? null };
      }
      case 'takeover_check': { await this.assertNotLive(a.id); return { ok: true }; }
      default: throw new Error(`unknown op ${op}`);
    }
  }

  /** Fresh evidence every time: the registry, and the transcript's own mtime. */
  async assertNotLive(id) {
    const cls = await this.liveness(id);
    if (cls?.live) throw new Error(`refused: that session may still be live elsewhere (${cls.why})`);
  }

  async liveness(id, dir) {
    const reg = await liveRegistry(this.configDir);
    let last = Date.now();   // unknown mtime counts as recent: fail closed
    try { const info = await this.o.sdk.getSessionInfo?.(id, dir ? { dir } : undefined); if (typeof info?.lastModified === 'number') last = info.lastModified; } catch { /* keep fail-closed */ }
    const [cls] = classify([{ sessionId: id, lastModified: last }], reg, new Set());
    return cls;
  }
}
