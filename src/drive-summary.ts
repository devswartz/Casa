/*
 * Drive summaries: "Vida made it to Work 🚗 — 12.4 mi in 21 min, top speed 61 mph".
 *
 * OPT-IN, per viewer and per person, DEFAULT OFF: no preference row, no push.
 * Rides the same rails as place alerts (src/place-alerts.ts) on purpose:
 *
 *  - the same MODE (CASA_PLACE_ALERTS: live / dry-run / off),
 *  - the same QUIET HOURS (the viewer's place-alert quiet hours — one setting,
 *    not two that disagree),
 *  - the same PERMISSION rule: the viewer's role may open the `people`
 *    surface AND the person's `visible_to` lists that role,
 *  - the same APNs channel (src/push.ts).
 *
 * WHAT IT READS: the stored trail through `People.track()` and the saved
 * places, segmented by src/trips.ts — the very function the History page
 * draws from, so a push and the page cannot disagree about a drive.
 *
 * NEVER ON BAD DATA. A drive is announced only when it has ENDED (a stop
 * followed it, or the phone has been quiet long enough to mean parked), it
 * is a 'drive' and not a walk, and it ended within `maxAgeMs` of now — a
 * phone draining a backlog after a day offline announces nothing. Each
 * (person, drive) is announced at most once: a row in `drive_summary_sent`
 * whose interval overlaps the drive blocks it, so late points that nudge the
 * drive's start by a fix cannot produce a second push.
 */
import Database from 'better-sqlite3';
import { join } from 'node:path';
import type { Place, TrackPoint } from './people.js';
import { inQuiet, type AlertMode, type Quiet, type Viewer } from './place-alerts.js';
import { driveText } from './drive-text.js';
import { movesOf, segmentTrips, type MoveSeg, type TripOpts } from './trips.js';

export interface DriveSummaryCfg {
  /** How far back each look reaches. Longer than any drive worth summarising. */
  lookbackMs: number;
  /** A drive that ended longer ago than this is history, not news. */
  maxAgeMs: number;
  trip?: Partial<TripOpts>;
}

export const DRIVE_DEFAULTS: DriveSummaryCfg = {
  lookbackMs: 6 * 3_600_000,
  maxAgeMs: 20 * 60_000,
};

export type DriveSkip = 'not_allowed' | 'not_enabled' | 'quiet_hours';

/** Who hears about one person's drive. Pure. */
export function driveRecipients(
  person: string, visibleTo: readonly string[], viewers: readonly Viewer[],
  isOn: (viewer: string, person: string) => boolean,
  quietOf: (viewer: string) => Quiet | null, minuteOfDay: number,
): { send: string[]; skipped: Array<{ user: string; why: DriveSkip }> } {
  const send: string[] = [];
  const skipped: Array<{ user: string; why: DriveSkip }> = [];
  for (const v of viewers) {
    if (!v.surfaceAllowed || !visibleTo.includes(v.role)) { skipped.push({ user: v.user, why: 'not_allowed' }); continue; }
    if (!isOn(v.user, person)) { skipped.push({ user: v.user, why: 'not_enabled' }); continue; }
    if (inQuiet(quietOf(v.user), minuteOfDay)) { skipped.push({ user: v.user, why: 'quiet_hours' }); continue; }
    send.push(v.user);
  }
  return { send, skipped };
}

/** Drives in `segs` that may be announced at `now`. Pure. */
export function announceable(moves: readonly MoveSeg[], now: number, maxAgeMs: number): MoveSeg[] {
  return moves.filter((m) => m.kind === 'drive' && m.ended && m.end_ms <= now && now - m.end_ms <= maxAgeMs);
}

