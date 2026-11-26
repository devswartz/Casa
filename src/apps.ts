/**
 * The Apps surface: dashboards for the things I run that are not the house.
 *
 * Built as a registry rather than a page, because the point of the tab is that
 * there will be more than one app in it. Adding an app means adding an entry
 * to APPS and nothing anywhere else — the routes, the overview and the tab all
 * follow from it.
 *
 * The first entry replaces the `/notivelo-monitor` Home Assistant dashboard,
 * whose 26 Grafana iframes are blank from anywhere without Tailscale:
 * `grafana.devswartz.com` is a LAN-only DNS rewrite, so a phone on cellular
 * resolves nothing. Reading Prometheus directly has no such problem — the same
 * series, through the same gate as everything else in this app.
 */
import { env } from './config.js';

const TIMEOUT = 12_000;

export interface Point { t: number; v: number }
type State = 'ok' | 'warn' | 'bad' | 'idle';

interface Stat { label: string; value: string; unit?: string; sub?: string; state?: State }
interface Chart { label: string; unit: string; points: Point[]; state?: State }
interface Row { name: string; value: string; sub?: string; pct?: number; state?: State; head?: boolean }

export interface AppCard {
  key: string; name: string; icon: string; value: string; unit?: string;
  sub?: string; state?: State; spark?: number[];
}

export interface AppDetail {
  key: string; title: string; subtitle?: string;
  stats: Stat[]; charts: Chart[]; rows: Row[]; note?: string;
}

// --------------------------------------------------------------- plumbing ---

interface Sample { metric: Record<string, string>; value: [number, string] }

async function instant(query: string): Promise<Sample[]> {
  const res = await fetch(
    `${env.prometheusUrl}/api/v1/query?query=${encodeURIComponent(query)}`,
    { signal: AbortSignal.timeout(TIMEOUT) },
  );
  if (!res.ok) throw new Error(`prometheus ${res.status}`);
  const d = (await res.json()) as { data?: { result?: Sample[] } };
  return d.data?.result ?? [];
}

async function range(query: string, hours: number, step: number): Promise<Point[]> {
  const end = Math.floor(Date.now() / 1000);
  const res = await fetch(
    `${env.prometheusUrl}/api/v1/query_range?query=${encodeURIComponent(query)}`
      + `&start=${end - hours * 3600}&end=${end}&step=${step}`,
    { signal: AbortSignal.timeout(TIMEOUT) },
  );
  if (!res.ok) throw new Error(`prometheus ${res.status}`);
  const d = (await res.json()) as { data?: { result?: { values?: [number, string][] }[] } };
  return (d.data?.result?.[0]?.values ?? [])
    .map(([t, v]) => ({ t, v: Number(v) }))
    .filter((p) => Number.isFinite(p.v));
}

/**
 * Most Notivelo series are published once per environment. One query, indexed
 * by whichever label distinguishes the copies, beats a round trip per value.
 */
async function byLabel(query: string, label = 'env'): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (const s of await instant(query)) {
    const k = s.metric[label];
    const v = Number(s.value[1]);
    if (k && Number.isFinite(v)) out.set(k, v);
  }
  return out;
}

/** Two labels at once, keyed "a|b" — `notivelo_tasks{env,status}` and friends. */
async function byPair(query: string, a: string, b: string): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (const s of await instant(query)) {
    const v = Number(s.value[1]);
    if (Number.isFinite(v)) out.set(`${s.metric[a]}|${s.metric[b]}`, v);
  }
  return out;
}

// ----------------------------------------------------------------- format ---

const n0 = (v: number) => Math.round(v).toLocaleString('en-US');
const n1 = (v: number) => (Math.round(v * 10) / 10).toFixed(1);
const dash = '—';

function bytes(v: number): string {
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)} GB`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(1)} MB`;
  if (v >= 1e3) return `${Math.round(v / 1e3)} kB`;
  return `${Math.round(v)} B`;
}

