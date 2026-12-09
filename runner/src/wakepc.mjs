/*
 * wake_pc: any manager or worker wakes a machine casa knows ("homepc"),
 * through casa's own Wake path (src/wake-agent.ts -> ClaudeHub.wakeRunner:
 * the machine's waker runner on the LAN sends the magic packet), then
 * watches it come up and says plainly what happened:
 *   already up / woke in N s (packet sent -> OS answering -> runner connected -> ComfyUI up)
 *   / not reachable, with the reason casa can see:
 *     - its OS answers on the LAN but its casa runner never connected: the PC
 *       IS awake, the runner is not running (waking cannot fix that);
 *     - nothing answers: hibernating, shut down or unpowered (WOL from those
 *       needs setup on the PC: docs/ops/wake-homepc.md), so press its power button.
 * The packet is sent again at 30 s and 90 s while nothing answers (a lost
 * UDP packet is the cheapest failure to rule out).
 */
import { call } from './library-save.mjs';

export const WAKE_PC_DESCRIPTION =
  'Wake one of Devon\'s machines (e.g. "homepc", the Home PC with ComfyUI and the harness) over Wake-on-LAN, the same path as the Wake button on Devon\'s phone, ' +
  'and wait until its casa runner is connected (and ComfyUI is up on the image machine). Returns: already up / woke in N s with the steps / not reachable with the reason ' +
  '(e.g. "the PC is awake but its casa runner is not running" or "nothing answers: hibernating or shut down, press the power button"). ' +
  'Wake works from sleep; from hibernate or shutdown only if Wake-on-LAN is set up for them. Waits up to wait_s (default 300 s: a cold boot needs more than 90 s).';

export const WAKE_PC_DEFAULT_S = 300;
export const WAKE_PC_MAX_S = 600;
export const RESEND_AT_S = Object.freeze([30, 90]);

export function wakePcShape(z) {
  return {
    machine: z.string().describe('The machine: its casa runner id ("homepc", "workpc") or its name ("Home PC")'),
    wait_s: z.number().optional().describe(`How long to wait for it to come up, 10-${WAKE_PC_MAX_S} s (default ${WAKE_PC_DEFAULT_S})`),
  };
}

const sleep = (ms, signal) => new Promise((r, j) => {
  const t = setTimeout(r, ms);
  signal?.addEventListener?.('abort', () => { clearTimeout(t); j(new Error('cancelled')); }, { once: true });
});

const reasonOf = (r) => {
  if (r.status === 404 && (!r.body || (r.body.error === 'not_found' && !r.body.reason))) return 'casa does not offer wake_pc yet (it needs updating)';
  const b = r.body;
  return typeof b === 'object' && b ? `${b.reason ?? b.error ?? 'refused'} (HTTP ${r.status})` : `HTTP ${r.status}`;
};

const ago = (ms) => (ms == null ? 'never since casa last restarted' : `${Math.round(ms / 60_000)} min ago`);

/**
 * @param {{base:string, auth:string, sid:string, args:{machine:string, wait_s?:number}, signal?:AbortSignal, call?:Function, pollMs?:number, now?:() => number, sleep?:Function}} o
 * @returns {Promise<{text: string, result: object}>}  throws Error(reason) when it did not come up
 */
