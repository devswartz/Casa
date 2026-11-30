/**
 * The Claude agent's own login, as something Devon can renew from his phone.
 *
 * Why this exists at all: CT105's Claude Code credential is a claude.ai OAuth
 * refresh token with a **fixed** expiry — using Claude Code does not extend it.
 * When it lapses the Remote Control session disconnects and the agent is
 * unreachable from the phone, and only a real browser login renews it (a
 * `claude setup-token` token cannot establish Remote Control sessions). Devon
 * has no terminal on a phone, so the renewal has to live in an app, and casa
 * is the app replacing the HA companion for general use.
 *
 * This module is a thin, typed client for `claude-relogin.service`
 * (192.168.12.191:8992, built and owned by another session). Deliberately thin:
 * the service is not a shell — the only process it will spawn is a fixed
 * `claude auth login --claudeai` argv, and its only privileged action is one
 * fixed `systemctl restart claude-agent.service`. Nothing here should grow a
 * command passthrough, and casa must stay the only internet-facing surface in
 * front of it.
 *
 * Both config values are absent on the demo instance, so `enabled()` is false
 * there and the surface simply does not exist. That is the same mechanism that
 * keeps Frigate, Sure and the assistant off the reviewer build: absence, not a
 * feature flag someone can flip.
 */
import { env } from './config.js';

const TIMEOUT = 20_000;

export interface LoginState {
  readable: boolean;
  ends: string | null;
  days_left: number | null;
  expired: boolean;
  subscription: string | null;
  remote_control_capable: boolean;
}

export interface FlowState {
  flow_id: string;
  /** The claude.com authorize URL to open in a browser. */
  url: string | null;
  done: boolean;
  ok: boolean;
  detail: string | null;
  age: number | null;
}

export const enabled = () => Boolean(env.reloginUrl && env.reloginToken);

async function call<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${env.reloginUrl}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      'X-Relogin-Token': env.reloginToken,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT),
  });
  if (!res.ok) throw new Error(`relogin ${path} -> ${res.status}`);
  return (await res.json()) as T;
}

/** Never throws for an unreachable service: a dead row must still render. */
export async function status(): Promise<{ login: LoginState | null; flow: FlowState | null; error?: string }> {
  try {
    return await call<{ login: LoginState; flow: FlowState | null }>('/status');
  } catch (e) {
    return { login: null, flow: null, error: (e as Error).message };
  }
}

export const startFlow = () => call<FlowState>('/flow/start', {});
export const submitCode = (code: string) =>
  call<{ flow: FlowState; login: LoginState }>('/flow/code', { code });
export const cancelFlow = () => call<{ cancelled: boolean }>('/flow/cancel', {});

/*
 * `POST /agent/restart` on the service is deliberately NOT wired up here.
 *
 * It was, briefly. Then two restarts of `claude-agent.service` on 2026-11-29
 * each handed `main` a brand-new Remote Control link and disconnected Devon's
 * phone — which is precisely the connection this whole control exists to get
 * back. A new credential is picked up from `~/.claude/.credentials.json`
 * without a restart, so the button had no upside and one expensive downside.
 * Do not re-add it as a convenience.
 */

/**
 * How a login is described in one line, and how worried to look about it.
 *
 * Deliberately legible long before it is urgent — the whole point is that the
 * fault is visible while it is still cheap to fix, rather than discovered on
 * the day the phone stops reaching the box.
 */
export function describe(login: LoginState | null): { value: string; sub: string; state: 'ok' | 'warn' | 'bad' } {
  if (!login || !login.readable) {
    return { value: '—', sub: 'Cannot read the credential', state: 'bad' };
  }
  if (login.expired) {
    return { value: 'expired', sub: 'Remote Control is down until this is renewed', state: 'bad' };
  }
  const d = login.days_left;
  if (d == null) return { value: '—', sub: 'No expiry in the credential', state: 'bad' };
  const days = Math.floor(d);
  const value = days <= 0 ? 'today' : days === 1 ? '1 day' : `${days} days`;
  const when = login.ends
    ? new Date(login.ends).toLocaleDateString([], { month: 'short', day: 'numeric' })
    : null;
  return {
    value,
    sub: [when ? `ends ${when}` : null, login.subscription ? login.subscription : null]
      .filter(Boolean).join(' · '),
    // 7 days is the point the daily check starts pushing to his phone, so the
    // card and the notification agree with each other.
    state: days <= 3 ? 'bad' : days <= 7 ? 'warn' : 'ok',
  };
}
