/*
 * More → Messages: iMessage through BlueBubbles on Devon's Mac (docs/imessage.md).
 *
 *   #imessage              the conversation list (and, wide, an empty thread pane)
 *   #imessage/<chat guid>  a conversation (guid URI-encoded; case kept, see routeKey in app.js)
 *   #imessage/new          a new conversation
 *
 * Desktop (≥ 900 px): two panes, list beside thread. Phone / iPad portrait /
 * the CasaHub web shell: stacked, the thread over the list with a back button.
 * Data: /api/v1/imessage/* and the live socket /api/v1/imessage/stream
 * (src/imessage-routes.ts); the browser never talks to the Mac.
 * FAILS VISIBLY: the banner carries the server's status (Mac unreachable,
 * not configured, password refused, Private API off, reconnecting) and a
 * failed load says why with Retry, never an empty list.
 *
 * Shortcuts (desktop): Enter send · Shift+Enter newline · Esc cancel reply /
 * leave search (Esc also removes the newest staged attachment) · ⌘/Ctrl+K or / search · ⌘/Ctrl+N new · Alt+↑/↓ previous/next chat.
 */

import { EMOJI_CATS, TONES, TONE_KEY, allEmoji, byCategory, withTone, searchEmoji, loadRecents, pushRecent, shortcodeAt, shortcodeMatches, slashAt, slashMatches, popupKey, insertAt, clip, graphemes, emojiOnlyCount } from './imessage-emoji.js?v=125';

/* ------------------------------------------------------------ pure helpers */

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** { chat, compose } for an iMessage route, null for any other. */
export function parseRoute(route) {
  const r = String(route || '').replace(/^#/, '');
  if (!/^imessage(\/|$)/i.test(r)) return null;
  const rest = r.slice('imessage'.length).replace(/^\//, '');
  if (!rest) return { chat: null, compose: false };
  if (rest === 'new') return { chat: null, compose: true };
  try { return { chat: decodeURIComponent(rest), compose: false }; } catch { return { chat: null, compose: false }; }
}
export const UPLOAD_MAX = 100 * 1024 * 1024;
export function fileSize(n) {
  n = Number(n) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}
// The send button is live when there is text or at least one attachment waiting.
export const canSend = (text, staged) => !!String(text ?? '').trim() || (staged?.length ?? 0) > 0;
// Pasted/dropped/picked files become tray entries; a file over the limit is staged
// with its error shown (so Devon sees why) and is never uploaded.
export function stageFiles(files, nextId) {
  return [...files].map((f) => ({
    id: nextId(), file: f, name: f.name || (String(f.type).startsWith('image/') ? 'Pasted image' : 'File'), size: f.size, mime: f.type || '',
    state: f.size > UPLOAD_MAX ? 'error' : 'ready', err: f.size > UPLOAD_MAX ? `Too big: ${fileSize(f.size)}. The limit is ${fileSize(UPLOAD_MAX)}. Remove it and send something smaller.` : '', fatal: f.size > UPLOAD_MAX,
  }));
}
export function trayHtml(items, thumb = (it) => '') {
  return items.map((it) => {
    const img = it.mime.startsWith('image/');
    const sub = it.state === 'error' ? `<span class="imt-err">${esc(it.err)}</span>` : it.state === 'sending' ? '<span class="imt-sub">Sending…</span><span class="imt-bar"><i></i></span>' : `<span class="imt-sub">${esc(fileSize(it.size))}</span>`;
    return `<div class="imt ${it.state}" data-att="${it.id}">${img ? `<img class="imt-th" src="${esc(thumb(it))}" alt="">` : '<span class="imt-ic">📄</span>'}<span class="imt-nm"><b>${esc(it.name)}</b>${sub}</span>${it.state === 'error' && !it.fatal ? `<button type="button" class="imt-retry" data-attretry="${it.id}">Retry</button>` : ''}<button type="button" class="imt-x" data-attrm="${it.id}" aria-label="Remove ${esc(it.name)}"${it.state === 'sending' ? ' disabled' : ''}>✕</button></div>`;
  }).join('');
}
export const chatRoute = (guid) => `imessage/${encodeURIComponent(guid)}`;

export const TAPBACKS = [['love', '♥'], ['like', '👍'], ['dislike', '👎'], ['laugh', '😂'], ['emphasize', '‼️'], ['question', '❓']];
const TAP = Object.fromEntries(TAPBACKS);

/** target guid → [{type, emoji, mine, who}] after applying adds and removes in order (one tapback per sender). */
export function foldReactions(msgs) {
  const by = new Map();
  for (const m of [...msgs].sort((a, b) => a.at - b.at)) {
    if (m.kind !== 'reaction' || !m.reaction) continue;
    const who = m.from_me ? 'me' : (m.sender?.address || '?');
    const per = by.get(m.reaction.target) ?? new Map();
    if (m.reaction.remove) { if (per.get(who)?.type === m.reaction.type) per.delete(who); }
    else per.set(who, { type: m.reaction.type, emoji: m.reaction.emoji, mine: m.from_me, who: m.from_me ? 'You' : (m.sender?.name || m.sender?.address || '') });
    by.set(m.reaction.target, per);
  }
  const out = new Map();
  for (const [k, per] of by) if (per.size) out.set(k, [...per.values()]);
  return out;
}

const dayKey = (t, tz) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(t));

/** The rows a thread draws: day separators between visible messages (reactions fold into their targets). */
export function threadRows(msgs, tz) {
  const rows = [];
  let last = null;
  for (const m of [...msgs].sort((a, b) => a.at - b.at)) {
    if (m.kind === 'reaction') continue;
    const k = dayKey(m.at, tz);
    if (k !== last) { rows.push({ kind: 'day', key: `d${k}`, at: m.at }); last = k; }
    rows.push({ kind: m.kind === 'event' ? 'event' : 'msg', key: m.guid, m });
  }
  return rows;
}

export function dayLabel(t, now = Date.now(), tz) {
  const k = dayKey(t, tz);
  if (k === dayKey(now, tz)) return 'Today';
  if (k === dayKey(now - 86_400_000, tz)) return 'Yesterday';
  if (now - t < 6 * 86_400_000) return new Intl.DateTimeFormat(undefined, { weekday: 'long', timeZone: tz }).format(new Date(t));
  return new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: now - t > 300 * 86_400_000 ? 'numeric' : undefined, timeZone: tz }).format(new Date(t));
}
const clock = (t) => new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(new Date(t));
export function listTime(t, now = Date.now()) {
  if (!t) return '';
  const d = dayLabel(t, now);
  return d === 'Today' ? clock(t) : d === 'Yesterday' ? 'Yesterday' : now - t < 6 * 86_400_000 ? d : new Intl.DateTimeFormat(undefined, { month: 'numeric', day: 'numeric', year: '2-digit' }).format(new Date(t));
}

export function receipt(m) {
  if (!m?.from_me) return '';
  if (m.error) return m.service === 'SMS' ? 'Not delivered · check Text Message Forwarding' : 'Not delivered';
  if (m.read_at) return 'Read';
  if (m.service === 'SMS') return 'Sent as SMS';
  if (m.delivered_at) return 'Delivered';
  return 'Sent';
}

const BANNER = {
  not_configured: 'BlueBubbles is not set up', unreachable: 'Mac unreachable', auth_failed: 'BlueBubbles refused casa',
  private_api_off: 'Private API off', helper_down: 'Private API helper not connected', connecting: 'Connecting to the Mac…',
};
/** The status banner: '' when everything is fine. */
export function bannerHtml(s) {
  if (!s) return '';
  if (s.state === 'ok' && s.live) return '';
  const title = s.state === 'ok' ? 'Live updates reconnecting' : (BANNER[s.state] || 'Messages unavailable');
  const kind = s.state === 'ok' || s.state === 'connecting' || s.state === 'private_api_off' || s.state === 'helper_down' ? 'warn' : 'bad';
  return `<div class="imbanner ${kind}" role="status"><b>${esc(title)}</b>${s.reason ? `<span>${esc(s.reason)}</span>` : ''}<button type="button" data-recheck>Check again</button></div>`;
}

/** Text with http(s) links made clickable; everything else escaped. */
export function linkify(text) {
  const s = String(text ?? '');
  const re = /\bhttps?:\/\/[^\s<>"']+/gi;
  let out = '', i = 0, m;
  while ((m = re.exec(s))) {
    out += esc(s.slice(i, m.index));
    const url = m[0].replace(/[),.;:!?]+$/, '');
    out += `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(url)}</a>`;
    i = m.index + url.length;
    re.lastIndex = i;
  }
  return out + esc(s.slice(i));
}

const HUES = [205, 160, 32, 280, 340, 18, 120, 250];
const hueOf = (s) => HUES[[...String(s)].reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 7) % HUES.length];
const initials = (name) => {
  const lead = /^\p{Extended_Pictographic}/u.test(String(name || '').trim()) ? graphemes(String(name).trim())[0] : '';
  if (lead && emojiOnlyCount(lead)) return lead;
  const w = String(name || '?').replace(/[^\p{L}\p{N} ]/gu, '').trim().split(/\s+/).filter(Boolean);
  const first = (x) => graphemes(x)[0] || '';
  return ((first(w[0]) || '#') + (w.length > 1 ? first(w[w.length - 1]) : '')).toUpperCase();
};
/** Highlight the typed text inside a result name/address (escaped HTML). */
export function hl(text, q) {
  const t = String(text ?? ''); const n = String(q ?? '').trim().toLowerCase();
  if (!n) return esc(t);
  const i = t.toLowerCase().indexOf(n);
  if (i < 0) {
    // word-by-word for "ja ke" style queries
    const toks = n.split(/\s+/).filter(Boolean); let out = ''; let rest = t;
    for (const w of toks) { const j = rest.toLowerCase().indexOf(w); if (j < 0) continue; out += esc(rest.slice(0, j)) + `<mark>${esc(rest.slice(j, j + w.length))}</mark>`; rest = rest.slice(j + w.length); }
    return out ? out + esc(rest) : esc(t);
  }
  return `${esc(t.slice(0, i))}<mark>${esc(t.slice(i, i + n.length))}</mark>${esc(t.slice(i + n.length))}`;
}
/** A phone number (7+ digits) or an email: something worth a "Send to …" row. */
export function looksLikeAddress(q) {
  const v = String(q ?? '').trim();
  return /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(v) || (/^\+?[\d\s().-]+$/.test(v) && v.replace(/\D/g, '').length >= 7);
}
/** Flat, keyboard-navigable rows: contacts (a multi-address one expands into its
 *  addresses), then a "Send to <typed>" row unless a result already has that address. */
