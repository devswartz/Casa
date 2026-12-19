/*
 * Claude usage: the Usage view, the per-session meter and nudges, and the
 * settings panel. Rendering only — pure functions from API data to HTML, so
 * the live page, the self-tests and tools/design/shot.mjs draw the same thing.
 *
 * Rules this file keeps:
 *   - Every figure says where it came from (the small `.usrc` line under it).
 *   - Missing data is an ERROR the reader sees, never a zero or a blank.
 *   - Nothing is money. Weighted use is a ratio built from API list prices; it
 *     is shown as a share, or in "wu" (weighted units), and never with a $.
 *   - Colour: the waste split uses the first three validated categorical
 *     slots (blue ideal, orange rereads, aqua re-stores; dark-mode steps,
 *     checked against the page surface); every other bar is one hue, and
 *     identity is always also a label.
 */
import { esc } from './parts.js?v=112';

export const pct = (x, d = 0) => (x == null || !Number.isFinite(x) ? '—' : `${(100 * x).toFixed(d)}%`);
export const ktok = (n) => (n == null ? '—' : n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}K` : String(Math.round(n)));
export const wu = (x) => (x == null ? '—' : x >= 100 ? x.toFixed(0) : x >= 10 ? x.toFixed(1) : x.toFixed(2));
const when = (ms, now = Date.now()) => {
  if (!ms) return '—';
  const d = new Date(ms);
  return now - ms < 86_400_000 ? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : d.toLocaleDateString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
};
const src = (t) => `<p class="usrc">${esc(t)}</p>`;
const SOURCE = { casa: 'casa', interactive: 'Interactive', cron: 'Cron / scripts' };

/** Each waste kind, and the nudge that fixes it. */
export const FIXES = {
  rereads: { label: 'Long-context rereads', fix: 'Compact or Hand off when the context nudge appears', href: '#claude/usage/settings' },
  restores: { label: 'Re-stores after the cache expired', fix: '“Compact first” when resuming an idle session', href: '#claude/usage/settings' },
};

// ------------------------------------------- plan windows, at a glance ---
/** A snapshot older than this is shown greyed, with its age. */
export const STALE_MS = 15 * 60_000;

/** Whole calendar days from `now`'s date to `ms`'s date, in the viewer's time zone. */
const calDays = (ms, now) => {
  const a = new Date(ms), b = new Date(now);
  return Math.round((Date.UTC(a.getFullYear(), a.getMonth(), a.getDate()) - Date.UTC(b.getFullYear(), b.getMonth(), b.getDate())) / 86_400_000);
};
/**
 * A day and a time, never a bare time for the future: "Today 4:00 AM", "Tomorrow 4:00 AM",
 * "Fri 4:00 AM" (within the week), "Fri Dec 18 4:00 AM" (further out). A PAST instant keeps the
 * short form: today's drop the day, older ones carry the weekday.
 */
export const dayTime = (ms, now = Date.now()) => {
  const d = new Date(ms);
  const t = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const n = calDays(ms, now);
  if (ms > now) {
    if (n <= 0) return `Today ${t}`;
    if (n === 1) return `Tomorrow ${t}`;
    if (n < 7) return `${d.toLocaleDateString([], { weekday: 'short' })} ${t}`;
    return `${d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })} ${t}`;
  }
  return n === 0 ? t : `${d.toLocaleDateString([], { weekday: 'short' })} ${t}`;
};
/** "1 day 14 h", "3 h 20 min", "40 min". */
export const span = (ms) => {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
  const d = Math.floor(h / 24);
  return `${d} day${d === 1 ? '' : 's'}${h % 24 ? ` ${h % 24} h` : ''}`;
};
export const ago = (ms, now = Date.now()) => (now - ms < 60_000 ? 'just now' : `${span(now - ms)} ago`);

/**
 * One plan window (a burnRate + forecast from the server) as it is shown at a
 * glance. Never a guess: no snapshot ever, or one from before the window
 * reset, is "—" and uncoloured. The colour is the server's pace forecast;
 * `stale` greys the number. Judged against the viewer's clock, since the page
 * can sit open past a reset. A window the plan does not have (`absent`, from
 * the server: personal on Ultra has no 5-hour window) is 'absent': not drawn.
 */
export function windowView(w, now = Date.now(), staleMs = STALE_MS) {
  if (w?.absent) return { state: 'absent', text: '', u: null, tone: 'neutral', stale: false };
  if (!w || w.util == null) return { state: 'none', text: '—', u: null, tone: 'neutral', stale: false };
  if (w.resets != null && w.resets * 1000 <= now) return { state: 'reset', text: '—', u: null, tone: 'neutral', stale: false };
  const u = w.util <= 1 ? w.util : w.util / 100;
  return { state: 'ok', text: pct(u), u, tone: w.forecast?.tone || 'neutral', stale: w.as_of != null && now - w.as_of > staleMs };
}

/** The forecast in words: "On pace to run out Thu 2:10 PM, about 1 day 14 h before reset". */
export function forecastWords(w, now = Date.now()) {
  const v = windowView(w, now);
  if (v.state === 'absent') return '';
  if (v.state === 'none') return 'no snapshot yet: one arrives when a session runs on this account';
  if (v.state === 'reset') return `reset at ${dayTime(w.resets * 1000, now)}; no snapshot since`;
  const f = w.forecast;
  if (!f) return '';
  if (!f.judged) return f.why || '';
  return f.early > 0 ? `On pace to run out ${dayTime(f.runout, now)}, about ${span(f.early_ms)} before reset` : 'On pace to last until reset';
}

/** An account chip's numbers: "5h ▮ 12% 7d ▮ 75%". */
export function chipUsageHtml(limits, now = Date.now(), staleMs = STALE_MS) {
  if (!limits) return '';
  const one = (label, w) => {
    const v = windowView(w, now, staleMs);
    if (v.state === 'absent') return '';
    return `<span class="cw ${v.tone}${v.stale ? ' stale' : ''}" data-state="${v.state}"><s>${label}</s>${v.u != null ? `<i class="ubar"><i style="width:${Math.min(100, v.u * 100).toFixed(0)}%"></i></i>` : ''}<b>${v.text}</b></span>`;
  };
  return `<span class="cuse">${one('5h', limits.five_hour)}${one('7d', limits.seven_day)}</span>`;
}

/** An account popover's rows: each window with its reset and forecast, then the snapshot's age. */
export function popoverUsageRows(limits, now = Date.now(), staleMs = STALE_MS) {
  if (!limits) return [];
  const one = (w) => {
    const v = windowView(w, now, staleMs);
    const head = v.state === 'ok' ? `<b class="cpv ${v.tone}${v.stale ? ' stale' : ''}">${v.text}</b>${w.resets ? ` · resets ${esc(dayTime(w.resets * 1000, now))}` : ''}` : '<b class="cpv">—</b>';
    return `${head}<br><s class="cfc">${esc(forecastWords(w, now))}</s>`;
  };
  const rows = [['5-hour', limits.five_hour], ['7-day', limits.seven_day]].filter(([, w]) => !w?.absent).map(([k, w]) => [k, one(w)]);
  const at = Math.max(limits.five_hour?.as_of ?? 0, limits.seven_day?.as_of ?? 0);
  if (at) rows.push(['As of', `<span class="${now - at > staleMs ? 'cstale' : ''}">${esc(ago(at, now))}</span>`]);
  return rows;
}

/** Faults stay in the open; housekeeping notes (weights, backfill) fold under one line. */
function problemsHtml(list = []) {
  if (!list.length) return '';
  const errs = list.filter((p) => p.level === 'error');
  const notes = list.filter((p) => p.level !== 'error');
  return `<div class="uprobs">${errs.map((p) => `<div class="uprob bad"><b>Missing data</b> ${esc(p.text)}</div>`).join('')}${notes.length ? `<details class="unotes"><summary>${notes.length} note${notes.length === 1 ? '' : 's'}</summary>${notes.map((p) => `<div class="uprob warn">${esc(p.text)}</div>`).join('')}</details>` : ''}</div>`;
}

function windowHtml(label, w, now) {
  if (w?.absent) return '';   // the plan has no such window (Ultra: no 5-hour window)
  if (!w || w.util == null) return `<div class="uwin bad"><span>${label}</span><b>—</b><s>${esc(w?.error || 'no data')}</s></div>`;
  const u = w.util <= 1 ? w.util : w.util / 100;
  // The colour and the words are the pace forecast, the same one the list header uses.
  const tone = { red: 'bad', amber: 'warn' }[w.forecast?.tone] || 'ok';
  const words = forecastWords(w, now);
  let proj;
  if (w.error) proj = `<s class="uerr">${esc(w.error)}</s>${words ? `<s>${esc(words)}</s>` : ''}`;
  else proj = `<s>${words ? `${w.forecast?.judged && w.forecast.early > 0 ? `<em>${esc(words)}</em>` : esc(words)} · ` : ''}${pct(w.per_hour, 1)}/h lately</s>`;
  return `<div class="uwin ${tone}"><span>${label}</span><b>${pct(u)}</b><i class="ubar"><i style="width:${Math.min(100, u * 100).toFixed(1)}%"></i></i>
    <s>as of ${when(w.as_of, now)}${w.resets ? ` · resets ${esc(dayTime(w.resets * 1000, now))}` : ''}</s>${proj}</div>`;
}

export function accountCardHtml(a, now = Date.now()) {
  return `<section class="ucard uacct">
    <h3><b>${esc(String(a.account).charAt(0).toUpperCase() + String(a.account).slice(1))}</b><s>${a.machines.length ? `used by ${esc(a.machines.join(', '))}` : 'no runner'}${a.online ? '' : ' · offline'}</s></h3>
    <div class="uwins">${windowHtml('5-hour', a.five_hour, now)}${windowHtml('7-day', a.seven_day, now)}</div>
    <div class="ukv">${a.reported === false ? '<span class="uerr">No transcripts reported for this account yet</span>' : `<span>Weighted today <b>${wu(a.weighted_today)} wu</b></span><span>Last hour <b>${wu(a.weighted_last_hour)} wu</b></span><span>7 days <b>${wu(a.weighted_week)} wu</b></span>`}<span>Efficiency <b>${pct(a.efficiency?.score)}</b></span></div>
  </section>`;
}

/** Score per day as a 100% bar: ideal (the score) + rereads + re-stores. */
export function effChartHtml(days) {
  if (!days?.length) return '<p class="uerr">No responses in this period.</p>';
  const W = 320, H = 120, pad = 2, gap = 2;
  const bw = Math.max(4, (W - gap * (days.length - 1)) / days.length);
  const bars = days.map((d, i) => {
    const x = i * (bw + gap);
    if (d.score == null) return '';
    const parts = [['ideal', d.score], ['rereads', d.rereads ?? 0], ['restores', d.restores ?? 0]];
    let y = H;
    const segs = parts.map(([k, v]) => {
      const h = Math.max(0, v * (H - pad));
      y -= h;
      return h > 0.5 ? `<rect class="useg ${k}" x="${x.toFixed(1)}" y="${(y + (k === 'ideal' ? 0 : 1)).toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(0, h - (k === 'ideal' ? 0 : 1)).toFixed(1)}" rx="2"/>` : '';
    }).join('');
    return `<g><title>${esc(d.day)}: score ${pct(d.score)} · rereads ${pct(d.rereads)} · re-stores ${pct(d.restores)} · ${wu(d.weighted)} wu over ${d.responses} responses</title>${segs}<rect class="uhit" x="${x}" y="0" width="${bw + gap}" height="${H}"/></g>`;
  }).join('');
  const lbl = (i) => esc(days[i].day.slice(5));
  return `<figure class="uchart"><svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Efficiency per day">${bars}</svg>
    <figcaption><span>${lbl(0)}</span><span>${lbl(days.length - 1)}</span></figcaption></figure>`;
}

function legendHtml(eff) {
  return `<ul class="ulegend">
    <li><i class="ideal"></i><span><b>Score ${pct(eff.score)}</b> ideal ÷ actual</span></li>
    <li><i class="rereads"></i><span><b>${pct(eff.rereads)}</b> ${FIXES.rereads.label}</span><a href="${FIXES.rereads.href}">Fix: ${esc(FIXES.rereads.fix)}</a></li>
    <li><i class="restores"></i><span><b>${pct(eff.restores)}</b> ${FIXES.restores.label}</span><a href="${FIXES.restores.href}">Fix: ${esc(FIXES.restores.fix)}</a></li>
  </ul>`;
}

/** Context over time, with CAP (dashed) and the nudge threshold (dotted). */
export function curveSvg(curve, { cap, nudge, w = 120, h = 30 } = {}) {
  if (!curve?.length) return '<svg class="ucurve" viewBox="0 0 120 30"></svg>';
  const t0 = curve[0][0], t1 = curve.at(-1)[0] || t0 + 1;
  const ymax = Math.max(...curve.map((p) => p[1]), cap || 0, nudge || 0, 1) * 1.05;
  const X = (t) => (t1 === t0 ? w / 2 : ((t - t0) / (t1 - t0)) * (w - 2) + 1);
  const Y = (v) => h - 1 - (v / ymax) * (h - 2);
  const d = curve.map((p, i) => `${i ? 'L' : 'M'}${X(p[0]).toFixed(1)},${Y(p[1]).toFixed(1)}`).join('');
  const line = (v, cls) => (v ? `<line class="${cls}" x1="0" x2="${w}" y1="${Y(v).toFixed(1)}" y2="${Y(v).toFixed(1)}"/>` : '');
  return `<svg class="ucurve" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true">${line(cap, 'ucap')}${line(nudge, 'unudge')}<path d="${d}"/></svg>`;
}

