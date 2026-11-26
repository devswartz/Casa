/**
 * The Lab surface: everything the HA "Homelab Monitor" dashboard showed, read
 * straight from Prometheus instead of from HA templates.
 *
 * Two rules shape this file:
 *
 *  1. **No PromQL from the browser, ever.** Accepting a query string would let
 *     any signed-in user read every series the homelab exposes, which is the
 *     thing the policy layer exists to prevent. Queries are named and live
 *     here; the browser asks for a *panel*.
 *  2. **The server shapes, the client draws.** Each panel returns display-ready
 *     numbers and strings, so the UI holds no knowledge of metric names,
 *     entity ids or unit conversions — and so a renamed HA sensor is a one-line
 *     fix in one file.
 *
 * Where a number exists both in node_exporter and as a Home Assistant sensor,
 * node_exporter wins: it is scraped directly and does not depend on HA's own
 * template/MQTT plumbing being healthy.
 */
import { env } from './config.js';
import { jellyfin } from './upstreams.js';
import { signedPath } from './sign.js';

const TIMEOUT = 12_000;
const HOST = 'pve-host';          // node_exporter's instance label for the Proxmox host

export interface Point { t: number; v: number }

export interface Panel {
  key: string;
  title: string;
  icon: string;
  value: string;
  unit?: string;
  sub?: string;
  state?: State;
  wide?: boolean;
  spark?: number[];
  bars?: Bar[];
  dots?: Dot[];
}

export interface Detail {
  key: string;
  title: string;
  subtitle?: string;
  stats: Stat[];
  charts: Chart[];
  rows: Row[];
  note?: string;
}

type State = 'ok' | 'warn' | 'bad' | 'idle';
interface Stat { label: string; value: string; unit?: string; sub?: string; state?: State }
interface Chart { label: string; unit: string; points: Point[]; state?: State }
interface Row { name: string; value: string; sub?: string; pct?: number; state?: State;
                img?: string; head?: boolean }
interface Bar { label: string; pct: number; sub?: string; state?: State }
interface Dot { label: string; ok: boolean; sub?: string }

// --------------------------------------------------------------- plumbing ---

interface Sample { metric: Record<string, string>; value: [number, string] }

async function instant(query: string): Promise<Sample[]> {
  const url = `${env.prometheusUrl}/api/v1/query?query=${encodeURIComponent(query)}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT) });
  if (!res.ok) throw new Error(`prometheus ${res.status}`);
  const d = (await res.json()) as { data?: { result?: Sample[] } };
  return d.data?.result ?? [];
}

/** The first series of a range query, thinned to `step` seconds. */
async function range(query: string, hours: number, step: number): Promise<Point[]> {
  const end = Math.floor(Date.now() / 1000);
  const url = `${env.prometheusUrl}/api/v1/query_range?query=${encodeURIComponent(query)}`
    + `&start=${end - hours * 3600}&end=${end}&step=${step}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT) });
  if (!res.ok) throw new Error(`prometheus ${res.status}`);
  const d = (await res.json()) as { data?: { result?: { values?: [number, string][] }[] } };
  const vals = d.data?.result?.[0]?.values ?? [];
  return vals.map(([t, v]) => ({ t, v: Number(v) })).filter((p) => Number.isFinite(p.v));
}

/**
 * PromQL string literals follow Go's escape rules, so a regex backslash has to
 * arrive doubled: `entity=~"sensor\.das_.*"` is a 400, `"sensor\\.das_.*"` is
 * what Prometheus wants. Call sites write the plain regex and this fixes it.
 */
const promStr = (s: string) => s.replace(/\\/g, '\\\\');

/** A single number, or null when the series is absent (an exporter that is down). */
async function num(query: string): Promise<number | null> {
  const r = await instant(query);
  const v = Number(r[0]?.value?.[1]);
  return Number.isFinite(v) ? v : null;
}

/**
 * Home Assistant's Prometheus exporter spreads one entity across several
 * metric names (`hass_sensor_unit_gb`, `hass_sensor_state`, …) depending on
 * its unit. Pulling a whole family of entities in one query and indexing by
 * entity id is both fewer round trips and immune to a unit changing.
 */
async function hassFamily(entityRe: string): Promise<Map<string, number>> {
  const r = await instant(`{entity=~"${promStr(entityRe)}",__name__=~"hass_(sensor|binary_sensor).*"}`);
  const out = new Map<string, number>();
  for (const s of r) {
    const e = s.metric.entity;
    const v = Number(s.value[1]);
    if (!e || !Number.isFinite(v)) continue;
    // `hass_entity_available` / `hass_last_updated_time_seconds` would clobber
    // the real reading, so only the value-carrying metrics are indexed.
    if (s.metric.__name__ === 'hass_last_updated_time_seconds') continue;
    if (s.metric.__name__ === 'hass_entity_available') continue;
    if (!out.has(e)) out.set(e, v);
  }
  return out;
}

// ----------------------------------------------------------------- format ---

const n0 = (v: number) => Math.round(v).toLocaleString('en-US');
const n1 = (v: number) => (Math.round(v * 10) / 10).toFixed(1);
const pct = (v: number) => `${Math.round(v)}%`;
const money = (v: number) => `$${v.toFixed(2)}`;

function gb(v: number): string {
  return v >= 1024 ? `${(v / 1024).toFixed(2)} TB` : `${n0(v)} GB`;
}

function dur(sec: number): string {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  if (d >= 1) return `${d}d ${h}h`;
  const m = Math.floor((sec % 3600) / 60);
  return `${h}h ${m}m`;
}

function rate(bytesPerSec: number): string {
  const mb = bytesPerSec / 1e6;
  return mb >= 1 ? `${n1(mb)} MB/s` : `${n0(bytesPerSec / 1e3)} kB/s`;
}