export function buildRows(hits, q, recips = [], expand = -1) {
  const have = new Set(recips.map((r) => String(r.address).toLowerCase().replace(/\D/g, '') || String(r.address).toLowerCase()));
  const rows = [];
  hits.forEach((hit, idx) => {
    const open = idx === expand && hit.addresses.length > 1;
    rows.push({ type: 'contact', hit, idx, open });
    if (open) for (const a of hit.addresses) rows.push({ type: 'addr', name: hit.name, address: a.address, label: a.label, kind: a.kind });
  });
  const v = String(q ?? '').trim();
  if (looksLikeAddress(v)) {
    const k = (x) => String(x).includes('@') ? String(x).toLowerCase() : String(x).replace(/\D/g, '');
    const dup = hits.some((h) => h.addresses.some((a) => k(a.address).endsWith(k(v)) || k(v).endsWith(k(a.address)) && k(a.address).length >= 10));
    if (!dup && !have.has(k(v))) rows.push({ type: 'raw', address: v });
  }
  return rows;
}

export function avatarHtml(chat, size = 44) {
  if (chat?.is_group && chat.participants?.length > 1) {
    const [a, b] = chat.participants;
    const one = (p) => `<i style="--h:${hueOf(p.address)}">${esc(initials(p.name || p.address))}</i>`;
    return `<span class="imav grp" style="--s:${size}px">${one(a)}${one(b)}</span>`;
  }
  const name = chat?.name || chat?.participants?.[0]?.address || '?';
  return `<span class="imav" style="--s:${size}px;--h:${hueOf(chat?.participants?.[0]?.address || name)}">${esc(initials(name))}</span>`;
}

function preview(m) {
  if (!m) return '';
  if (m.unsent) return 'Message unsent';
  if (m.kind === 'reaction' && m.reaction) return `${m.from_me ? 'You' : (m.sender?.name || 'Someone')} reacted ${TAP[m.reaction.type] || ''}`;
  const who = m.from_me ? 'You: ' : '';
  if (m.text) return who + m.text;
  if (m.attachments?.length) {
    const a = m.attachments[0];
    return who + (a.sticker ? 'Sticker' : a.mime.startsWith('image/') ? 'Photo' : a.mime.startsWith('video/') ? 'Video' : a.mime.startsWith('audio/') ? 'Audio message' : 'Attachment');
  }
  return '';
}

export function chatRowHtml(c, { open, typing, now }) {
  return `<button type="button" class="imrow${c.guid === open ? ' on' : ''}${c.unread ? ' unread' : ''}" data-chat="${esc(c.guid)}">
    ${c.unread ? '<em class="imdot" aria-label="unread"></em>' : '<em class="imdot off"></em>'}${avatarHtml(c)}
    <span class="imrtxt"><span class="imrtop"><b>${esc(c.name)}</b>${c.pinned ? '<i class="imico" title="Pinned">📌</i>' : ''}${c.muted ? '<i class="imico" title="Muted">🔕</i>' : ''}<time>${esc(listTime(c.last?.at, now))}</time></span>
    <span class="imprev">${typing ? '<i class="imtyping-s">typing…</i>' : esc(preview(c.last))}</span></span></button>`;
}