function sessionLink(s) {
  if (s.in_casa) return `#claude/${esc(s.id)}`;
  return `#claude/ext/${esc(s.runner)}/${esc(s.id)}`;
}

function rankHtml(list, settings) {
  if (!list?.length) return '<p class="uerr">No sessions in this period.</p>';
  return `<ol class="urank">${list.map((s) => `<li><a href="${sessionLink(s)}">
    <span class="urt"><b>${esc(s.title || s.id.slice(0, 8))}</b><em class="usrc-b ${esc(s.source)}">${esc(SOURCE[s.source] || s.source)}</em></span>
    <span class="urs">${pct(s.share, 1)} of use · score ${pct(s.score)} · peak ${ktok(s.peak_ctx)} · median ${ktok(s.median_ctx)}${s.sub_share > 0.05 ? ` · ${pct(s.sub_share)} subagents` : ''}</span>
    <span class="urb"><i class="ubar"><i style="width:${Math.min(100, (s.share ?? 0) * 100).toFixed(1)}%"></i></i>${curveSvg(s.curve, { cap: settings.cap, nudge: settings.nudge_ctx })}</span>
    <span class="urs dim">${esc(s.project || '')}</span></a></li>`).join('')}</ol>`;
}

function barsHtml(list, label = (x) => x.key, extra = () => '') {
  if (!list?.length) return '<p class="uerr">Nothing recorded.</p>';
  const max = Math.max(...list.map((x) => x.share ?? 0), 0.0001);
  return `<ul class="ubars">${list.map((x) => `<li><span>${esc(label(x))}</span><i class="ubar"><i style="width:${(100 * (x.share ?? 0) / max).toFixed(1)}%"></i></i><b>${pct(x.share, 1)}</b>${extra(x)}</li>`).join('')}</ul>`;
}

