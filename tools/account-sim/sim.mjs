/**
 * Account-balancing simulator: the engine. Deterministic, no dependencies.
 *
 * Time is in whole MINUTES since a reference Monday 00:00 UTC. Usage is in
 * WEIGHTED UNITS (wu: casa's usage units, tokens x model weight / 1e6, see
 * src/usage.ts). Every account has two windows, modelled the way Anthropic's
 * rate_limit_event reports them:
 *
 *   - 5-hour: starts at the first use after the previous one ended, lasts
 *     300 min, holds F wu. Its utilization is used5 / F.
 *   - 7-day: resets at a FIXED instant per account (rolling by exactly 7
 *     days), holds W wu. Its utilization is used7 / W.
 *
 * Every wu spent counts against BOTH windows. Nothing is ever spent past
 * either limit: a session asking for more gets what is left and is LIMITED.
 *
 * A policy sees only what the runner can see: reported utilizations rounded
 * to whole percent, reset times, which sessions run where, and each session's
 * recent burn (the runner reads every session's usage units from transcripts).
 * It does NOT see F or W; it may carry its own estimate of them (est).
 */
export const WEEK = 7 * 1440;
export const H5 = 300;

const r2 = (x) => Math.round(x * 100) / 100;

/**
 * @param {object} o
 * @param {{name:string, F:number, W:number, reset7:number, used7?:number, used5?:number, win5End?:number|null}[]} o.accounts
 *        reset7: the first weekly reset (minute) at or after o.start
 * @param {{id:string, start:number, rate:number, work:number}[]} o.sessions  rate wu/h, work wu
 * @param {object} o.policy  { name, choose(ctx, s), onLimited(ctx, s), tick?(ctx) }
 * @param {number} o.start   first minute
 * @param {number} o.end     minute after the last
 * @param {number} [o.switchCost=1.2]  wu charged to the new account when a session moves
 *        (its context is re-read uncached: ~150k tokens at Opus 1-hour write weight)
 * @param {number} [o.tickEvery=10]
 * @param {boolean} [o.check=true]  assert the invariants every minute
 */