function dur(sec: number): string {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  if (d >= 1) return `${d}d ${h}h`;
  const m = Math.floor((sec % 3600) / 60);
  return h >= 1 ? `${h}h ${m}m` : `${m}m`;
}

/** "3 days ago" reads better than a timestamp for anything that should be recent. */
function ago(epoch: number): string {
  const s = Date.now() / 1000 - epoch;
  if (s < 90) return 'just now';
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 172800) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

const level = (v: number | null, warn: number, bad: number): State =>
  v == null ? 'idle' : v >= bad ? 'bad' : v >= warn ? 'warn' : 'ok';

function thin(points: Point[], want = 40): number[] {
  if (points.length <= want) return points.map((p) => Math.round(p.v * 100) / 100);
  const step = points.length / want;
  return Array.from({ length: want }, (_, i) =>
    Math.round((points[Math.floor(i * step)]?.v ?? 0) * 100) / 100);
}

// --------------------------------------------------------------- Notivelo ---

const REQ_RATE = 'sum(rate(notivelo_requests_total{env="prod"}[10m])) * 60';

async function notiveloCard(): Promise<AppCard> {
  const [health, users, pages, version, spark] = await Promise.all([
    byLabel('notivelo_health_ok'),
    byLabel('notivelo_users_total'),
    byLabel('notivelo_pages_total'),
    instant('notivelo_build_info{env="prod"}'),
    range(REQ_RATE, 24, 900).catch(() => [] as Point[]),
  ]);
  const prodUp = health.get('prod') === 1;
  const stagingUp = health.get('staging') === 1;
  return {
    key: 'notivelo', name: 'Notivelo', icon: 'description',
    value: prodUp ? 'Up' : 'Down',
    unit: version[0]?.metric.version ? `on ${version[0].metric.version}` : undefined,
    state: prodUp ? (stagingUp ? 'ok' : 'warn') : 'bad',
    sub: [`${n0(users.get('prod') ?? 0)} users`,
          `${n0(pages.get('prod') ?? 0)} pages`,
          stagingUp ? 'staging up' : 'staging down'].join(' · '),
    spark: thin(spark),
  };
}