const DOW = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
export function heatHtml(grid) {
  const max = Math.max(...grid.flat(), 0);
  if (!max) return '<p class="uerr">No use in this period.</p>';
  const cells = grid.map((row, d) => `<span class="uhl">${DOW[d]}</span>${row.map((v, h) => {
    const k = v / max;
    return `<i style="--k:${k.toFixed(3)}" title="${DOW[d]} ${String(h).padStart(2, '0')}:00 · ${wu(v)} wu"></i>`;
  }).join('')}`).join('');
  return `<div class="uheat">${cells}<span></span>${Array.from({ length: 24 }, (_, h) => `<b>${h % 6 === 0 ? h : ''}</b>`).join('')}</div>`;
}

/** Sessions woken after the cache expired with a big context: the "compact before resume" lever. */
function idleHtml(w) {
  if (!w) return '';
  return `<section class="ucard"><h3><b>Idle wakes</b><s>idle > ${w.idle_min} min, context > ${ktok(w.ctx)}</s></h3>
    <div class="ukv"><span>Wakes <b>${w.wakes}</b></span><span>Sessions <b>${w.sessions}</b></span></div>
    <div class="ukv"><span>The waking responses <b>${pct(w.wake_share, 1)}</b> of use</span><span>Those sessions <b>${pct(w.session_share)}</b> of use</span></div>
    <p class="usrc"><a href="${FIXES.restores.href}">Fix: ${esc(FIXES.restores.fix)}</a></p>
    ${src('A main-thread response after the gap, while the previous context was over the threshold (the resume-warning settings). Its whole context was re-stored.')}</section>`;
}

