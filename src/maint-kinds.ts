/*
 * THE KIND REGISTRY (docs/maintenance-layer.md §2.5). Code, reviewed: the
 * caller never picks a lane. A kind decides whether an event pushes at once
 * (direct), becomes a grouped maintenance case, or is only logged — so a
 * caller can neither downgrade a safety kind nor promote noise into a push.
 *
 * Lookup is by prefix, longest wins (`garage.*` covers `garage.left_open`).
 * An unknown kind is MAINTENANCE: it is recorded and grouped, never dropped,
 * and never pushed by surprise.
 *
 * RECIPIENTS (Devon's decision 1, 2026-12-04): direct-lane kinds go to Devon
 * only. Vida gets just the map alerts she turns on herself (place-alerts.ts,
 * not this file). Per-kind recipients are configurable with
 * CASA_MAINT_RECIPIENTS ("door.person=devon,vida;garage=devon"); nothing here
 * names Vida, so including her is an explicit act. Maintenance escalations go
 * to the maintenance admin only (CASA_MAINT_ADMIN, default devon), whatever
 * the config says.
 */

export type Lane = 'direct' | 'maintenance' | 'log';
export type Severity = 'debug' | 'info' | 'warn' | 'error' | 'critical';
export const SEVERITIES: Severity[] = ['debug', 'info', 'warn', 'error', 'critical'];
export const sevRank = (s: string): number => Math.max(0, SEVERITIES.indexOf(s as Severity));
export const maxSev = (a: string, b: string): Severity => (sevRank(a) >= sevRank(b) ? a : b) as Severity;

export interface KindSpec {
  lane: Lane;
  /** Forced direct; never muted, never quiet-houred, exempt from caps; break-glass on APNs failure. */
  safety?: boolean;
  /** Direct AND open a maintenance case. */
  alsoCase?: boolean;
  /** Maintenance: hard escalation deadline enforced by the tick, no agent needed (§7.5). */
  deadline?: 'lock';
  severityFloor?: Severity;
  /** Direct default recipients (before CASA_MAINT_RECIPIENTS). */
  to?: string[];
  /** APNs interruption-level time-sensitive. */
  urgent?: boolean;
  /** Direct dedupe per (fingerprint, person). Default 600. */
  cooldownS?: number;
  /** Maintenance: wait this long for self-heal before an agent would wake. Default 60. */
  wakeAfterS?: number;
  /** A resolved must hold this long to close. Default 300. */
  settleS?: number;
  /** A re-fire within this after close reopens the case. Default 1800. */
  reopenS?: number;
  /** Condition kinds that explain this one. */
  collateralOf?: string[];
  /** A house-wide condition others can be collateral of. */
  condition?: boolean;
}

export const DEFAULTS = { cooldownS: 600, wakeAfterS: 60, settleS: 300, reopenS: 1800 } as const;

const WAN = 'net.wan.down';
const HA_DOWN = 'ha.down';

