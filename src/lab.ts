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
import { env, loadLab } from './config.js';
import { jellyfin } from './upstreams.js';
import { DEMO_MOVIES, DEMO_SERIES } from './media-demo-catalog.js';
import * as agentLogin from './agentlogin.js';
import { signedPath } from './sign.js';
import {
  COLLECTOR_NAME, NO_TRIGGER, type CollectorPerson, type CollectorReport,
  type NetworkRead, type TriggerShare,
} from './collector.js';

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
  /**
   * A named interactive block the client knows how to draw. The server still
   * shapes every number on the page; this says what *kind* of thing the page
   * is, which is as close to "the server shapes, the client draws" as a
   * three-step browser conversation gets.
   */
  flow?: 'agent-login';
  /** A flow already in progress, so a reopened page does not lose it. */
  flowState?: { url: string | null; age: number | null } | null;
}

type State = 'ok' | 'warn' | 'bad' | 'idle';
interface Stat { label: string; value: string; unit?: string; sub?: string; state?: State }
interface Chart { label: string; unit: string; points: Point[]; state?: State;
                 /** Period average. When set, the card headline shows this instead of the
                  *  latest sample — right for a rate over a named window ("Draw, last day"),
                  *  wrong for a level like "Pool used", where the current value is the point. */
                 mean?: number }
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

/**
 * Which entities these panels read lives in config/lab.yaml, not here: the
 * layout and the maths are code, but the sensor ids describe one particular
 * homelab and the repo is public. A missing key THROWS — every panel is
 * settled independently, so it renders as a visibly dead card, which beats
 * quietly reporting a number derived from undefined.
 */
const LAB = loadLab();
const E = (key: string): string => {
  const id = LAB.entities[key];
  if (!id) throw new Error(`config/lab.yaml: no entity for "${key}"`);
  return id;
};
const P = (key: string, drive: string): string => {
  const pat = LAB.patterns[key];
  if (!pat) throw new Error(`config/lab.yaml: no pattern for "${key}"`);
  return pat.replace('{drive}', drive);
};
const PREFIX = (key: string): string => {
  const pref = LAB.prefixes[key];
  if (!pref) throw new Error(`config/lab.yaml: no prefix for "${key}"`);
  return pref;
};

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


// ------------------------------------------------------------------- host ---

