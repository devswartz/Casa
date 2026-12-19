/*
 * "On my way" and the heading-home Live Activity, on the Map card
 * (map-review B1/B3; server: src/live.ts, src/live-routes.ts).
 *
 *   On MY card:      "🚗 On my way" → Home / to <partner>. While sharing:
 *                    "Sharing your ETA with Vida · Stop". It stops by itself
 *                    on arrival or after 2 h.
 *   On a PARTNER's:  "Live Activity when Vida heads home" (the viewer's
 *                    opt-in; it needs CasaHub 1.0.2 on iOS 17.2+, and the
 *                    card says so when this phone has not registered).
 *
 * Kept in its own module with a three-line hook in map-view.js, so the Map
 * redesign can move it without reading it. Every failure is said on the card
 * in the server's words; nothing pretends it started.
 */
import { esc } from './parts.js?v=115';

const firstName = (p) => String((p && (p.name || p.key)) || '').split(/\s+/)[0];

/** The card block. Pure: `ls` is the module state, `p` the selected row. */
export function liveShareHtml(ls, p, people) {
  if (!ls.state || !p || p.kind === 'tracker') return '';
  const s = ls.state;
  const err = ls.err ? `<p class="lsh-err" role="alert">${esc(ls.err)}</p>` : '';
  if (p.is_me) {
    if (s.sharing && s.sharing.length) {
      const names = [...new Set(s.sharing.map((e) => firstName((people || []).find((x) => x.key === e.viewer) || { key: e.viewer })))].join(' and ');
      const failed = s.sharing.filter((e) => !e.delivered);
      const warn = failed.length ? `<p class="lsh-err">${esc(failed.map((e) => e.error).filter(Boolean).join(' · ') || 'Not delivered to every phone.')}</p>` : '';
      return `<div class="lsh">
        <p class="lsh-on">🚗 Sharing your ETA with ${esc(names)} · stops when you arrive</p>
        <button type="button" class="map-pill" data-lsh-stop ${ls.busy ? 'disabled' : ''}>Stop sharing</button>${warn}${err}</div>`;
    }
    if (!s.partners || !s.partners.length) return '';
    if (!ls.choosing) {
      return `<div class="lsh"><button type="button" class="map-pill" data-lsh-open ${ls.busy ? 'disabled' : ''}>🚗 On my way</button>${err}</div>`;
    }
    const opts = [`<button type="button" class="map-pill" data-lsh-to="home">Home</button>`]
      .concat(s.partners.map((x) => `<button type="button" class="map-pill" data-lsh-to="${esc(x.key)}">To ${esc(firstName(x))}</button>`));
    return `<div class="lsh"><p class="lsh-q">Share your live ETA with ${esc(s.partners.map(firstName).join(' and '))}, going…</p>
      <div class="lsh-row">${opts.join('')}<button type="button" class="map-pill" data-lsh-cancel>Cancel</button></div>${err}</div>`;
  }
  const on = (s.optin || []).includes(p.key);
  const note = on && !s.can_start ? `<p class="lsh-note">${esc(s.can_start_reason || '')}</p>` : '';
  return `<div class="lsh"><label class="lsh-opt"><input type="checkbox" data-lsh-optin="${esc(p.key)}" ${on ? 'checked' : ''} ${ls.busy ? 'disabled' : ''}>
    Live Activity when ${esc(firstName(p))} heads home</label>${note}${err}</div>`;
}

const STYLE = `.lsh{margin:8px 0;display:flex;flex-direction:column;gap:6px}
.lsh-row{display:flex;flex-wrap:wrap;gap:6px}
.lsh-on,.lsh-q{margin:0;font-weight:600}
.lsh-err{margin:0;color:var(--bad,#e5484d);font-size:.9em}
.lsh-note{margin:0;opacity:.75;font-size:.85em}
.lsh-opt{display:flex;align-items:center;gap:8px}`;

export function createLiveShare(deps) {
  const { api, apiJson, banner, paint } = deps;
  const ls = { state: null, at: 0, busy: false, err: null, choosing: false };
  const bodyOf = async (r) => { try { return await r.json(); } catch { return {}; } };
  if (typeof document !== 'undefined' && !document.getElementById('lsh-style')) {
    const st = document.createElement('style'); st.id = 'lsh-style'; st.textContent = STYLE; document.head.appendChild(st);
  }

  async function load(force = false) {
    if (!force && ls.state && Date.now() - ls.at < 30_000) return;
    ls.at = Date.now();
    try { ls.state = await apiJson('/api/v1/live'); } catch { /* an older server: no block, nothing broken */ }
    paint();
  }

  async function call(url, init, ok) {
    ls.busy = true; ls.err = null; paint();
    let r = null, d = {};
    try { r = await api(url, init); d = await bodyOf(r); } catch { r = null; }
    ls.busy = false;
    if (!r || !r.ok) { ls.err = d.reason || (r ? `Couldn’t do that (${r.status}).` : 'No connection.'); paint(); return; }
    ok(d);
    await load(true);
  }

  return {
    html(p) { void load(); return liveShareHtml(ls, p, deps.people()); },
    click(ev) {
      const t = ev.target;
      if (t.closest('[data-lsh-open]')) { ls.choosing = true; ls.err = null; paint(); return true; }
      if (t.closest('[data-lsh-cancel]')) { ls.choosing = false; paint(); return true; }
      const to = t.closest('[data-lsh-to]');
      if (to) {
        ls.choosing = false;
        void call('/api/v1/live/omw', { method: 'POST', body: JSON.stringify({ to: to.dataset.lshTo }) }, (d) => {
          const missed = (d.partners || []).filter((x) => !x.ok);
          if (missed.length) ls.err = missed.map((x) => `${x.user}: ${x.reason}`).join(' · ');
          banner(`On my way to ${d.to}: sharing your ETA.`, missed.length ? undefined : 'ok');
        });
        return true;
      }
      if (t.closest('[data-lsh-stop]')) {
        void call('/api/v1/live/omw', { method: 'DELETE' }, () => banner('Stopped sharing your ETA.', 'ok'));
        return true;
      }
      const opt = t.closest('[data-lsh-optin]');
      if (opt) {
        void call('/api/v1/live/optin', { method: 'PUT', body: JSON.stringify({ person: opt.dataset.lshOptin, on: !!opt.checked }) }, () => {});
        return true;
      }
      return false;
    },
  };
}
