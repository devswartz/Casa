import { matchesAny } from './glob.js';

export interface HaRules {
  allow_domains: string[];
  write_domains: string[];
  deny_entities?: string[];
  deny_patterns?: string[];
}
export interface RolePolicy {
  ha: HaRules;
  cameras: '*' | string[];
}
export interface SurfaceRule {
  roles: string[];
  stepup?: boolean;
}
export interface Policy {
  version: number;
  surfaces: Record<string, SurfaceRule>;
  stepup: string[];
  /** Never callable by the assistant, whatever the caller may do by hand. */
  assistant_never: string[];
  roles: Record<string, RolePolicy>;
}

export interface Allow {
  allow: true;
  stepup: boolean;
}
export interface Deny {
  allow: false;
  reason: string;
}
export type Decision = Allow | Deny;

const deny = (reason: string): Deny => ({ allow: false, reason });

export function domainOf(entityId: string): string {
  const i = entityId.indexOf('.');
  return i < 0 ? '' : entityId.slice(0, i);
}

/** True when this entity may only be acted on behind a fresh assertion. */
export function stepUpRequired(policy: Policy, entityId: string): boolean {
  return matchesAny(entityId, policy.stepup);
}

/**
 * True when the assistant must not call this entity itself.
 *
 * Deliberately NOT `stepUpRequired`. Those two were the same list until
 * 2026-11-27, so relaxing the human's own re-authentication would have
 * widened the model's reach at the same time — a person deciding they do not
 * want to tap a passkey for their own front door is not a decision to let an
 * LLM open it.
 */
export function assistantNever(policy: Policy, entityId: string): boolean {
  return matchesAny(entityId, policy.assistant_never ?? []);
}

function rulesFor(policy: Policy, role: string): RolePolicy | undefined {
  return Object.prototype.hasOwnProperty.call(policy.roles, role)
    ? policy.roles[role]
    : undefined;
}

/**
 * May this role see the entity at all? A false here means the entity is absent
 * from every read surface and a direct call answers 404, not 403.
 */
export function canRead(policy: Policy, role: string, entityId: string): Decision {
  const rp = rulesFor(policy, role);
  if (!rp) return deny(`unknown role: ${role}`);

  const domain = domainOf(entityId);
  if (!domain) return deny(`malformed entity id: ${entityId}`);
  if (!rp.ha.allow_domains.includes(domain)) return deny(`domain not allowed: ${domain}`);
  if (rp.ha.deny_entities?.includes(entityId)) return deny('entity denied');
  if (matchesAny(entityId, rp.ha.deny_patterns)) return deny('entity matches a deny pattern');

  if (domain === 'camera' && rp.cameras !== '*') {
    if (!rp.cameras.includes(entityId)) return deny('camera not in allowlist');
  }
  return { allow: true, stepup: stepUpRequired(policy, entityId) };
}

/** May this role call a service against the entity? */
export function canWrite(policy: Policy, role: string, entityId: string): Decision {
  const read = canRead(policy, role, entityId);
  if (!read.allow) return read;

  const rp = rulesFor(policy, role)!;
  const domain = domainOf(entityId);
  if (!rp.ha.write_domains.includes(domain)) return deny(`domain is read-only: ${domain}`);
  return { allow: true, stepup: read.stepup };
}

/**
 * The data for a service call on ONE entity, the one the policy was asked
 * about. A target in the caller's data (another entity, or a whole room) would
 * reach entities nobody checked, so it is refused rather than dropped: the
 * caller asked for something that is not going to happen.
 */
export function serviceData(
  entityId: string, data: Record<string, unknown> = {},
): { data: Record<string, unknown>; refused?: undefined } | { refused: string } {
  const own = data.entity_id === undefined || String(data.entity_id) === entityId;
  const wider = ['area_id', 'device_id', 'floor_id', 'label_id'].some((k) => data[k] !== undefined);
  if (!own || wider) return { refused: `This action may act on only one entity, ${entityId}; its data names another target.` };
  return { data: { ...data, entity_id: entityId } };
}

/** May this role reach a non-entity surface (finance, metrics, audit…)? */
export function canSurface(policy: Policy, role: string, surface: string): Decision {
  const rule = Object.prototype.hasOwnProperty.call(policy.surfaces, surface)
    ? policy.surfaces[surface]
    : undefined;
  if (!rule) return deny(`unknown surface: ${surface}`);
  if (!rule.roles.includes(role)) return deny(`surface not allowed for role: ${role}`);
  return { allow: true, stepup: rule.stepup === true };
}

/** Narrow a set of entity ids to the ones this role may see. */
export function visibleEntityIds(
  policy: Policy,
  role: string,
  entityIds: readonly string[],
): string[] {
  return entityIds.filter((id) => canRead(policy, role, id).allow);
}

/** Narrow HA state objects. Used for both the snapshot and the live stream. */
export function filterStates<T extends { entity_id: string }>(
  policy: Policy,
  role: string,
  states: readonly T[],
): T[] {
  return states.filter((s) => canRead(policy, role, s.entity_id).allow);
}

export function validatePolicy(policy: Policy): string[] {
  const problems: string[] = [];
  if (typeof policy.version !== 'number') problems.push('version must be a number');
  if (!policy.roles || Object.keys(policy.roles).length === 0) problems.push('no roles defined');
  // A missing list here reads as "the model may call anything", which is the
  // one direction this file must never fail in silently.
  if (!Array.isArray(policy.assistant_never) || policy.assistant_never.length === 0) {
    problems.push('assistant_never must list the entities the assistant may never call');
  }
  for (const [name, rp] of Object.entries(policy.roles ?? {})) {
    if (!rp.ha?.allow_domains?.length) problems.push(`role ${name}: no allow_domains`);
    for (const d of rp.ha?.write_domains ?? []) {
      if (!rp.ha.allow_domains.includes(d)) {
        problems.push(`role ${name}: write_domain "${d}" is not in allow_domains`);
      }
    }
    if (rp.cameras !== '*' && !Array.isArray(rp.cameras)) {
      problems.push(`role ${name}: cameras must be "*" or a list`);
    }
  }
  return problems;
}