export function usageHtml(d, now = Date.now()) {
  if (!d) return '<p class="empty">loading…</p>';
  if (d.error) return `<div class="uprob bad"><b>Could not load usage</b> ${esc(d.error)}</div>`;
  const t = d.totals.weighted;
  const T = t.total || 0;
  const split = (k) => (T ? t[k] / T : null);
  const days = [1, 7, 30].map((n) => `<button type="button" data-udays="${n}" class="${n === d.days ? 'sel' : ''}">${n === 1 ? '24 h' : `${n} d`}</button>`).join('');
  return `<div class="chead"><button class="back" data-back type="button" aria-label="Back"><svg viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" stroke-width="2"/></svg></button>
      <span class="chead-t"><b>Usage</b><s>Personal and Work</s></span><button class="ulink" data-usettings type="button">Settings</button></div>
    <div class="useg-ctl">${days}</div>
    ${problemsHtml(d.problems)}
    <div class="ugrid">
      ${(d.accounts || []).map((a) => accountCardHtml(a, now)).join('') || '<div class="uprob bad"><b>Missing data</b> No account has a runner configured.</div>'}
      <section class="ucard ueff">
        <h3><b>Efficiency</b><s>CAP ${ktok(d.efficiency.cap)} · ${d.days === 1 ? 'last 24 h' : `last ${d.days} days`}</s></h3>
        <div class="ubig">${pct(d.efficiency.score)}</div>
        ${effChartHtml(d.efficiency.by_day)}
        ${legendHtml(d.efficiency)}
        ${src('Ideal ÷ actual weighted use, input and output held fixed, each context stream replayed in order: writes only for growth, reads capped at CAP. 100% is unreachable; watch the trend with CAP fixed.')}
      </section>
      <section class="ucard">
        <h3><b>Where it went</b><s>${d.totals.responses.toLocaleString()} responses · ${d.session_count} sessions</s></h3>
        <div class="usplit"><i style="flex:${(split('cache_read') ?? 0).toFixed(4)}" class="s1"></i><i style="flex:${(split('cache_write') ?? 0).toFixed(4)}" class="s2"></i><i style="flex:${(split('output') ?? 0).toFixed(4)}" class="s3"></i></div>
        <div class="ukv"><span>Cache reads <b>${pct(split('cache_read'))}</b></span><span>Cache writes <b>${pct(split('cache_write'))}</b></span><span>Output <b>${pct(split('output'))}</b></span><span>Input <b>${pct(split('input'))}</b></span></div>
        <div class="ukv"><span>Top 10 sessions <b>${pct(d.top10_share)}</b></span><span>Top 1 <b>${pct(d.top1_share)}</b></span><span>Subagents <b>${pct(d.subagent_share)}</b></span></div>
        <div class="ukv"><span>Fresh-session overhead <b>${d.fresh_overhead?.n ? `${ktok(d.fresh_overhead.median)} median` : '—'}</b></span>${d.fresh_overhead?.n ? `<span>p90 <b>${ktok(d.fresh_overhead.p90)}</b></span><span>over <b>${d.fresh_overhead.n}</b> sessions</span>` : '<span class="uerr">no session began in this period</span>'}</div>
        ${src(`Transcripts scanned by each runner, deduped by message.id. Weighted with relative per-model weights (settings); ${T ? `${wu(T)} wu total` : 'no use'}.`)}
      </section>
      <section class="ucard uwide">
        <h3><b>Sessions by weighted use</b><s>context curve: dashed = CAP, dotted = nudge</s></h3>
        ${rankHtml(d.sessions?.slice(0, 12), d.settings)}
        ${src('A session includes its subagents. Score is that session\'s own ideal ÷ actual.')}
      </section>
      <section class="ucard"><h3><b>By source</b></h3>${barsHtml(d.sources, (x) => SOURCE[x.key] || x.key, (x) => `<s>${pct(x.score)}</s>`)}
        ${src('casa = in casa\'s session index; cron = a non-interactive entrypoint (claude -p, Agent SDK scripts); interactive = the terminal UI (tmux, Remote Control).')}</section>
      <section class="ucard"><h3><b>By project</b></h3>${barsHtml(d.projects, (x) => String(x.key), (x) => `<s>${pct(x.score)}</s>`)}
        ${src('The session\'s project: a worker\'s worktree counts toward its project. Right column: efficiency score.')}</section>
      <section class="ucard"><h3><b>By model</b></h3>${barsHtml(d.models)}${src('Per-response model id from the transcript.')}</section>
      <section class="ucard"><h3><b>By tool</b></h3>${barsHtml(d.tools)}
        ${src('Weighted use of the responses that CALLED each tool (split evenly when one response called several). The tool\'s output is paid for by the next response.')}</section>
      <section class="ucard"><h3><b>Subagents</b><s>${pct(d.subagent_share)} of all use</s></h3>${barsHtml(d.agent_types, (x) => x.key, (x) => `<s>${pct(x.score)}</s>`)}
        <p class="usub">By model</p>${barsHtml(d.agent_models, (x) => x.key, (x) => `<s>${pct(x.score)}</s>`)}
        ${src('Sidechain responses, by the subagent type Claude Code recorded, and by model. Shares are of ALL use.')}</section>
      ${idleHtml(d.idle_wakes)}
      ${workersByModelHtml(d.teams)}
      <section class="ucard uwide"><h3><b>When</b><s>${esc(d.tz)}</s></h3>${heatHtml(d.heatmap)}${src('Weighted use by weekday and hour, house time. Darker = more.')}</section>
    </div>
    <p class="usrc">Generated ${when(d.generated, now)}. ${(d.scans || []).map((s) => `${esc(s.runner)}: ${s.rows.toLocaleString()} rows, last report ${when(s.last_at, now)}${s.more ? ' (backfilling)' : ''}`).join(' · ')}</p>`;
}

