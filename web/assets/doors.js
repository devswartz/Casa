/*
 * The Home tab's door lock card: what each lock says, and whether a command
 * actually landed. Pure, so it is tested without a browser.
 *
 * Nothing here is optimistic. A lock/unlock "worked" only when Home Assistant
 * REPORTS the new state; until then the answer is "waiting", and after the
 * deadline it is a plain failure that says what the lock still reports.
 */

/** HA lock states -> { word, tone, canLock, canUnlock }. Anything unknown is treated as unusable. */
export function doorFacts(state) {
  switch (state) {
    case 'locked':    return { word: 'Locked',       tone: 'ok',   canLock: false, canUnlock: true };
    case 'unlocked':  return { word: 'Unlocked',     tone: 'warn', canLock: true,  canUnlock: false };
    case 'open':      return { word: 'Open',         tone: 'warn', canLock: true,  canUnlock: false };
    case 'opening':   return { word: 'Opening',      tone: 'busy', canLock: false, canUnlock: false };
    case 'locking':   return { word: 'Locking…',     tone: 'busy', canLock: false, canUnlock: false };
    case 'unlocking': return { word: 'Unlocking…',   tone: 'busy', canLock: false, canUnlock: false };
    case 'jammed':    return { word: 'Jammed',       tone: 'bad',  canLock: true,  canUnlock: true };
    case 'unavailable': return { word: 'Offline',    tone: 'bad',  canLock: false, canUnlock: false };
    default:          return { word: 'Unknown',      tone: 'bad',  canLock: false, canUnlock: false };
  }
}

export const SETTLE_MS = 15000;

/**
 * Wait until `read()` returns the wanted state. Resolves
 * { ok: true } or { ok: false, state, why } — never throws, never guesses.
 * `jammed` ends the wait at once: waiting longer will not unjam a bolt.
 */
export async function settle(read, want, { timeout = SETTLE_MS, every = 300, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  let waited = 0;
  for (;;) {
    const s = read();
    if (s === want) return { ok: true, state: s };
    if (s === 'jammed') return { ok: false, state: s, why: 'jammed' };
    if (waited >= timeout) return { ok: false, state: s, why: 'timeout' };
    await sleep(every);
    waited += every;
  }
}

/** One plain sentence for the result banner. */
export function resultText(name, verb, r, seconds = SETTLE_MS / 1000) {
  if (r.ok) return `${name} is ${verb === 'unlock' ? 'unlocked' : 'locked'}.`;
  if (r.why === 'jammed') return `${name} is jammed. It did not ${verb}; check the door.`;
  const now = doorFacts(r.state).word.replace('…', '').toLowerCase();
  return `${name} did not ${verb}: still ${now} after ${seconds} s. Check the door.`;
}