/** Thresholds run low→high: `level(78, 70, 85)` is a warn. */
const level = (v: number | null, warn: number, bad: number): State =>
  v == null ? 'idle' : v >= bad ? 'bad' : v >= warn ? 'warn' : 'ok';

/** For the many checks that are simply "is this a problem": `flag(days < 14)`. */
const flag = (bad: boolean, degree: State = 'warn'): State => (bad ? degree : 'ok');

const dash = '—';

/** A sparkline is ~90px wide; 97 points is payload for nothing. */
function thin(points: Point[], want = 40): number[] {
  if (points.length <= want) return points.map((p) => Math.round(p.v * 100) / 100);
  const step = points.length / want;
  return Array.from({ length: want }, (_, i) =>
    Math.round((points[Math.floor(i * step)]?.v ?? 0) * 100) / 100);
}

// ------------------------------------------------------------- the panels ---
/**
 * Each entry owns its queries, its overview card and its detail page. Adding a
 * panel means adding one entry here and nothing anywhere else.
 */

const nodeCpu = `100 - avg(rate(node_cpu_seconds_total{instance="${HOST}",mode="idle"}[5m])) * 100`;
const nodeMem = `100 * (1 - node_memory_MemAvailable_bytes{instance="${HOST}"}`
  + ` / node_memory_MemTotal_bytes{instance="${HOST}"})`;
const nodeRoot = `100 - 100 * node_filesystem_avail_bytes{instance="${HOST}",mountpoint="/"}`
  + ` / node_filesystem_size_bytes{instance="${HOST}",mountpoint="/"}`;

/** Friendly names for the blackbox targets, which are bare URLs in Prometheus. */
const SERVICE_NAMES: [RegExp, string][] = [
  [/192\.168\.12\.150:8096/, 'Jellyfin'],
  [/192\.168\.12\.150:7878/, 'Radarr'],
  [/192\.168\.12\.150:8989/, 'Sonarr'],
  [/192\.168\.12\.150:8686/, 'Lidarr'],
  [/192\.168\.12\.150:9696/, 'Prowlarr'],
  [/192\.168\.12\.150:5055/, 'Jellyseerr'],
  [/192\.168\.12\.150:4533/, 'Navidrome'],
  [/192\.168\.12\.150:13378/, 'Audiobookshelf'],
  [/192\.168\.12\.223:8080/, 'qBittorrent'],
  [/192\.168\.12\.192:8971/, 'Frigate'],
  [/192\.168\.12\.202:3000/, 'Sure'],
  [/192\.168\.12\.197/, 'Vaultwarden'],
  [/192\.168\.12\.252/, 'AdGuard'],
  [/192\.168\.12\.180/, 'Home Assistant'],
  [/192\.168\.12\.50:8006/, 'Proxmox'],
  [/192\.168\.12\.50$/, 'Proxmox'],
  [/192\.168\.12\.209:3100/, 'Notivelo'],
  [/192\.168\.12\.209:3101/, 'Notivelo staging'],
  [/192\.168\.12\.209$/, 'CT115'],
  [/notes-staging\.devswartz\.com/, 'notes-staging.devswartz.com'],
  [/notes\.devswartz\.com/, 'notes.devswartz.com'],
  [/192\.168\.12\.1$/, 'Router'],
  [/^1\.1\.1\.1$/, 'Cloudflare DNS'],
];

/**
 * Notivelo's origin ports are firewalled to CT102/cloudflared and localhost, so
 * a probe from CT116 is *supposed* to fail. Counting that as an outage would
 * make the panel permanently red and teach me to ignore it — the public probes
 * (notes.devswartz.com) are the ones that prove the app is actually serving.
 */
const BY_DESIGN: RegExp[] = [/192\.168\.12\.209:310[01]/];
const blockedByDesign = (target: string) => BY_DESIGN.some((re) => re.test(target));