// ------------------------------------------------- workers by model ---
/** "Workers by model": how many, average weighted use each, how many finished, and the reasons given. */
export function workersByModelHtml(list) {
  if (!Array.isArray(list)) return '';
  if (!list.length) return '<section class="ucard"><h3><b>Workers by model</b></h3><p class="usrc">No manager has started a worker in this period.</p></section>';
  const max = Math.max(...list.map((g) => g.avg_weighted), 0.0001);
  return `<section class="ucard"><h3><b>Workers by model</b><s>average weighted use per worker</s></h3>
    <ul class="ubars">${list.map((g) => `<li><span>${esc(g.model)}</span><i class="ubar"><i style="width:${(100 * g.avg_weighted / max).toFixed(1)}%"></i></i><b>${wu(g.avg_weighted)}</b><s>${g.workers} · ${g.done} done${g.failed ? ` · ${g.failed} failed` : ''}</s></li>`).join('')}</ul>
    ${list.filter((g) => g.reasons?.length).map((g) => `<p class="usrc"><b>${esc(g.model)}</b>: ${g.reasons.map(esc).join(' · ')}</p>`).join('')}
    <p class="usrc">Each worker's model, the reason its manager gave, and its weighted use from the transcripts.</p></section>`;
}

// ------------------------------------------------------------ settings ---
const FIELDS = [
  ['cap', 'Efficiency CAP (tokens)', 'Keep it fixed when comparing over time.'],
  ['nudge_ctx', 'Nudge above this context (tokens)', 'With “active within” below.'],
  ['nudge_active_min', 'Active within (minutes)', ''],
  ['resume_idle_min', 'Resume warning after idle (minutes)', 'The prompt cache lasts at most 60.'],
  ['resume_ctx', 'Resume warning above this context (tokens)', ''],
  ['pace_floor_pct', 'Plan forecast: colour from this use (%)', 'Below it the 5-hour and 7-day numbers stay neutral.'],
  ['pace_red_pct', 'Plan forecast: red when this early (% of window)', 'Amber when the pace runs out before the reset at all.'],
];

