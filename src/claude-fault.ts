/*
 * What a session fault was, from its code (the runner's `fault` event, stored
 * as "code: detail"): the phone push, the refusals, and whether a new message
 * may start the chat again. The web page keeps its own copy of the lists
 * (web/assets/team-view.js); test/claude-fault.test.mjs holds them equal.
 */

/** The billing gates. Final: never retried. */
export const BILLING_FAULTS = ['api_key_in_use', 'wrong_credential', 'third_party_provider', 'overage_in_use', 'account_mismatch', 'billing_guard', 'billing'] as const;

/** Claude Code could not be started, or started wrongly. */
export const START_FAULTS = ['preflight_failed', 'preflight_unreadable', 'not_init', 'permission_mode_mismatch', 'worktree_missing'] as const;

/**
 * The start faults the runner raises BEFORE it lets any prompt through
 * (runner/src/session.mjs run(), gate 1): the model saw nothing, and starting
 * again passes every check again. The other two are raised after the gate.
 */
export const RETRY_FAULTS = ['preflight_failed', 'preflight_unreadable', 'worktree_missing'] as const;

const has = (list: readonly string[], code: string) => list.includes(code);

export function faultOf(fault: string | null | undefined): { kind: 'billing' | 'folder' | 'start' | 'other'; dir: string | null; retry: boolean } {
  const raw = String(fault ?? '');
  const code = raw.split(':', 1)[0]!;
  if (has(BILLING_FAULTS, code)) return { kind: 'billing', dir: null, retry: false };
  const dir = code === 'preflight_failed' ? raw.match(/working directory missing: (.+?) does not exist, so Claude Code/)?.[1] ?? null : null;
  return { kind: dir ? 'folder' : has(START_FAULTS, code) ? 'start' : 'other', dir, retry: has(RETRY_FAULTS, code) };
}

/** Why something was refused on a faulted chat, and what to do about it. */
export function faultRefusal(fault: string | null | undefined): string {
  const f = faultOf(fault);
  if (f.kind === 'billing') return 'this session was stopped by the billing guard; start a new one';
  if (f.kind === 'folder') return `${f.dir} was not found: reconnect it, then send your message again`;
  if (f.kind === 'start') return f.retry ? 'Claude Code could not start this session: send your message again' : 'Claude Code could not start this session; start a new one';
  return 'this session stopped on a fault; start a new one';
}

/** The phone push about a fault. */
export function faultPush(title: string, fault: string | null | undefined): { title: string; body: string } {
  const f = faultOf(fault);
  const head = f.kind === 'billing' ? 'Claude session stopped (billing guard)'
    : f.kind === 'folder' ? 'Claude folder not found'
      : f.kind === 'start' ? 'Claude session couldn’t start' : 'Claude session stopped';
  const why = f.kind === 'folder' ? `${f.dir} was not found. Reconnect it, then send your message again.` : String(fault ?? 'see the session').slice(0, 120);
  return { title: head, body: `${title} — ${why}` };
}
