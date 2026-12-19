/*
 * Lab → Builds: one row per Apple app (docs/builds.md). Pure markup from
 * GET /api/builds, so the tests render it without a browser. Wiring (fetch,
 * the Ship sheet's buttons) lives in app.js.
 *
 * A missing signal is a fault on the row (STALE, "went silent"), never a
 * quiet "all good".
 */
import { detailHead, esc } from './parts.js?v=112';

export function ago(ms, now = Date.now()) {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 90) return 'just now';
  const m = Math.round(s / 60);
  if (m < 90) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 36) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}
const dur = (s) => (s == null ? '' : s < 5400 ? `${Math.max(1, Math.round(s / 60))} min` : `${Math.round(s / 360) / 10} h`);
const link = (url, label) => (url && /^https:\/\//.test(url) ? `<a href="${esc(url)}" target="_blank" rel="noreferrer">${esc(label)}</a>` : '');

/** The row's state: bad (failed / stale / silent), run (building), ok. */
export function rowState(r) {
  if (r.stale || r.lost || r.last_failure) return 'bad';
  if (r.running) return 'run';
  return 'ok';
}

export function buildRowHtml(r, now = Date.now()) {
  const st = rowState(r);
  const tf = r.last_testflight;
  const flags = [
    r.stale ? '<span class="bld-flag bad">STALE</span>' : '',
    r.running ? `<span class="bld-flag run">${r.running.status === 'queued' ? 'QUEUED' : 'BUILDING'}</span>` : '',
  ].join('');
  const busy = !!r.running;
  const off = r.dispatch_unavailable;
  const ship = `<button class="bld-ship" type="button" data-bship="${esc(r.key)}"${off || busy ? ' disabled' : ''}>Ship to TestFlight</button>`;
  const why = off ? `<p class="bld-why">${esc(off)}</p>` : busy ? '<p class="bld-why">A build is in progress; shipping waits until it ends.</p>' : '';
  const tfLine = tf
    ? `<p class="bld-tf"><b>${esc([tf.version, tf.build ? `(${tf.build})` : ''].filter(Boolean).join(' ') || 'build')}</b> on TestFlight · ${esc(ago(tf.at, now))} · ${esc(tf.lane)}${tf.duration_s != null ? ` · ${esc(dur(tf.duration_s))}` : ''}${tf.url ? ` · ${link(tf.url, 'run')}` : ''}</p>`
    : '<p class="bld-tf none">No TestFlight build recorded yet</p>';
  const run = r.running
    ? `<p class="bld-run">${r.running.status === 'queued' ? 'Queued' : 'Running'}: ${esc(r.running.stage)} (${esc(r.running.lane)}${r.running.build ? `, build ${esc(r.running.build)}` : ''}) · since ${esc(ago(r.running.since, now))}${r.running.url ? ` · ${link(r.running.url, 'open')}` : ''}</p>` : '';
  const lost = r.lost
    ? `<p class="bld-bad">A build said "${esc(r.lost.status)}" at ${esc(r.lost.stage)} ${esc(ago(r.lost.since, now))} and has not reported since.</p>` : '';
  const fail = r.last_failure
    ? `<p class="bld-bad">Last build failed at ${esc(r.last_failure.stage)} (${esc(r.last_failure.lane)}${r.last_failure.build ? `, build ${esc(r.last_failure.build)}` : ''}) ${esc(ago(r.last_failure.at, now))}${r.last_failure.error ? `: ${esc(String(r.last_failure.error).split('\n')[0])}` : ''}${r.last_failure.url ? ` · ${link(r.last_failure.url, 'log')}` : ''}</p>` : '';
  const stale = r.stale ? `<p class="bld-bad">${esc(r.stale_reason || 'No build event when one was expected')}</p>` : '';
  return `<div class="bld-row ${st}" data-brow="${esc(r.key)}">
    <div class="bld-top"><b class="bld-name">${esc(r.name)}</b>${flags}</div>
    ${tfLine}${run}${stale}${lost}${fail}
    <div class="bld-act">${ship}</div>${why}
  </div>`;
}

/** The card on the Lab overview. `b` undefined = loading; {err} = failed, said on the card. */
export function buildsCardHtml(b, now = Date.now()) {
  if (b === null) return ''; // not available to this person (404): no card at all
  const head = `<a class="bld-hd" href="#lab/builds" data-labgoto="builds"><em>Builds</em><i class="pgo">›</i></a>`;
  if (b === undefined) return `<section class="bld">${head}<p class="bld-note">Loading…</p></section>`;
  if (b.err) return `<section class="bld bad">${head}<p class="bld-bad">Could not load build status: ${esc(b.err)}</p></section>`;
  const faults = [
    b.store_error ? `Build log unreadable: ${b.store_error}` : '',
    b.intake && b.intake !== 'ok' ? b.intake : '',
    ...(b.problems || []).map((p) => `Config: ${p}`),
  ].filter(Boolean);
  const rows = b.apps || [];
  return `<section class="bld${faults.length || rows.some((r) => rowState(r) === 'bad') ? ' bad' : ''}">${head}
    ${faults.map((f) => `<p class="bld-bad">${esc(f)}</p>`).join('')}
    ${rows.length ? rows.map((r) => buildRowHtml(r, now)).join('') : '<p class="bld-bad">No apps configured (lab.yaml builds.apps), so no build is being watched.</p>'}
  </section>`;
}

/** Lab → Builds for one app or all: the card plus each app's recent events. */
export function buildsDetailHtml(b, events, now = Date.now()) {
  const list = (events || []).slice(0, 50).map((e) => `<li class="bld-ev ${esc(e.status)}"><b>${esc(e.status)}</b> ${esc(e.app)} · ${esc(e.lane)}/${esc(e.stage)}${e.build ? ` · ${esc(e.build)}` : ''}${e.version ? ` · ${esc(e.version)}` : ''} · ${esc(ago(e.at, now))} · <s>${esc(e.source)}</s>${e.error ? `<br><span>${esc(String(e.error).split('\n')[0])}</span>` : ''}</li>`).join('');
  return `<div class="bld-detail">${detailHead('Builds', 'Apple apps: last TestFlight build, what is running, what went quiet', 'Lab')}
    ${buildsCardHtml(b, now)}
    <h3 class="bld-h3">Recent events</h3>
    ${list ? `<ul class="bld-evs">${list}</ul>` : '<p class="bld-note">None stored yet.</p>'}
  </div>`;
}

/**
 * The in-page confirmation (not window.confirm: the iOS web shell has none).
 * `s` = {app, name, refs, ref, busy, msg (text), url, kind, done}.
 */
export function shipSheetHtml(s) {
  const refs = s.refs && s.refs.length ? s.refs : ['main'];
  return `<div class="sheet bld-sheet" data-bsheet>
    <div class="card">
      <h3>Ship ${esc(s.name)} to TestFlight?</h3>
      <p>Starts the app's GitHub workflow with TestFlight on. It builds, validates and uploads; this takes a while and uses build minutes.</p>
      <label class="bld-ref">Build from
        <select data-bref${s.busy || s.done ? ' disabled' : ''}>${refs.map((r) => `<option value="${esc(r)}"${r === s.ref ? ' selected' : ''}>${esc(r)}</option>`).join('')}</select>
      </label>
      ${s.msg ? `<p class="bld-msg ${esc(s.kind || '')}" aria-live="polite">${esc(s.msg)}${s.url ? ` ${link(s.url, 'Open the workflow')}` : ''}</p>` : ''}
      <div class="acts">
        <button class="no" type="button" data-bno>${s.done ? 'Close' : 'Cancel'}</button>
        ${s.done ? '' : `<button class="yes" type="button" data-byes${s.busy ? ' disabled' : ''}>${s.busy ? 'Starting…' : 'Ship'}</button>`}
      </div>
    </div>
  </div>`;
}