export function settingsHtml(s, saved = null) {
  if (!s) return '<p class="empty">loading…</p>';
  if (s.error) return `<div class="uprob bad"><b>Could not load settings</b> ${esc(s.error)}</div>`;
  return `<div class="chead"><button class="back" data-uback type="button" aria-label="Back"><svg viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" stroke-width="2"/></svg></button>
      <span class="chead-t"><b>Usage settings</b><s>Stored in casa, the same on every device</s></span></div>
    <form class="cform usettings" data-form="usettings">
      ${FIELDS.map(([k, label, hint]) => `<label>${esc(label)}<input name="${k}" type="number" inputmode="numeric" value="${esc(s.settings[k])}">${hint ? `<s>${esc(hint)}</s>` : ''}</label>`).join('')}
      <button class="cnew" type="submit">Save</button>
      ${saved ? `<p class="usrc ${saved.ok ? '' : 'uerr'}">${esc(saved.text)}</p>` : ''}
    </form>
    <section class="ucard"><h3><b>Relative weights</b><s>ratios only, never money</s></h3>
      <table class="utable"><thead><tr><th>model prefix</th><th>in</th><th>out</th><th>read</th><th>write 5m</th><th>write 1h</th></tr></thead>
      <tbody>${(s.weights || []).map((w) => `<tr><td>${esc(w.model)}</td><td>${w.input}</td><td>${w.output}</td><td>${w.cache_read}</td><td>×${w.write_5m}</td><td>×${w.write_1h}</td></tr>`).join('')}</tbody></table>
      ${src('API list prices per million tokens, used only as ratios. Writes are multiples of input. The longest matching prefix applies; a model with none is listed as missing on the Usage page. Change them with PUT /api/v1/claude/usage/settings.')}
    </section>`;
}

// -------------------------------------------------- the session meter ---
/**
 * The strip above a session's transcript. `controllable` is false for
 * sessions casa did not start: they get the numbers, read-only, no buttons.
 */
export function meterHtml(m, { controllable = false, offline = false, running = false, pending = false, now = Date.now() } = {}) {
  if (!m) return '';
  if (m.ok === false || m.error) return `<div class="umeter bad"><b>Usage</b><span>${esc(m.error || 'unavailable')}</span></div>`;
  const s = m.settings;
  const links = [];
  if (m.handoffs?.from) links.push(`<a href="#claude/${esc(m.handoffs.from)}">↖ continued from an earlier session</a>`);
  for (const id of m.handoffs?.to || []) links.push(`<a href="#claude/${esc(id)}">↘ moved to a new session</a>`);
  const hot = m.ctx != null && m.ctx > s.nudge_ctx;
  const strip = `<div class="umeter${hot ? ' hot' : ''}">
    <span><s>Context</s><b>${ktok(m.ctx)}</b></span>
    <span><s>Last hour</s><b>${wu(m.per_hour)} wu</b></span>
    <span><s>Today</s><b>${pct(m.share_today)}</b></span>
    <span><s>7 days</s><b>${pct(m.share_week)}</b></span>
    <span><s>Score</s><b>${pct(m.score)}</b></span>
    ${curveSvg(m.curve, { cap: s.cap, nudge: s.nudge_ctx, w: 300, h: 26 })}
  </div>`;
  // A turn in progress does NOT disable the buttons (the card only shows while the session is active, so
  // it nearly always is): /compact is queued and runs when the turn ends, Hand off starts its own
  // procedure. Only an offline runner blocks them, and then the card says why.
  const acts = (compactFirst) => {
    if (!controllable) return '<p class="usrc">Read-only: casa did not start this session, so it cannot compact it.</p>';
    const label = pending ? 'Compact queued…' : compactFirst ? 'Compact now' : running ? 'Compact after this turn' : 'Compact';
    const note = offline ? '<p class="usrc uerr">The machine is offline, so nothing can be sent right now.</p>'
      : pending ? '<p class="usrc">Compacting: /compact is queued and runs when the current turn ends.</p>'
      : m.handoffs?.writing ? '<p class="usrc">Hand off in progress: its card is in the session below.</p>' : '';
    return `<div class="cacts"><button type="button" class="yes" data-ucompact${offline || pending ? ' disabled' : ''}>${label}</button><button type="button" class="no" data-ufresh${offline || m.handoffs?.writing ? ' disabled' : ''}>Hand off</button></div>${note}`;
  };
  const nudge = m.nudge?.on ? `<div class="unudge-card"><b>This session is getting expensive</b><p>${esc(m.nudge.why)}. Every response rereads the whole context.</p>${acts(false)}
    <p class="usrc">Threshold: over ${ktok(s.nudge_ctx)} and active within ${s.nudge_active_min} min · <a href="#claude/usage/settings">change</a></p></div>` : '';
  const resume = !m.nudge?.on && m.resume?.on ? `<div class="unudge-card idle"><b>Compact before resuming?</b><p>${esc(m.resume.why)}.</p>${acts(true)}
    <p class="usrc">Threshold: idle over ${s.resume_idle_min} min with over ${ktok(s.resume_ctx)} · <a href="#claude/usage/settings">change</a></p></div>` : '';
  const writing = m.handoffs?.writing ? '<div class="usrc">Hand off in progress: its card is in the session below.</div>' : '';
  return `${strip}${links.length ? `<p class="ulinks">${links.join(' ')}</p>` : ''}${writing}${nudge}${resume}
    <p class="usrc">Transcripts, as of ${when(m.last_ts, now)} · weighted, not money${m.unknown_models?.length ? ` · <span class="uerr">${m.unknown_models.map((u) => `${u.n} on ${esc(u.model)} unweighted`).join(', ')}</span>` : ''}</p>`;
}

