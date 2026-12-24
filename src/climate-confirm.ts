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

type Ha = Pick<HaClient, 'states' | 'registryOf' | 'request' | 'isFixture'>;

export const CONFIRM_MS = 10_000;
/** An error already logged ends the wait early: no point holding the page. */
const LOG_CHECK_MS = 1_500;
const POLL_MS = 200;
/** HA and casa are different machines; their clocks may differ this much. */
const SKEW_MS = 2_000;

interface LogRow { name?: string; message?: string[] | string; level?: string; timestamp?: number }

const word = (p: string) => (p === 'none' ? 'no preset' : p.charAt(0).toUpperCase() + p.slice(1).replace(/_/g, ' '));

/** The newest error this integration logged since `sinceMs`, or null. */
async function loggedError(ha: Ha, entityId: string, sinceMs: number): Promise<string | null> {
  const platform = ha.registryOf(entityId)?.platform;
  if (!platform) return null;
  const rows = await ha.request<LogRow[]>('system_log/list', {}, 3_000);
  if (!Array.isArray(rows)) return null;
  const hit = rows
    .filter((r) => (r.level === 'ERROR' || r.level === 'CRITICAL')
      && String(r.name ?? '').split('.').includes(platform)
      && (r.timestamp ?? 0) * 1000 >= sinceMs - SKEW_MS)
    .sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0))[0];
  const msg = Array.isArray(hit?.message) ? hit.message.at(-1) : hit?.message;
  return msg ? msg.split('\n')[0]!.slice(0, 200) : null;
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
  const now = () => String(ha.states.get(entityId)?.attributes?.preset_mode ?? 'none');
  const name = String(ha.states.get(entityId)?.attributes?.friendly_name ?? entityId);
  const start = Date.now();
  let logged: string | null = null;
  let checked = false;
  while (now() !== want) {
    const waited = Date.now() - start;
    if (!checked && waited >= Math.min(LOG_CHECK_MS, waitMs)) {
      checked = true;
      logged = await loggedError(ha, entityId, sinceMs);
      if (logged) break;
      continue;
    }
    if (waited >= waitMs) { logged = await loggedError(ha, entityId, sinceMs); break; }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  if (now() === want) return null;
  return `${name} did not switch to ${word(want)}; it still reports ${word(now())}. ${logged
    ? `Home Assistant logged: “${logged}”`
    : `Home Assistant accepted the request, but nothing changed within ${Math.round(waitMs / 1000)} seconds.`}`;
}

/** What HA said about a refused call (`{message}`), or its bare status. */
export function upstreamDetail(status: number, body: unknown): string {
  const m = (body as { message?: unknown } | null)?.message;
  return `Home Assistant refused it (${status})${typeof m === 'string' && m ? `: ${m.slice(0, 200)}` : '.'}`;
}
