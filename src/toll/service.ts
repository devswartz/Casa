/** The data files, and the thread that searches them: started by the first question, gone after ten quiet minutes. */
import { Worker } from 'node:worker_threads';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { metaOf } from './graph.js';
import { TollError, type Answer, type Ask } from './engine.js';

export const FILES = ['graph.bin', 'geo.bin', 'rates.json', 'places.db'] as const;
export interface Ready { ready: boolean; reason?: string; ratesRead?: string; /** The states covered, as the road file says. */ area?: string }

export class TollService {
  private worker: Worker | null = null; private stamp = ''; private known: { stamp: string; state: Ready } | null = null; private timer: NodeJS.Timeout | null = null; private next = 1;
  private readonly open = new Map<number, { ok: (a: Answer) => void; fail: (e: Error) => void }>();
  constructor(readonly dir: string, private readonly idleMs = 600_000, private readonly limitMs = 60_000) {}

  private stamps(files: readonly string[]): string { return files.map((f) => { const s = statSync(join(this.dir, f)); return `${s.mtimeMs}:${s.size}`; }).join(); }
  state(): Ready {
    const missing = FILES.filter((f) => { try { return !statSync(join(this.dir, f)).size; } catch { return true; } });
    if (missing.length) return { ready: false, reason: `The road and toll data is not installed (missing: ${missing.join(', ')}).` };
    const stamp = this.stamps(FILES); if (this.known?.stamp !== stamp) this.known = { stamp, state: this.look() };
    return this.known.state;
  }
  /** Data files of another version than this program are a fault to show, not to work with. */
  private look(): Ready {
    let area: string; try { area = String(metaOf(join(this.dir, 'graph.bin'))['area'] ?? ''); } catch (e) { return { ready: false, reason: `The road file cannot be used: ${(e as Error).message}.` }; }
    try {
      const r = JSON.parse(readFileSync(join(this.dir, 'rates.json'), 'utf8')) as { version?: number; read?: string };
      return r.version === 2 ? { ready: true, ratesRead: String(r.read ?? ''), area } : { ready: false, reason: `The toll price file is version ${r.version}; this version of Casa reads 2.` };
    } catch { return { ready: false, reason: 'The toll price file cannot be read.' }; }
  }
  ask(ask: Ask): Promise<Answer> {
    const s = this.state(); if (!s.ready) return Promise.reject(new TollError(503, s.reason!));
    if (this.open.size >= 4) return Promise.reject(new TollError(429, 'Busy with other searches. Try again in a moment.'));
    // New data files: finish with the old thread and start one that reads the new ones.
    const now = this.stamps(FILES.slice(0, 3)); if (this.worker && this.stamp !== now && !this.open.size) this.stop();
    if (!this.worker) {
      this.stamp = now; const w = new Worker(new URL('./worker.js', import.meta.url), { workerData: { dir: this.dir }, resourceLimits: { maxOldGenerationSizeMb: 512 } }); this.worker = w; w.unref();
      w.on('message', (m: { id: number; answer?: Answer; error?: string; status?: number }) => { const o = this.open.get(m.id); this.open.delete(m.id); if (o) { if (m.answer) o.ok(m.answer); else o.fail(new TollError(m.status ?? 500, m.status === 500 ? `The route search failed: ${m.error}` : m.error ?? 'The route search failed.')); } });
      const gone = (why: string) => { if (this.worker === w) { this.worker = null; for (const o of this.open.values()) o.fail(new TollError(500, `The route search stopped: ${why}`)); this.open.clear(); } };
      w.on('error', (e) => gone(String(e?.message ?? e))); w.on('exit', () => gone('it ended unexpectedly'));
    }
    if (this.timer) clearTimeout(this.timer); this.timer = setTimeout(() => this.stop(), this.idleMs); this.timer.unref();
    return new Promise((res, rej) => {
      const id = this.next++; const t = setTimeout(() => { this.open.delete(id); rej(new TollError(504, 'The route search took too long.')); this.stop(); }, this.limitMs);
      this.open.set(id, { ok: (a) => { clearTimeout(t); res(a); }, fail: (e) => { clearTimeout(t); rej(e); } }); this.worker!.postMessage({ id, ask });
    });
  }
  stop(): void { const w = this.worker; this.worker = null; for (const o of this.open.values()) o.fail(new TollError(500, 'The route search was stopped.')); this.open.clear(); void w?.terminate(); }
}
