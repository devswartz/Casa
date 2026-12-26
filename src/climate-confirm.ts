/*
 * Did the thermostat really take the preset?
 *
 * Home Assistant answers 200 as soon as the integration's code has run, and the
 * Lennox/AirEase one (myicomfort) only LOGS a refusal from its cloud. So "Away"
 * was a 200, an `allow` in the audit log and a house that never went away. The
 * entity's own preset is the only proof, so a preset call waits for it, and on a
 * miss says what the integration logged meanwhile.
 */
import type { HaClient } from './ha.js';

type Ha = Pick<HaClient, 'states' | 'registryOf' | 'request' | 'isFixture' | 'connected' | 'getJson'>;

export const CONFIRM_MS = 10_000;
/** An error already logged ends the wait early: no point holding the page. */
const LOG_CHECK_MS = 1_500;
const POLL_MS = 200;
/** HA and casa are different machines; their clocks may differ this much. */
const SKEW_MS = 2_000;

interface LogRow { name?: string; message?: string[] | string; level?: string; timestamp?: number }

const word = (p: string) => (p === 'none' ? 'no preset' : p.charAt(0).toUpperCase() + p.slice(1).replace(/_/g, ' '));

/** The newest error this integration logged at or after `sinceMs` (HA's clock), or null. */
async function loggedError(ha: Ha, entityId: string, sinceMs: number): Promise<string | null> {
  const platform = ha.registryOf(entityId)?.platform;
  if (!platform) return null;
  const rows = await ha.request<LogRow[]>('system_log/list', {}, 3_000);
  if (!Array.isArray(rows)) return null;
  const hit = rows
    .filter((r) => (r.level === 'ERROR' || r.level === 'CRITICAL')
      && String(r.name ?? '').split('.').includes(platform)
      && (r.timestamp ?? 0) * 1000 >= sinceMs)
    .sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0))[0];
  const msg = Array.isArray(hit?.message) ? hit.message.at(-1) : hit?.message;
  return msg ? msg.split('\n')[0]!.slice(0, 200) : null;
}

interface Attrs { preset_mode?: unknown; friendly_name?: unknown }

/** The entity's attributes read from HA itself, or null when it cannot be read. */
async function readBack(ha: Ha, entityId: string): Promise<Attrs | null> {
  try {
    const r = await ha.getJson(`/api/states/${entityId}`);
    return r.status === 200 ? (r.body as { attributes?: Attrs } | null)?.attributes ?? null : null;
  } catch { return null; }
}

/**
 * After a successful `climate.set_preset_mode`: null when the entity reports the
 * preset, else one sentence for the person. Null at once for any other call.
 */
export async function presetFailure(
  ha: Ha, entityId: string, service: string, data: Record<string, unknown> | undefined, sinceMs: number,
  waitMs = CONFIRM_MS,
): Promise<string | null> {
  if (!entityId.startsWith('climate.') || service !== 'set_preset_mode' || ha.isFixture) return null;
  const want = String(data?.preset_mode ?? '');
  // An integration may report "no preset" as null as well as 'none'.
  const preset = (a: Attrs | undefined) => String(a?.preset_mode ?? 'none');
  const now = () => preset(ha.states.get(entityId)?.attributes);
  const name = String(ha.states.get(entityId)?.attributes?.friendly_name ?? entityId);
  const start = Date.now();
  let logged: string | null = null;
  let checked = false;
  while (now() !== want) {
    const waited = Date.now() - start;
    if (!checked && waited >= Math.min(LOG_CHECK_MS, waitMs)) {
      checked = true;
      // Strictly since this tap: an error just before it belongs to the last one.
      logged = await loggedError(ha, entityId, sinceMs);
      if (logged) break;
      continue;
    }
    if (waited >= waitMs) { logged = await loggedError(ha, entityId, sinceMs - SKEW_MS); break; }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  if (now() === want) return null;
  // `states` is only as fresh as the live connection: while that is down it
  // still holds the old preset, so HA itself is asked, or nothing is claimed.
  let got = now();
  if (!ha.connected) {
    const a = await readBack(ha, entityId);
    if (!a) return `Home Assistant accepted the request, but casa lost its live connection and could not confirm that ${name} switched to ${word(want)}.`;
    got = preset(a);
    if (got === want) return null;
  }
  return `${name} did not switch to ${word(want)}; it still reports ${word(got)}. ${logged
    ? `Home Assistant logged: “${logged}”`
    : `Home Assistant accepted the request, but nothing changed within ${Math.round(waitMs / 1000)} seconds.`}`;
}

/** What the myicomfort integration drops without a word while Away is on. */
const DROPPED_WHILE_AWAY: Record<string, string> = {
  set_temperature: 'temperature', set_fan_mode: 'fan', set_hvac_mode: 'mode',
};

/**
 * Before a climate call: why it would do nothing, or null. While Away is on,
 * myicomfort returns from these services without sending anything, and Home
 * Assistant answers 200, so a lower temperature looked accepted and never was.
 * `states` may be old while the connection is down; then nothing is claimed.
 */
export function awayRefusal(ha: Pick<HaClient, 'states' | 'registryOf' | 'connected'>, entityId: string, service: string): string | null {
  const what = DROPPED_WHILE_AWAY[service];
  if (!what || !entityId.startsWith('climate.') || !ha.connected) return null;
  const a = ha.states.get(entityId)?.attributes;
  if (a?.preset_mode !== 'away' || ha.registryOf(entityId)?.platform !== 'myicomfort') return null;
  return `${String(a.friendly_name ?? entityId)} is on Away, which uses the settings stored on the thermostat itself, so the ${what} was not changed. Turn Away off first, or change the Away settings on the thermostat.`;
}

/** What HA said about a refused call (`{message}`), or its bare status. */
export function upstreamDetail(status: number, body: unknown): string {
  const m = (body as { message?: unknown } | null)?.message;
  return `Home Assistant refused it (${status})${typeof m === 'string' && m ? `: ${m.slice(0, 200)}` : '.'}`;
}