// ------------------------------------------- the list's account cards ---
const capital = (x) => String(x || '').charAt(0).toUpperCase() + String(x || '').slice(1);

/**
 * An account's pace for its own week in plain words (the runner's router,
 * runner/src/accounts.mjs): 'on pace', 'ahead' (using it faster than the week
 * lasts) or 'behind' (spare for the time left). '' for anything else.
 */
export const paceWords = (word) => ({ 'on pace': 'on pace for its week', ahead: 'ahead of its week', behind: 'behind its week' }[word] || '');

/** One plain line: when it runs out, or that it will last. '' when there is nothing honest to say. */
export function runsOutLine(w, now = Date.now()) {
  const v = windowView(w, now);
  const f = w?.forecast;
  if (v.state !== 'ok' || !f?.judged) return '';
  return f.early > 0 ? `Runs out ${dayTime(f.runout, now)}` : 'Lasts until reset';
}

/** Only a deliberate pin is worth a line (auto routing is obvious). '' otherwise. */
export function newWorkersLine(a, runners = []) {
  const routed = (a.machines || []).filter((m) => m.multi).map((m) => runners.find((r) => r.id === m.runner)).filter(Boolean);
  if (!routed.length) return '';
  if (routed.some((r) => r.worker_account === a.name)) return 'Pinned for new sessions';
  return '';
}

/** Below this share of the week elapsed the pace factor means nothing (a few % over a few hours): "—". */
export const PACE_MIN_ELAPSED = 0.05;
const WEEK_MS = 7 * 86_400_000;
/** The router's "ahead" line (runner/src/accounts.mjs PACE_WORD_BAND): above 1.15 the words say "ahead". Red from 1.3. */
export const PACE_AHEAD = 1.15;
export const PACE_RED = 1.3;

/**
 * Devon's weekly pace factor for one account: the router's own number
 * (a.pace.pace = 7d used / elapsed share of ITS week, the one "On pace" /
 * "Ahead of its week" is worded from), so text and factor never disagree.
 * "—" when the server gave none or the week is too young (or its reset
 * unknown) for a ratio to mean anything. Tone follows the words: neutral up
 * to 1.15, amber "ahead", red from 1.3.
 */
export function paceFactor(a, now = Date.now()) {
  const p = a?.pace?.pace;
  const resets = a?.limits?.seven_day?.resets;
  const dash = { text: '—', tone: 'neutral', value: null };
  if (!Number.isFinite(p) || !Number.isFinite(resets)) return dash;
  const elapsed = 1 - (resets * 1000 - now) / WEEK_MS;
  if (elapsed < PACE_MIN_ELAPSED || elapsed > 1) return dash;
  return { text: `×${p.toFixed(1)}`, tone: p > PACE_RED ? 'red' : p > PACE_AHEAD ? 'amber' : 'neutral', value: p };
}

/** The weekly pace factor, for the account's title row ('' unless its 7d reading is current). */
function paceBadge(a, now, staleMs) {
  const pace = paceFactor(a, now);
  if (windowView(a.limits?.seven_day, now, staleMs).state !== 'ok') return '';
  return `<span class="upace ${pace.tone}" title="Weekly pace: 7-day use over the share of the week gone. Above 1 runs out early, below 1 leaves some over.">${pace.text}</span>`;
}

/** One window's bar; '' for a window the plan does not have (no "—" row for it). */
function acctBar(label, w, now, staleMs) {
  const v = windowView(w, now, staleMs);
  if (v.state === 'absent') return '';
  const hot = v.tone === 'red' ? ' bad' : v.tone === 'amber' ? ' warn' : '';
  return `<div class="uhbar${hot}${v.stale ? ' stale' : ''}"><span>${label}</span><u style="--p:${v.u != null ? Math.min(100, v.u * 100).toFixed(0) : 0}%"></u><b>${v.text}</b></div>`;
}

/**
 * The list's usage section: one card per SUBSCRIPTION (Personal, Work), from
 * overview.accounts. Each is a link to the Usage page. A reading older than
 * `staleMs` is dated, never passed off as current; no reading is a dash.
 */
