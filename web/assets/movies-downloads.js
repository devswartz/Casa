/*
 * Movies & TV: downloads to the phone (docs/manager/offline-downloads.md).
 *
 * The page chooses (title, quality, tracks) and gets a signed ticket per title
 * from casa; the CasaHub app does everything after that (ios/Casa/Download*.swift):
 * the transfer, the files, the Downloads screen and offline playback. Outside
 * the app there is no `casaDownloads` bridge and none of this is shown.
 *
 *   page → app   hello {person, name} | signedOut | open | list
 *                add {items: [...]}   (see `record`)
 *   app → page   window.casaDownloadsEvent({person, items, free_bytes, network,
 *                settings: {quality, cellular}, note?})
 */
import { esc } from './parts.js?v=130';
import { svg } from './icons.js?v=130';
import { dot, errorHtml, img, loadingHtml, trackLabel } from './movies-view.js?v=130';

export const NAMES = { standard: 'Standard', small: 'Small', original: 'Original' };
/** The phone refuses a download that would leave it less than this (DownloadRules.keepFree). */
export const KEEP_FREE = 2e9;

/** Sizes as Apple counts them (1 GB = 10^9). */
export function size(bytes) {
  if (!(bytes > 0)) return '';
  return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1e6))} MB`;
}

/** What this title gets for the chosen quality. A size the title does not offer means its Standard is already the file itself. */
export function optionFor(choice, quality) {
  const o = choice.options;
  return o.find((x) => x.quality === quality) || o.find((x) => x.quality === 'standard') || null;
}

/** The whole selection at one quality: bytes, how many can be had, and the reasons for the rest. */
export function totals(list, quality) {
  const out = { bytes: 0, count: 0, height: 0, copies: 0, refused: [] };
  for (const { item, choice, error } of list) {
    const o = choice ? optionFor(choice, quality) : null;
    if (!o || o.unavailable) { out.refused.push({ name: item.name, reason: error?.reason || o?.unavailable || 'no size known' }); continue; }
    out.count += 1; out.bytes += o.estimated_bytes; out.height = Math.max(out.height, o.height || 0); out.copies += o.copy ? 1 : 0;
  }
  return out;
}

/** The qualities anything in the selection offers, best first as casa lists them. */
export const qualities = (list) => ['standard', 'small', 'original'].filter((q) =>
  list.some(({ choice }) => choice?.options.some((o) => o.quality === q)));

function languageName(code) {
  try { return new Intl.DisplayNames(['en'], { type: 'language' }).of(code); } catch { return code.toUpperCase(); }
}
/** Subtitle choices: a film's own tracks by index; for several episodes, the languages any of them has. */
export function subtitleChoices(list) {
  if (list.length === 1) return (list[0].choice?.subtitles || []).map((t) => ({ value: String(t.index), label: trackLabel(t) }));
  const by = new Map();
  for (const { choice } of list) for (const t of choice?.subtitles || []) {
    if (t.language && !by.has(t.language)) by.set(t.language, { value: t.language, label: languageName(t.language) });
  }
  return [...by.values()];
}
/** The chosen subtitle as this title's track index, or null (none, or this episode has none in that language). */
export function subtitleIndex(list, choice, value) {
  if (!value) return null;
  if (list.length === 1) return Number(value);
  const same = choice.subtitles.filter((t) => t.language === value);
  return (same.find((t) => !t.forced) || same[0])?.index ?? null;
}

/** Up to `n` episodes from this person's next one on, skipping watched ones and ones already on the phone. */
export function nextEpisodes(eps, fromId, n, has = () => false) {
  const at = Math.max(0, eps.findIndex((e) => e.id === fromId));
  return eps.slice(at).filter((e) => !e.played && !has(e.id)).slice(0, n);
}

/** One title as the app stores it. The ticket carries the person, the file, the quality and the tracks. */
export function record(item, t, origin) {
  const art = img(item.images?.poster || item.images?.thumb, 320);
  return {
    ticket: t.ticket, person: t.person, item: item.id, type: item.type, title: item.name,
    series: item.series_name || null, season: item.season ?? null, episode: item.episode ?? null, year: item.year ?? null,
    runtime_sec: item.runtime_sec ?? 0, position_sec: item.position_sec || 0, played: Boolean(item.played),
    poster: art ? new URL(art, origin).href : null,
    quality: t.quality, copy: t.copy, height: t.height ?? null, estimated_bytes: t.estimated_bytes,
    subtitle: t.subtitle ? { title: t.subtitle.title || '', language: t.subtitle.language || null } : null,
  };
}

/** A title's button text for what the phone says about it. */
export function stateText(r) {
  if (!r) return 'Download';
  if (r.state === 'ready') return 'On this phone';
  if (r.state === 'downloading') return `Downloading ${Math.floor((r.progress || 0) * 100)}%`;
  return { waiting: 'Waiting', paused: 'Paused', failed: 'Download failed', removed: 'Removed by iOS' }[r.state] || 'Download';
}
export const dlButton = (id, r) =>
  `<button type="button" class="mv-alt mv-dl${r ? ` ${esc(r.state)}` : ''}" data-dl="${esc(id)}">${svg('download')}<span>${esc(stateText(r))}</span></button>`;
export const dlChip = (id, r, name) =>
  `<button type="button" class="mv-tvchip mv-dlchip${r ? ` ${esc(r.state)}` : ''}" data-dl="${esc(id)}" aria-label="${esc(`${stateText(r)}: ${name}`)}">${svg('download')}</button>`;
export const seasonButtons = () => `<div class="mv-acts mv-dls">
    <button type="button" class="mv-alt" data-dlmany="season">${svg('download')}Download season</button>
    <button type="button" class="mv-alt" data-dlmany="next">${svg('download')}Download next 3</button>
  </div>`;

/** The sheet: what will be downloaded, how big it is, and what cannot be. */
export function sheetHtml(D) {
  const head = `<div class="mvtv-h"><div><b>${esc(D.title)}</b><small>${esc(D.sub || 'Download to this phone')}</small></div>
    <button type="button" class="mvtv-x" data-dlx="1" aria-label="Close">${svg('close')}</button></div>`;
  if (D.error) return head + errorHtml(D.error, { retry: false });
  if (!D.list) return head + loadingHtml('Asking Jellyfin for sizes…');
  if (!D.list.length) return `${head}<p class="mv-note">${esc(D.empty || 'Nothing to download.')}</p>`;
  const t = totals(D.list, D.quality), many = D.list.length > 1;
  const subs = subtitleChoices(D.list), audio = many ? [] : D.list[0].choice?.audio || [];
  const pictures = D.list.reduce((n, x) => n + (x.choice?.image_subtitles || 0), 0);
  const rows = qualities(D.list).map((q) => {
    const x = totals(D.list, q), none = !x.count;
    const what = none ? x.refused[0]?.reason : dot([x.height ? `${x.height}p` : '', x.copies === x.count ? 'the file as it is' : 'converted for the phone',
      many ? `${x.count} of ${D.list.length} episodes` : '']);
    return `<label class="mvdl-q${none ? ' off' : ''}"><input type="radio" name="mvdl-q" value="${q}"${q === D.quality ? ' checked' : ''}${none || D.busy ? ' disabled' : ''}>
      <span><b>${NAMES[q]}</b><small>${esc(what)}</small></span><i>${esc(none ? '' : `about ${size(x.bytes)}`)}</i></label>`;
  }).join('');
  const pick = (name, label, none, opts, cur) => `<label class="mv-pick"><span>${label}</span><select data-dlpick="${name}"${D.busy ? ' disabled' : ''}>
      <option value="">${none}</option>${opts.map((o) => `<option value="${esc(o.value)}"${String(cur) === o.value ? ' selected' : ''}>${esc(o.label)}</option>`).join('')}</select></label>`;
  const N = D.native || {}, short = N.free_bytes != null && t.bytes + KEEP_FREE > N.free_bytes;
  const notes = [
    N.free_bytes != null ? `${size(N.free_bytes) || '0 MB'} free on this phone${short ? '. This does not fit: 2 GB has to stay free.' : '.'}` : '',
    N.settings?.cellular === false ? 'Waits for Wi-Fi (change that in Downloads).'
      : N.network === 'cellular' ? 'You are on cellular: this uses your mobile data.' : 'Carries on over cellular if you leave Wi-Fi.',
    pictures ? 'Picture subtitles (from the disc) cannot be downloaded.' : '',
    ...(t.count ? t.refused.map((r) => `${r.name}: ${r.reason}.`) : []),
    'Closing Casa from the app switcher stops a download.',
  ].filter(Boolean);
  return `${head}<div class="mvdl-qs">${rows}</div>
    <div class="mv-picks">
      ${audio.length > 1 ? pick('audio', 'Audio', 'Default (the file’s choice)', audio.map((a) => ({ value: String(a.index), label: trackLabel(a) })), D.audio) : ''}
      ${subs.length ? pick('subtitle', 'Subtitles', 'None', subs, D.subtitle) : ''}
    </div>
    <ul class="mvdl-n">${notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>
    ${D.fail ? errorHtml(D.fail, { retry: false }) : ''}
    <button type="button" class="mv-go mvdl-go" data-dlgo="1"${!t.count || short || D.busy ? ' disabled' : ''}>${svg('download')}${
      D.busy ? `Preparing ${D.done || 0} of ${t.count}…` : t.count ? `Download${many ? ` ${t.count}` : ''} · about ${size(t.bytes)}` : 'Cannot be downloaded'}</button>`;
}

/** Run `fn` over `list`, at most `n` at a time, in order of results. */
async function each(list, n, fn) {
  const out = new Array(list.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, list.length) }, async () => {
    while (i < list.length) { const k = i++; out[k] = await fn(list[k]); }
  }));
  return out;
}

/** `call` is movies-tab's fetch: JSON, or a thrown {service, error, reason}. */
export function createDownloads({ call, toast, base, bridge = globalThis.window?.webkit?.messageHandlers?.casaDownloads || null }) {
  let native = null, status = null, D = null, seen = '';
  const send = (m) => { try { bridge?.postMessage(m); } catch { /* the app is going away */ } };
  const path = (id) => `${base}/items/${encodeURIComponent(id)}/download`;
  const has = (id) => native?.items?.find((r) => r.item === id) || null;

  /** Offered only in an app that can, and by a server that can (the demo cannot). A failed question is asked again next time. */
  async function on() {
    if (!bridge) return false;
    status ||= call(`${base}/status`).catch(() => { status = null; return {}; });
    return Boolean((await status).offline);
  }

  function onNative(s) {
    if (s?.note) toast(s.note);
    if (!Array.isArray(s?.items)) return;
    native = s;
    // Percentages change every second: touch only the buttons whose words did.
    const now = JSON.stringify(s.items.map((r) => [r.item, stateText(r)]));
    if (now !== seen) {
      seen = now;
      for (const b of document.querySelectorAll('[data-dl]')) {
        const r = has(b.dataset.dl), label = b.querySelector('span');
        for (const c of ['waiting', 'downloading', 'paused', 'ready', 'failed', 'removed']) b.classList.toggle(c, r?.state === c);
        if (label) label.textContent = stateText(r);
      }
    }
  }
  if (bridge) window.casaDownloadsEvent = onNative;

  function draw() {
    if (!D) return;
    let s = document.getElementById('mvdl');
    if (!s) {
      s = document.createElement('div');
      s.id = 'mvdl'; s.className = 'mvtv'; s.setAttribute('role', 'dialog'); s.setAttribute('aria-label', 'Download');
      s.innerHTML = '<div class="mvtv-scrim" data-dlx="1"></div><div class="mvtv-card"></div>';
      document.body.appendChild(s);
      s.onclick = (ev) => {
        if (ev.target.closest('[data-dlx]')) return close();
        if (ev.target.closest('[data-dlgo]')) return void go();
      };
      s.onchange = (ev) => {
        const t = ev.target;
        if (!D) return;
        if (t.name === 'mvdl-q') D.quality = t.value;
        else if (t.dataset.dlpick) { D[t.dataset.dlpick] = t.value; return; }
        draw();
      };
    }
    D.native = native;
    s.querySelector('.mvtv-card').innerHTML = sheetHtml(D);
  }
  function close() { D = null; document.getElementById('mvdl')?.remove(); }

  /** Open the sheet for these titles (`items` may be a promise). */
  async function open(title, items, { sub, audio, subtitle, empty } = {}) {
    send({ type: 'list' });
    const mine = D = { title, sub, empty, list: null, quality: native?.settings?.quality || 'standard', audio: audio ?? '', subtitle: subtitle && subtitle !== 'off' ? subtitle : '' };
    draw();
    try {
      const list = await each(await items, 4, async (item) => {
        try { return { item, choice: await call(path(item.id)) }; } catch (error) {
          if (error?.message === 'signed out') throw error;
          return { item, error };
        }
      });
      // One title, or every title, failing for the same kind of reason is an error, not a list of refusals.
      if (list.length && list.every((x) => x.error)) mine.error = list[0].error; else mine.list = list;
      if (mine.list?.length && !totals(list, mine.quality).count) mine.quality = qualities(list).find((q) => totals(list, q).count) || mine.quality;
    } catch (e) { mine.error = e; }
    if (D === mine) draw();
  }

  async function go() {
    const d = D;
    if (!d || d.busy) return;
    d.busy = true; d.fail = null; d.done = 0; draw();
    const records = [];
    try {
      for (const { item, choice } of d.list) {
        const o = choice && optionFor(choice, d.quality);
        if (!o || o.unavailable) continue;
        const sub = subtitleIndex(d.list, choice, d.subtitle);
        const t = await call(path(item.id), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
          quality: o.quality, ...(d.audio !== '' ? { audio_index: Number(d.audio) } : {}), ...(sub != null ? { subtitle_index: sub } : {}) }) });
        records.push(record(item, t, location.origin));
        d.done += 1;
        if (D !== d) return;      // closed meanwhile: nothing was handed to the phone
        draw();
      }
      send({ type: 'add', items: records });   // the app answers with a state event, and a note if it refused
      close();
    } catch (e) { d.busy = false; d.fail = e; if (D === d) draw(); }
  }

  return {
    on, has, open, close, native: Boolean(bridge),
    any: () => Boolean(native?.items?.length),
    /** Who is signed in: the app shows only this person's downloads. */
    hello: (me) => { if (me?.user) send({ type: 'hello', person: me.user }); },
    signedOut: () => send({ type: 'signedOut' }),
    screen: () => send({ type: 'open' }),
  };
}