export interface DriveDeps {
  dataDir: string;
  mode: AlertMode;
  tz: string;
  cfg?: Partial<DriveSummaryCfg>;
  people: {
    list(): Array<{ key: string; name: string; visible_to: string[] }>;
    track(key: string, fromMs: number, toMs: number, max: number): { track: TrackPoint[]; truncated: boolean };
    places(): Place[];
  };
  viewers: () => Viewer[];
  quietOf: (viewer: string) => Quiet | null;
  push: {
    configured(): boolean;
    sendToUser(user: string, payload: unknown): Promise<{ sent: number; failed: number; pruned: number; errors: string[] }>;
  };
  log: (m: string) => void;
  now?: () => number;
}

export interface DriveLogEntry {
  at: number;
  person: string;
  start_ms: number;
  end_ms: number;
  title: string;
  to: string[];
  skipped: Array<{ user: string; why: DriveSkip }>;
  dry_run: boolean;
  errors: string[];
}

export class DriveSummaries {
  private db: Database.Database;
  private timer: ReturnType<typeof setInterval> | null = null;
  private busy = new Set<string>();
  private readonly cfg: DriveSummaryCfg;
  readonly counts = { sent: 0, would_send: 0, failed: 0, quiet_hours: 0, no_recipients: 0 };
  last_error: string | null = null;
  readonly recent: DriveLogEntry[] = [];

  constructor(private readonly deps: DriveDeps) {
    this.cfg = { ...DRIVE_DEFAULTS, ...(deps.cfg ?? {}) };
    this.db = new Database(join(deps.dataDir, 'casa.db'));
    this.db.pragma('journal_mode = WAL');
    this.db.exec(`
      -- One row per (viewer, person) a viewer switched ON. Absent = off.
      CREATE TABLE IF NOT EXISTS drive_summary_prefs (
        viewer     TEXT NOT NULL,
        person     TEXT NOT NULL,
        updated_ms INTEGER NOT NULL,
        PRIMARY KEY (viewer, person)
      );
      -- Drives already announced (or deliberately not), so each is handled once
      -- across restarts. Pruned with the same lookback it guards.
      CREATE TABLE IF NOT EXISTS drive_summary_sent (
        person   TEXT NOT NULL,
        start_ms INTEGER NOT NULL,
        end_ms   INTEGER NOT NULL,
        at_ms    INTEGER NOT NULL,
        PRIMARY KEY (person, start_ms)
      );
    `);
  }

  private now(): number { return (this.deps.now ?? Date.now)(); }
  get mode(): AlertMode { return this.deps.mode; }

  // ----------------------------------------------------------- prefs ---
  isOn = (viewer: string, person: string): boolean =>
    this.db.prepare('SELECT 1 FROM drive_summary_prefs WHERE viewer=? AND person=?').get(viewer, person) !== undefined;

  prefs(viewer: string): string[] {
    return (this.db.prepare('SELECT person FROM drive_summary_prefs WHERE viewer=? ORDER BY person').all(viewer) as Array<{ person: string }>)
      .map((r) => r.person);
  }

  setPref(viewer: string, person: string, on: boolean): void {
    if (on) {
      this.db.prepare(`INSERT INTO drive_summary_prefs (viewer,person,updated_ms) VALUES (?,?,?)
        ON CONFLICT(viewer,person) DO UPDATE SET updated_ms=excluded.updated_ms`).run(viewer, person, this.now());
    } else {
      this.db.prepare('DELETE FROM drive_summary_prefs WHERE viewer=? AND person=?').run(viewer, person);
    }
  }