/** "37m", "3h", "2d": a reading's age, short enough to sit beside the account name. */
const ageShort = (ts, now) => { const m = Math.max(0, Math.round((now - ts) / 60_000)); return m < 60 ? `${m}m` : m < 2880 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`; };

/** The Usage heading's machine status: one dot per machine (green online, grey offline) and "online/total". */
export function machinesDotsHtml(runners = []) {
  if (!runners.length) return '';
  const on = runners.filter((r) => r.online).length;
  const tip = runners.map((r) => `${r.machine || r.id}: ${r.online ? 'online' : 'offline'}`).join(', ');
  return `<button type="button" class="umach" data-usage title="${esc(tip)}" aria-label="Machines: ${esc(tip)}">${runners.map((r) => `<i class="${r.online ? 'on' : 'off'}"></i>`).join('')}<b>${on}/${runners.length}</b></button>`;
}

export function accountUsageCardsHtml(ov, now = Date.now()) {
  const accts = ov?.accounts || [];
  if (!accts.length) return '';
  const staleMs = ov.account_stale_ms || 30 * 60_000;
  return `<div class="uhome">${accts.map((a) => {
    const stale = a.as_of != null && now - a.as_of > staleMs;
    const bad = (a.problems || []).length;
    const tone = bad ? 'bad' : a.online ? 'on' : 'off';
    const lim = a.limits || {};
    const runout = stale ? '' : [runsOutLine(lim.seven_day, now), runsOutLine(lim.five_hour, now)].find((x) => x && x !== 'Lasts until reset') || runsOutLine(lim.seven_day, now);
    const hot = /^Runs out/.test(runout);
    const lines = [
      a.as_of == null ? '<p class="uhl">No reading yet</p>' : !stale && runout ? `<p class="uhl${hot ? ' w' : ''}">${esc(runout)}</p>` : '',
      bad ? '<p class="uhl w">Needs a look: open Usage</p>' : '',
      newWorkersLine(a, ov.runners || []) ? `<p class="uhl">${esc(newWorkersLine(a, ov.runners || []))}</p>` : '',
      // Its pace for its own week, as the router sees it (read-only; no warning).
      !stale && paceWords(a.pace?.word) ? `<p class="uhl">${esc(capital(paceWords(a.pace.word)))}${paceFactor(a, now).value != null ? ` · ${paceFactor(a, now).text.slice(1)}` : ''}</p>` : '',
    ].join('');
    return `<button class="uhcard ${tone}${stale ? ' stale' : ''}" type="button" data-usage aria-label="${esc(capital(a.name))} usage, details">
      <h4><i></i>${esc(capital(a.name))}${stale ? `<em class="uhage" title="Last reading ${esc(ago(a.as_of, now))}; it refreshes when a session runs">${esc(ageShort(a.as_of, now))}</em>` : ''}${a.online ? '' : '<s>offline</s>'}${paceBadge(a, now, staleMs)}</h4>
      ${acctBar('5h', lim.five_hour, now, staleMs)}${acctBar('7d', lim.seven_day, now, staleMs)}${lines}</button>`;
  }).join('')}</div>`;
}

// -------------------------------------------- the desktop sidebar's block ---
/**
 * A compact usage summary under the nav on wide layouts (hidden by CSS on a
 * phone). Same data and same bar/threshold logic as the list's account cards
 * (overview.accounts, acctBar, runsOutLine), so there is no second fetch. One
 * clickable block opens Usage. '' when Claude is not available here at all; a
 * visible "Usage unavailable" when it is but there is nothing to show.
 */
import { paceChipHtml } from './pace-view.js?v=112';
export function sideUsageHtml(ov, now = Date.now(), available = true) {
  if (!available) return '';
  const accts = ov?.accounts || [];
  const wrap = (inner) => `<div class="sidehub" data-usage role="button" tabindex="0" aria-label="Claude usage, details">${inner}</div>`;
  if (!accts.length) return wrap('<p class="shnone">Usage unavailable</p>');
  const staleMs = ov.account_stale_ms || 30 * 60_000;
  return wrap(paceChipHtml(ov) + accts.map((a) => {
    const stale = a.as_of != null && now - a.as_of > staleMs;
    const bad = (a.problems || []).length;
    const tone = bad ? 'bad' : a.online ? 'on' : 'off';
    const lim = a.limits || {};
    const runout = stale ? '' : [runsOutLine(lim.seven_day, now), runsOutLine(lim.five_hour, now)].find((x) => x && x !== 'Lasts until reset') || '';
    const note = a.as_of == null ? 'No reading yet' : stale ? `Last reading ${ageShort(a.as_of, now)} ago` : bad ? 'Needs a look' : runout;
    const hot = !!runout || bad;
    return `<div class="shacct ${tone}${stale ? ' stale' : ''}"><h4><i></i>${esc(capital(a.name))}${paceBadge(a, now, staleMs)}</h4>${acctBar('5h', lim.five_hour, now, staleMs)}${acctBar('7d', lim.seven_day, now, staleMs)}${note ? `<p class="${hot ? 'w' : ''}">${esc(note)}</p>` : ''}</div>`;
  }).join(''));
}