async function notiveloDetail(): Promise<AppDetail> {
  const [
    health, users, verified, sessions, active, pages, notebooks, trashed,
    tasks, comments, tags, templates, teams, workspaces, versions,
    dbBytes, filesBytes, filesTotal, uploadsBytes, backupBytes, backupAge, backupCount,
    lastEdit, latency, sockets, uptime, build, collectors, containers,
    reqSeries, userSeries, dbSeries, latSeries, statuses,
  ] = await Promise.all([
    byLabel('notivelo_health_ok'), byLabel('notivelo_users_total'),
    byLabel('notivelo_users_verified_total'), byLabel('notivelo_sessions_active'),
    byLabel('notivelo_active_users{window="24h"}'), byLabel('notivelo_pages_total'),
    byLabel('notivelo_notebooks_total'), byLabel('notivelo_pages_trashed'),
    byPair('notivelo_tasks', 'env', 'status'), byLabel('notivelo_comments_total'),
    byLabel('notivelo_tags_total'), byLabel('notivelo_templates_total'),
    byLabel('notivelo_teams_total'), byLabel('notivelo_workspaces_total'),
    byLabel('notivelo_page_versions_total'),
    byLabel('sum by (env) (notivelo_db_file_bytes)'), byLabel('notivelo_files_bytes'),
    byLabel('notivelo_files_total'), byLabel('notivelo_uploads_bytes'),
    byLabel('notivelo_backup_last_bytes'), byLabel('notivelo_backup_last_seconds'),
    byLabel('notivelo_backup_count'), byLabel('notivelo_last_page_edit_seconds'),
    byPair('notivelo_request_latency_ms', 'env', 'stat'), byPair('notivelo_sockets', 'env', 'stat'),
    byLabel('notivelo_process_uptime_seconds'), instant('notivelo_build_info'),
    instant('notivelo_collector_up'), instant('notivelo_container_running'),
    range(REQ_RATE, 24, 900).catch(() => [] as Point[]),
    range('notivelo_active_users{env="prod",window="24h"}', 24 * 7, 3600).catch(() => [] as Point[]),
    range('sum by (env) (notivelo_db_file_bytes{env="prod"})', 24 * 30, 21600).catch(() => [] as Point[]),
    range('notivelo_request_latency_ms{env="prod",stat="p95"}', 24, 900).catch(() => [] as Point[]),
    instant('sum by (status) (increase(notivelo_requests_by_status_total{env="prod"}[24h]))')
      .catch(() => [] as Sample[]),
  ]);

  const ver = (e: string) => instantVersion(build, e);
  const prodUp = health.get('prod') === 1;
  const p95 = latency.get('prod|p95');
  const errors = statuses
    .filter((s) => (s.metric.status ?? '').startsWith('5'))
    .reduce((a, s) => a + Number(s.value[1] || 0), 0);
  const allReq = statuses.reduce((a, s) => a + Number(s.value[1] || 0), 0);

  const envRows: Row[] = [];
  for (const e of ['prod', 'staging']) {
    const up = health.get(e) === 1;
    envRows.push({
      name: e === 'prod' ? 'Production' : 'Staging',
      value: up ? 'up' : 'down',
      sub: [ver(e) ? `build ${ver(e)}` : null,
            uptime.get(e) != null ? `up ${dur(uptime.get(e) as number)}` : null,
            `${n0(users.get(e) ?? 0)} users`].filter(Boolean).join(' · '),
      state: up ? 'ok' : 'bad',
    });
  }
  for (const c of containers) {
    const name = c.metric.container ?? '?';
    envRows.push({
      name, value: Number(c.value[1]) === 1 ? 'running' : 'stopped',
      sub: 'container', state: Number(c.value[1]) === 1 ? 'ok' : 'bad',
    });
  }

  const down = collectors.filter((c) => Number(c.value[1]) !== 1);

  return {
    key: 'notivelo',
    title: 'Notivelo',
    subtitle: prodUp
      ? `Production is up on ${ver('prod') ?? 'an unknown build'}`
      : 'Production is not answering',
    stats: [
      { label: 'Users', value: n0(users.get('prod') ?? 0),
        sub: `${n0(verified.get('prod') ?? 0)} verified` },
      { label: 'Active today', value: n0(active.get('prod') ?? 0) },
      { label: 'Sessions', value: n0(sessions.get('prod') ?? 0) },
      { label: 'Pages', value: n0(pages.get('prod') ?? 0),
        sub: `${n0(notebooks.get('prod') ?? 0)} notebooks` },
      { label: 'p95 latency', value: p95 == null ? dash : `${n0(p95)}`, unit: 'ms',
        state: level(p95 ?? null, 300, 1000) },
      { label: '5xx today', value: n0(errors),
        sub: allReq ? `of ${n0(allReq)} requests` : undefined,
        state: errors > 0 ? 'bad' : 'ok' },
    ],
    charts: [
      { label: 'Requests', unit: '/min', points: reqSeries },
      { label: 'p95 latency', unit: 'ms', points: latSeries, state: level(p95 ?? null, 300, 1000) },
      { label: 'Active users, 7 days', unit: '', points: userSeries },
      { label: 'Database', unit: 'MB', points: dbSeries.map((p) => ({ t: p.t, v: p.v / 1e6 })) },
    ],
    rows: [
      { name: 'Environments', value: '', head: true },
      ...envRows,

      { name: 'Content', value: '', head: true },
      { name: 'Pages', value: n0(pages.get('prod') ?? 0),
        sub: `${n0(trashed.get('prod') ?? 0)} in the trash · ${n0(versions.get('prod') ?? 0)} versions` },
      { name: 'Tasks', value: n0(tasks.get('prod|open') ?? 0),
        sub: `open · ${n0(tasks.get('prod|done') ?? 0)} done` },
      { name: 'Notebooks', value: n0(notebooks.get('prod') ?? 0) },
      { name: 'Workspaces', value: n0(workspaces.get('prod') ?? 0),
        sub: `${n0(teams.get('prod') ?? 0)} teams` },
      { name: 'Comments', value: n0(comments.get('prod') ?? 0) },
      { name: 'Tags', value: n0(tags.get('prod') ?? 0),
        sub: `${n0(templates.get('prod') ?? 0)} templates` },
      ...(lastEdit.get('prod')
        ? [{ name: 'Last page edit', value: ago(lastEdit.get('prod') as number) }] : []),

      { name: 'Storage', value: '', head: true },
      { name: 'Database', value: dbBytes.get('prod') == null ? dash : bytes(dbBytes.get('prod') as number),
        sub: dbBytes.get('staging') != null ? `staging ${bytes(dbBytes.get('staging') as number)}` : undefined },
      { name: 'Uploads', value: filesBytes.get('prod') == null ? dash : bytes(filesBytes.get('prod') as number),
        sub: `${n0(filesTotal.get('prod') ?? 0)} files`
          + (uploadsBytes.get('prod') !== filesBytes.get('prod') ? ' on disk' : '') },
      {
        name: 'Last backup',
        value: backupAge.get('prod') == null ? dash : ago(backupAge.get('prod') as number),
        sub: [backupBytes.get('prod') != null ? bytes(backupBytes.get('prod') as number) : null,
              backupCount.get('prod') != null ? `${n0(backupCount.get('prod') as number)} kept` : null]
          .filter(Boolean).join(' · '),
        // A backup that has not run in two days is the whole point of watching.
        state: backupAge.get('prod') == null ? 'idle'
          : (Date.now() / 1000 - (backupAge.get('prod') as number)) > 172800 ? 'warn' : 'ok',
      },

      { name: 'Live now', value: '', head: true },
      { name: 'Collaboration sockets', value: n0(sockets.get('prod|connections') ?? 0),
        sub: `${n0(sockets.get('prod|openPages') ?? 0)} pages open` },
      { name: 'Event sockets', value: n0(sockets.get('prod|sockets') ?? 0),
        sub: `${n0(sockets.get('prod|users') ?? 0)} users` },
      { name: 'Exporter collectors',
        value: `${collectors.length - down.length}/${collectors.length}`,
        sub: down.length
          ? down.map((c) => `${c.metric.env}/${c.metric.collector}`).join(', ')
          : 'all reporting',
        state: down.length ? 'warn' : 'ok' },
      ...(latency.get('prod|p50') != null
        ? [{ name: 'Latency', value: `${n1(latency.get('prod|p50') as number)} ms`,
             sub: `p50 · p95 ${n0(latency.get('prod|p95') ?? 0)} · p99 ${n0(latency.get('prod|p99') ?? 0)}` }]
        : []),
    ],
    note: 'notivelo_exporter on CT115 → Prometheus on CT116. Replaces the /notivelo-monitor '
      + 'dashboard, whose Grafana iframes only resolve on the LAN or over Tailscale.',
  };
}

/** `notivelo_build_info` carries the git sha in a label, not a value. */
function instantVersion(rows: Sample[], envName: string): string | null {
  return rows.find((r) => r.metric.env === envName)?.metric.version ?? null;
}

// ------------------------------------------------------------------ build ---

const APPS: Record<string, { card: () => Promise<AppCard>; detail: () => Promise<AppDetail> }> = {
  notivelo: { card: notiveloCard, detail: notiveloDetail },
};

export async function appsOverview(): Promise<{ apps: AppCard[]; generated: number }> {
  const entries = Object.entries(APPS);
  const results = await Promise.allSettled(entries.map(([, v]) => v.card()));
  const apps: AppCard[] = results.map((r, i) => {
    const key = entries[i]?.[0] ?? 'unknown';
    return r.status === 'fulfilled'
      ? r.value
      : { key, name: key, icon: 'error', value: dash,
          sub: (r.reason as Error).message, state: 'bad' };
  });
  return { apps, generated: Date.now() };
}

export async function appDetail(key: string): Promise<AppDetail | null> {
  const a = APPS[key];
  if (!a) return null;
  return a.detail();
}