function attachmentHtml(a) {
  const src = `/api/v1/imessage/attachments/${encodeURIComponent(a.guid)}`;
  const mime = a.mime || '';
  if (mime.startsWith('image/')) {
    const ratio = a.w && a.h ? ` style="aspect-ratio:${a.w}/${a.h}"` : '';
    return `<a class="imimg${a.sticker ? ' sticker' : ''}" href="${src}" target="_blank" rel="noopener" data-full="${src}"><img loading="lazy" alt="${esc(a.name)}" src="${src}?thumb=1"${ratio}></a>`;
  }
  if (mime.startsWith('video/')) return `<video class="imvid" controls playsinline preload="metadata" src="${src}"></video>`;
  if (mime.startsWith('audio/')) return `<audio class="imaud" controls preload="none" src="${src}"></audio><a class="imdl" href="${src}?dl=1">Download audio</a>`;
  return `<a class="imfile" href="${src}?dl=1" download="${esc(a.name)}"><b>${esc(a.name)}</b><s>${a.size ? fmtSize(a.size) : ''}</s></a>`;
}
const fmtSize = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1048576).toFixed(1)} MB`);

const EMOJI_BTN = '<button type="button" class="imemoji" data-emoji aria-label="Emoji" aria-haspopup="dialog" title="Emoji">🙂</button>';

/** The emoji popover (a bottom sheet on a phone): search, tone, category tabs, "Recently used", the grid. */
const emojiBtn = (it, tone) => `<button type="button" class="imemo-e" data-e="${esc(withTone(it, tone))}" title="${esc(it.name.split(' ').slice(0, 5).join(' '))}">${esc(withTone(it, tone))}</button>`;
/** The category sections (the ~1,800-button part). The view builds this once per skin tone and reuses the DOM. */
export const categoriesHtml = (tone = 0) => EMOJI_CATS.map((c) => `<section data-cat="${c.id}"><h4>${esc(c.label)}</h4><div class="imemo-grid">${byCategory(c.id).map((it) => emojiBtn(it, tone)).join('')}</div></section>`).join('');

/** `cached`: leave the category sections out; the caller puts its prebuilt DOM there. */
export function pickerHtml({ recents = [], tone = 0, q = '', cached = false } = {}) {
  const btn = (it) => emojiBtn(it, tone);
  const query = String(q).trim();
  let body;
  if (query) {
    const hits = searchEmoji(query);
    body = hits.length ? `<div class="imemo-grid">${hits.map(btn).join('')}</div>` : `<p class="imemo-none">No emoji match “${esc(query)}”.</p>`;
  } else {
    const rec = recents.length ? `<section data-cat="recent"><h4>Recently used</h4><div class="imemo-grid">${recents.map((e) => `<button type="button" class="imemo-e" data-e="${esc(e)}">${esc(e)}</button>`).join('')}</div></section>` : '';
    body = rec + (cached ? '' : categoriesHtml(tone));
  }
  const tabs = (recents.length ? [{ id: 'recent', icon: '🕘', label: 'Recently used' }] : []).concat(EMOJI_CATS)
    .map((c) => `<button type="button" class="imemo-tab" data-emocat="${c.id}" title="${esc(c.label)}" aria-label="${esc(c.label)}">${c.icon}</button>`).join('');
  const tones = TONES.map((t, i) => `<button type="button" class="imemo-tone t${i}${i === tone ? ' on' : ''}" data-tone="${i}" aria-label="${i ? `Skin tone ${i}` : 'Default skin tone'}" aria-pressed="${i === tone}"></button>`).join('');
  return `<div class="imemo-top"><input type="search" data-emosearch value="${esc(query)}" placeholder="Search emoji" autocomplete="off" spellcheck="false" aria-label="Search emoji"><span class="imemo-tones" role="group" aria-label="Skin tone">${tones}</span></div>
    ${query ? '' : `<div class="imemo-tabs">${tabs}</div>`}<div class="imemo-scroll" data-emoscroll>${body}</div>`;
}

/** The ":smi" suggestions above the composer. */
export function shortcodeHtml(items, sel = 0) {
  return items.map((it, i) => `<button type="button" role="option" class="imsc-i${i === sel ? ' sel' : ''}" data-scpick="${i}" aria-selected="${i === sel}"><span class="imsc-e">${esc(it.e)}</span><i>:${esc(it.alias[0] && it.alias[0].length < it.code.length ? it.alias[0] : it.code)}:</i></button>`).join('');
}

/** The "/smi" popup: emoji and name per row, up to 8 visible, the rest scrolls. */
export function slashHtml(items, sel = 0) {
  return items.map((it, i) => `<button type="button" role="option" class="imsc-i${i === sel ? ' sel' : ''}" data-scpick="${i}" aria-selected="${i === sel}"><span class="imsc-e">${esc(it.e)}</span><span class="imsc-n">${esc(it.name.split(' ').slice(0, 4).join(' '))}</span></button>`).join('');
}

export function messageHtml(m, o) {
  const { reactions, byGuid, group, last, privateApi } = o;
  const mine = m.from_me;
  const reacts = reactions.get(m.guid) || [];
  const quoted = m.reply_to ? byGuid.get(m.reply_to) : null;
  const body = m.unsent ? '<i class="imunsent">This message was unsent.</i>'
    : `${m.subject ? `<b class="imsubj">${esc(m.subject)}</b>` : ''}${m.text ? `<span class="imtext">${linkify(m.text)}</span>` : ''}`;
  let host = '';
  if (m.link && !m.unsent) { try { host = new URL(m.link).hostname.replace(/^www\./, ''); } catch { /* */ } }
  const big = !m.unsent && !m.subject ? emojiOnlyCount(m.text) : 0;   // 1-3 emoji only: drawn large, like iMessage
  const sender = group && !mine && o.showName ? `<span class="imwho">${esc(m.sender?.name || m.sender?.address || '')}</span>` : '';
  const myTap = reacts.find((r) => r.mine);
  const acts = m.unsent ? '' : `<span class="imacts" data-acts>
      ${privateApi ? `<button type="button" data-react="${esc(m.guid)}" class="${myTap ? 'on' : ''}" title="${myTap ? 'Your tapback (change or remove)' : 'React'}" aria-label="React" aria-haspopup="true">${myTap ? esc(TAP[myTap.type] || myTap.emoji || '☺') : '☺+'}</button><button type="button" data-reply="${esc(m.guid)}" title="Reply">↩</button>` : ''}
      ${m.text ? `<button type="button" data-copy="${esc(m.guid)}" title="Copy">⧉</button>` : ''}
      ${privateApi && mine && m.text && Date.now() - m.at < 15 * 60_000 ? `<button type="button" data-edit="${esc(m.guid)}" title="Edit">✎</button>` : ''}
      ${privateApi && mine && Date.now() - m.at < 2 * 60_000 ? `<button type="button" data-unsend="${esc(m.guid)}" title="Undo send">⌫</button>` : ''}
    </span>`;
  return `<div class="immsg ${mine ? 'me' : 'them'}${m.service === 'SMS' ? ' sms' : ''}${m.error ? ' err' : ''}" data-msg="${esc(m.guid)}">
    ${sender}
    ${quoted ? `<a class="imquote" data-jump="${esc(quoted.guid)}">↩ ${esc(quoted.from_me ? 'You' : (quoted.sender?.name || quoted.sender?.address || ''))}: ${esc(clip(quoted.text || preview(quoted), 90))}</a>` : m.reply_to ? '<span class="imquote">↩ Reply to an earlier message</span>' : ''}
    ${m.attachments?.length && !m.unsent ? `<div class="imatts">${m.attachments.map(attachmentHtml).join('')}</div>` : ''}
    ${body.trim() ? `<div class="imbubble${big ? ` imbig n${big}` : ''}">${body}${reacts.length ? `<span class="imreacts">${reacts.map((r) => `<i class="${r.mine ? 'mine' : ''}" title="${esc(r.who)}">${esc(r.emoji || TAP[r.type] || '?')}</i>`).join('')}</span>` : ''}</div>`
      : reacts.length ? `<span class="imreacts solo">${reacts.map((r) => `<i title="${esc(r.who)}">${esc(r.emoji || TAP[r.type] || '?')}</i>`).join('')}</span>` : ''}
    ${host ? `<a class="imlink" href="${esc(m.link)}" target="_blank" rel="noopener noreferrer"><b>${esc(host)}</b><s>${esc(m.link)}</s></a>` : ''}
    ${acts}
    <span class="imfoot">${m.edited_at && !m.unsent ? 'Edited · ' : ''}${last && mine ? `${esc(receipt(m))}${m.read_at ? ` ${esc(clock(m.read_at))}` : ''}` : m.error ? 'Not delivered' : ''}</span>
  </div>`;
}

/* ------------------------------------------------------------------- view */

/** Counters the tests read: how many times the grid DOM was built, and whether the idle warm-up ran. */
export const emojiStats = { builds: 0, warmed: false };

export function createIMessage({ host, api, apiJson, go, notifier = null }) {
  const S = {
    route: null, shown: false, chats: null, chatErr: null, status: null, typing: new Set(), open: null, compose: false,
    msgs: new Map(), more: new Map(), loading: false, older: false, threadErr: null, reply: null, edit: null, q: '', results: null,
    settings: null, settingsOpen: false, readNote: new Set(), readTimers: new Map(), dn: null, ws: null, wsTries: 0, wsTimer: 0, focusTimer: 0, typingSent: 0, typingStop: 0,
    recips: [], hits: null, hitErr: null, rows: [], sel: 0, expand: -1, toq: '', availMap: {}, sending: false, pickFor: null,
    staged: new Map(), attSeq: 0, uploading: false, emo: null, sc: null,
  };
  const root = () => host();
  const isWide = () => matchMedia('(min-width: 900px)').matches;
  const privateApi = () => !!S.status && S.status.private_api && S.status.helper;
  const cur = () => S.chats?.find((c) => c.guid === S.open) || null;

  /* ---- data */
  async function loadChats(fresh = false) {
    try {
      const d = await apiJson(`/api/v1/imessage/chats${fresh ? '?fresh=1' : ''}`);
      S.chats = d.chats; S.status = d.status; S.typing = new Set(d.typing || []); S.chatErr = null;
    } catch (e) {
      S.chatErr = await reasonOf(e, '/api/v1/imessage/chats');
    }
    paintList(); paintBanner();
  }
  async function reasonOf(e, path) {
    // apiJson throws "<path> → <status>"; ask the status for the plain reason.
    try { const s = await apiJson('/api/v1/imessage/status'); S.status = s.status; return s.status.reason || e.message; } catch { return e.message || String(e); }
  }
  async function loadThread(guid, before) {
    const enc = encodeURIComponent(guid);
    const r = await api(`/api/v1/imessage/chats/${enc}/messages?limit=50${before ? `&before=${before}` : ''}`);
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.reason || `could not load (${r.status})`);
    const list = S.msgs.get(guid) || [];
    const seen = new Set(list.map((m) => m.guid));
    for (const m of d.messages) if (!seen.has(m.guid)) list.push(m);
    list.sort((a, b) => a.at - b.at);
    S.msgs.set(guid, list);
    if (before || !S.more.has(guid)) S.more.set(guid, d.more);
  }
  async function openChat(guid) {
    S.threadErr = null;
    if (!S.msgs.has(guid)) {
      paintThread();
      try { await loadThread(guid); } catch (e) { S.threadErr = e.message; }
    } else {
      loadThread(guid).then(() => S.open === guid && paintThread()).catch(() => {});
    }
    if (S.open !== guid) return;
    paintThread(true);
    markRead();
  }
  /** casa's own mark is immediate; telling the Mac (which clears the iPhone's notification) is debounced per chat. When the Mac
   *  could not be told, the thread says so (readNote): never a silent success. */
  function markRead() {
    const c = cur();
    if (!c || !S.shown || document.visibilityState !== 'visible') return;
    if (c.unread) { c.unread = false; paintList(); }
    const guid = c.guid;
    clearTimeout(S.readTimers.get(guid));
    S.readTimers.set(guid, setTimeout(async () => {
      S.readTimers.delete(guid);
      try {
        const r = await (await api(`/api/v1/imessage/chats/${encodeURIComponent(guid)}/read`, { method: 'POST', body: '{}' })).json();
        if (r.remote !== true) S.readNote.add(guid); else S.readNote.delete(guid);
      } catch { S.readNote.add(guid); }
      paintReadNote();
    }, 600));
  }
  function paintReadNote() {
    const el = root()?.querySelector('[data-readnote]');
    if (!el) return;
    el.innerHTML = S.open && S.readNote.has(S.open)
      ? '<div class="imreadnote" role="status">Marked read in Casa only: turn on Private API to clear iPhone notifications</div>' : '';
  }

  /* ---- live socket */
  function connect() {
    if (S.ws || !S.shown) return;
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    let ws;
    try { ws = new WebSocket(`${proto}//${location.host}/api/v1/imessage/stream`); } catch { return retry(); }
    S.ws = ws;
    ws.onopen = () => { S.wsTries = 0; focus(); if (S.chats) { loadChats(); if (S.open) loadThread(S.open).then(() => paintThread()).catch(() => {}); } };
    ws.onmessage = (ev) => { try { frame(JSON.parse(ev.data)); } catch { /* */ } };
    ws.onclose = () => { if (S.ws === ws) S.ws = null; retry(); };
    ws.onerror = () => { try { ws.close(); } catch { /* */ } };
  }
  function retry() {
    clearTimeout(S.wsTimer);
    if (!S.shown) return;
    const wait = Math.min(30_000, 1000 * 2 ** S.wsTries++);
    S.wsTimer = setTimeout(connect, wait);
  }
  function focus() {
    const visible = S.shown && document.visibilityState === 'visible';
    if (S.ws?.readyState === 1) S.ws.send(JSON.stringify({ type: 'focus', visible }));
  }
  function frame(f) {
    if (f.type === 'status') { S.status = f.status; paintBanner(); return; }
    if (f.type === 'typing_all') { S.typing = new Set(f.chats); paintList(); return; }
    if (f.type === 'typing') { if (f.on) S.typing.add(f.chat); else S.typing.delete(f.chat); paintList(); if (f.chat === S.open) paintTyping(); return; }
    if (f.type === 'refresh') { loadChats(); if (S.open) loadThread(S.open).then(() => paintThread()).catch(() => {}); return; }
    if (f.type === 'read') { const c = S.chats?.find((x) => x.guid === f.chat); if (c) { c.unread = false; paintList(); } return; }
    if (f.type === 'chatpref') { const c = S.chats?.find((x) => x.guid === f.chat); if (c) { c.pinned = f.pinned; c.muted = f.muted; sortChats(); paintList(); paintHead(); } return; }
    if (f.type === 'message' || f.type === 'updated' || f.type === 'send_error') {
      const m = f.message;
      const guid = m.chat || f.chat?.guid;
      if (guid && S.msgs.has(guid)) {
        const list = S.msgs.get(guid);
        const i = list.findIndex((x) => x.guid === m.guid);
        if (i >= 0) list[i] = { ...list[i], ...m }; else if (f.type !== 'updated') { list.push(m); list.sort((a, b) => a.at - b.at); }
      }
      if (f.type === 'message' && guid) {
        S.typing.delete(guid);
        let c = S.chats?.find((x) => x.guid === guid);
        if (!c && f.chat) { c = f.chat; S.chats?.push(c); }
        if (c) {
          if (!c.last || m.at >= c.last.at) c.last = m;
          c.unread = !m.from_me && m.kind !== 'event' && !(guid === S.open && S.shown && document.visibilityState === 'visible');
          sortChats();
        } else if (S.chats) loadChats();
      }
      paintList();
      if (guid === S.open) { paintThread(); if (f.type === 'message' && !m.from_me) markRead(); }
    }
  }
  const sortChats = () => S.chats?.sort((a, b) => Number(b.pinned) - Number(a.pinned) || (b.last?.at ?? 0) - (a.last?.at ?? 0));

  /* ---- paint */
  function frameHtml() {
    return `<div class="imwrap">
      <aside class="imlist">
        <div class="imlhead"><h1>Messages</h1>
          <button type="button" class="imbtn" data-settings title="Notification settings">⚙︎</button>
          <button type="button" class="imbtn" data-new title="New message (⌘N)">✎</button></div>
        <div class="imsearch"><input type="search" placeholder="Search" data-q aria-label="Search conversations and messages" autocomplete="off"></div>
        <div data-banner></div><div data-settingsbox></div>
        <div class="imrows" data-rows></div>
      </aside>
      <section class="imthread" data-thread></section>
    </div>`;
  }
  function paintBanner() {
    const b = root()?.querySelector('[data-banner]');
    if (b) b.innerHTML = bannerHtml(S.status);
    paintComposerState();
  }
  function paintList() {
    const el = root()?.querySelector('[data-rows]');
    if (!el) return;
    if (S.chatErr && !S.chats) { el.innerHTML = `<div class="imerr"><p>${esc(S.chatErr)}</p><button type="button" data-retry>Retry</button></div>`; return; }
    if (!S.chats) { el.innerHTML = '<p class="imempty">Loading conversations…</p>'; return; }
    const q = S.q.trim().toLowerCase();
    const list = q ? S.chats.filter((c) => c.name.toLowerCase().includes(q) || c.participants.some((p) => p.address.toLowerCase().includes(q))) : S.chats;
    const now = Date.now();
    let html = list.map((c) => chatRowHtml(c, { open: S.open, typing: S.typing.has(c.guid), now })).join('');
    if (q && S.results) {
      html += `<h3 class="imsec">Messages</h3>` + (S.results.length ? S.results.map((m) => {
        const c = S.chats.find((x) => x.guid === m.chat);
        return `<button type="button" class="imrow hit" data-chat="${esc(m.chat || '')}">${avatarHtml(c || { name: m.sender?.name || '?' }, 36)}<span class="imrtxt"><span class="imrtop"><b>${esc(c?.name || m.sender?.name || m.sender?.address || '')}</b><time>${esc(listTime(m.at, now))}</time></span><span class="imprev">${esc(m.text)}</span></span></button>`;
      }).join('') : '<p class="imempty">No messages match.</p>');
    }
    if (!list.length && !q) html = '<p class="imempty">No conversations yet.</p>';
    el.innerHTML = html;
  }
  function paintSettings() {
    const el = root()?.querySelector('[data-settingsbox]');
    if (!el) return;
    if (!S.settingsOpen || !S.settings) { el.innerHTML = ''; return; }
    const d = notifier?.settings();
    const perm = notifier?.permission();
    const dn = !notifier ? '' : perm === 'unsupported' ? '<p>This browser cannot show desktop notifications.</p>'
      : perm === 'denied' ? '<p><b>Desktop notifications are blocked</b> for this site: allow them in the browser\'s site settings (lock icon in the address bar), then reload.</p>'
      : !(d.enabled && perm === 'granted') ? '<button type="button" class="imbtn" data-dn-enable>Enable desktop notifications</button>'
      : `<label><input type="checkbox" data-dn="enabled" checked> Desktop notifications on</label>
         <label><input type="checkbox" data-dn="hideText" ${d.hideText ? 'checked' : ''}> Hide message text on this computer</label>
         <label><input type="checkbox" data-dn="sound" ${d.sound ? 'checked' : ''}> Play a sound</label>`;
    el.innerHTML = `<div class="imsettings">
      ${notifier ? `<b>Desktop notifications (this browser)</b>${dn}<p>Shown only while casa is open in this browser (a background tab is fine), never for muted chats, and not while Messages is open and focused.${S.dnMsg ? ` <b>${esc(S.dnMsg)}</b>` : ''}</p>` : ''}
      <b>Phone</b>
      <label><input type="checkbox" data-set="push" ${S.settings.push ? 'checked' : ''}> Push new messages to my phone (off by default: the iPhone already notifies you)</label>
      <label><input type="checkbox" data-set="hide_text" ${S.settings.hide_text ? 'checked' : ''}> Hide message text in phone push</label></div>`;
  }
  function paintHead() {
    const el = root()?.querySelector('[data-head]');
    const c = cur();
    if (!el || !c) return;
    el.innerHTML = `<button type="button" class="imback" data-back aria-label="Back">‹</button>${avatarHtml(c, 34)}
      <span class="imhname"><b>${esc(c.name)}</b><s>${c.is_group ? `${c.participants.length} people · ` : ''}${esc(c.service === 'SMS' ? 'Text Message' : 'iMessage')}</s></span>
      <button type="button" class="imbtn${c.pinned ? ' on' : ''}" data-pin title="${c.pinned ? 'Unpin' : 'Pin'}">📌</button>
      <button type="button" class="imbtn${c.muted ? ' on' : ''}" data-mute title="${c.muted ? 'Unmute' : 'Mute notifications'}">${c.muted ? '🔕' : '🔔'}</button>`;
  }
  function paintThread(toBottom = false) {
    const el = root()?.querySelector('[data-thread]');
    if (!el) return;
    root().querySelector('.imwrap')?.classList.toggle('has-thread', !!(S.open || S.compose));
    if (S.compose) return paintCompose(el);
    if (!S.open) { el.innerHTML = '<p class="imempty big">Choose a conversation</p>'; return; }
    const c = cur() || { guid: S.open, name: S.open, participants: [], service: S.open.startsWith('SMS') ? 'SMS' : 'iMessage' };
    if (!el.querySelector('[data-scroll]') || el.dataset.chat !== S.open) {
      el.dataset.chat = S.open;
      el.innerHTML = `<header class="imhead" data-head></header>
        <div data-readnote></div>
        <div class="imscroll" data-scroll><div class="imolder" data-olderbox></div><div class="immsgs" data-msgs></div><div data-typing></div></div>
        <div class="imdrop" data-drop hidden>Drop to attach</div>
        <form class="imcompose" data-compose>
          <div class="imreplybox" data-replybox></div>
          <div class="imtray" data-tray></div>
          <div class="imcrow">
            <label class="imattach" title="Attach"><input type="file" multiple data-file hidden>＋</label>
            <textarea rows="1" data-text placeholder="${c.service === 'SMS' ? 'Text Message' : 'iMessage'}" enterkeyhint="send"></textarea>
            ${EMOJI_BTN}
            <button type="submit" class="imsend${c.service === 'SMS' ? ' sms' : ''}" data-send aria-label="Send">↑</button>
          </div>
        </form>`;
      S.reply = null; S.edit = null; closeEmoji(false); S.sc = null;
      toBottom = true;
    }
    paintHead(); paintReadNote(); paintTray();
    const box = el.querySelector('[data-msgs]');
    const sc = el.querySelector('[data-scroll]');
    const fromBottom = sc.scrollHeight - sc.scrollTop - sc.clientHeight;
    if (S.threadErr && !S.msgs.has(S.open)) { box.innerHTML = `<div class="imerr"><p>${esc(S.threadErr)}</p><button type="button" data-retrythread>Retry</button></div>`; return; }
    const msgs = S.msgs.get(S.open);
    if (!msgs) { box.innerHTML = '<p class="imempty">Loading…</p>'; return; }
    const reactions = foldReactions(msgs);
    const byGuid = new Map(msgs.map((m) => [m.guid, m]));
    const rows = threadRows(msgs);
    const lastMine = [...msgs].reverse().find((m) => m.from_me && m.kind === 'message');
    const now = Date.now();
    let prevSender = null;
    const keep = new Map([...box.children].map((n) => [n.dataset.key, n]));
    const order = [];
    for (const r of rows) {
      let html;
      if (r.kind === 'day') { html = `<div class="imday">${esc(dayLabel(r.at, now))} <s>${esc(clock(r.at))}</s></div>`; prevSender = null; }
      else if (r.kind === 'event') { html = `<div class="imevent">${esc(r.m.text)}</div>`; prevSender = null; }
      else {
        const who = r.m.from_me ? 'me' : r.m.sender?.address;
        html = messageHtml(r.m, { reactions, byGuid, group: c.is_group, last: r.m === lastMine, privateApi: privateApi(), showName: who !== prevSender });
        prevSender = who;
      }
      let n = keep.get(r.key);
      if (!n || n._html !== html) {
        const t = document.createElement('template');
        t.innerHTML = html.trim();
        const fresh = t.content.firstElementChild;
        fresh.dataset.key = r.key;
        fresh._html = html;
        if (n) n.replaceWith(fresh);
        n = fresh;
      }
      keep.delete(r.key);
      order.push(n);
    }
    for (const n of keep.values()) n.remove();
    let ref = box.firstChild;
    for (const n of order) { if (n !== ref) box.insertBefore(n, ref); ref = n.nextSibling; }
    const ob = el.querySelector('[data-olderbox]');
    ob.innerHTML = S.more.get(S.open) ? (S.older ? '<span>Loading earlier messages…</span>' : '<button type="button" data-older>Load earlier messages</button>') : (msgs.length ? '<span>Beginning of the conversation</span>' : '<span>No messages yet</span>');
    paintTyping();
    paintReply();
    paintComposerState();
    if (toBottom || fromBottom < 80) { sc.scrollTop = sc.scrollHeight; S.stick = true; }
    else if (S.keepFromBottom != null) { sc.scrollTop = sc.scrollHeight - sc.clientHeight - S.keepFromBottom; S.keepFromBottom = null; }
  }
  function paintTyping() {
    const el = root()?.querySelector('[data-typing]');
    if (el) el.innerHTML = S.typing.has(S.open) ? '<div class="immsg them"><div class="imbubble imdots"><i></i><i></i><i></i></div></div>' : '';
  }
  function paintReply() {
    const el = root()?.querySelector('[data-replybox]');
    if (!el) return;
    const m = S.reply ? S.msgs.get(S.open)?.find((x) => x.guid === S.reply) : S.edit ? S.msgs.get(S.open)?.find((x) => x.guid === S.edit) : null;
    el.innerHTML = m ? `<span>${S.edit ? 'Editing' : `Replying to ${esc(m.from_me ? 'yourself' : (m.sender?.name || m.sender?.address || ''))}`}: ${esc(clip(m.text || preview(m), 80))}</span><button type="button" data-cancelreply aria-label="Cancel">✕</button>` : '';
  }
  function paintComposerState() {
    const btn = root()?.querySelector('[data-send]');
    const s = S.status;
    const down = !s || ['not_configured', 'unreachable', 'auth_failed'].includes(s.state);
    const ta = root()?.querySelector('[data-text]');
    if (btn) btn.disabled = down || S.sending || S.uploading || !canSend(ta?.value, S.staged.get(S.open));
  }
  /* ---- staged attachments: pasted / dropped / picked files wait in a tray above the input */
  const thumbs = new Map();
  const thumbOf = (it) => { let u = thumbs.get(it.id); if (!u) { u = URL.createObjectURL(it.file); thumbs.set(it.id, u); } return u; };
  const dropThumb = (id) => { const u = thumbs.get(id); if (u) { URL.revokeObjectURL(u); thumbs.delete(id); } };
  function paintTray() {
    const tray = root()?.querySelector('[data-tray]');
    if (tray) tray.innerHTML = trayHtml(S.staged.get(S.open) || [], thumbOf);
    paintComposerState();
  }
  function stage(files) {
    const guid = S.open;
    if (!guid || !files.length) return;
    S.staged.set(guid, [...(S.staged.get(guid) || []), ...stageFiles(files, () => ++S.attSeq)]);
    paintTray();
    root()?.querySelector('[data-text]')?.focus();
  }
  function unstage(guid, id) {
    const list = (S.staged.get(guid) || []).filter((x) => x.id !== id);
    if (list.length) S.staged.set(guid, list); else S.staged.delete(guid);
    dropThumb(id);
    if (guid === S.open) paintTray();
  }
  // Uploads one tray entry. Success removes it; failure keeps it staged with the reason.
  async function uploadOne(guid, it) {
    it.state = 'sending'; it.err = ''; if (guid === S.open) paintTray();
    try {
      const r = await api(`/api/v1/imessage/chats/${encodeURIComponent(guid)}/attachment?name=${encodeURIComponent(it.name)}`, { method: 'POST', body: it.file, headers: { 'content-type': it.mime || 'application/octet-stream' } });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(r.status === 413 ? 'Too big for the Mac to take. Remove it and send something smaller.' : d.reason || `Upload failed (${r.status})`);
      const list = S.msgs.get(guid) || [];
      if (d.message?.guid && !list.some((m) => m.guid === d.message.guid)) { list.push(d.message); S.msgs.set(guid, list); }
      const c = S.chats?.find((x) => x.guid === guid); if (c && d.message?.guid) { c.last = d.message; sortChats(); paintList(); }
      unstage(guid, it.id);
      if (guid === S.open) paintThread(true);
      return true;
    } catch (e) {
      it.state = 'error'; it.err = `Not sent: ${e.message}`;
      if (guid === S.open) paintTray();
      return false;
    }
  }
  async function retryOne(id) {
    const guid = S.open, it = (S.staged.get(guid) || []).find((x) => x.id === id);
    if (!it || S.uploading || it.fatal) return;
    S.uploading = true; paintComposerState();
    try { await uploadOne(guid, it); } finally { S.uploading = false; paintComposerState(); }
  }
  // Send: attachments first (in order), then the typed text as its own message right
  // after (iMessage through BlueBubbles has no true captions). Stops at the first failure.
  async function sendStaged(ta) {
    const guid = S.open, items = (S.staged.get(guid) || []).slice();
    if (S.uploading || S.sending) return;
    S.uploading = true; paintComposerState();
    try {
      for (const it of items) { if (it.fatal) { it.state = 'error'; paintTray(); return; } if (!(await uploadOne(guid, it))) return; }
    } finally { S.uploading = false; paintComposerState(); }
    const text = ta.value;
    if (!text.trim()) return;
    ta.value = ''; grow(ta); paintComposerState();
    if (!(await send(text)) && !ta.value && !S.edit) { ta.value = text; grow(ta); paintComposerState(); }
  }

  /* ---- new conversation */
  // The shell is built once; typing only repaints chips and the result list, so the
  // input keeps focus and text.
  const addrKey = (a) => String(a).includes('@') ? String(a).toLowerCase() : String(a).replace(/\D/g, '').slice(-10);
  const availOf = (r) => S.availMap[addrKey(r.address)] ?? null;
  function sendService() { return S.recips.length && S.recips.every((r) => availOf(r) === 'SMS') ? 'SMS' : 'iMessage'; }
  function paintCompose(el) {
    if (el.dataset.chat !== '__new') {
      el.dataset.chat = '__new'; closeEmoji(false); S.sc = null;
      el.innerHTML = `<header class="imhead imnewhead"><button type="button" class="imcancel" data-back>Cancel</button><span class="imhname"><b>New message</b></span><span class="imhsp"></span></header>
        <div class="imto" data-toRow><label for="imto-in">To:</label><span class="imchips" data-chips></span>
          <input id="imto-in" data-to placeholder="Name, number or email" autocomplete="off" spellcheck="false" aria-label="Recipient"></div>
        <div class="imfound" data-found role="listbox"></div>
        <div class="imspacer"></div>
        <form class="imcompose" data-newform><div class="imcrow"><textarea rows="1" data-newtext placeholder="Message"></textarea>${EMOJI_BTN}<button type="submit" class="imsend" data-send aria-label="Send">↑</button></div></form>`;
      el.querySelector('[data-to]')?.focus();
      loadHits('');
    }
    paintChips(); paintFound();
  }
  function paintChips() {
    const c = root()?.querySelector('[data-chips]'); if (!c) return;
    c.innerHTML = S.recips.map((r, i) => `<em class="imchip ${availOf(r) === 'SMS' ? 'sms' : ''}" title="${esc(r.address)}"><i class="imcdot"></i>${esc(r.name || r.address)}<button type="button" data-unrecip="${i}" aria-label="Remove ${esc(r.name || r.address)}">✕</button></em>`).join('');
    const send = root().querySelector('[data-send]'); if (send) send.classList.toggle('sms', sendService() === 'SMS');
  }
  const pill = (r) => { const a = availOf(r); return a ? `<i class="imsvc ${a === 'SMS' ? 'sms' : ''}">${a}</i>` : ''; };
  function paintFound() {
    const f = root()?.querySelector('[data-found]'); if (!f) return;
    const q = S.toq.trim();
    const rows = S.rows = buildRows(S.hits || [], q, S.recips, S.expand);
    if (S.hitErr) { f.innerHTML = `<div class="imerr"><p>Could not load contacts: ${esc(S.hitErr)}</p><button type="button" data-retryfind>Retry</button></div>`; return; }
    if (S.hits === null) { f.innerHTML = '<p class="imempty">Loading contacts…</p>'; return; }
    if (!rows.length) { f.innerHTML = `<p class="imempty">${q ? `No contacts match “${esc(q)}”.<br>Type a full number or email to message someone new.` : 'No recent conversations. Type a name, number or email.'}</p>`; return; }
    S.sel = Math.max(0, Math.min(S.sel, rows.length - 1));
    let html = q ? '' : '<div class="imsec">Recent</div>';
    rows.forEach((r, i) => {
      const on = i === S.sel ? ' sel' : '';
      if (r.type === 'raw') {
        html += `<button type="button" role="option" class="imfrow raw${on}" data-pickrow="${i}"><span class="imav" style="--s:38px;--h:${hueOf(r.address)}">＋</span><span class="imftxt"><b>Send to ${esc(r.address)}</b><s>${r.address.includes('@') ? 'Email' : 'Number'}</s></span>${pill(r)}</button>`;
      } else if (r.type === 'addr') {
        html += `<button type="button" role="option" class="imfrow sub${on}" data-pickrow="${i}"><span class="imftxt"><b>${hl(r.address, q)}</b><s>${esc(r.label || (r.kind === 'email' ? 'email' : 'phone'))}</s></span>${pill(r)}</button>`;
      } else {
        const a = r.hit.addresses;
        const secondary = a.length > 1 ? `${a.length} ways to reach · choose` : `${esc(a[0].address)}${a[0].label ? ` · ${esc(a[0].label)}` : ''}`;
        html += `<button type="button" role="option" class="imfrow${on}${r.open ? ' open' : ''}" data-pickrow="${i}"><span class="imav" style="--s:38px;--h:${hueOf(a[0].address)}">${esc(initials(r.hit.name))}</span><span class="imftxt"><b>${hl(r.hit.name, q)}</b><s>${secondary}</s></span>${a.length > 1 ? `<i class="imchev">${r.open ? '▾' : '▸'}</i>` : pill({ address: a[0].address })}</button>`;
      }
    });
    f.innerHTML = html;
    f.querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
    // Availability for the typed number/email and each single-address row on screen.
    for (const r of rows) { if (r.type === 'raw') checkAvail(r.address); else if (r.type === 'contact' && r.hit.addresses.length === 1) checkAvail(r.hit.addresses[0].address); else if (r.type === 'addr') checkAvail(r.address); }
  }
  const inflight = new Set();
  async function checkAvail(address) {
    const k = addrKey(address);
    if (k in S.availMap || inflight.has(k) || inflight.size > 6) return;
    inflight.add(k);
    try { const a = await apiJson(`/api/v1/imessage/availability?address=${encodeURIComponent(address)}`); S.availMap[k] = a.imessage === false ? 'SMS' : a.imessage ? 'iMessage' : null; }
    catch { /* unknown stays blank */ } finally { inflight.delete(k); }
    if (S.compose) { paintChips(); paintFound(); }
  }
  let findTimer = 0, findSeq = 0;
  function loadHits(q, fresh = false) {
    clearTimeout(findTimer);
    findTimer = setTimeout(async () => {
      const seq = ++findSeq;
      try {
        const d = await apiJson(`/api/v1/imessage/contacts?q=${encodeURIComponent(q)}${fresh ? '&fresh=1' : ''}`);
        if (seq !== findSeq) return;
        S.hits = d.contacts; S.hitErr = null;
      } catch (e) { if (seq !== findSeq) return; S.hits = []; S.hitErr = e.message || 'failed'; }
      S.sel = 0; S.expand = -1;
      if (S.compose) paintFound();
    }, q ? 120 : 0);
  }
  function addRecip(r) {
    if (S.recips.some((x) => addrKey(x.address) === addrKey(r.address))) return;
    S.recips.push({ name: r.name || null, address: r.address });
    const to = root()?.querySelector('[data-to]'); if (to) { to.value = ''; to.focus(); }
    S.toq = ''; S.expand = -1; S.sel = 0; S.hits = null; paintChips(); paintFound(); loadHits('');
    checkAvail(r.address);
  }
  function pickRow(i) {
    const r = S.rows?.[i]; if (!r) return;
    if (r.type === 'raw') return addRecip({ name: null, address: r.address });
    if (r.type === 'addr') return addRecip({ name: r.name, address: r.address });
    if (r.hit.addresses.length === 1) return addRecip({ name: r.hit.name, address: r.hit.addresses[0].address });
    S.expand = S.expand === r.idx ? -1 : r.idx; paintFound();
  }
  function composeKey(ev, to) {
    const n = S.rows?.length || 0;
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') { ev.preventDefault(); if (n) { S.sel = (S.sel + (ev.key === 'ArrowDown' ? 1 : -1) + n) % n; paintFound(); } return; }
    if (ev.key === 'Enter' || ev.key === ',' || ev.key === 'Tab' && to.value.trim()) {
      if (!to.value.trim()) { if (ev.key === 'Enter' && S.recips.length) root().querySelector('[data-newtext]')?.focus(); return; }
      ev.preventDefault();
      if (n) pickRow(S.sel); else if (looksLikeAddress(to.value)) addRecip({ name: null, address: to.value.trim().replace(/,$/, '') });
      return;
    }
    if (ev.key === 'Backspace' && !to.value && S.recips.length) { S.recips.pop(); paintChips(); return; }
    if (ev.key === 'Escape') { ev.preventDefault(); if (to.value) { to.value = ''; S.toq = ''; loadHits(''); } else go('imessage'); }
  }

  /* ---- actions */
  async function post(path, body, method = 'POST') {
    const r = await api(path, { method, body: JSON.stringify(body ?? {}) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.reason || `${r.status}`);
    return d;
  }
  function toast(msg, ms = 4200) {
    const el = root()?.querySelector('[data-thread]') || root();
    const t = document.createElement('div');
    t.className = 'imtoast'; t.textContent = msg;
    el?.appendChild(t);
    setTimeout(() => t.remove(), ms);
  }
  async function send(text) {
    const guid = S.open;
    if (!guid || S.sending) return;
    if (S.edit) {
      const id = S.edit; S.edit = null; paintReply();
      try { await post(`/api/v1/imessage/messages/${encodeURIComponent(id)}/edit`, { text }); } catch (e) { toast(`Not edited: ${e.message}`); }
      return;
    }
    S.sending = true; paintComposerState();
    const reply = S.reply; S.reply = null; paintReply();
    try {
      const d = await post(`/api/v1/imessage/chats/${encodeURIComponent(guid)}/send`, { text, reply_to: reply || undefined });
      const list = S.msgs.get(guid) || [];
      if (d.message?.guid && !list.some((m) => m.guid === d.message.guid)) { list.push(d.message); S.msgs.set(guid, list); }
      const c = cur(); if (c && d.message?.guid) { c.last = d.message; sortChats(); paintList(); }
      paintThread(true);
      return true;
    } catch (e) { toast(`Not sent: ${e.message}`, 9000); return false; } finally { S.sending = false; paintComposerState(); typingOff(); }
  }
  function typingOn() {
    if (!S.open || !privateApi()) return;
    const now = Date.now();
    clearTimeout(S.typingStop);
    S.typingStop = setTimeout(typingOff, 4000);
    if (now - S.typingSent < 5000) return;
    S.typingSent = now;
    post(`/api/v1/imessage/chats/${encodeURIComponent(S.open)}/typing`, { on: true }).catch(() => {});
  }
  function typingOff() {
    clearTimeout(S.typingStop);
    if (!S.typingSent || !S.open) return;
    S.typingSent = 0;
    post(`/api/v1/imessage/chats/${encodeURIComponent(S.open)}/typing`, { on: false }).catch(() => {});
  }
  function pickTapback(guid, anchor) {
    const was = root().querySelector('.impick');
    was?.remove();
    if (was && was.dataset.for === guid && anchor.matches?.('[data-react]')) return;   // the react button again closes the row
    const mine = foldReactions(S.msgs.get(S.open) || []).get(guid)?.find((r) => r.mine)?.type;
    const p = document.createElement('div');
    p.className = 'impick'; p.dataset.for = guid;
    p.innerHTML = TAPBACKS.map(([t, e]) => `<button type="button" data-tap="${t}" class="${t === mine ? 'on' : ''}" aria-label="${t}">${e}</button>`).join('');
    p.onclick = async (ev) => {
      const b = ev.target.closest('[data-tap]');
      if (!b) return;
      p.remove();
      try { await post(`/api/v1/imessage/chats/${encodeURIComponent(S.open)}/react`, { target: guid, type: b.dataset.tap, remove: b.dataset.tap === mine }); } catch (e) { toast(`Tapback not sent: ${e.message}`); }
    };
    anchor.closest('.immsg').appendChild(p);
  }

  /* ---- emoji picker and :shortcodes */
  const store = () => { try { return localStorage; } catch { return null; } };
  const savedTone = () => { const n = Number(store()?.getItem(TONE_KEY)); return n >= 0 && n <= 5 ? n : 0; };
  const composerOf = (node) => node?.closest('form')?.querySelector('[data-text],[data-newtext]');
  function closeEmoji(refocus = true) {
    const e = S.emo; if (!e) return;
    document.removeEventListener('pointerdown', e.away, true);
    e.box.remove(); S.emo = null;
    if (refocus && e.ta.isConnected) e.ta.focus({ preventScroll: true });
  }
  /** The category sections as live DOM, built once per skin tone and reused by every open (a re-parent, not a rebuild). */
  const browse = new Map();
  function browseEl(tone) {
    let el = browse.get(tone);
    if (!el) { el = document.createElement('div'); el.dataset.browse = ''; el.innerHTML = categoriesHtml(tone); browse.set(tone, el); emojiStats.builds++; }
    return el;
  }
  /** After the view first renders, when the browser is idle: parse the data, build the search index and the grid, so the first open is instant. */
  function warmEmoji() {
    const go = () => { try { allEmoji(); searchEmoji('a', 1); browseEl(savedTone()); emojiStats.warmed = true; } catch { /* the first open builds it instead */ } };
    (typeof requestIdleCallback === 'function' ? requestIdleCallback : (f) => setTimeout(f, 300))(go, { timeout: 2000 });
  }
  function paintEmoji() {
    const e = S.emo; if (!e) return;
    const keep = e.box.querySelector('[data-emosearch]')?.matches(':focus');
    const pos = e.box.querySelector('[data-emoscroll]')?.scrollTop || 0;
    const q = String(e.q).trim();
    e.box.innerHTML = pickerHtml({ recents: loadRecents(store()), tone: e.tone, q: e.q, cached: !q });
    if (!q) e.box.querySelector('[data-emoscroll]')?.appendChild(browseEl(e.tone));
    const inp = e.box.querySelector('[data-emosearch]');
    if (keep && inp) { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); }
    const sc = e.box.querySelector('[data-emoscroll]'); if (sc) sc.scrollTop = pos;
  }
  function openEmoji(btn) {
    const ta = composerOf(btn); if (!ta) return;
    if (S.emo) { const same = S.emo.ta === ta; closeEmoji(false); if (same) { ta.focus(); return; } }
    closeShortcode();
    const form = ta.closest('form');
    const box = document.createElement('div');
    box.className = 'imemo'; box.setAttribute('role', 'dialog'); box.setAttribute('aria-label', 'Emoji'); box.dataset.emo = '';
    const away = (ev) => { if (!ev.target.closest?.('[data-emo],[data-emoji]')) closeEmoji(false); };
    S.emo = { ta, box, tone: savedTone(), q: '', away };
    form.appendChild(box);
    paintEmoji();
    document.addEventListener('pointerdown', away, true);
    box.querySelector('[data-emosearch]')?.focus({ preventScroll: true });
  }
  /** Insert at the caret (or over the selection), keep the textarea focused, tell the page it changed. */
  function putEmoji(ta, str) {
    if (!ta?.isConnected) return;
    const { value, caret } = insertAt(ta.value, ta.selectionStart, ta.selectionEnd, str);
    ta.value = value;
    ta.focus({ preventScroll: true });
    ta.setSelectionRange(caret, caret);
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  }
  function emojiClick(t) {
    const e = S.emo; if (!e) return false;
    const pick = t.closest('[data-e]');
    if (pick) { pushRecent(store(), pick.dataset.e); const ta = e.ta; closeEmoji(false); putEmoji(ta, pick.dataset.e); return true; }
    const tone = t.closest('[data-tone]');
    if (tone) { e.tone = Number(tone.dataset.tone); try { store()?.setItem(TONE_KEY, String(e.tone)); } catch { /* not saved */ } paintEmoji(); return true; }
    const cat = t.closest('[data-emocat]');
    if (cat) { const sec = e.box.querySelector(`[data-cat="${cat.dataset.emocat}"]`), sc = e.box.querySelector('[data-emoscroll]'); if (sec && sc) sc.scrollTop = sec.offsetTop - sc.offsetTop; return true; }
    return !!t.closest('[data-emo]');
  }
  function closeShortcode() { if (S.sc) { S.sc.box.remove(); S.sc = null; } }
  /** "/" needs a real keyboard: on a touch phone Enter is a newline and there is no Tab, so only ":" and the 🙂 button apply there. */
  const slashOk = () => { try { return matchMedia('(pointer: fine)').matches; } catch { return true; } };
  /** The caret's x inside the textarea (a hidden mirror of its text up to the caret), so the popup sits at the caret. */
  function caretLeft(ta) {
    const cs = getComputedStyle(ta), m = document.createElement('div');
    for (const k of ['fontFamily', 'fontSize', 'fontWeight', 'letterSpacing', 'textTransform', 'paddingLeft', 'paddingRight', 'borderLeftWidth', 'borderRightWidth', 'boxSizing', 'tabSize']) m.style[k] = cs[k];
    Object.assign(m.style, { position: 'absolute', visibility: 'hidden', whiteSpace: 'pre-wrap', wordWrap: 'break-word', width: `${ta.clientWidth}px`, top: '0', left: '0' });
    m.textContent = ta.value.slice(0, ta.selectionStart);
    const mark = document.createElement('span'); mark.textContent = '\u200b'; m.appendChild(mark);
    ta.parentNode.appendChild(m);
    const x = mark.offsetLeft; m.remove();
    return x;
  }
  function placeSlash(c) {
    const form = c.ta.closest('form'); if (!form) return;
    const f = form.getBoundingClientRect(), t = c.ta.getBoundingClientRect();
    const w = c.box.offsetWidth || 260;
    const left = Math.max(8, Math.min(t.left - f.left + caretLeft(c.ta) - c.ta.scrollLeft, f.width - w - 8));
    c.box.style.left = `${left}px`;
  }
  function updateShortcode(ta) {
    const caret = ta.selectionStart === ta.selectionEnd ? ta.selectionStart : null;
    let kind = 'colon', hit = caret == null ? null : (slashOk() ? slashAt(ta.value, caret) : null);
    if (hit) kind = 'slash'; else hit = caret == null ? null : shortcodeAt(ta.value, caret);
    // Esc on a token keeps it dismissed until the caret leaves that token
    if (hit && S.scOff && S.scOff.ta === ta && S.scOff.start === hit.start && S.scOff.kind === kind) { closeShortcode(); return; }
    if (!hit) S.scOff = null;
    const items = !hit ? [] : kind === 'slash' ? slashMatches(hit.query, loadRecents(store())) : shortcodeMatches(hit.query);
    if (!items.length) { closeShortcode(); return; }
    if (S.sc && (S.sc.ta !== ta || S.sc.kind !== kind)) closeShortcode();
    if (!S.sc) {
      const box = document.createElement('div');
      box.className = kind === 'slash' ? 'imsc imsc-slash' : 'imsc'; box.setAttribute('role', 'listbox'); box.setAttribute('aria-label', 'Emoji suggestions'); box.dataset.sc = '';
      ta.closest('form').appendChild(box);
      S.sc = { ta, box, items, sel: 0, hit, kind, q: null };
    }
    const sameQ = S.sc.q === hit.query;
    Object.assign(S.sc, { items, hit, q: hit.query, sel: sameQ ? Math.min(S.sc.sel, items.length - 1) : 0 });
    paintShortcode();
    if (kind === 'slash') placeSlash(S.sc);
  }
  function paintShortcode() {
    const c = S.sc; if (!c) return;
    c.box.innerHTML = (c.kind === 'slash' ? slashHtml : shortcodeHtml)(c.items, c.sel);
    c.box.querySelector('.sel')?.scrollIntoView?.({ block: 'nearest' });
  }
  function dismissShortcode() {
    if (S.sc) S.scOff = { ta: S.sc.ta, start: S.sc.hit.start, kind: S.sc.kind };
    closeShortcode();
  }
  function acceptShortcode(i = S.sc?.sel) {
    const c = S.sc; const it = c?.items[i]; if (!it) return;
    const { ta, hit } = c; closeShortcode();
    const { value, caret } = insertAt(ta.value, hit.start, hit.end, withTone(it, savedTone()));
    ta.value = value; ta.focus({ preventScroll: true }); ta.setSelectionRange(caret, caret);
    pushRecent(store(), withTone(it, savedTone()));
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  }

  /* ---- wiring */
  function wire(el) {
    el.addEventListener('click', async (ev) => {
      const t = ev.target;
      if (S.heldAt && Date.now() - S.heldAt < 900) { S.heldAt = 0; return; }   // the click that ends a press-and-hold
      const sp = t.closest('[data-scpick]'); if (sp) { acceptShortcode(Number(sp.dataset.scpick)); return; }
      const eb = t.closest('[data-emoji]'); if (eb) { openEmoji(eb); return; }
      if (emojiClick(t)) return;
      if (!t.closest('.impick') && !t.closest('[data-react]')) el.querySelector('.impick')?.remove();
      const rm = t.closest('[data-attrm]'); if (rm) { unstage(S.open, Number(rm.dataset.attrm)); return; }
      const rt = t.closest('[data-attretry]'); if (rt) { retryOne(Number(rt.dataset.attretry)); return; }
      const row = t.closest('.imrow[data-chat]');   // not the thread section, which also carries data-chat (that swallowed every click inside a thread, the tapback button included)
      if (row) { S.q && S.results && (S.results = S.results); go(chatRoute(row.dataset.chat)); return; }
      if (t.closest('[data-new]')) { go('imessage/new'); return; }
      if (t.closest('[data-back]')) { go('imessage'); return; }
      if (t.closest('[data-retry]')) { S.chatErr = null; paintList(); loadChats(true); return; }
      if (t.closest('[data-retrythread]')) { S.threadErr = null; openChat(S.open); return; }
      if (t.closest('[data-recheck]')) { try { S.status = (await post('/api/v1/imessage/status/check')).status; } catch { /* banner stays */ } paintBanner(); if (!S.chats || S.chatErr) loadChats(true); return; }
      if (t.closest('[data-dn-enable]') && notifier) {
        const p = await notifier.enable();
        S.dnMsg = p === 'granted' ? 'Desktop notifications are on.' : p === 'denied' ? '' : 'Permission was not granted.';
        paintSettings(); return;
      }
      if (t.closest('[data-settings]')) {
        S.settingsOpen = !S.settingsOpen;
        if (S.settingsOpen && !S.settings) { try { S.settings = await apiJson('/api/v1/imessage/settings'); } catch (e) { toast(e.message); S.settingsOpen = false; } }
        paintSettings(); return;
      }
      if (t.closest('[data-older]')) { olderPage(); return; }
      const c = cur();
      if (t.closest('[data-pin]') && c) { post(`/api/v1/imessage/chats/${encodeURIComponent(c.guid)}`, { pinned: !c.pinned }, 'PATCH').catch((e) => toast(e.message)); return; }
      if (t.closest('[data-mute]') && c) { post(`/api/v1/imessage/chats/${encodeURIComponent(c.guid)}`, { muted: !c.muted }, 'PATCH').catch((e) => toast(e.message)); return; }
      const re = t.closest('[data-react]'); if (re) { pickTapback(re.dataset.react, re); return; }
      const rp = t.closest('[data-reply]'); if (rp) { S.edit = null; S.reply = rp.dataset.reply; paintReply(); el.querySelector('[data-text]')?.focus(); return; }
      const ed = t.closest('[data-edit]');
      if (ed) { const m = S.msgs.get(S.open)?.find((x) => x.guid === ed.dataset.edit); S.reply = null; S.edit = ed.dataset.edit; paintReply(); const ta = el.querySelector('[data-text]'); if (ta && m) { ta.value = m.text; ta.focus(); grow(ta); } return; }
      const un = t.closest('[data-unsend]'); if (un) { post(`/api/v1/imessage/messages/${encodeURIComponent(un.dataset.unsend)}/unsend`).catch((e) => toast(`Not unsent: ${e.message}`)); return; }
      const cp = t.closest('[data-copy]'); if (cp) { const m = S.msgs.get(S.open)?.find((x) => x.guid === cp.dataset.copy); if (m) navigator.clipboard?.writeText(m.text).then(() => toast('Copied'), () => {}); return; }
      if (t.closest('[data-cancelreply]')) { if (S.edit) { const ta = el.querySelector('[data-text]'); if (ta) ta.value = ''; } S.reply = null; S.edit = null; paintReply(); return; }
      const jump = t.closest('[data-jump]'); if (jump) { el.querySelector(`[data-msg="${CSS.escape(jump.dataset.jump)}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' }); return; }
      const pf = t.closest('[data-pickrow]'); if (pf) { pickRow(Number(pf.dataset.pickrow)); return; }
      if (t.closest('[data-retrynew]')) { root()?.querySelector('[data-newform]')?.requestSubmit(); return; }
      if (t.closest('[data-retryfind]')) { S.hits = null; S.hitErr = null; paintFound(); loadHits(S.toq, true); return; }
      const ur = t.closest('[data-unrecip]'); if (ur) { S.recips.splice(Number(ur.dataset.unrecip), 1); paintChips(); root().querySelector('[data-to]')?.focus(); return; }
      if (t.closest('[data-toRow]') && !t.closest('button')) { root().querySelector('[data-to]')?.focus(); return; }
      // Tap a bubble (touch): show its actions.
      const msg = t.closest('.immsg');
      if (msg && !t.closest('a,button,video,audio')) { for (const n of el.querySelectorAll('.immsg.acts-on')) if (n !== msg) n.classList.remove('acts-on'); msg.classList.toggle('acts-on'); }
    });
    el.addEventListener('change', async (ev) => {
      const f = ev.target.closest('[data-file]');
      if (f) { stage([...f.files]); f.value = ''; return; }
      const dn = ev.target.closest('[data-dn]');
      if (dn && notifier) { notifier.set(dn.dataset.dn, dn.checked); if (dn.dataset.dn === 'enabled' && !dn.checked) S.dnMsg = ''; paintSettings(); return; }
      const s = ev.target.closest('[data-set]');
      if (s) { try { S.settings = await post('/api/v1/imessage/settings', { [s.dataset.set]: s.checked }, 'PATCH'); } catch (e) { toast(e.message); } paintSettings(); }
    });
    el.addEventListener('mousedown', (ev) => { if (ev.target.closest('[data-scpick],[data-emoji],.imemo-e,.imemo-tab,.imemo-tone')) ev.preventDefault(); });
    // Right-click (or press and hold on a phone) on a bubble: the tapback row, wherever the pointer is.
    el.addEventListener('contextmenu', (ev) => {
      const b = ev.target.closest('.imbubble, .imimg, .imatts'); const msg = b?.closest('.immsg');
      if (!msg || ev.target.closest('a[href]:not(.imimg)') || msg.querySelector('.imunsent')) return;
      ev.preventDefault();
      if (!privateApi()) { toast('Tapbacks need the Private API, which is off on the Mac. See Messages settings.'); return; }
      pickTapback(msg.dataset.msg, msg);
    });
    let hold = 0;
    el.addEventListener('touchstart', (ev) => {
      const msg = ev.target.closest('.immsg');
      if (!msg || ev.target.closest('a,button,video,audio') || !privateApi() || msg.querySelector('.imunsent')) return;
      clearTimeout(hold); hold = setTimeout(() => { S.heldAt = Date.now(); pickTapback(msg.dataset.msg, msg); }, 550);
    }, { passive: true });
    for (const n of ['touchend', 'touchmove', 'touchcancel']) el.addEventListener(n, () => clearTimeout(hold), { passive: true });
    el.addEventListener('input', (ev) => {
      const es = ev.target.closest('[data-emosearch]');
      if (es && S.emo) { S.emo.q = es.value; paintEmoji(); return; }
      const q = ev.target.closest('[data-q]');
      if (q) { S.q = q.value; S.results = null; paintList(); searchSoon(); return; }
      const ta = ev.target.closest('[data-text],[data-newtext]');
      if (ta) { grow(ta); updateShortcode(ta); if (ta.matches('[data-text]')) { paintComposerState(); if (!S.edit) typingOn(); } return; }
      const to = ev.target.closest('[data-to]');
      if (to) { S.toq = to.value; loadHits(to.value); }
    });
    el.addEventListener('focusout', (ev) => { if (S.sc && ev.target === S.sc.ta) closeShortcode(); });
    // moving the caret by key or click re-reads what is before it (the list follows or goes away)
    el.addEventListener('keyup', (ev) => { const ta = ev.target.closest('[data-text],[data-newtext]'); if (ta && S.sc && ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(ev.key)) updateShortcode(ta); });
    el.addEventListener('click', (ev) => { const ta = ev.target.closest('[data-text],[data-newtext]'); if (ta && S.sc) updateShortcode(ta); });
    el.addEventListener('keydown', (ev) => {
      const ta = ev.target.closest('[data-text],[data-newtext]');
      if (ev.target.closest('[data-emosearch]')) {
        if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); closeEmoji(); }
        else if (ev.key === 'Enter') { ev.preventDefault(); ev.target.closest('.imemo').querySelector('.imemo-e')?.click(); }
        return;
      }
      if (S.emo && ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); closeEmoji(); return; }
      if (ta && S.sc && S.sc.ta === ta && !ev.isComposing) {
        const k = popupKey(S.sc.kind, S.sc.sel, S.sc.items.length, ev.key, ev.shiftKey);
        if (k.act) {
          ev.preventDefault(); ev.stopPropagation();
          if (k.act === 'accept') acceptShortcode(); else if (k.act === 'close') dismissShortcode(); else { S.sc.sel = k.sel; paintShortcode(); }
          return;
        }
      }
      if (ta && ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing && !('ontouchstart' in window && !isWide())) { ev.preventDefault(); ta.form?.requestSubmit(); return; }
      const to = ev.target.closest('[data-to]');
      if (to) { composeKey(ev, to); return; }
      if (ev.target.closest('[data-q]') && ev.key === 'Escape') { ev.target.value = ''; S.q = ''; S.results = null; paintList(); ev.target.blur(); }
    });
    el.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (ev.target.matches('[data-compose]')) {
        const ta = ev.target.querySelector('[data-text]');
        const text = ta.value;
        if (!S.edit && S.staged.get(S.open)?.length) { await sendStaged(ta); return; }
        if (!text.trim()) return;
        ta.value = ''; grow(ta);
        if (!(await send(text)) && !ta.value && !S.edit) { ta.value = text; grow(ta); }
      } else if (ev.target.matches('[data-newform]')) {
        const ta = ev.target.querySelector('[data-newtext]');
        const pending = ev.target.closest('[data-thread]').querySelector('[data-to]')?.value.trim();
        if (pending && looksLikeAddress(pending) && !S.recips.some((r) => addrKey(r.address) === addrKey(pending))) { S.recips.push({ name: null, address: pending }); }
        if (!S.recips.length || !ta.value.trim()) { toast(!S.recips.length ? 'Add a recipient' : 'Write a message'); return; }
        const errBox = ev.target.closest('[data-thread]').querySelector('[data-newerr]'); if (errBox) errBox.remove();
        try {
          const d = await post('/api/v1/imessage/chats', { addresses: S.recips.map((r) => r.address), text: ta.value, service: sendService() });
          S.recips = []; S.hits = null; S.toq = '';
          if (S.chats && !S.chats.some((c) => c.guid === d.chat.guid)) S.chats.unshift(d.chat);
          go(chatRoute(d.chat.guid));
        } catch (e) {
          // Stays on the sheet with the reason and a Retry; the text is kept.
          const t = ev.target.closest('[data-thread]'); t.querySelector('[data-newerr]')?.remove();
          const box = document.createElement('div'); box.className = 'imerr'; box.dataset.newerr = '';
          box.innerHTML = `<p><b>Not sent.</b> ${esc(e.message)}</p><button type="button" data-retrynew>Retry</button>`;
          t.querySelector('.imspacer')?.before(box);
        }
      }
    });
    el.addEventListener('scroll', (ev) => {
      const sc = ev.target;
      if (!sc.matches?.('[data-scroll]')) return;
      S.stick = sc.scrollHeight - sc.scrollTop - sc.clientHeight < 80;
      if (sc.scrollTop < 240) olderPage();
    }, true);
    // Pictures and videos change the height as they load: stay at the bottom if we were there.
    const keepDown = (ev) => {
      if (!S.stick || !ev.target.matches?.('img,video')) return;
      const sc = el.querySelector('[data-scroll]');
      if (sc) sc.scrollTop = sc.scrollHeight;
    };
    el.addEventListener('load', keepDown, true);
    el.addEventListener('loadedmetadata', keepDown, true);
    el.addEventListener('paste', (ev) => {
      if (!ev.target.closest('[data-text]')) return;
      const files = [...(ev.clipboardData?.files || [])];
      if (files.length) { ev.preventDefault(); stage(files); }  // an image wins over any text on the clipboard
    });
    let depth = 0;
    const dropEl = () => el.querySelector('[data-drop]');
    el.addEventListener('dragenter', (ev) => { if (!S.open || !ev.dataTransfer?.types?.includes('Files')) return; depth++; const d = dropEl(); if (d) d.hidden = false; });
    el.addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; const d = dropEl(); if (d) d.hidden = true; } });
    el.addEventListener('dragover', (ev) => { if (S.open && ev.dataTransfer?.types?.includes('Files')) ev.preventDefault(); });
    el.addEventListener('drop', (ev) => {
      depth = 0; const d = dropEl(); if (d) d.hidden = true;
      if (!S.open || !ev.dataTransfer?.files?.length) return;
      ev.preventDefault(); stage([...ev.dataTransfer.files]);
    });
  }
  const grow = (ta) => { ta.style.height = 'auto'; ta.style.height = `${Math.min(ta.scrollHeight, 180)}px`; };
  let searchTimer = 0;
  function searchSoon() {
    clearTimeout(searchTimer);
    const q = S.q.trim();
    if (q.length < 2) return;
    searchTimer = setTimeout(async () => {
      try { const d = await apiJson(`/api/v1/imessage/search?q=${encodeURIComponent(q)}`); if (S.q.trim() === q) { S.results = d.messages; paintList(); } } catch { /* list filter still works */ }
    }, 350);
  }
  async function olderPage() {
    const guid = S.open;
    if (!guid || S.older || !S.more.get(guid)) return;
    const list = S.msgs.get(guid);
    if (!list?.length) return;
    S.older = true;
    const sc = root().querySelector('[data-scroll]');
    try {
      await loadThread(guid, list[0].at);
      if (sc) S.keepFromBottom = sc.scrollHeight - sc.scrollTop - sc.clientHeight;
    } catch (e) { toast(e.message); }
    S.older = false;
    if (S.open === guid) paintThread();
  }

  function onKey(ev) {
    if (!S.shown) return;
    const mod = ev.metaKey || ev.ctrlKey;
    const inField = ev.target.closest?.('input,textarea');
    if ((mod && ev.key.toLowerCase() === 'k') || (!inField && ev.key === '/')) { ev.preventDefault(); root()?.querySelector('[data-q]')?.focus(); return; }
    if (mod && ev.key.toLowerCase() === 'n' && !ev.shiftKey) { ev.preventDefault(); go('imessage/new'); return; }
    if (ev.altKey && (ev.key === 'ArrowUp' || ev.key === 'ArrowDown') && S.chats?.length) {
      ev.preventDefault();
      const i = S.chats.findIndex((c) => c.guid === S.open);
      const n = S.chats[Math.max(0, Math.min(S.chats.length - 1, i + (ev.key === 'ArrowUp' ? -1 : 1)))];
      if (n) go(chatRoute(n.guid));
      return;
    }
    if (ev.key === 'Escape' && (S.reply || S.edit)) { S.reply = null; S.edit = null; paintReply(); return; }
    const st = S.staged.get(S.open);
    if (ev.key === 'Escape' && st?.length && ev.target.closest?.('[data-compose]') && !S.uploading) { const last = st[st.length - 1]; if (last.state !== 'sending') unstage(S.open, last.id); }
  }
  const onVis = () => { focus(); if (document.visibilityState === 'visible' && S.shown) { if (!S.ws) connect(); if (S.open) markRead(); } };

  return {
    async show(route) {
      const r = parseRoute(route) || { chat: null, compose: false };
      const el = root();
      if (!el) return;
      if (!S.shown) {
        S.shown = true;
        warmEmoji();
        if (!el.querySelector('.imwrap')) { el.innerHTML = frameHtml(); wire(el); }
        addEventListener('keydown', onKey);
        document.addEventListener('visibilitychange', onVis);
        connect();
        clearInterval(S.focusTimer);
        S.focusTimer = setInterval(focus, 30_000);
        focus();
        loadChats();
      }
      if (r.compose !== S.compose) { S.recips = []; S.hits = null; S.toq = ''; S.expand = -1; S.sel = 0; S.hitErr = null; const t = root()?.querySelector('[data-thread]'); if (t) t.dataset.chat = ''; }
      S.compose = r.compose;
      S.open = r.chat;
      paintList();
      paintBanner();
      paintThread(true);
      if (S.open) openChat(S.open);
      else if (!isWide() && !S.compose) el.querySelector('.imwrap')?.classList.remove('has-thread');
    },
    hide() {
      if (!S.shown) return;
      S.shown = false;
      focus();
      typingOff();
      removeEventListener('keydown', onKey);
      document.removeEventListener('visibilitychange', onVis);
      clearInterval(S.focusTimer);
      clearTimeout(S.wsTimer);
      try { S.ws?.close(); } catch { /* */ }
      S.ws = null;
    },
  };
}