/** Prefix → spec. Longest prefix wins; a trailing '.' is implied (`garage` matches `garage.x`, not `garagex`). */
export const REGISTRY: Record<string, KindSpec> = {
  'door.person': { lane: 'direct', to: ['devon'], cooldownS: 180 },
  'lock.unlock_failed': { lane: 'direct', safety: true, urgent: true, to: ['devon'] },
  'lock.unavailable': { lane: 'maintenance', deadline: 'lock', severityFloor: 'error', collateralOf: [WAN] },
  'lock.lock_failed': { lane: 'maintenance', deadline: 'lock', severityFloor: 'error' },
  garage: { lane: 'direct', safety: true, urgent: true, to: ['devon'] },
  safety: { lane: 'direct', safety: true, urgent: true, to: ['devon'] },
  presence: { lane: 'direct', to: ['devon'] },
  'net.wan': { lane: 'maintenance', condition: true, wakeAfterS: 600 },
  'svc.noteapp.health': { lane: 'maintenance', collateralOf: [WAN] },
  'integration.unavailable': { lane: 'maintenance', collateralOf: [WAN, HA_DOWN] },
  'device.offline': { lane: 'maintenance', collateralOf: [WAN, HA_DOWN] },
  'tuya.watchdog': { lane: 'maintenance', collateralOf: [WAN] },
  'device.failed_command': { lane: 'maintenance' },
  'security.ha_login_failed': { lane: 'maintenance' },
  'ha.repair': { lane: 'maintenance' },
  'ha.reauth': { lane: 'maintenance' },
  'ha.discovery': { lane: 'maintenance' },
  backup: { lane: 'maintenance' },
  'update.available': { lane: 'log' },
  'update.failed': { lane: 'maintenance' },
  'battery.low': { lane: 'maintenance', wakeAfterS: 3600 },
  cron: { lane: 'maintenance' },
  'claude.login.expiring': { lane: 'maintenance', severityFloor: 'warn' },
  'host.boot': { lane: 'maintenance' },
  [HA_DOWN]: { lane: 'maintenance', condition: true, severityFloor: 'critical' },
  'ha.heartbeat_missing': { lane: 'maintenance', condition: true, severityFloor: 'critical' },
  casa: { lane: 'maintenance' },
  'ingest.flood': { lane: 'maintenance', severityFloor: 'error' },
  appliance: { lane: 'log' },
  ui: { lane: 'log' },
  media: { lane: 'log' },
  'media.share_rejected': { lane: 'direct', to: ['devon'] },
  'legacy.ha_notify': { lane: 'direct', to: ['devon'] },
  test: { lane: 'log' },
};

export const UNKNOWN: KindSpec = { lane: 'maintenance' };

export interface Resolved { prefix: string | null; spec: KindSpec }

export function lookupKind(kind: string, reg: Record<string, KindSpec> = REGISTRY): Resolved {
  let best: string | null = null;
  for (const p of Object.keys(reg)) {
    if ((kind === p || kind.startsWith(p + '.')) && (best === null || p.length > best.length)) best = p;
  }
  return { prefix: best, spec: best === null ? UNKNOWN : reg[best]! };
}

const STATE_WORDS = new Set(['down', 'up', 'failed', 'recovered', 'unavailable', 'available', 'still_down']);

/** `net.wan.down` → `net.wan`: firing and recovery words share one incident. */
export function kindFamily(kind: string): string {
  const parts = kind.split('.');
  if (parts.length > 1 && STATE_WORDS.has(parts[parts.length - 1]!)) parts.pop();
  return parts.join('.');
}

export const normKey = (s: string): string => s.toLowerCase().trim().replace(/\s+/g, ' ');

/** §4.1. Source is deliberately NOT in it: two sources reporting one WAN drop are one incident. */
export function fingerprint(kind: string, dedupeKey?: string | null, entity?: string | null): string {
  return `${kindFamily(kind)}|${normKey(dedupeKey ?? entity ?? '')}`;
}

/**
 * CASA_MAINT_RECIPIENTS: `prefix=user,user;prefix=user`. Parsed once; a bad
 * entry is reported, never guessed at.
 */
export function parseRecipients(raw: string | undefined): { map: Record<string, string[]>; problems: string[] } {
  const map: Record<string, string[]> = {};
  const problems: string[] = [];
  for (const part of (raw ?? '').split(';').map((s) => s.trim()).filter(Boolean)) {
    const m = /^([a-z0-9_.\-]+)\s*=\s*([a-z0-9_,\s\-]*)$/i.exec(part);
    if (!m) { problems.push(`CASA_MAINT_RECIPIENTS: cannot read "${part}"`); continue; }
    map[m[1]!] = m[2]!.split(',').map((s) => s.trim()).filter(Boolean);
  }
  return { map, problems };
}

/** Who a direct-lane kind may reach: the override for its longest prefix, else the registry default. */
export function recipientsFor(kind: string, overrides: Record<string, string[]>, reg: Record<string, KindSpec> = REGISTRY): string[] {
  let best: string | null = null;
  for (const p of Object.keys(overrides)) {
    if ((kind === p || kind.startsWith(p + '.')) && (best === null || p.length > best.length)) best = p;
  }
  if (best !== null) return overrides[best]!;
  return lookupKind(kind, reg).spec.to ?? ['devon'];
}