async function hostPanel(): Promise<Panel> {
  const [cpu, mem, temp, up, spark] = await Promise.all([
    num(nodeCpu), num(nodeMem),
    num(`hass_sensor_temperature_celsius{entity="${E('host_cpu_temp')}"}`),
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
    num(`hass_sensor_temperature_celsius{entity="${E('host_cpu_temp')}"}`),
    num(`time() - node_boot_time_seconds{instance="${HOST}"}`),
    num(`node_load1{instance="${HOST}"}`), num(`node_load5{instance="${HOST}"}`),
    num(`node_load15{instance="${HOST}"}`),
    num(`count(count by (cpu) (node_cpu_seconds_total{instance="${HOST}"}))`),
    num(`sum(rate(node_network_receive_bytes_total{instance="${HOST}",device!~"lo|veth.*|tap.*|fw.*"}[5m]))`),
    num(`sum(rate(node_network_transmit_bytes_total{instance="${HOST}",device!~"lo|veth.*|tap.*|fw.*"}[5m]))`),
    range(nodeCpu, 24, 900),
    range(`hass_sensor_temperature_celsius{entity="${E('host_cpu_temp')}"}`, 24, 900),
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

const DRIVES = LAB.drives;

async function storagePanel(): Promise<Panel> {
  const h = await hassFamily('sensor\\.das_.*');
  const usedPct = h.get(E('pool_used_percent')) ?? null;
  const used = h.get(E('pool_used'));
  const total = h.get(E('pool_total'));
  const change = h.get(E('pool_used_7d_change'));
  const bars: Bar[] = DRIVES.map((d) => {
    const u = h.get(P('drive_used', d)) ?? 0;
    const f = h.get(P('drive_free', d)) ?? 0;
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
    range(`hass_sensor_unit_gb{entity="${E('pool_used')}"}`, 24 * 30, 21600),
  ]);
  const used = h.get(E('pool_used'));
  const total = h.get(E('pool_total'));
  const free = h.get(E('pool_free'));
  const change = h.get(E('pool_used_7d_change')) ?? 0;
  // At this week's rate, how long until the pool is full? Worth knowing before
  // a 400 GB season pack lands, and the reason the 7-day delta exists at all.
  const weeksLeft = change > 0 && free != null ? free / change : null;
  const rows: Row[] = [];
  for (const d of DRIVES) {
    const u = h.get(P('drive_used', d));
    const f = h.get(P('drive_free', d));
    const t = h.get(P('drive_temp', d));
    const bad = h.get(P('drive_health', d));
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
  for (const [label, key] of [['local', E('store_local')],
                              ['local-lvm', E('store_local_lvm')],
                              ['backup-das', E('store_backup')]] as const) {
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
    range(`hass_sensor_unit_mbit_per_s{entity="${E('internet_down')}"}`, 24, 1800),
  ]);
  const down = h.get(E('internet_down'));
  const up = h.get(E('internet_up'));
  const ping = h.get(E('internet_ping'));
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
    range(`hass_sensor_unit_mbit_per_s{entity="${E('internet_down')}"}`, 24, 1800),
    range(`hass_sensor_unit_mbit_per_s{entity="${E('internet_up')}"}`, 24, 1800),
    range(`hass_sensor_unit_ms{entity="${E('internet_ping')}"}`, 24, 1800),
  ]);
  const down = h.get(E('internet_down'));
  const up = h.get(E('internet_up'));
  const ping = h.get(E('internet_ping'));
  const load = h.get(E('internet_torrent_load'));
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

// ------------------------------------------------------------------ power ---

async function powerPanel(): Promise<Panel> {
  const [h, spark] = await Promise.all([
    hassFamily('sensor\\.(homelab|laundry_homelab)_.*'),
    range(`hass_sensor_power_w{entity="${E('power_w')}"}`, 24, 900),
  ]);
  const w = h.get(E('power_w'));
  const day = h.get(E('cost_24h'));
  const week = h.get(E('cost_7d'));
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
  /*
   * The chart averages are asked of Prometheus rather than reduced from
   * `series`/`week`. `range()` is a bare query_range, so its points are
   * instantaneous samples at each step, not bucket averages — a day is 97 of
   * them. Averaging those gives 113.7 W where the true figure is 116.1 W, which
   * would sit on the card contradicting the 24h-mean tile right above it.
   */
  const [h, series, week, meanDay, meanWeek] = await Promise.all([
    hassFamily('sensor\\.(homelab|laundry_homelab)_.*'),
    range(`hass_sensor_power_w{entity="${E('power_w')}"}`, 24, 900),
    range(`hass_sensor_power_w{entity="${E('power_w')}"}`, 24 * 7, 3600),
    num(`avg_over_time(hass_sensor_power_w{entity="${E('power_w')}"}[24h])`),
    num(`avg_over_time(hass_sensor_power_w{entity="${E('power_w')}"}[7d])`),
  ]);
  const g = (k: string) => h.get(k) ?? null;
  const w = g(E('power_w'));
  const mean24 = g(E('power_mean_24h'));
  const mean7 = g(E('power_mean_7d'));
  return {
    key: 'power',
    title: 'Power',
    subtitle: 'The rack as a whole, measured at its Kasa plug',
    stats: [
      { label: 'Now', value: w == null ? dash : n0(w), unit: 'W' },
      { label: '24h mean', value: mean24 == null ? dash : n0(mean24), unit: 'W' },
      { label: '7d mean', value: mean7 == null ? dash : n0(mean7), unit: 'W' },
      { label: 'Per day', value: g(E('cost_24h')) == null ? dash : money(g(E('cost_24h')) as number) },
      { label: 'Per week', value: g(E('cost_7d')) == null ? dash : money(g(E('cost_7d')) as number) },
      { label: 'This month', value: g(E('cost_month')) == null ? dash : money(g(E('cost_month')) as number) },
    ],
    charts: [
      { label: 'Draw, last day', unit: 'W', points: series, mean: meanDay ?? undefined },
      { label: 'Draw, last week', unit: 'W', points: week, mean: meanWeek ?? undefined },
    ],
    rows: [
      ...(g(E('energy_today')) != null
        ? [{ name: 'Energy today', value: `${n1(g(E('energy_today')) as number)} kWh` }] : []),
      ...(g(E('energy_month')) != null
        ? [{ name: 'Energy this month', value: `${n0(g(E('energy_month')) as number)} kWh` }] : []),
      ...(g(E('power_voltage')) != null
        ? [{ name: 'Voltage', value: `${n1(g(E('power_voltage')) as number)} V` }] : []),
      ...(g(E('power_current')) != null
        ? [{ name: 'Current', value: `${n1(g(E('power_current')) as number)} A` }] : []),
    ],
    note: 'The daily and weekly figures are rolling averages, not calendar totals — they do not reset at midnight',
  };
}

// -------------------------------------------------------------- downloads ---

async function downloadsPanel(): Promise<Panel> {
  const h = await hassFamily(`sensor\\.${PREFIX('downloads')}_.*`);
  const active = h.get(E('downloads_active'));
  const all = h.get(E('downloads_all'));
  const queuedGb = h.get(E('downloads_queued_data'));
  const errored = h.get(E('downloads_errored'));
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
    hassFamily(`sensor\\.${PREFIX('downloads')}_.*`),
    range(`hass_sensor_unit_gb{entity="${E('downloads_queued_data')}"}`, 24 * 7, 3600),
  ]);
  const g = (k: string) => h.get(`sensor.${PREFIX('downloads')}_${k}`) ?? null;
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
    key: 'movies', title: 'Movies', icon: 'movie', prefix: PREFIX('movies'),
    countKey: 'movie_count', countLabel: 'in the library', countStat: 'Movies',
    extra: [['missing_count', 'Missing'], ['queued_data_2', 'Queued'], ['disk_usage_2', 'On disk']],
    health: E('movies_health'),
  },
  tv: {
    key: 'tv', title: 'TV', icon: 'live_tv', prefix: PREFIX('tv'),
    countKey: 'series_count', countLabel: 'series', countStat: 'Series',
    extra: [['airing_this_week', 'Airing this week'], ['missing_count', 'Missing'],
            ['upcoming', 'Upcoming'], ['queued_data_2', 'Queued'], ['disk_usage_2', 'On disk']],
  },
  books: {
    key: 'books', title: 'Books', icon: 'menu_book', prefix: PREFIX('books'),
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

/**
 * The reviewer demo has no Jellyfin. With the sample library on, the card
 * says so instead of reporting a green row of zeros from a server that does
 * not exist (src/media-demo.ts).
 */
function demoMediaPanel(): Panel {
  return {
    key: 'media', title: 'Jellyfin', icon: 'play_arrow',
    value: `${DEMO_MOVIES.length + DEMO_SERIES.length}`, unit: 'sample titles', state: 'idle',
    sub: 'Sample library, no media server',
  };
}

function demoMediaDetail(): Detail {
  return {
    key: 'media', title: 'Jellyfin', subtitle: 'Sample library on the reviewer demo',
    stats: [
      { label: 'Films', value: `${DEMO_MOVIES.length}` },
      { label: 'Shows', value: `${DEMO_SERIES.length}` },
    ],
    charts: [],
    rows: [
      { name: 'In the sample library', value: '', head: true },
      ...[...DEMO_MOVIES, ...DEMO_SERIES].map((t) => ({ name: t.title, value: String(t.year) })),
    ],
    note: 'The demo has no media server. Media plays these invented titles from casa itself; on a real household this card shows what its own Jellyfin is playing.',
  };
}

async function mediaPanel(): Promise<Panel> {
  if (env.mediaDemo) return demoMediaPanel();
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
  if (env.mediaDemo) return demoMediaDetail();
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

// ----------------------------------------------------------- agent login ---

/*
 * The one panel here that is not Prometheus-backed, and the one that is about
 * this app's own operator rather than the house.
 *
 * CT105's Claude Code credential expires on a fixed date whether it is used or
 * not, and when it does, Devon's phone cannot reach the agent at all. So the
 * number belongs on the wall where he already looks, legible a week before it
 * matters rather than discovered on the morning it breaks. The renewing is
 * done from the detail page; see src/agentlogin.ts.
 */
async function agentPanel(): Promise<Panel> {
  const { login, error } = await agentLogin.status();
  const d = agentLogin.describe(login);
  return {
    key: 'agent', title: 'Agent login', icon: 'update',
    value: d.value, unit: login?.expired || !login ? undefined : 'left',
    sub: error ? `Service unreachable: ${error}` : d.sub,
    state: error ? 'bad' : d.state,
  };
}

async function agentDetail(): Promise<Detail> {
  const { login, flow, error } = await agentLogin.status();
  const d = agentLogin.describe(login);
  const ends = login?.ends ? new Date(login.ends) : null;
  return {
    key: 'agent',
    title: 'Agent login',
    subtitle: error ? 'The re-login service is not answering' : d.sub,
    stats: [
      { label: 'Expires in', value: d.value, state: error ? 'bad' : d.state },
      { label: 'On', value: ends ? ends.toLocaleDateString([], { month: 'short', day: 'numeric' }) : dash,
        sub: ends ? ends.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : undefined },
      { label: 'Plan', value: login?.subscription ?? dash },
      { label: 'Remote Control', value: login?.remote_control_capable ? 'yes' : 'no',
        state: login?.remote_control_capable ? 'ok' : 'bad' },
    ],
    charts: [],
    rows: [],
    // The client draws the sign-in flow when it sees this. The server still
    // shapes everything it can; what it cannot shape is a three-step
    // conversation with a browser.
    flow: 'agent-login',
    flowState: flow && !flow.done ? { url: flow.url, age: flow.age } : null,
    note: error
      ? 'Renewing needs claude-relogin.service on claude-agent, which is not answering right now.'
      : 'Using Claude Code does not extend this. Only a browser sign-in renews it, and a '
        + 'long-lived token cannot replace it: those cannot establish Remote Control sessions.',
  };
}

// ------------------------------------------------------- the phone collector ---

/*
 * WHY THIS IS ON LAB AND NOT ON THE MAP.
 *
 * Everything on this card is the collector's own internals — a permission
 * state, a burst, a fallback watch, a backlog. The Map tab is a family map two
 * people and a dog's worth of household open all day, and the owner's verdict
 * on the first draft of it was "way too technical right now… remove a lot of
 * the explanatory text"; a later round cut five pin treatments to two because
 * they were "casa's model of its own confidence, not a map legend". A line
 * saying the background fallback is not running belongs to a maintainer, not to
 * whoever is checking whether Vida is home.
 *
 * The Map is not left blind by that, and this card is not a replacement for
 * anything there: it already has its own fault bar, in plain language, over the
 * one thing a reader can act on — fixes casa threw away (`refused` on
 * /api/v1/people). That bar stays the Map's only amber. This is the page that
 * answers "was the app actually bursting during that drive", which is a
 * question about the app and is asked by exactly one person in this household.
 *
 * Lab is `metrics`, which is admin-only in config/policy.yaml already, so no
 * policy change was needed to put it here — and nothing on this card is drawn
 * by a line of new browser code: it is stats and rows, like every other Lab
 * detail page.
 */

/** "4 min", "2 h", "3 d" — a coarse age, because a diagnostic page does not
 *  need seconds and a precise number invites reading it as live. */
function age(ms: number | null): string {
  if (ms === null) return dash;
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m} min`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h` : `${Math.round(h / 24)} d`;
}

/**
 * The network as a clause small enough for a card, or null when the phone has
 * said nothing about it.
 *
 * It is the phone's LAST WORD and nothing else — the card's bars are the last
 * day, out of the database, and the two are not a join. The detail page says
 * that in a sentence; here there is only room to keep this clause inside the
 * same "at its last report" phrase as the age beside it.
 *
 * `network_known: false` is "not worked out yet", which is NOT 'none'. That
 * distinction is the reason the key is on the wire.
 */
function networkClause(n: NetworkRead): string | null {
  if (n.value === 'none') return 'no network';
  if (n.value !== null) return `on ${n.value}`;
  if (n.known === false) return 'network not worked out yet';
  return null;
}

/** The headline for one person, in words a maintainer reads at a glance. */
const COLLECTOR_WORD: Record<CollectorPerson['state'], string> = {
  never: 'Not started',
  blocked: 'Background location refused',
  quiet: 'Not reporting',
  degraded: 'Reporting, degraded',
  bursting: 'Bursting',
  idle: 'Reporting',
};

function collectorPanel(ctx: LabContext): Promise<Panel> {
  const r = ctx.collector;
  /*
   * NOTHING EVER REPORTED IS NOT A FAULT. An install that has not started — an
   * older app, or a member who has not tapped the control — reads as idle, and
   * the card says so rather than going amber over an absence. Same rule as
   * `worst` in src/collector.ts, which is where it is decided; this only draws
   * it.
   */
  if (!r || r.people.length === 0) {
    return Promise.resolve({
      key: 'collector', title: 'Phone collector', icon: 'sensors',
      value: dash, sub: 'No phone is set to report', state: 'idle',
    });
  }
  const worst = [...r.people].sort((a, b) =>
    (b.severity === 'bad' ? 2 : b.severity === 'warn' ? 1 : 0)
    - (a.severity === 'bad' ? 2 : a.severity === 'warn' ? 1 : 0))[0]!;
  return Promise.resolve({
    key: 'collector',
    title: 'Phone collector',
    icon: 'sensors',
    /* The number first, because "2 of 2" is the question on a glance and the
       words below it are the answer to "and are they well". */
    value: `${r.reporting}/${r.expected || r.people.length}`,
    unit: 'reporting',
    /* All of this line is the LAST REPORT — the state, how long ago, and what
       it was connected over. The bars underneath are the last day. Keeping the
       network inside this clause rather than next to the bars is what stops the
       card implying a join it is not doing. `0 on wifi` is never drawn: with
       nothing reported the figure is left off, because a zero there would read
       as "nobody is on wifi" rather than "the question was not answered". */
    sub: r.people.length === 1
      ? `${worst.name}: ${COLLECTOR_WORD[worst.state].toLowerCase()}${
        worst.age_ms === null ? '' : `, ${age(worst.age_ms)} ago`}${
        networkClause(worst.network) === null ? '' : `, ${networkClause(worst.network)}`}`
      : `${r.bursting} bursting${
        r.network_reported === 0 ? '' : `, ${r.on_wifi} on wifi`} · worst: ${
        worst.name}, ${COLLECTOR_WORD[worst.state].toLowerCase()}`,
    state: r.worst,
    /* One dot per phone. `ok` is the dot's only vocabulary, so a warn and a bad
       both read as not-ok here and the words below carry the difference —
       inventing a third dot colour for this one card would be a legend. */
    dots: r.people.map((x) => ({
      label: x.name,
      ok: x.severity === 'ok',
      /* The network rides along here too, so a per-phone answer exists on the
         card itself and not only on the page behind it. Appended, so a phone
         that has said nothing reads exactly as it did before the key existed. */
      sub: `${COLLECTOR_WORD[x.state]}${
        networkClause(x.network) === null ? '' : ` · ${networkClause(x.network)}`}`,
    })),
    /*
     * AND THE LAST DAY'S CADENCE, as a bar per trigger.
     *
     * This is the number that settles the question gap arithmetic cannot: a
     * burst whose live updates were duty-cycled reads as "mostly burst, and
     * still sparse", while no burst at all reads as "all slc". Both produced
     * the same five-minute holes, and they have different fixes. On the card
     * rather than only on the detail page so it is answerable at a glance the
     * morning after a commute.
     */
    bars: triggerBars(r.trail),
  });
}

/**
 * The trigger mix as labelled bars, or nothing when there is no trail.
 *
 * `untagged` gets a bar of its own rather than being dropped: a day that is
 * mostly "no trigger" means the phone is on a build older than the field, and
 * reading that as "no bursts" would be a conclusion drawn from an absence.
 */
function triggerBars(trail: TriggerShare | null): Bar[] | undefined {
  if (!trail || trail.total === 0) return undefined;
  const share = (n: number) => (n / trail.total) * 100;
  const bars: Bar[] = trail.triggers.map((t) => ({
    label: t.trigger, pct: share(t.count), sub: `${n0(t.count)} · ${pct(share(t.count))}`,
  }));
  if (trail.untagged > 0) {
    bars.push({
      label: NO_TRIGGER, pct: share(trail.untagged),
      sub: `${n0(trail.untagged)} · ${pct(share(trail.untagged))}`,
      /* Idle, not warn: an older app is not a fault, and the whole point of
         this card is that it does not manufacture one out of a gap. */
      state: 'idle',
    });
  }
  return bars;
}

/** The cadence, as rows. A bar under each name, so the mix reads at a glance. */
function trailRows(trail: TriggerShare | null): Row[] {
  if (!trail || trail.total === 0) {
    /* Said as a zero rather than omitted: "no row" and "no points" are
       different claims, and only one of them is a measurement. */
    return [{ name: 'Points, last 24 h', value: '0', state: 'idle' }];
  }
  const out: Row[] = [{ name: 'Points, last 24 h', value: n0(trail.total) }];
  for (const t of trail.triggers) {
    out.push({
      name: `Woken by ${t.trigger}`, value: n0(t.count),
      pct: (t.count / trail.total) * 100,
    });
  }
  if (trail.untagged > 0) {
    out.push({
      name: 'No trigger reported', value: n0(trail.untagged),
      pct: (trail.untagged / trail.total) * 100,
      sub: 'an older app, or a position that came from Home Assistant',
      state: 'idle',
    });
  }
  return out;
}

function collectorDetail(ctx: LabContext): Promise<Detail> {
  const r = ctx.collector;
  const people = r?.people ?? [];
  const rows: Row[] = [];
  for (const x of people) {
    const e = x.latest?.envelope ?? null;
    rows.push({ name: x.name, value: '', head: true });
    rows.push({
      name: 'Status', value: COLLECTOR_WORD[x.state],
      /* The summary line for the block below it. `notes` is where those facts
         are already phrased as sentences, so they are said once here rather
         than repeated as a tail of rows with nothing in their value column. */
      sub: x.notes.length ? x.notes.join(' · ') : undefined,
      state: x.severity,
    });
    rows.push({
      name: 'Last heard from', value: age(x.age_ms),
      sub: x.latest ? new Date(x.latest.at_ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : undefined,
      state: x.state === 'quiet' ? 'warn' : undefined,
    });
    /*
     * WHAT WOKE THE PHONE, over the last day.
     *
     * ABOVE the envelope rows, and outside the `!e` branch below, because the
     * two are independent: an app old enough to send no envelope still writes
     * points, and the trail is the half that distinguishes a duty-cycled burst
     * ("mostly burst, still sparse") from no burst at all ("all slc"). Reading
     * a missing envelope as "no cadence data" would be the absence-read-as-a-
     * pass this card was built to stop.
     */
    rows.push(...trailRows(x.trail));
    if (!e) {
      /* Said in one row rather than fifteen empty ones. An install that has not
         started has nothing to report and must not look like a broken one. */
      rows.push({ name: 'The app has never reported its own state', value: dash, state: 'idle' });
      continue;
    }
    rows.push({
      name: 'Background location', value: e.authorization ?? dash,
      state: e.authorization === null ? 'idle' : x.state === 'blocked' ? 'bad' : 'ok',
    });
    rows.push({
      name: 'Precise location',
      value: e.precise === null ? dash : e.precise ? 'on' : 'off',
      state: e.precise === false ? 'warn' : undefined,
    });
    rows.push({
      name: 'Dense burst',
      value: e.bursting === null ? dash : e.bursting ? 'running' : 'not running',
      sub: [e.burst_reason, e.burst_started_ms === null ? null : `since ${age(Date.now() - e.burst_started_ms)} ago`]
        .filter((v): v is string => typeof v === 'string' && v !== '').join(' · ') || undefined,
      state: e.bursting === true ? 'ok' : undefined,
    });
    rows.push({
      name: 'Background fallback',
      value: e.spine === null ? dash : e.spine ? 'running' : 'not running',
      state: e.spine === false ? 'warn' : undefined,
    });
    rows.push({ name: 'Last thing that woke it', value: e.last_trigger ?? dash });
    /*
     * WHAT IT IS CONNECTED OVER, and the day's mix beside it.
     *
     * Uncoloured on purpose. A phone at home on house wifi all day also reads
     * as "wifi, mostly slc" — a stationary phone's fixes are throttled — so a
     * colour here would be amber on an ordinary Tuesday. What this is for is
     * the combination a car hotspot would produce: a COMMUTE that comes back as
     * a wall of `slc` while the envelope said `wifi`. Shown, labelled, and left
     * for a reader to judge.
     *
     * No network NAME is on this page, or anywhere else in casa: the phone
     * uploads a boolean about a hash it keeps to itself. See src/collector.ts.
     */
    rows.push({
      name: 'Network', value: x.network.word ?? dash,
      sub: x.network.why ?? undefined,
    });
    if (x.network.paired !== null) {
      rows.push({
        name: 'Network beside the day', value: x.network.paired,
        /* The caveat is ON SCREEN rather than in a commit message: the left
           half is one batch's word and the right half is a day of rows, and
           casa cannot say the two happened at the same time. */
        sub: `the network as of this phone\u2019s last batch${
          x.age_ms === null ? '' : `, ${age(x.age_ms)} ago`}, beside the stored `
          + 'day\u2019s biggest share of wake-ups \u2014 read side by side, not joined',
      });
    }
    rows.push({
      name: 'Waiting to send', value: e.queued === null ? dash : n0(e.queued),
      state: e.queued !== null && e.queued > 0 ? 'warn' : undefined,
    });
    rows.push({ name: 'Launches', value: e.launches === null ? dash : n0(e.launches) });
    rows.push({ name: 'Phone battery', value: e.battery_state ?? dash });
    rows.push({
      name: 'App', value: e.collector ?? dash,
      state: e.collector !== null && e.collector !== COLLECTOR_NAME ? 'warn' : undefined,
    });
    if (x.devices.length > 1) {
      rows.push({ name: 'Phones posting', value: n0(x.devices.length), state: 'warn' });
    }
    /* Unknown keys are ACCEPTED AND IGNORED by the parser; naming them here is
       what keeps "ignored" from meaning "invisible". An older server reading a
       newer app is the normal way this appears, and it is not a fault. */
    if (e.unknown_keys.length > 0) {
      rows.push({
        name: 'Fields this version does not read',
        value: n0(e.unknown_keys.length), sub: e.unknown_keys.join(', '),
      });
    }
  }
  const bursting = people.filter((x) => x.state === 'bursting').length;
  return Promise.resolve({
    key: 'collector',
    title: 'Phone collector',
    subtitle: people.length === 0
      ? 'No phone is set to report'
      : `${people.length} phone${people.length === 1 ? '' : 's'}, ${bursting} bursting`,
    stats: [
      { label: 'Set to report', value: n0(r?.expected ?? 0) },
      { label: 'Ever reported', value: n0(r?.reporting ?? 0),
        state: (r?.expected ?? 0) > 0 && (r?.reporting ?? 0) === 0 ? 'idle' : 'ok' },
      { label: 'Bursting', value: n0(bursting), state: bursting > 0 ? 'ok' : 'idle' },
      /* Omitted entirely when no phone has said anything about its network: a
         `0` here would be read as "nobody is on wifi", which is a measurement
         casa has not made. Same rule as the grey card over a household that
         has never reported. */
      ...((r?.network_reported ?? 0) > 0
        ? [{ label: 'On wifi', value: n0(r?.on_wifi ?? 0), sub: 'at their last report' }]
        : []),
    ],
    charts: [],
    rows,
    note: 'Everything here is what the phone says about itself, so it is only as '
      + 'honest as the app is. The network is its last word, in the batch it '
      + 'last posted; the wake-up mix is the last day of stored points. They are '
      + 'printed side by side and are not the same measurement, so neither one '
      + 'proves anything about the other. No network name ever reaches casa — the '
      + 'phone sends a yes or a no. Nothing on this page is used to decide what '
      + 'anyone is allowed to see — that is config/policy.yaml and nothing else.',
  });
}

/* ------------------------------------------------------------- the registry ---
 *
 * `LabContext` is the live, in-process facts a panel may need: counters that
 * belong to the running server rather than to Prometheus. It is handed in per
 * request rather than imported, because these ledgers are per-SERVER-instance
 * (two in one process — a self-test — must not see each other's counts) and a
 * module-level singleton would quietly share them.
 */
export interface LabContext {
  collector?: CollectorReport;
}

interface PanelDef {
  /* Every existing panel ignores the context, which is why these are typed to
     take one rather than being rewritten: a zero-argument function satisfies
     this signature. */
  panel: (ctx: LabContext) => Promise<Panel>;
  detail: (ctx: LabContext) => Promise<Detail>;
  /** False when the thing behind the panel is not configured at all. */
  available?: (ctx: LabContext) => boolean;
  /** Panels that do not read Prometheus still render when Prometheus is down. */
  needsProm?: boolean;
}

const PANELS: Record<string, PanelDef> = {
  host:      { panel: hostPanel,      detail: hostDetail },
  guests:    { panel: guestsPanel,    detail: guestsDetail },
  storage:   { panel: storagePanel,   detail: storageDetail },
  internet:  { panel: internetPanel,  detail: internetDetail },
  power:     { panel: powerPanel,     detail: powerDetail },
  downloads: { panel: downloadsPanel, detail: downloadsDetail },
  movies:    { panel: () => libPanel(LIBS.movies), detail: () => libDetail(LIBS.movies) },
  tv:        { panel: () => libPanel(LIBS.tv),     detail: () => libDetail(LIBS.tv) },
  books:     { panel: () => libPanel(LIBS.books),  detail: () => libDetail(LIBS.books) },
  media:     { panel: mediaPanel,     detail: mediaDetail, needsProm: false },
  agent:     { panel: agentPanel,     detail: agentDetail,
               available: agentLogin.enabled, needsProm: false },
  /* Absent entirely when no member's roster entry selects casa's own app and
     nothing has ever posted an envelope — an empty card about a feature that is
     switched off is worse than no card. That is also what keeps it off the
     public demo, whose example roster is all `collector: ha`. */
  collector: { panel: collectorPanel, detail: collectorDetail, needsProm: false,
               available: (ctx) => (ctx.collector?.people.length ?? 0) > 0 },
};

/** Panels that belong to a surface other than `metrics`. */
export const PANEL_SURFACE: Record<string, string> = { media: 'media', agent: 'agent' };

export const labPanelKeys = () => Object.keys(PANELS);

/**
 * The overview. One slow or missing exporter must not blank the whole tab, so
 * every panel is settled independently and a failure becomes a visibly dead
 * card rather than a 500.
 */
export async function labOverview(
  allowed: (surface: string) => boolean,
  /*
   * When Prometheus is down the Prometheus panels are dropped rather than
   * shown dead — but the ones that read something else stay. The agent-login
   * expiry in particular must not disappear because a metrics exporter did:
   * that is the one number whose whole job is to be visible early.
   */
  opts: { prometheus?: boolean } = {},
  ctx: LabContext = {},
): Promise<{ panels: Panel[]; generated: number }> {
  const prom = opts.prometheus ?? true;
  const entries = Object.entries(PANELS)
    .filter(([k, v]) => allowed(PANEL_SURFACE[k] ?? 'metrics')
      && (v.available ? v.available(ctx) : true)
      && (prom || v.needsProm === false));
  const results = await Promise.allSettled(entries.map(([, v]) => v.panel(ctx)));
  const panels: Panel[] = results.map((r, i) => {
    const key = entries[i]?.[0] ?? 'unknown';
    return r.status === 'fulfilled'
      ? r.value
      : { key, title: key, icon: 'error', value: dash,
          sub: (r.reason as Error).message, state: 'bad' };
  });
  return { panels, generated: Date.now() };
}

export async function labDetail(key: string, ctx: LabContext = {}): Promise<Detail | null> {
  const p = PANELS[key];
  if (!p) return null;
  if (p.available && !p.available(ctx)) return null;
  return p.detail(ctx);
}

/** Does this panel read Prometheus? Used to answer when Prometheus is down. */
export const panelNeedsProm = (key: string) => PANELS[key]?.needsProm !== false;