export function simulate(o) {
  const switchCost = o.switchCost ?? 1.2;
  const tickEvery = o.tickEvery ?? 10;
  const check = o.check ?? true;
  const acc = o.accounts.map((a) => ({
    name: a.name, F: a.F, W: a.W, reset7: a.reset7,
    used5: a.used5 ?? 0, win5End: a.win5End ?? null, used7: a.used7 ?? 0,
    spent: 0, exhaust5: 0, exhaustedThisWin: false, weeklyOut: 0, weeklyOutNow: false, resets: [],
  }));
  const byName = new Map(acc.map((a) => [a.name, a]));
  const ses = o.sessions.map((s) => ({ ...s, left: s.work, account: null, state: 'future', limited: false, moves: 0, lastMove: -1e9, recent: [], blocked: 0, done: 0, finished: null }));
  ses.sort((a, b) => a.start - b.start || (a.id < b.id ? -1 : 1));
  const m = { demand: ses.filter((s) => s.start < o.end).reduce((x, s) => x + s.work, 0), delivered: 0, overhead: 0, switches: 0, forcedMoves: 0, planMoves: 0,
    blockedMin: 0, allLimitedMin: 0, allLimitedEpisodes: 0, refusals: 0 };
  let allLimitedPrev = false;
  const canServe = (a) => a.used5 < a.F - 1e-9 && a.used7 < a.W - 1e-9;

  const est = (s) => {
    // the session's burn over its last 30 active minutes, else its nominal rate is unknown: default
    if (s.recent.length >= 10) return (s.recent.reduce((x, y) => x + y, 0) / s.recent.length) * 60;
    return null;
  };
  const view = (t) => ({
    t,
    accounts: acc.map((a) => {
      const on = active.filter((s) => s.account === a.name && s.state === 'run');
      return {
        name: a.name,
        u5: a.win5End == null ? 0 : r2(a.used5 / a.F),
        win5Left: a.win5End == null ? null : a.win5End - t,
        u7: r2(a.used7 / a.W),
        resetIn: a.reset7 - t,
        sessions: on.length,
        limited: !canServe(a),
        load: on.map((s) => ({ id: s.id, rate: est(s), moves: s.moves, lastMove: s.lastMove })),
      };
    }),
  });

  const place = (s, name, t, move) => {
    if (move) {
      const to = byName.get(name);
      const c = Math.min(switchCost, to.F - to.used5, to.W - to.used7);
      if (c < switchCost - 1e-9) return false;          // cannot even afford the re-read
      spend(to, c, t); m.overhead += c; m.switches += 1; s.moves += 1; s.lastMove = t;
      if (move === 'forced') m.forcedMoves += 1; else m.planMoves += 1;
      s.recent = [];
    }
    s.account = name; s.state = 'run'; s.limited = false;
    return true;
  };
  function spend(a, x, t) {
    if (x <= 0) return;
    if (a.win5End == null) a.win5End = t + H5;
    a.used5 += x; a.used7 += x; a.spent += x;
    if (a.used5 >= a.F - 1e-9 && !a.exhaustedThisWin) { a.exhaust5 += 1; a.exhaustedThisWin = true; }
    if (a.used7 >= a.W - 1e-9 && !a.weeklyOutNow) { a.weeklyOut += 1; a.weeklyOutNow = true; }
  }

  let si = 0;
  let active = [];
  for (let t = o.start; t < o.end; t += 1) {
    // 1. resets
    for (const a of acc) {
      if (a.win5End != null && t >= a.win5End) { a.used5 = 0; a.win5End = null; a.exhaustedThisWin = false; }
      while (t >= a.reset7) {
        a.resets.push({ at: a.reset7, unused: a.W - a.used7, frac: 1 - a.used7 / a.W });
        a.used7 = 0; a.reset7 += WEEK; a.weeklyOutNow = false;
      }
    }
    // 2. arrivals, then sessions waiting for an account
    while (si < ses.length && ses[si].start <= t) { ses[si].state = 'queued'; active.push(ses[si]); si += 1; }
    active = active.filter((s) => s.state === 'queued' || s.state === 'run');
    for (const s of active) {
      if (s.state !== 'queued') continue;
      const to = o.policy.choose(view(t), { id: s.id });
      if (to && canServe(byName.get(to))) place(s, to, t, null);
      else if (!s.refusedOnce) { s.refusedOnce = true; m.refusals += 1; }
    }
    // 3. limited sessions: the policy may move them (the runner learns the limit from a rejected event)
    for (const s of active) {
      if (s.state !== 'run' || !s.limited) continue;
      const to = o.policy.onLimited(view(t), { id: s.id, account: s.account });
      if (to && to !== s.account && canServe(byName.get(to))) place(s, to, t, 'forced');
    }
    // 4. planned moves (only policies that make them)
    if (o.policy.tick && (t - o.start) % tickEvery === 0) {
      for (const mv of o.policy.tick(view(t)) ?? []) {
        const s = active.find((x) => x.id === mv.id);
        if (s && s.state === 'run' && mv.to !== s.account && canServe(byName.get(mv.to))) place(s, mv.to, t, 'planned');
      }
    }
    // 5. run one minute
    let pending = false;
    for (const s of active) {
      if (s.state === 'queued') { m.blockedMin += 1; s.blocked += 1; pending = true; continue; }
      if (s.state !== 'run') continue;
      const a = byName.get(s.account);
      const want = Math.min(s.rate / 60, s.left);
      const got = Math.max(0, Math.min(want, a.F - a.used5, a.W - a.used7));
      spend(a, got, t);
      s.left -= got; s.done += got; m.delivered += got;
      s.recent.push(got); if (s.recent.length > 30) s.recent.shift();
      if (want > 0 && got < want - 1e-12) { const b = 1 - got / want; m.blockedMin += b; s.blocked += b; s.limited = true; pending = true; } else s.limited = false;
      if (s.left <= 1e-9) { s.state = 'done'; s.finished = t + 1; }
    }
    // "all limited": work is waiting and every account is at a real limit or past the
    // runner's gates (reported 5 h > 97.5%, or week >= 97.5% and not resetting within 6 h)
    const gated = (a) => !canServe(a) || a.used5 / a.F > 0.975 || (a.used7 / a.W >= 0.975 && a.reset7 - t > 360);
    const allLimited = pending && acc.every(gated);
    if (allLimited) { m.allLimitedMin += 1; if (!allLimitedPrev) m.allLimitedEpisodes += 1; }
    allLimitedPrev = allLimited;
    if (check) for (const a of acc) {
      if (a.used5 > a.F + 1e-6 || a.used7 > a.W + 1e-6) throw new Error(`limit exceeded on ${a.name} at ${t}: 5h ${a.used5}/${a.F}, 7d ${a.used7}/${a.W}`);
    }
  }
  const spent = acc.reduce((x, a) => x + a.spent, 0);
  const res = {
    policy: o.policy.name,
    demand: m.demand, delivered: m.delivered, overhead: m.overhead, spent,
    donePct: m.demand ? (100 * m.delivered) / m.demand : 100,
    blockedH: m.blockedMin / 60, allLimitedH: m.allLimitedMin / 60, allLimitedEpisodes: m.allLimitedEpisodes,
    exhaust5: acc.reduce((x, a) => x + a.exhaust5, 0), weeklyOut: acc.reduce((x, a) => x + a.weeklyOut, 0),
    switches: m.switches, forcedMoves: m.forcedMoves, planMoves: m.planMoves, refusals: m.refusals,
    wasted: acc.reduce((x, a) => x + a.resets.reduce((y, r) => y + r.unused, 0), 0),
    capacityAtResets: acc.reduce((x, a) => x + a.resets.length * a.W, 0),
    accounts: acc.map((a) => ({ name: a.name, spent: a.spent, exhaust5: a.exhaust5, weeklyOut: a.weeklyOut, resets: a.resets, endU7: a.used7 / a.W })),
    sessions: ses,
  };
  return res;
}
