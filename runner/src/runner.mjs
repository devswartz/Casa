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
import { Team } from './team.mjs';
import { Worktrees } from './worktree.mjs';

/** Feature flags this runner speaks beyond protocol v1 (sent in hello). */
export const RUNNER_FEATURES = Object.freeze(['team1']);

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
    this.casaFeatures = [];
    o.link.on('frame', (f) => { if (f.type === 'req') this.onRequest(f); });
    o.link.on('ready', (w) => { this.casaFeatures = Array.isArray(w?.features) ? w.features.map(String) : []; });
    this.team = this.c.teams !== false ? this.makeTeam() : null;
  }

  makeTeam() {
    // main.mjs defaults this to `worktrees/` beside the runner's config file.
    const root = this.c.worktreeRoot ?? join(this.o.parentEnv.HOME ?? homedir(), '.casa-runner', 'worktrees');
    this.worktreeRoot = root;
    return new Team({
      sdk: this.o.sdk, z: this.o.z,
      wt: this.o.worktrees ?? new Worktrees({ root, env: gitEnv(this.o.parentEnv) }),
      launch: (node, content, { resume }) => this.launch(node, content, resume),
      live: (sid) => this.live(sid),
      sendDurable: (f) => this.o.link.sendDurable(f),
      emit: (sid, e) => this.emitFor(sid)(e),
      casaFeatures: () => this.casaFeatures,
      accountUsage: () => this.usage,
      limits: this.c.teamLimits,
      statePath: this.c.teamStateFile ?? null,
      account: this.c.account, machine: this.c.machine,
      log: this.log,
      wakeDebounceMs: this.o.wakeDebounceMs,
    });
  }

  /**
   * A team node's session: a manager in the mode casa asked for (its tools are
   * read-only anyway), a worker in bypassPermissions. Either way it is an
   * ordinary RunnerSession: the same env builder, the same two gates.
   */
  launch(node, content, resume) {
    const prev = this.live(node.sid);
    if (prev) { prev.push(content); return prev; }
    const mode = node.parent ? (node.role === 'manager' ? 'default' : 'bypassPermissions') : (MODES.includes(node.mode) ? node.mode : this.fallbackMode());
    const s = this.newSession({ sid: node.sid, cwd: node.cwd, mode, model: node.model, title: resume ? undefined : node.title ?? undefined, resume });
    s.push(content);
    return s;
  }

  /** Only if casa sent no valid mode: this machine's default, else casa's. */
  fallbackMode() { return this.c.defaultMode ?? 'bypassPermissions'; }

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
      defaultMode: this.c.defaultMode ?? null,
      usage: this.usage ?? null,
      features: this.team ? [...RUNNER_FEATURES] : [],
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
      extras: this.team?.extrasFor(sid) ?? null,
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
    s.start(null).finally(() => {
      if (this.sessions.get(sid) === s) this.sessions.delete(sid);
      this.team?.sessionEnded(sid, s.status);
    });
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
        if (this.fault) throw new Error(`runner preflight fault: ${this.fault.code} — ${this.fault.detail}`);
        const p = this.c.projects.find((x) => x.name === a.project);
        if (!p) throw new Error(`unknown project ${a.project}`);
        if (!MODES.includes(a.mode)) throw new Error(`unknown mode ${a.mode}`);
        if (this.sessions.has(a.sid)) throw new Error('session already running');
        const t = this.teamArg(a);
        if (t) await this.team.addManager({ sid: a.sid, project: p.name, cwd: p.path, ...t });
        const s = this.newSession({ sid: a.sid, cwd: p.path, mode: a.mode, model: a.model, title: a.title, resume: false });
        s.push(a.content);
        const node = t ? this.team.get(a.sid) : null;
        return { cwd: p.path, ...(node ? { team: { repo: !!node.repo, branch: node.branch } } : {}) };
      }
      case 'send': {
        this.refuseWorker(a.sid, 'a message from casa');
        const t = this.teamArg(a);
        let s = this.live(a.sid);
        const resumed = !s;
        if (!s) {
          // Resume. casa passes what it knows; the runner re-checks the cwd.
          if (this.fault) throw new Error(`runner preflight fault: ${this.fault.code}`);
          this.checkCwd(a.cwd);
          if (a.takeover) await this.assertNotLive(a.sid);
          if (t) {
            const p = this.c.projects.find((x) => withinProjects(a.cwd, [x]));
            await this.team.addManager({ sid: a.sid, project: p?.name ?? a.project ?? '', cwd: a.cwd, ...t });
          }
          s = this.newSession({ sid: a.sid, cwd: a.cwd, mode: MODES.includes(a.mode) ? a.mode : this.fallbackMode(), model: a.model, resume: true });
        } else if (t) this.team.setSettings(a.sid, t);
        // A setting Devon changed while the manager was busy rides his next message.
        const note = this.team?.takeNotices(a.sid);
        s.push(note ? [{ type: 'text', text: note }, ...(typeof a.content === 'string' ? [{ type: 'text', text: a.content }] : a.content)] : a.content);
        return { resumed };
      }
      case 'stop_worker': {
        const n = this.team?.get(a.sid);
        if (!n || !n.parent) throw new Error('not a worker session');
        return await this.team.stopNode(n, { why: 'Devon stopped it from his phone', by: 'devon' });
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
      case 'interrupt': { this.refuseWorker(a.sid, 'an interrupt from casa'); const s = this.live(a.sid); if (s) await s.interrupt(); return { live: !!s }; }
      case 'mode': {
        this.refuseWorker(a.sid, 'a mode change from casa');
        if (!MODES.includes(a.mode)) throw new Error(`unknown mode ${a.mode}`);
        const s = this.live(a.sid);
        return { mode: s ? await s.setMode(a.mode) : a.mode, live: !!s };
      }
      case 'model': { this.refuseWorker(a.sid, 'a model change from casa'); const s = this.live(a.sid); if (s) await s.setModel(a.model); return { live: !!s }; }
      case 'close': { this.refuseWorker(a.sid, 'a close from casa (use stop_worker)'); const s = this.live(a.sid); if (s) s.close('closed'); return { live: !!s }; }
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