  // ------------------------------------------------------------ loop ---
  start(tickMs = 60_000): void {
    if (this.deps.mode === 'off' || this.timer) return;
    this.timer = setInterval(() => { void this.tick(); }, tickMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.db.close();
  }

  /** The phone goes quiet when it parks, so "ended" often arrives with no new fix. */
  async tick(): Promise<void> {
    for (const p of this.deps.people.list()) await this.observe(p.key);
    this.db.prepare('DELETE FROM drive_summary_sent WHERE end_ms < ?').run(this.now() - 2 * this.cfg.lookbackMs);
  }

  /** Look at one person now. Safe to call on every stored point. */
  async observe(person: string): Promise<DriveLogEntry[]> {
    if (this.deps.mode === 'off' || this.busy.has(person)) return [];
    const pc = this.deps.people.list().find((p) => p.key === person);
    if (!pc) return [];
    this.busy.add(person);
    try {
      const now = this.now();
      const { track } = this.deps.people.track(person, now - this.cfg.lookbackMs, now + 1, 5000);
      const segs = segmentTrips(track, this.deps.people.places(), now, this.cfg.trip);
      const out: DriveLogEntry[] = [];
      for (const d of announceable(movesOf(segs), now, this.cfg.maxAgeMs)) {
        // Claim it first: one push per drive even if two observes race.
        const seen = this.db.prepare('SELECT 1 FROM drive_summary_sent WHERE person=? AND start_ms < ? AND end_ms > ?')
          .get(person, d.end_ms, d.start_ms);
        if (seen) continue;
        this.db.prepare('INSERT OR IGNORE INTO drive_summary_sent (person,start_ms,end_ms,at_ms) VALUES (?,?,?,?)')
          .run(person, d.start_ms, d.end_ms, now);
        out.push(await this.dispatch(pc, d, now));
      }
      return out;
    } finally {
      this.busy.delete(person);
    }
  }

  private minuteOfDay(ms: number): number {
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone: this.deps.tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms));
    return Number(parts.find((p) => p.type === 'hour')?.value ?? 0) * 60 + Number(parts.find((p) => p.type === 'minute')?.value ?? 0);
  }

  private record(e: DriveLogEntry): DriveLogEntry {
    this.recent.unshift(e);
    this.recent.length = Math.min(this.recent.length, 30);
    return e;
  }

  private async dispatch(pc: { key: string; name: string; visible_to: string[] }, d: MoveSeg, now: number): Promise<DriveLogEntry> {
    const dry = this.deps.mode === 'dry-run';
    const { send, skipped } = driveRecipients(pc.key, pc.visible_to, this.deps.viewers(), this.isOn, this.deps.quietOf, this.minuteOfDay(now));
    this.counts.quiet_hours += skipped.filter((s) => s.why === 'quiet_hours').length;
    const base = { at: now, person: pc.key, start_ms: d.start_ms, end_ms: d.end_ms, dry_run: dry, skipped };
    if (send.length === 0) {
      this.counts.no_recipients += 1;
      return this.record({ ...base, title: driveText(d, pc.name, false).title, to: [], errors: [] });
    }
    const errors: string[] = [];
    let title = '';
    for (const viewer of send) {
      const w = driveText(d, pc.name, viewer === pc.key);
      title = w.title;
      if (dry) {
        this.counts.would_send += 1;
        this.deps.log(`drive-summary DRY RUN: would push to ${viewer}: "${w.title}" (${w.body})`);
        continue;
      }
      const payload = { aps: { alert: { title: w.title, body: w.body }, sound: 'default', 'thread-id': `drive-${pc.key}` }, casa_url: 'casa://map/history' };
      const r = await this.deps.push.sendToUser(viewer, payload);
      this.counts.sent += r.sent;
      if (r.failed > 0) {
        this.counts.failed += r.failed;
        const msg = `${viewer}: ${r.errors.join('; ')}`.slice(0, 300);
        errors.push(msg);
        this.last_error = msg;
        this.deps.log(`drive-summary: delivery FAILED for "${w.title}" → ${msg}`);
      } else {
        this.deps.log(`drive-summary: sent "${w.title}" to ${viewer}`);
      }
    }
    return this.record({ ...base, title, to: send, errors });
  }

  stats(): Record<string, unknown> {
    return { mode: this.deps.mode, ...this.counts, last_error: this.last_error, recent: this.recent.slice(0, 10) };
  }
}
