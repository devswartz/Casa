/* Casa — the home app front end.
 *
 * Auth is OIDC authorization-code + PKCE against Pocket ID. The token lives in
 * sessionStorage only; nothing long-lived is kept in the browser, because the
 * native shell is what holds the refresh token in the Keychain later.
 */
const IDP = { authorize: null, token: null, issuer: null };
const S = {
  token: null, me: null, states: new Map(), rooms: [], view: 'home',
  pending: null, ws: null, chat: [], home: null, showAll: false,
};

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
const boot = (m) => { const b = $('boot-msg'); if (b) b.textContent = m; };

function banner(msg, kind) {
  const b = $('banner');
  if (!msg) { b.hidden = true; return; }
  b.hidden = false; b.textContent = msg; b.className = 'banner' + (kind ? ' ' + kind : '');
}

/* ------------------------------------------------------------------ auth */
const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const rand = (n = 32) => b64url(crypto.getRandomValues(new Uint8Array(n)));
async function challenge(verifier) {
  return b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
}

async function discover() {
  const r = await fetch('/api/v1/public/oidc');
  if (!r.ok) throw new Error('the server has no identity provider configured');
  const d = await r.json();
  IDP.issuer = d.issuer; IDP.authorize = d.authorization_endpoint; IDP.token = d.token_endpoint; IDP.clientId = d.client_id;
}

async function login({ stepUp = false, resume = null } = {}) {
  const verifier = rand(40);
  const state = rand(16);
  sessionStorage.setItem('pkce', verifier);
  sessionStorage.setItem('state', state);
  if (resume) sessionStorage.setItem('resume', JSON.stringify(resume));
  const p = new URLSearchParams({
    client_id: IDP.clientId, response_type: 'code',
    redirect_uri: location.origin + '/auth/callback',
    scope: 'openid profile email', state,
    nonce: rand(12), code_challenge: await challenge(verifier), code_challenge_method: 'S256',
  });
  // A step-up demands a brand-new ceremony: the server only accepts an
  // auth_time inside its window, so prompt=login + max_age=0 is the whole gate.
  if (stepUp) { p.set('prompt', 'login'); p.set('max_age', '0'); }
  location.assign(`${IDP.authorize}?${p}`);
}