export async function wakePc(o) {
  const a = o.args ?? {};
  const doCall = o.call ?? call;
  const now = o.now ?? Date.now;
  const nap = o.sleep ?? sleep;
  const machine = String(a.machine ?? '').trim();
  if (!machine) throw new Error('machine is required (e.g. "homepc")');
  const waitS = Math.min(Math.max(Math.round(Number(a.wait_s ?? WAKE_PC_DEFAULT_S)) || WAKE_PC_DEFAULT_S, 10), WAKE_PC_MAX_S);
  const post = async (path) => {
    const r = await doCall(o.base, o.auth, 'POST', path, { json: { sid: o.sid, machine }, signal: o.signal, timeoutMs: 60_000 })
      .catch((e) => { throw new Error(`could not reach casa (${String(e?.message ?? e).slice(0, 200)})`); });
    if (r.status !== 200) throw new Error(reasonOf(r));
    return r.body;
  };

  const t0 = now();
  const secs = () => Math.round((now() - t0) / 1000);
  const steps = [];
  const step = (s) => steps.push(`${secs()} s: ${s}`);

  const first = await post('/api/v1/claude/agent/wake');
  const name = (st) => (st?.machine && st.machine !== first.runner ? `${st.machine} (${first.runner})` : first.runner);
  let st = await post('/api/v1/claude/agent/wake/status');
  if (first.already_online && st.online && st.comfy !== false) {
    return { text: `${name(st)} is already up: its casa runner is connected${st.comfy === true ? ' and ComfyUI is up' : ''}. Nothing was sent.`, result: { state: 'already_up', ...st } };
  }
  if (first.already_online) step('already online');
  else step(`magic packet sent (${first.wake?.sent ?? '?'} datagrams, by ${st.wake?.waker ?? 'its waker'})`);

  const resend = [...RESEND_AT_S];
  let hostUp = false, online = !!st.online, comfyUp = st.comfy === true;
  let lastHost = st.host;
  const until = t0 + waitS * 1000;
  for (;;) {
    if (st.host && 'up' in st.host) { lastHost = st.host; if (st.host.up && !hostUp) { hostUp = true; step(`its OS answers on the LAN (TCP ${[...st.host.open, ...st.host.refused].join(', ')})`); } }
    if (st.online && !online) { online = true; step('casa runner connected'); }
    if (st.comfy === true && !comfyUp) { comfyUp = true; step('ComfyUI up'); }
    if (online && st.comfy !== false) {
      return { text: `${name(st)} woke in ${secs()} s.\n${steps.join('\n')}`, result: { state: 'woke', seconds: secs(), steps, ...st } };
    }
    if (now() >= until) break;
    if (!online && !hostUp && resend.length && secs() >= resend[0]) {
      resend.shift();
      try { await post('/api/v1/claude/agent/wake'); step('nothing answering yet: magic packet sent again'); } catch (e) { step(`resend failed: ${String(e?.message ?? e).slice(0, 200)}`); }
    }
    await nap(o.pollMs ?? 5000, o.signal);
    st = await post('/api/v1/claude/agent/wake/status');
  }

  const n = name(st);
  const timeline = `\n${steps.join('\n')}`;
  if (online) throw new Error(`${n} is up (its casa runner connected) but ComfyUI is not answering after ${waitS} s; its casa-comfyui task restarts it within 5 minutes.${timeline}`);
  const seen = `casa last heard its runner ${ago(st.last_seen == null ? null : now() - st.last_seen)}`;
  if (hostUp || (lastHost && lastHost.up)) {
    throw new Error(`${n} IS awake: its OS answers on the LAN, but its casa runner did not connect in ${waitS} s (${seen}). Its casa runner is not running: on Windows it starts at Devon's logon, so either the PC restarted (e.g. for Windows Update) and sits at the sign-in screen, or the runner stopped. Waking cannot fix that: Devon must sign in on ${n} (or, if signed in, start its casa-runner-supervisor task).${timeline}`);
  }
  if (lastHost && 'up' in lastHost) {
    throw new Error(`${n} did not wake in ${waitS} s and nothing answers on the LAN (${seen}). It is hibernating, shut down or without power: wake works from sleep, and from hibernate/shutdown only once Wake-on-LAN is set up for them (docs/ops/wake-homepc.md). Devon must press its power button.${timeline}`);
  }
  const why = lastHost && lastHost.error ? `could not check the LAN: ${lastHost.error}` : 'casa could not check whether its OS is up (its waker runner predates probe1)';
  throw new Error(`${n} did not wake in ${waitS} s (${seen}; ${why}). It is asleep in a state wake cannot reach (hibernate/shutdown), off, or awake with its casa runner not running.${timeline}`);
}