const serviceName = (target: string): string => {
  const bare = target.replace(/^https?:\/\//, '').replace(/\/$/, '').replace(/\/api\/health$/, '');
  for (const [re, name] of SERVICE_NAMES) if (re.test(bare)) return name;
  return bare;
};

// ------------------------------------------------------------------- host ---

async function hostPanel(): Promise<Panel> {
  const [cpu, mem, temp, up, spark] = await Promise.all([
    num(nodeCpu), num(nodeMem),
    num('hass_sensor_temperature_celsius{entity="sensor.hypervisor_cpu_temperature"}'),
    num(`time() - node_boot_time_seconds{instance="${HOST}"}`),
    range(nodeCpu, 24, 900),
  ]);
  const st: State = temp != null && temp >= 85 ? 'bad'
    : cpu != null && cpu >= 85 ? 'bad'
    : temp != null && temp >= 78 ? 'warn' : 'ok';
  return {
    key: 'host', title: 'Proxmox host', icon: 'dns',
    value: cpu == null ? dash : pct(cpu), unit: 'cpu', state: st,
    sub: [mem != null ? `${pct(mem)} memory` : null,
          temp != null ? `${Math.round(temp)}°C` : null,
          up != null ? `up ${dur(up)}` : null].filter(Boolean).join(' · '),
    spark: thin(spark),
  };
}

async function hostDetail(): Promise<Detail> {
  const [cpu, mem, memTotal, root, temp, up, l1, l5, l15, cores, rx, tx,
         cpuSeries, tempSeries, memSeries, mounts] = await Promise.all([
    num(nodeCpu), num(nodeMem), num(`node_memory_MemTotal_bytes{instance="${HOST}"}`),
    num(nodeRoot),
    num('hass_sensor_temperature_celsius{entity="sensor.hypervisor_cpu_temperature"}'),
    num(`time() - node_boot_time_seconds{instance="${HOST}"}`),
    num(`node_load1{instance="${HOST}"}`), num(`node_load5{instance="${HOST}"}`),
    num(`node_load15{instance="${HOST}"}`),
    num(`count(count by (cpu) (node_cpu_seconds_total{instance="${HOST}"}))`),
    num(`sum(rate(node_network_receive_bytes_total{instance="${HOST}",device!~"lo|veth.*|tap.*|fw.*"}[5m]))`),
    num(`sum(rate(node_network_transmit_bytes_total{instance="${HOST}",device!~"lo|veth.*|tap.*|fw.*"}[5m]))`),
    range(nodeCpu, 24, 900),
    range('hass_sensor_temperature_celsius{entity="sensor.hypervisor_cpu_temperature"}', 24, 900),
    range(nodeMem, 24, 900),
    // > 4 GB only: /etc/pve is a FUSE mount and /boot/efi is a rounding error,
    // and a list of 0% rows teaches you to stop reading the list.
    instant(`100 - 100 * node_filesystem_avail_bytes{instance="${HOST}",fstype!~"tmpfs|overlay|squashfs|fuse.*"}`
      + ` / node_filesystem_size_bytes{instance="${HOST}",fstype!~"tmpfs|overlay|squashfs|fuse.*"}`
      + ` and node_filesystem_size_bytes{instance="${HOST}"} > 4e9`),
  ]);
  return {
    key: 'host',
    title: 'Proxmox host',
    subtitle: [cores != null ? `${cores} threads` : null,
               memTotal != null ? `${gb(memTotal / 1073741824)} RAM` : null,
               up != null ? `up ${dur(up)}` : null].filter(Boolean).join(' · '),
    stats: [
      { label: 'CPU', value: cpu == null ? dash : pct(cpu), state: level(cpu, 70, 85) },
      { label: 'Memory', value: mem == null ? dash : pct(mem), state: level(mem, 80, 92) },
      { label: 'CPU temp', value: temp == null ? dash : `${Math.round(temp)}°`, state: level(temp, 78, 85) },
      { label: 'Root disk', value: root == null ? dash : pct(root), state: level(root, 75, 90) },
      { label: 'Load', value: l1 == null ? dash : n1(l1),
        state: level(l1 != null && cores ? (l1 / cores) * 100 : null, 70, 100) },
      { label: 'Network', value: rx == null ? dash : rate(rx + (tx ?? 0)) },
    ],
    charts: [
      { label: 'CPU', unit: '%', points: cpuSeries },
      { label: 'CPU temperature', unit: '°C', points: tempSeries, state: level(temp, 78, 85) },
      { label: 'Memory', unit: '%', points: memSeries },
    ],
    rows: [
      ...(l1 != null ? [{ name: 'Load average', value: `${n1(l1)} · ${n1(l5 ?? 0)} · ${n1(l15 ?? 0)}`,
                          sub: '1 · 5 · 15 min' }] : []),
      ...(rx != null ? [{ name: 'Network in', value: rate(rx) }] : []),
      ...(tx != null ? [{ name: 'Network out', value: rate(tx) }] : []),
      ...mounts
        .map((s) => ({ mount: s.metric.mountpoint ?? '?', v: Number(s.value[1]) }))
        .filter((m) => Number.isFinite(m.v))
        .sort((a, b) => b.v - a.v)
        .map((m) => ({ name: m.mount, value: pct(m.v), pct: m.v, state: level(m.v, 75, 90) })),
    ],
    note: 'node_exporter on the host · CPU temperature via lm-sensors → HA',
  };
}

// ----------------------------------------------------------------- guests ---

interface Guest { id: string; name: string; type: string; up: boolean; cpu: number; memPct: number; mem: number; uptime: number }

async function guests(): Promise<Guest[]> {
  const [info, up, cpu, memUse, memSize, uptime] = await Promise.all([
    instant('pve_guest_info'), instant('pve_up'), instant('pve_cpu_usage_ratio'),
    instant('pve_memory_usage_bytes'), instant('pve_memory_size_bytes'),
    instant('pve_uptime_seconds'),
  ]);
  const pick = (rows: Sample[]) => new Map(rows.map((s) => [s.metric.id, Number(s.value[1])]));
  const U = pick(up); const C = pick(cpu); const MU = pick(memUse);
  const MS = pick(memSize); const UP = pick(uptime);
  return info
    .filter((s) => s.metric.template !== '1')
    .map((s) => {
      const id = s.metric.id ?? '?';
      const size = MS.get(id) ?? 0;
      return {
        id,
        name: s.metric.name ?? id,
        type: s.metric.type ?? 'lxc',
        up: (U.get(id) ?? 0) === 1,
        cpu: (C.get(id) ?? 0) * 100,
        mem: MU.get(id) ?? 0,
        memPct: size ? ((MU.get(id) ?? 0) / size) * 100 : 0,
        uptime: UP.get(id) ?? 0,
      };
    })
    .sort((a, b) => b.cpu - a.cpu);
}

async function guestsPanel(): Promise<Panel> {
  const g = await guests();
  const down = g.filter((x) => !x.up);
  const top = g[0];
  return {
    key: 'guests', title: 'Containers & VMs', icon: 'lan',
    value: `${g.filter((x) => x.up).length}`, unit: `of ${g.length} up`,
    state: down.length ? 'warn' : 'ok',
    sub: down.length
      ? `${down.map((x) => x.name).join(', ')} down`
      : top ? `busiest ${top.name} ${n1(top.cpu)}%` : '',
  };
}

async function guestsDetail(): Promise<Detail> {
  const g = await guests();
  const lxc = g.filter((x) => x.type === 'lxc');
  const qemu = g.filter((x) => x.type === 'qemu');
  const totalMem = g.reduce((a, x) => a + x.mem, 0);
  return {
    key: 'guests',
    title: 'Containers & VMs',
    subtitle: `${lxc.length} containers · ${qemu.length} ${qemu.length === 1 ? 'VM' : 'VMs'}`
      + ` · ${gb(totalMem / 1073741824)} of memory in use`,
    stats: [
      { label: 'Running', value: `${g.filter((x) => x.up).length}`,
        state: g.some((x) => !x.up) ? 'warn' : 'ok' },
      { label: 'Stopped', value: `${g.filter((x) => !x.up).length}`,
        state: g.some((x) => !x.up) ? 'warn' : 'ok' },
      { label: 'Memory in use', value: gb(totalMem / 1073741824) },
    ],
    charts: [],
    rows: g.map((x) => ({
      name: x.name,
      value: `${n1(x.cpu)}%`,
      sub: x.up
        ? `${x.id.replace('/', ' ')} · ${pct(x.memPct)} mem · up ${dur(x.uptime)}`
        : `${x.id.replace('/', ' ')} · stopped`,
      pct: x.memPct,
      state: !x.up ? 'idle' : x.memPct >= 92 ? 'bad' : x.memPct >= 85 ? 'warn' : 'ok',
    })),
    note: 'Proxmox VE exporter · the bar is memory, the figure is CPU',
  };
}

// ---------------------------------------------------------------- storage ---

const DRIVES = ['8tb', '5tb', '2tb', '1tb'];

async function storagePanel(): Promise<Panel> {
  const h = await hassFamily('sensor\\.das_.*');
  const usedPct = h.get('sensor.pool_used_percent') ?? null;
  const used = h.get('sensor.pool_used_space');
  const total = h.get('sensor.pool_total_space');
  const change = h.get('sensor.pool_used_7d_change');
  const bars: Bar[] = DRIVES.map((d) => {
    const u = h.get(`sensor.das_${d}_used_gb`) ?? 0;
    const f = h.get(`sensor.das_${d}_free_gb`) ?? 0;
    const cap = u + f;
    const p = cap ? (u / cap) * 100 : 0;
    return { label: d.toUpperCase(), pct: p, sub: cap ? `${gb(u)} of ${gb(cap)}` : dash,
             state: level(p, 80, 92) };
  });
  return {
    key: 'storage', title: 'Storage', icon: 'database', wide: true,
    value: usedPct == null ? dash : pct(usedPct), unit: 'of the pool',
    state: level(usedPct, 80, 92),
    sub: [used != null && total != null ? `${gb(used)} of ${gb(total)}` : null,
          change != null ? `${change >= 0 ? '+' : ''}${gb(change)} this week` : null]
      .filter(Boolean).join(' · '),
    bars,
  };
}

async function storageDetail(): Promise<Detail> {
  const [h, pve, series] = await Promise.all([
    hassFamily('sensor\\.das_.*'),
    hassFamily('sensor\\.storage_.*'),
    range('hass_sensor_unit_gb{entity="sensor.pool_used_space"}', 24 * 30, 21600),
  ]);
  const used = h.get('sensor.pool_used_space');
  const total = h.get('sensor.pool_total_space');
  const free = h.get('sensor.pool_free_space');
  const change = h.get('sensor.pool_used_7d_change') ?? 0;
  // At this week's rate, how long until the pool is full? Worth knowing before
  // a 400 GB season pack lands, and the reason the 7-day delta exists at all.
  const weeksLeft = change > 0 && free != null ? free / change : null;
  const rows: Row[] = [];
  for (const d of DRIVES) {
    const u = h.get(`sensor.das_${d}_used_gb`);
    const f = h.get(`sensor.das_${d}_free_gb`);
    const t = h.get(`sensor.das_${d}_temperature`);
    const bad = h.get(`binary_sensor.das_${d}_health_problem`);
    if (u == null || f == null) continue;
    const cap = u + f;
    const p = cap ? (u / cap) * 100 : 0;
    rows.push({
      name: `${d.toUpperCase()} drive`,
      value: pct(p),
      sub: [`${gb(u)} used of ${gb(cap)}`, t != null ? `${Math.round(t)}°C` : null,
            bad ? 'SMART fault' : null].filter(Boolean).join(' · '),
      pct: p,
      state: bad ? 'bad' : level(p, 80, 92),
    });
  }
  for (const [label, key] of [['local', 'sensor.store_a_usage_percent'],
                              ['local-lvm', 'sensor.store_b_usage_percent'],
                              ['backup-das', 'sensor.store_c_usage_percent']] as const) {
    const v = pve.get(key);
    if (v == null) continue;
    rows.push({ name: `Proxmox ${label}`, value: pct(v), pct: v, state: level(v, 80, 92) });
  }
  return {
    key: 'storage',
    title: 'Storage',
    subtitle: used != null && total != null
      ? `${gb(used)} used of ${gb(total)} across ${DRIVES.length} drives` : undefined,
    stats: [
      { label: 'Pool used', value: used == null ? dash : gb(used) },
      { label: 'Free', value: free == null ? dash : gb(free) },
      { label: 'This week', value: `${change >= 0 ? '+' : ''}${gb(change)}` },
      ...(weeksLeft != null
        ? [{ label: 'Full in', value: weeksLeft > 104 ? '2y+' : `${Math.round(weeksLeft)} wk`,
             state: flag(weeksLeft < 8) }]
        : []),
    ],
    charts: [{ label: 'Pool used', unit: 'GB', points: series }],
    rows,
    note: 'DAS drives via das-health-mqtt.sh → HA · Proxmox stores via the VE integration',
  };
}

// --------------------------------------------------------------- internet ---

async function internetPanel(): Promise<Panel> {
  const [h, spark] = await Promise.all([
    hassFamily('sensor\\.internet_.*'),
    range('hass_sensor_unit_mbit_per_s{entity="sensor.wan_download_speed"}', 24, 1800),
  ]);
  const down = h.get('sensor.wan_download_speed');
  const up = h.get('sensor.wan_upload_speed');
  const ping = h.get('sensor.wan_ping');
  return {
    key: 'internet', title: 'Internet', icon: 'speed',
    value: down == null ? dash : n0(down), unit: 'Mbps down',
    state: down == null ? 'idle' : down < 100 ? 'warn' : 'ok',
    sub: [up != null ? `${n1(up)} up` : null, ping != null ? `${Math.round(ping)} ms` : null]
      .filter(Boolean).join(' · '),
    spark: thin(spark),
  };
}

async function internetDetail(): Promise<Detail> {
  const [h, dl, ul, pg] = await Promise.all([
    hassFamily('sensor\\.internet_.*'),
    range('hass_sensor_unit_mbit_per_s{entity="sensor.wan_download_speed"}', 24, 1800),
    range('hass_sensor_unit_mbit_per_s{entity="sensor.wan_upload_speed"}', 24, 1800),
    range('hass_sensor_unit_ms{entity="sensor.wan_ping"}', 24, 1800),
  ]);
  const down = h.get('sensor.wan_download_speed');
  const up = h.get('sensor.wan_upload_speed');
  const ping = h.get('sensor.wan_ping');
  const load = h.get('sensor.wan_concurrent_load');
  const avg = dl.length ? dl.reduce((a, p) => a + p.v, 0) / dl.length : null;
  const lo = dl.length ? Math.min(...dl.map((p) => p.v)) : null;
  return {
    key: 'internet',
    title: 'Internet',
    subtitle: 'Measured against Cloudflare every 10 minutes — speedtest-cli reads 0 on this host',
    stats: [
      { label: 'Download', value: down == null ? dash : n0(down), unit: 'Mbps' },
      { label: 'Upload', value: up == null ? dash : n1(up), unit: 'Mbps' },
      { label: 'Ping', value: ping == null ? dash : `${Math.round(ping)}`, unit: 'ms',
        state: level(ping ?? null, 40, 80) },
      { label: '24h average', value: avg == null ? dash : n0(avg), unit: 'Mbps' },
      { label: '24h low', value: lo == null ? dash : n0(lo), unit: 'Mbps',
        state: lo != null && lo < 100 ? 'warn' : 'ok' },
      ...(load != null ? [{ label: 'Torrent load', value: n1(load), unit: 'Mbps' }] : []),
    ],
    charts: [
      { label: 'Download', unit: 'Mbps', points: dl },
      { label: 'Upload', unit: 'Mbps', points: ul },
      { label: 'Ping', unit: 'ms', points: pg, state: level(ping ?? null, 40, 80) },
    ],
    rows: [],
    note: 'internet-speed.sh → MQTT → HA, every 10 minutes',
  };
}

// --------------------------------------------------------------- services ---

interface Svc { name: string; ok: boolean; ms: number | null; job: string; target: string; expected: boolean }

async function serviceRows(): Promise<Svc[]> {
  const [succ, dur2] = await Promise.all([
    instant('probe_success'), instant('probe_duration_seconds'),
  ]);
  const D = new Map(dur2.map((s) => [s.metric.instance ?? '', Number(s.value[1])]));
  return succ
    .map((s) => {
      const target = s.metric.instance ?? '';
      const ms = D.get(target);
      return {
        name: serviceName(target),
        ok: Number(s.value[1]) === 1,
        ms: ms == null ? null : ms * 1000,
        job: s.metric.job ?? '',
        target,
        expected: blockedByDesign(target),
      };
    })
    // One host often has both an HTTP and an ICMP probe; two "Home Assistant"
    // rows say nothing the first one did not. The HTTP probe wins — it proves
    // the service answers, not merely that the box is pingable.
    .filter((s, _, all) => s.job.includes('http') || !s.job.includes('icmp')
      || !all.some((o) => o !== s && o.name === s.name && !o.job.includes('icmp')))
    .sort((a, b) => Number(a.expected) - Number(b.expected)
      || Number(a.ok) - Number(b.ok)
      || a.name.localeCompare(b.name));
}

/** Round-to-zero reads as broken; a LAN probe really does answer in under a ms. */
const ms = (v: number) => (v < 1 ? '<1 ms' : `${Math.round(v)} ms`);

async function servicesPanel(): Promise<Panel> {
  const r = await serviceRows();
  const counted = r.filter((x) => !x.expected);
  const down = counted.filter((x) => !x.ok);
  return {
    key: 'services', title: 'Services', icon: 'checklist', wide: true,
    value: `${counted.length - down.length}`, unit: `of ${counted.length} answering`,
    state: down.length ? 'bad' : 'ok',
    sub: down.length ? `${down.map((x) => x.name).join(', ')} not answering` : 'every probe green',
    dots: r.filter((x) => !x.expected)
      .map((x) => ({ label: x.name, ok: x.ok, sub: x.ms == null ? undefined : ms(x.ms) })),
  };
}

async function servicesDetail(): Promise<Detail> {
  const [r, ssl] = await Promise.all([
    serviceRows(), instant('probe_ssl_earliest_cert_expiry'),
  ]);
  const slow = [...r].filter((x) => x.ms != null && x.ok && !x.expected)
    .sort((a, b) => (b.ms as number) - (a.ms as number))[0];
  const certs: Row[] = ssl
    .map((s) => ({ name: serviceName(s.metric.instance ?? '?'),
                   days: (Number(s.value[1]) - Date.now() / 1000) / 86400 }))
    .filter((c) => Number.isFinite(c.days))
    .sort((a, b) => a.days - b.days)
    .map((c) => ({ name: `${c.name} certificate`, value: `${Math.round(c.days)} d`,
                   sub: 'until expiry', state: flag(c.days < 14, c.days < 5 ? 'bad' : 'warn') }));
  return {
    key: 'services',
    title: 'Services',
    subtitle: 'Blackbox probes every 30 seconds — HTTP for anything with a UI, ICMP for the rest',
    stats: [
      { label: 'Answering', value: `${r.filter((x) => x.ok).length}` },
      { label: 'Down', value: `${r.filter((x) => !x.ok && !x.expected).length}`,
        state: r.some((x) => !x.ok && !x.expected) ? 'bad' : 'ok' },
      ...(slow ? [{ label: 'Slowest', value: ms(slow.ms as number),
                    sub: slow.name, state: level(slow.ms, 500, 2000) }] : []),
    ],
    charts: [],
    rows: [
      ...r.map((x) => ({
        name: x.name,
        value: x.ok ? (x.ms == null ? 'up' : ms(x.ms)) : x.expected ? 'n/a' : 'down',
        sub: x.expected
          ? 'not reachable from the probe host by design'
          : x.target.replace(/^https?:\/\//, ''),
        state: (x.ok ? level(x.ms, 500, 2000) : x.expected ? 'idle' : 'bad') as State,
      })),
      ...certs,
    ],
    note: 'blackbox_exporter on CT116 · a LAN-only target failing from here would be a firewall rule, not an outage',
  };
}

// ------------------------------------------------------------------ power ---

async function powerPanel(): Promise<Panel> {
  const [h, spark] = await Promise.all([
    hassFamily('sensor\\.(homelab|laundry_homelab)_.*'),
    range('hass_sensor_power_w{entity="sensor.rack_current_consumption"}', 24, 900),
  ]);
  const w = h.get('sensor.rack_current_consumption');
  const day = h.get('sensor.rack_cost_24h');
  const week = h.get('sensor.rack_cost_7d');
  return {
    key: 'power', title: 'Power', icon: 'bolt',
    value: w == null ? dash : n0(w), unit: 'watts',
    state: 'ok',
    sub: [day != null ? `${money(day)}/day` : null, week != null ? `${money(week)}/week` : null]
      .filter(Boolean).join(' · '),
    spark: thin(spark),
  };
}

async function powerDetail(): Promise<Detail> {
  const [h, series, week] = await Promise.all([
    hassFamily('sensor\\.(homelab|laundry_homelab)_.*'),
    range('hass_sensor_power_w{entity="sensor.rack_current_consumption"}', 24, 900),
    range('hass_sensor_power_w{entity="sensor.rack_current_consumption"}', 24 * 7, 3600),
  ]);
  const g = (k: string) => h.get(k) ?? null;
  const w = g('sensor.rack_current_consumption');
  const mean24 = g('sensor.rack_power_mean_24h');
  const mean7 = g('sensor.rack_power_mean_7d');
  return {
    key: 'power',
    title: 'Power',
    subtitle: 'The rack as a whole, measured at its Kasa plug',
    stats: [
      { label: 'Now', value: w == null ? dash : n0(w), unit: 'W' },
      { label: '24h mean', value: mean24 == null ? dash : n0(mean24), unit: 'W' },
      { label: '7d mean', value: mean7 == null ? dash : n0(mean7), unit: 'W' },
      { label: 'Per day', value: g('sensor.rack_cost_24h') == null ? dash : money(g('sensor.rack_cost_24h') as number) },
      { label: 'Per week', value: g('sensor.rack_cost_7d') == null ? dash : money(g('sensor.rack_cost_7d') as number) },
      { label: 'This month', value: g('sensor.rack_cost_month') == null ? dash : money(g('sensor.rack_cost_month') as number) },
    ],
    charts: [
      { label: 'Draw, last day', unit: 'W', points: series },
      { label: 'Draw, last week', unit: 'W', points: week },
    ],
    rows: [
      ...(g('sensor.rack_energy_today') != null
        ? [{ name: 'Energy today', value: `${n1(g('sensor.rack_energy_today') as number)} kWh` }] : []),
      ...(g('sensor.rack_energy_month') != null
        ? [{ name: 'Energy this month', value: `${n0(g('sensor.rack_energy_month') as number)} kWh` }] : []),
      ...(g('sensor.rack_voltage') != null
        ? [{ name: 'Voltage', value: `${n1(g('sensor.rack_voltage') as number)} V` }] : []),
      ...(g('sensor.rack_current') != null
        ? [{ name: 'Current', value: `${n1(g('sensor.rack_current') as number)} A` }] : []),
    ],
    note: 'The daily and weekly figures are rolling averages, not calendar totals — they do not reset at midnight',
  };
}

// -------------------------------------------------------------- downloads ---

async function downloadsPanel(): Promise<Panel> {
  const h = await hassFamily('sensor\\.qbittorrent_.*');
  const active = h.get('sensor.downloader_active');
  const all = h.get('sensor.downloader_all');
  const queuedGb = h.get('sensor.downloader_queued_gb');
  const errored = h.get('sensor.downloader_errored');
  return {
    key: 'downloads', title: 'Downloads', icon: 'download',
    value: active == null ? dash : n0(active), unit: 'downloading',
    state: errored ? 'warn' : active ? 'ok' : 'idle',
    sub: [all != null ? `${n0(all)} torrents` : null,
          queuedGb ? `${gb(queuedGb)} queued` : null,
          errored ? `${n0(errored)} errored` : null].filter(Boolean).join(' · '),
  };
}

async function downloadsDetail(): Promise<Detail> {
  const [h, series] = await Promise.all([
    hassFamily('sensor\\.qbittorrent_.*'),
    range('hass_sensor_unit_gb{entity="sensor.downloader_queued_gb"}', 24 * 7, 3600),
  ]);
  const g = (k: string) => h.get(`sensor.qbittorrent_${k}`) ?? null;
  const num2 = (v: number | null) => (v == null ? dash : n0(v));
  return {
    key: 'downloads',
    title: 'Downloads',
    subtitle: 'qBittorrent on CT103, behind the PIA tunnel',
    stats: [
      { label: 'Downloading', value: num2(g('downloading_now')) },
      { label: 'Queued', value: num2(g('queued')) },
      { label: 'Queued data', value: g('queued_data_2') == null ? dash : gb(g('queued_data_2') as number) },
      { label: 'Errored', value: num2(g('errored_torrents')), state: g('errored_torrents') ? 'bad' : 'ok' },
      { label: 'Seeding', value: num2(g('paused_torrents')) },
      { label: 'All torrents', value: num2(g('all_torrents')) },
    ],
    charts: [{ label: 'Queued data', unit: 'GB', points: series }],
    rows: [
      { name: 'Movies queue', value: num2(g('movies_queue')) },
      { name: 'TV queue', value: num2(g('tv_queue')) },
      { name: 'Audiobooks queue', value: num2(g('audiobooks_queue')) },
      { name: 'Active', value: num2(g('active_torrents')) },
      { name: 'Inactive', value: num2(g('inactive_torrents')) },
    ],
    note: 'A queued torrent reports size 0 until it has metadata — "queued data" is joined from grab history instead',
  };
}

// -------------------------------------------------- Radarr / Sonarr / books ---

/** The three acquisition apps are the same shape, so they share a builder. */
interface LibDef {
  key: string; title: string; icon: string; prefix: string;
  countKey: string; countLabel: string; countStat: string;
  extra: [string, string][];           // [sensor suffix, label]
  health?: string;
}

const LIBS = {
  movies: {
    key: 'movies', title: 'Movies', icon: 'movie', prefix: 'library_a',
    countKey: 'movie_count', countLabel: 'in the library', countStat: 'Movies',
    extra: [['missing_count', 'Missing'], ['queued_data_2', 'Queued'], ['disk_usage_2', 'On disk']],
    health: 'binary_sensor.library_a_health',
  },
  tv: {
    key: 'tv', title: 'TV', icon: 'live_tv', prefix: 'library_b',
    countKey: 'series_count', countLabel: 'series', countStat: 'Series',
    extra: [['airing_this_week', 'Airing this week'], ['missing_count', 'Missing'],
            ['upcoming', 'Upcoming'], ['queued_data_2', 'Queued'], ['disk_usage_2', 'On disk']],
  },
  books: {
    key: 'books', title: 'Books', icon: 'menu_book', prefix: 'library_c',
    countKey: 'library_count', countLabel: 'in the library', countStat: 'Books',
    extra: [['active_downloads', 'Downloading'], ['needs_attention', 'Needs attention'],
            ['requests_raw', 'Requests'], ['disk_usage_2', 'On disk']],
  },
} satisfies Record<string, LibDef>;

const isGb = (suffix: string) => suffix.includes('disk_usage') || suffix.includes('queued_data');

async function libPanel(def: LibDef): Promise<Panel> {
  const h = await hassFamily(`(sensor|binary_sensor)\\.${def.prefix}_.*`);
  const count = h.get(`sensor.${def.prefix}_${def.countKey}`);
  const disk = h.get(`sensor.${def.prefix}_disk_usage_2`);
  const missing = h.get(`sensor.${def.prefix}_missing_count`)
    ?? h.get(`sensor.${def.prefix}_needs_attention`);
  const unhealthy = def.health ? h.get(def.health) : 0;
  return {
    key: def.key, title: def.title, icon: def.icon,
    value: count == null ? dash : n0(count), unit: def.countLabel,
    state: unhealthy ? 'bad' : missing ? 'warn' : 'ok',
    sub: [disk != null ? gb(disk) : null,
          missing ? `${n0(missing)} missing` : null,
          unhealthy ? 'health warning' : null].filter(Boolean).join(' · '),
  };
}

async function libDetail(def: LibDef): Promise<Detail> {
  const [h, series] = await Promise.all([
    hassFamily(`(sensor|binary_sensor)\\.${def.prefix}_.*`),
    range(`hass_sensor_unit_gb{entity="sensor.${def.prefix}_disk_usage_2"}`, 24 * 30, 21600),
  ]);
  const count = h.get(`sensor.${def.prefix}_${def.countKey}`);
  const fmt = (suffix: string, v: number) => (isGb(suffix) ? gb(v) : n0(v));
  return {
    key: def.key,
    title: def.title,
    subtitle: count == null ? undefined : `${n0(count)} ${def.countLabel}`,
    stats: [
      { label: def.countStat, value: count == null ? dash : n0(count) },
      ...def.extra
        .filter(([s]) => h.get(`sensor.${def.prefix}_${s}`) != null)
        .map(([s, label]) => {
          const v = h.get(`sensor.${def.prefix}_${s}`) as number;
          return {
            label, value: fmt(s, v),
            state: (s.includes('missing') || s.includes('attention')) && v > 0 ? 'warn' : undefined,
          } as Stat;
        }),
    ],
    charts: [{ label: 'On disk', unit: 'GB', points: series }],
    rows: def.health
      ? [{ name: 'Health', value: h.get(def.health) ? 'warning' : 'clean',
           state: h.get(def.health) ? 'bad' : 'ok' }]
      : [],
    note: `${def.prefix} via its own API → HA sensors → Prometheus`,
  };
}

// ------------------------------------------------------------------ media ---
/**
 * Jellyfin, as a Lab panel rather than a tab of its own. The old Media tab
 * showed the same three lists and earned none of the room it took.
 *
 * Gated on the `media` surface, not `metrics` — see routes.ts — because what
 * the household is watching is a different thing to know than how hot the rack
 * is running.
 */
const ticksToMin = (ticks: number) => Math.round(ticks / 600_000_000);
const plural = (n: number, one: string, many = one + 's') => `${n} ${n === 1 ? one : many}`;

/**
 * The YouTube→Jellyfin pipeline writes the upload date into ProductionYear, so
 * a "year" here can be 20261125. Keep the first four digits when that happens.
 */
function year(v?: number): string | null {
  if (!v) return null;
  const s = String(v);
  return s.length > 4 ? s.slice(0, 4) : s;
}

async function mediaPanel(): Promise<Panel> {
  const [sessions, latest] = await Promise.all([
    jellyfin.sessions().catch(() => []),
    jellyfin.latest(12).catch(() => []),
  ]);
  const playing = sessions.filter((s) => s.NowPlayingItem);
  return {
    key: 'media', title: 'Jellyfin', icon: 'play_arrow',
    value: `${playing.length}`,
    unit: playing.length ? 'playing now' : 'playing',
    state: playing.length ? 'ok' : 'idle',
    sub: [playing.length
            ? playing.map((s) => s.NowPlayingItem?.SeriesName ?? s.NowPlayingItem?.Name).join(', ')
            : null,
          `${latest.length} added recently`,
          `${plural(sessions.length, 'device')} signed in`]
      .filter(Boolean).join(' · '),
  };
}

async function mediaDetail(): Promise<Detail> {
  const [sessions, latest, resume] = await Promise.all([
    jellyfin.sessions().catch(() => []),
    jellyfin.latest(12).catch(() => []),
    jellyfin.resume(8).catch(() => []),
  ]);
  const poster = (id: string) =>
    signedPath(env.signingSecret, `/api/v1/s/poster/${id}`, env.assetUrlTtlSec);
  const playing = sessions.filter((s) => s.NowPlayingItem);
  const rows: Row[] = [
    ...(playing.length ? [{ name: 'Playing now', value: '', head: true }] : []),
    ...playing.map((s) => {
      const it = s.NowPlayingItem!;
      const pos = s.PlayState?.PositionTicks ?? 0;
      const done = it.RunTimeTicks ? (pos / it.RunTimeTicks) * 100 : 0;
      return {
        name: it.SeriesName ? `${it.SeriesName} — ${it.Name}` : it.Name,
        value: s.PlayState?.IsPaused ? 'paused' : 'playing',
        sub: `${s.DeviceName} · ${ticksToMin(pos)} of ${ticksToMin(it.RunTimeTicks ?? 0)} min`,
        pct: done,
        state: 'ok' as State,
        img: poster(it.Id),
      };
    }),
    ...(resume.length ? [{ name: 'Unfinished', value: '', head: true }] : []),
    ...resume.map((i) => ({
      name: i.SeriesName ? `${i.SeriesName} — ${i.Name}` : i.Name,
      value: `${Math.round(i.UserData?.PlayedPercentage ?? 0)}%`,
      pct: i.UserData?.PlayedPercentage ?? 0,
      img: poster(i.Id),
    })),
    ...(latest.length ? [{ name: 'Added recently', value: '', head: true }] : []),
    ...latest.map((i) => ({
      name: i.SeriesName ? `${i.SeriesName} — ${i.Name}` : i.Name,
      value: year(i.ProductionYear) ?? i.Type,
      img: poster(i.Id),
    })),
  ];
  return {
    key: 'media',
    title: 'Jellyfin',
    subtitle: `${playing.length ? `${playing.length} playing` : 'Nothing playing'}`
      + ` · ${plural(sessions.length, 'device')} signed in`,
    stats: [
      { label: 'Playing', value: `${playing.length}`, state: playing.length ? 'ok' : 'idle' },
      { label: 'Devices', value: `${sessions.length}` },
      { label: 'Unfinished', value: `${resume.length}` },
    ],
    charts: [],
    rows,
    note: 'Jellyfin on CT102 · posters are served through casa over expiring signed URLs',
  };
}

// ------------------------------------------------------------------ build ---

const PANELS: Record<string, { panel: () => Promise<Panel>; detail: () => Promise<Detail> }> = {
  host:      { panel: hostPanel,      detail: hostDetail },
  guests:    { panel: guestsPanel,    detail: guestsDetail },
  storage:   { panel: storagePanel,   detail: storageDetail },
  internet:  { panel: internetPanel,  detail: internetDetail },
  services:  { panel: servicesPanel,  detail: servicesDetail },
  power:     { panel: powerPanel,     detail: powerDetail },
  downloads: { panel: downloadsPanel, detail: downloadsDetail },
  movies:    { panel: () => libPanel(LIBS.movies), detail: () => libDetail(LIBS.movies) },
  tv:        { panel: () => libPanel(LIBS.tv),     detail: () => libDetail(LIBS.tv) },
  books:     { panel: () => libPanel(LIBS.books),  detail: () => libDetail(LIBS.books) },
  media:     { panel: mediaPanel,     detail: mediaDetail },
};

/** Panels that belong to a surface other than `metrics`. */
export const PANEL_SURFACE: Record<string, string> = { media: 'media' };

export const labPanelKeys = () => Object.keys(PANELS);

/**
 * The overview. One slow or missing exporter must not blank the whole tab, so
 * every panel is settled independently and a failure becomes a visibly dead
 * card rather than a 500.
 */
export async function labOverview(
  allowed: (surface: string) => boolean,
): Promise<{ panels: Panel[]; generated: number }> {
  const entries = Object.entries(PANELS)
    .filter(([k]) => allowed(PANEL_SURFACE[k] ?? 'metrics'));
  const results = await Promise.allSettled(entries.map(([, v]) => v.panel()));
  const panels: Panel[] = results.map((r, i) => {
    const key = entries[i]?.[0] ?? 'unknown';
    return r.status === 'fulfilled'
      ? r.value
      : { key, title: key, icon: 'error', value: dash,
          sub: (r.reason as Error).message, state: 'bad' };
  });
  return { panels, generated: Date.now() };
}

export async function labDetail(key: string): Promise<Detail | null> {
  const p = PANELS[key];
  if (!p) return null;
  return p.detail();
}