async function finishLogin() {
  const q = new URLSearchParams(location.search);
  const code = q.get('code');
  if (q.get('error')) throw new Error(q.get('error_description') || q.get('error'));
  if (!code) throw new Error('no authorization code came back');
  if (q.get('state') !== sessionStorage.getItem('state')) throw new Error('state mismatch — login aborted');
  const body = new URLSearchParams({
    grant_type: 'authorization_code', code,
    redirect_uri: location.origin + '/auth/callback',
    client_id: IDP.clientId, code_verifier: sessionStorage.getItem('pkce') || '',
  });
  const r = await fetch(IDP.token, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
  if (!r.ok) throw new Error('token exchange failed (' + r.status + ')');
  const t = await r.json();
  sessionStorage.setItem('tok', t.id_token);
  sessionStorage.removeItem('pkce'); sessionStorage.removeItem('state');
  const resume = sessionStorage.getItem('resume');
  sessionStorage.removeItem('resume');
  history.replaceState({}, '', '/');
  return resume ? JSON.parse(resume) : null;
}

/* ------------------------------------------------------------------- api */
async function api(path, opts = {}) {
  const r = await fetch(path, {
    ...opts,
    headers: { ...(opts.headers || {}), Authorization: 'Bearer ' + S.token, ...(opts.body ? { 'Content-Type': 'application/json' } : {}) },
  });
  if (r.status === 401) { sessionStorage.removeItem('tok'); await login(); throw new Error('session expired'); }
  return r;
}
const apiJson = async (p, o) => { const r = await api(p, o); if (!r.ok) throw new Error(p + ' → ' + r.status); return r.json(); };

/* --------------------------------------------------------------- actions */
async function act(entityId, service, data) {
  const r = await api('/api/v1/action', {
    method: 'POST',
    body: JSON.stringify({ entity_id: entityId, service, data, source: 'ui' }),
  });
  if (r.status === 403) {
    const e = await r.json().catch(() => ({}));
    if (e.error === 'step_up_required') {
      confirmSheet({
        title: 'Confirm with your passkey',
        body: `${friendly(entityId)} is a physical-security control, so it needs a fresh passkey check — not just a logged-in session.`,
        onOk: () => login({ stepUp: true, resume: { entityId, service, data } }),
      });
      return false;
    }
  }
  if (!r.ok) { banner(`Could not ${service.replace('_', ' ')} ${friendly(entityId)}.`); return false; }
  banner(null);
  return true;
}

/** A sheet with N labelled choices. Used for "play this on…". */
function chooseSheet({ title, body, options }) {
  $('sheet-title').textContent = title;
  $('sheet-body').textContent = body || '';
  const actions = document.querySelector('.sheet-actions');
  actions.textContent = '';
  actions.style.flexWrap = 'wrap';
  for (const o of options) {
    const b = el('button', 'btn ' + (o.kind === 'quiet' ? 'btn-quiet' : 'btn-danger'), o.label);
    b.type = 'button';
    b.style.flex = '1 1 46%';
    b.onclick = () => { $('sheet').hidden = true; restoreSheet(); o.onPick?.(); };
    actions.append(b);
  }
  const cancel = el('button', 'btn btn-quiet', 'Cancel');
  cancel.type = 'button'; cancel.style.flex = '1 1 100%';
  cancel.onclick = () => { $('sheet').hidden = true; restoreSheet(); };
  actions.append(cancel);
  $('sheet').hidden = false;
}

/** Put the two fixed buttons back after a chooseSheet replaced them. */
function restoreSheet() {
  const actions = document.querySelector('.sheet-actions');
  actions.textContent = '';
  actions.style.flexWrap = '';
  const cancel = el('button', 'btn btn-quiet', 'Cancel'); cancel.type = 'button'; cancel.id = 'sheet-cancel';
  const ok = el('button', 'btn btn-danger', 'Confirm'); ok.type = 'button'; ok.id = 'sheet-ok';
  actions.append(cancel, ok);
}

function confirmSheet({ title, body, onOk }) {
  restoreSheet();
  $('sheet-title').textContent = title;
  $('sheet-body').textContent = body;
  $('sheet').hidden = false;
  $('sheet-ok').onclick = () => { $('sheet').hidden = true; onOk(); };
  $('sheet-cancel').onclick = () => { $('sheet').hidden = true; };
}

const friendly = (id) => S.states.get(id)?.attributes?.friendly_name || id;
const isOn = (st) => ['on', 'open', 'playing', 'cleaning', 'heat', 'cool', 'heat_cool', 'unlocked'].includes(st);

/* ----------------------------------------------------------------- views */
const GLYPH = { light: '☀', switch: '⏻', fan: '✱', media_player: '▶', climate: '◈', cover: '▭', lock: '⚿', vacuum: '◌', script: '➔' };

async function loadHome() {
  S.home = await apiJson('/api/v1/rooms' + (S.showAll ? '?all=1' : ''));
  S.rooms = S.home.rooms || [];
  renderHome();
}

function renderHome() {
  const v = $('view-home'); v.textContent = '';
  if (!S.rooms.length) { v.append(el('p', 'empty', 'Nothing to show.')); return; }

  // Scenes and scripts first: they are the things you tap on purpose, rather
  // than scroll past looking for.
  const scripts = S.rooms.flatMap((r) => r.entities).filter((e) => e.domain === 'script');
  if (scripts.length) {
    const g = el('div', 'group');
    g.append(headRow('Shortcuts', String(scripts.length)));
    const card = el('div', 'card');
    for (const e of scripts) card.append(entityRow(e));
    g.append(card); v.append(g);
  }

  for (const room of S.rooms) {
    const entities = room.entities.filter((e) => e.domain !== 'script');
    if (!entities.length) continue;
    const g = el('div', 'group');
    const head = el('div', 'group-head');
    head.append(el('h2', null, room.area), el('span', 'count', String(entities.length)));
    const card = el('div', 'card');
    for (const e of entities) card.append(entityRow(e));
    g.append(head, card); v.append(g);
  }

  // The escape hatch, stated plainly rather than hidden in a menu.
  const foot = el('p', 'empty');
  const shown = S.rooms.reduce((n, r) => n + r.entities.length, 0);
  foot.textContent = S.home?.curated
    ? `Showing the ${shown} devices you use. `
    : `Showing all ${shown} devices. `;
  const toggle = el('button', 'pill', S.home?.curated ? 'Show everything' : 'Show only what I use');
  toggle.type = 'button';
  toggle.onclick = async () => { S.showAll = !S.showAll; await loadHome(); };
  foot.append(toggle);
  v.append(foot);
}

function entityRow(e) {
  const live = S.states.get(e.entity_id);
  const state = live ? live.state : e.state;
  const row = el('div', 'row' + (isOn(state) ? ' is-on' : ''));
  row.dataset.entity = e.entity_id;

  row.append(el('div', 'glyph', GLYPH[e.domain] || '•'));
  const label = el('div', 'label');
  label.append(el('b', null, e.name));
  const sub = el('span', e.step_up_required ? 'secure' : null);
  sub.textContent = subtitle(e, state, live);
  label.append(sub);
  row.append(label);

  if (e.domain === 'lock' || e.domain === 'cover') {
    const open = state === 'unlocked' || state === 'open';
    const btn = el('button', 'pill ' + (open ? 'unlocked' : 'locked'),
      e.domain === 'lock' ? (open ? 'Unlocked' : 'Locked') : (open ? 'Open' : 'Closed'));
    btn.type = 'button';
    btn.onclick = () => {
      const service = e.domain === 'lock' ? (open ? 'lock' : 'unlock') : (open ? 'close_cover' : 'open_cover');
      confirmSheet({
        title: `${service.replace('_', ' ')} ${e.name}?`,
        body: 'This is a physical-security action. It needs an explicit confirmation every time, and then a fresh passkey check.',
        onOk: () => act(e.entity_id, service),
      });
    };
    row.append(btn);
  } else if (['light', 'switch', 'fan'].includes(e.domain)) {
    const t = el('button', 'toggle'); t.type = 'button';
    t.setAttribute('aria-pressed', String(isOn(state)));
    t.setAttribute('aria-label', 'Toggle ' + e.name);
    t.onclick = async () => {
      const next = !isOn(state);
      t.setAttribute('aria-pressed', String(next));
      if (!(await act(e.entity_id, next ? 'turn_on' : 'turn_off'))) t.setAttribute('aria-pressed', String(!next));
    };
    row.append(t);
    if (e.domain === 'light' && isOn(state) && live?.attributes?.brightness != null) {
      row.append(dimmer(e, live.attributes.brightness));
    }
  } else if (e.domain === 'climate') {
    const cur = live?.attributes?.current_temperature ?? e.attributes?.current_temperature;
    row.append(el('span', 'pill num', cur != null ? `${Math.round(cur)}°` : state));
  } else if (e.domain === 'media_player') {
    const b = el('button', 'pill', isOn(state) ? 'Pause' : 'Play'); b.type = 'button';
    b.onclick = () => act(e.entity_id, 'media_play_pause');
    row.append(b);
  } else if (e.domain === 'script') {
    const b = el('button', 'pill', 'Run'); b.type = 'button';
    b.onclick = async () => {
      b.textContent = '…';
      const ok = await act(e.entity_id, 'turn_on');
      b.textContent = ok ? 'Done' : 'Run';
      setTimeout(() => { b.textContent = 'Run'; }, 2000);
    };
    row.append(b);
  } else if (e.domain === 'vacuum') {
    const b = el('button', 'pill', isOn(state) ? 'Stop' : 'Clean'); b.type = 'button';
    b.onclick = () => act(e.entity_id, isOn(state) ? 'return_to_base' : 'start');
    row.append(b);
  } else {
    row.append(el('span', 'pill', state));
  }
  return row;
}

function dimmer(e, brightness) {
  const wrap = el('div', 'dim');
  const r = document.createElement('input');
  r.type = 'range'; r.min = '1'; r.max = '100'; r.id = 'dim-' + e.entity_id;
  r.value = String(Math.max(1, Math.round((brightness / 255) * 100)));
  r.setAttribute('aria-label', 'Brightness for ' + e.name);
  const pct = el('span', 'pct', r.value + '%');
  r.oninput = () => { pct.textContent = r.value + '%'; };
  r.onchange = () => act(e.entity_id, 'turn_on', { brightness_pct: Number(r.value) });
  wrap.append(r, pct);
  return wrap;
}

function subtitle(e, state, live) {
  if (e.domain === 'script') return 'Tap to run';
  if (e.step_up_required) return 'Needs confirmation';
  if (e.domain === 'media_player' && live?.attributes?.media_title) return live.attributes.media_title;
  if (e.domain === 'climate') {
    const t = live?.attributes?.temperature;
    return t != null ? `Set to ${Math.round(t)}°` : state;
  }
  return state;
}

async function renderCameras() {
  const v = $('view-cameras'); v.textContent = '';
  v.append(loading());
  try {
    const [cams, clips] = await Promise.all([apiJson('/api/v1/cameras'), apiJson('/api/v1/clips?limit=24')]);
    v.textContent = '';
    if (!cams.length) { v.append(el('p', 'empty', 'No cameras are available to you.')); return; }
    const live = el('div', 'group');
    live.append(headRow('Live'), (() => {
      const grid = el('div', 'cams');
      for (const c of cams) {
        const fig = el('figure', 'cam');
        const img = document.createElement('img');
        img.alt = c.name.replace(/_/g, ' ');
        img.src = c.snapshot + '&t=' + Date.now();   // signed URL already has a query
        img.loading = 'lazy';
        fig.append(img, el('figcaption', null, c.name.replace(/_/g, ' ')));
        grid.append(fig);
      }
      return grid;
    })());
    v.append(live);

    const rec = el('div', 'group');
    rec.append(headRow('Recent detections', String(clips.length)));
    if (!clips.length) rec.append(el('p', 'empty', 'Nothing detected recently.'));
    else {
      const grid = el('div', 'clips');
      for (const c of clips) {
        const a = el('button', 'clip'); a.type = 'button';
        const img = document.createElement('img');
        img.src = c.thumbnail; img.alt = `${c.label} at ${c.camera}`; img.loading = 'lazy';
        const m = el('div', 'meta');
        m.append(el('b', null, `${c.label} · ${c.camera.replace(/_/g, ' ')}`),
                 el('span', null, new Date(c.start * 1000).toLocaleString()));
        a.append(img, m);
        if (c.clip) a.onclick = () => window.open(c.clip, '_blank');
        grid.append(a);
      }
      rec.append(grid);
    }
    v.append(rec);
  } catch (err) { v.textContent = ''; v.append(el('p', 'empty', String(err.message))); }
}

async function renderMedia() {
  const v = $('view-media'); v.textContent = ''; v.append(loading());
  try {
    const [d, t] = await Promise.all([apiJson('/api/v1/media'), apiJson('/api/v1/media/targets')]);
    v.textContent = '';

    // What is playing right now, with controls that actually drive it.
    if (t.now_playing?.length) {
      const g = el('div', 'group');
      g.append(headRow('Playing now'));
      const card = el('div', 'card');
      for (const n of t.now_playing) {
        const row = el('div', 'row');
        row.append(el('div', 'glyph', '▶'));
        const label = el('div', 'label');
        label.append(el('b', null, n.item || 'Something'),
                     el('span', null, `${n.device}${n.progress_pct != null ? ' · ' + n.progress_pct + '%' : ''}`));
        row.append(label);
        const pp = el('button', 'pill', n.paused ? 'Resume' : 'Pause'); pp.type = 'button';
        pp.onclick = async () => { await mediaCommand(n.session_id, 'PlayPause'); renderMedia(); };
        row.append(pp);
        card.append(row);
        const stopRow = el('div', 'row');
        stopRow.append(el('div', 'glyph', '■'), el('div', 'label'));
        const stop = el('button', 'pill', 'Stop'); stop.type = 'button';
        stop.onclick = async () => { await mediaCommand(n.session_id, 'Stop'); renderMedia(); };
        stopRow.querySelector('.label').append(el('b', null, 'Stop playback'), el('span', null, n.device));
        stopRow.append(stop);
        card.append(stopRow);
      }
      g.append(card); v.append(g);
    }

    const targets = t.targets || [];
    for (const [title, items] of [['Continue watching', d.resume], ['Recently added', d.latest]]) {
      if (!items?.length) continue;
      const g = el('div', 'group');
      g.append(headRow(title, String(items.length)));
      const shelf = el('div', 'shelf');
      for (const i of items) shelf.append(poster(i, targets));
      g.append(shelf); v.append(g);
    }

    const note = el('p', 'empty');
    note.textContent = targets.length
      ? `Tap anything to play it on ${targets.map((x) => x.device).join(' or ')}.`
      : 'No Jellyfin device is signed in right now, so there is nothing to cast to — tap anything to open it in Jellyfin instead. Open Jellyfin on the TV and it will appear here.';
    v.append(note);

    if (!d.latest?.length && !d.resume?.length) v.append(el('p', 'empty', 'Nothing in the library yet.'));
  } catch (err) { v.textContent = ''; v.append(el('p', 'empty', String(err.message))); }
}

function poster(i, targets) {
  const card = el('button', 'poster'); card.type = 'button'; card.style.textAlign = 'left';
  const img = document.createElement('img');
  img.src = i.image; img.alt = i.name; img.loading = 'lazy';
  const m = el('div', 'meta');
  m.append(el('b', null, i.series ? `${i.series} — ${i.name}` : i.name),
           el('span', null, [i.type, i.year].filter(Boolean).join(' · ')));
  card.append(img);
  if (i.watched_pct != null) {
    const bar = el('div', 'bar'); const fill = el('i');
    fill.style.width = Math.min(100, Math.round(i.watched_pct)) + '%';
    bar.append(fill); card.append(bar);
  }
  card.append(m);
  card.onclick = () => {
    const options = targets.map((t) => ({
      label: (t.busy ? 'Replace on ' : 'Play on ') + t.device,
      onPick: () => playOn(i, t),
    }));
    if (i.watch) options.push({ label: 'Open in Jellyfin', kind: 'quiet', onPick: () => window.open(i.watch, '_blank') });
    if (!options.length) { banner('Nothing can play this right now.'); return; }
    chooseSheet({
      title: i.series ? `${i.series} — ${i.name}` : i.name,
      body: targets.length ? 'Where should this play?' : 'No device is signed in to Jellyfin right now.',
      options,
    });
  };
  return card;
}

async function playOn(item, target) {
  const r = await api('/api/v1/media/play', {
    method: 'POST',
    body: JSON.stringify({ item_id: item.id, session_id: target.session_id }),
  });
  banner(r.ok ? null : `Could not start that on ${target.device}.`);
  if (r.ok) { banner(`Playing on ${target.device}.`, 'info'); setTimeout(renderMedia, 1500); }
}

async function mediaCommand(sessionId, command) {
  const r = await api('/api/v1/media/command', {
    method: 'POST',
    body: JSON.stringify({ session_id: sessionId, command }),
  });
  if (!r.ok) banner('That control did not work.');
  return r.ok;
}

const money = (n, cur) => {
  const num = Number(n);
  if (!isFinite(num)) return String(n ?? '—');
  try { return num.toLocaleString(undefined, { style: 'currency', currency: cur || 'USD', maximumFractionDigits: 0 }); }
  catch { return '$' + Math.round(num).toLocaleString(); }
};

async function renderMoney() {
  const v = $('view-money'); v.textContent = ''; v.append(loading());
  try {
    const r = await api('/api/v1/finance');
    if (r.status === 403) {
      v.textContent = '';
      v.append(el('p', 'empty', 'Finances need a fresh passkey check.'));
      const b = el('button', 'btn btn-danger', 'Unlock with passkey'); b.type = 'button';
      b.style.maxWidth = '260px'; b.style.margin = '0 auto';
      b.onclick = () => login({ stepUp: true, resume: { view: 'money' } });
      v.append(b);
      return;
    }
    if (!r.ok) throw new Error('finance → ' + r.status);
    const d = await r.json();
    v.textContent = '';
    const accounts = Array.isArray(d.accounts?.accounts) ? d.accounts.accounts : (Array.isArray(d.accounts) ? d.accounts : []);
    if (accounts.length) {
      const g = el('div', 'group'); g.append(headRow('Accounts'));
      const stats = el('div', 'stats');
      for (const a of accounts) {
        const s = el('div', 'stat');
        const bal = a.balance ?? a.current_balance ?? a.balance_amount;
        s.append(el('div', 'k', a.name || a.display_name || 'Account'));
        const val = el('div', 'v' + (Number(bal) < 0 ? ' neg' : ''), money(bal, a.currency));
        s.append(val); stats.append(s);
      }
      g.append(stats); v.append(g);
    }
    const txns = await apiJson('/api/v1/finance/transactions?per_page=25').catch(() => null);
    const list = Array.isArray(txns?.transactions) ? txns.transactions : (Array.isArray(txns) ? txns : []);
    if (list.length) {
      const g = el('div', 'group'); g.append(headRow('Recent transactions', String(list.length)));
      const card = el('div', 'card');
      for (const t of list) {
        const row = el('div', 'txn');
        const left = el('div');
        left.append(el('b', null, t.name || t.merchant?.name || t.description || 'Transaction'),
                    el('span', null, [t.date, t.category?.name].filter(Boolean).join(' · ')));
        const amt = Number(t.amount ?? 0);
        row.append(left, el('div', 'amt ' + (amt < 0 ? 'out' : 'in'), money(amt, t.currency)));
        card.append(row);
      }
      g.append(card); v.append(g);
    }
    if (!v.children.length) v.append(el('p', 'empty', 'No finance data came back.'));
  } catch (err) { v.textContent = ''; v.append(el('p', 'empty', String(err.message))); }
}

const PROM_LABEL = {
  cpu_by_container: 'CPU by container (%)', mem_by_container: 'Memory by container (MB)',
  host_load: 'Host load (1m)', host_mem_available_pct: 'Host memory available (%)',
  host_fs_used_pct: 'Filesystem used (%)', up_targets: 'Targets up',
};

async function renderLab() {
  const v = $('view-lab'); v.textContent = ''; v.append(loading());
  try {
    const d = await apiJson('/api/v1/metrics');
    v.textContent = '';
    for (const [key, series] of Object.entries(d)) {
      if (!Array.isArray(series) || !series.length) continue;
      const g = el('div', 'group');
      g.append(headRow(PROM_LABEL[key] || key));
      const card = el('div', 'card');
      const vals = series.map((s) => Number(s.value?.[1] ?? 0));
      const max = Math.max(...vals, 1);
      series.forEach((s, i) => {
        const m = el('div', 'meter');
        const name = s.metric?.name || s.metric?.job || s.metric?.mountpoint || s.metric?.instance || '—';
        const track = el('div', 'track'); const fill = el('i');
        fill.style.width = Math.max(2, Math.round((vals[i] / max) * 100)) + '%';
        track.append(fill);
        m.append(el('div', 'name', name), track, el('div', 'n', vals[i].toFixed(vals[i] < 10 ? 2 : 0)));
        card.append(m);
      });
      g.append(card); v.append(g);
    }
    if (!v.children.length) v.append(el('p', 'empty', 'No metrics came back.'));
  } catch (err) { v.textContent = ''; v.append(el('p', 'empty', String(err.message))); }
}

/* ------------------------------------------------------------------ chat */
function chatPush(role, text) {
  const log = $('chat-log');
  const m = el('div', 'msg ' + (role === 'user' ? 'me' : role === 'system' ? 'sys' : 'bot'), text);
  log.append(m);
  m.scrollIntoView({ block: 'end', behavior: 'smooth' });
  return m;
}

async function sendChat(text) {
  S.chat.push({ role: 'user', content: text });
  chatPush('user', text);
  const thinking = chatPush('assistant', '…');
  try {
    const d = await apiJson('/api/v1/chat', { method: 'POST', body: JSON.stringify({ messages: S.chat }) });
    thinking.textContent = d.text;
    S.chat.push({ role: 'assistant', content: d.text });
    for (const card of d.cards || []) {
      const b = el('button', 'btn btn-danger', `${card.service.replace('_', ' ')} ${friendly(card.entity_id)}`);
      b.type = 'button'; b.style.marginTop = '8px';
      b.onclick = () => confirmSheet({
        title: `${card.service.replace('_', ' ')} ${friendly(card.entity_id)}?`,
        body: card.reason || 'The assistant asked for this. It cannot run it itself — you have to confirm.',
        onOk: () => act(card.entity_id, card.service),
      });
      $('chat-log').append(b);
    }
  } catch (err) {
    thinking.textContent = 'The assistant could not answer: ' + err.message;
  }
}

/* ------------------------------------------------------------------ live */
function openStream() {
  if (S.ws) { try { S.ws.close(); } catch {} }
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}/api/v1/stream?access_token=${encodeURIComponent(S.token)}`);
  S.ws = ws;
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === 'snapshot') { for (const s of msg.states) S.states.set(s.entity_id, s); if (S.view === 'home') renderHome(); }
    else if (msg.type === 'state') { S.states.set(msg.state.entity_id, msg.state); patchRow(msg.state); }
  };
  ws.onclose = () => { setTimeout(() => { if (S.token) openStream(); }, 4000); };
}

function patchRow(state) {
  const row = document.querySelector(`.row[data-entity="${CSS.escape(state.entity_id)}"]`);
  if (!row) return;
  const room = (S.rooms || []).find((r) => r.entities.some((e) => e.entity_id === state.entity_id));
  const e = room?.entities.find((x) => x.entity_id === state.entity_id);
  if (e) row.replaceWith(entityRow(e));
}

/* ----------------------------------------------------------------- shell */
function headRow(title, count) {
  const h = el('div', 'group-head');
  h.append(el('h2', null, title));
  if (count) h.append(el('span', 'count', count));
  return h;
}
const loading = () => { const p = el('p', 'empty'); p.append(el('span', 'spin')); return p; };

const TITLES = { home: 'Home', cameras: 'Cameras', media: 'Media', money: 'Money', lab: 'Homelab', ask: 'Ask' };

async function show(view) {
  S.view = view;
  $('view-title').textContent = TITLES[view] || view;
  for (const t of document.querySelectorAll('.tab')) t.setAttribute('aria-selected', String(t.dataset.view === view));
  for (const s of document.querySelectorAll('.view')) s.hidden = s.id !== 'view-' + view;
  banner(null);
  if (view === 'home') await loadHome();
  if (view === 'cameras') renderCameras();
  if (view === 'media') renderMedia();
  if (view === 'money') renderMoney();
  if (view === 'lab') renderLab();
  if (view === 'ask' && !$('chat-log').children.length) {
    chatPush('system', 'Ask about lights, cameras, the media library' + (S.me.role === 'admin' ? ', spending' : '') + ' — anything the house knows.');
  }
}

async function start() {
  boot('checking identity provider…');
  await discover();

  if (location.pathname === '/auth/callback') {
    boot('finishing sign-in…');
    const resume = await finishLogin();
    S.token = sessionStorage.getItem('tok');
    if (resume?.entityId) { await bootUi(); await act(resume.entityId, resume.service, resume.data); await show(S.view); return; }
    if (resume?.view) { await bootUi(); await show(resume.view); return; }
    await bootUi(); await show('home'); return;
  }

  S.token = sessionStorage.getItem('tok');
  if (!S.token) { boot('redirecting to sign in…'); await login(); return; }
  await bootUi();
  await show('home');
}

async function bootUi() {
  boot('loading the house…');
  S.me = await apiJson('/api/v1/me');
  const allowed = new Set(S.me.surfaces.map((s) => s.name));
  $('tabs').querySelector('[data-view="money"]').hidden = !allowed.has('finance');
  $('tabs').querySelector('[data-view="lab"]').hidden = !allowed.has('metrics');
  $('tabs').querySelector('[data-view="ask"]').hidden = !allowed.has('chat');
  $('who').textContent = `${S.me.user} · ${S.me.role}`;
  $('who').onclick = () => {
    banner(`Signed in as ${S.me.user} (${S.me.role}) · ${S.me.visible_entities} entities visible · policy v${S.me.policy_version}`, 'info');
  };
  for (const t of document.querySelectorAll('.tab')) t.onclick = () => show(t.dataset.view);
  $('chat-form').onsubmit = (ev) => {
    ev.preventDefault();
    const text = $('chat-input').value.trim();
    if (!text) return;
    $('chat-input').value = '';
    sendChat(text);
  };
  openStream();
  $('boot').hidden = true;
  $('topbar').hidden = false; $('main').hidden = false; $('tabs').hidden = false;
}

start().catch((err) => {
  boot('');
  const b = $('boot');
  b.textContent = '';
  b.append(el('div', 'boot-mark', 'casa'), el('div', 'boot-msg', err.message || String(err)));
  const retry = el('button', 'btn btn-quiet', 'Try again');
  retry.type = 'button'; retry.style.maxWidth = '180px'; retry.style.margin = '12px auto 0';
  retry.onclick = () => { sessionStorage.clear(); location.assign('/'); };
  b.append(retry);
});
