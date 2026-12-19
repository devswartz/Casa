/*
 * Notes between people on the Map: "Thinking of you" (Devon, 2026-12-04).
 *
 * Affectionate, not practical. On a person's card the main action is one tap,
 * "💕 Thinking of you", and the server picks a little burst of hearts and
 * usually a sweet line (src/messages.ts, which also avoids repeating the last
 * few). The button SHOWS that note before it is sent (Devon, 2026-12-09): the
 * server proposes one (GET .../message/propose), the button carries it on a
 * second line, a small shuffle button asks for another, and a tap sends
 * exactly that text (the server re-checks it is one it could have proposed).
 * After a send the card says "Sent: ..." and the next proposal appears. "More" opens a small picker for one particular heart, a short note
 * (140 characters) and, low-key at the bottom, "Ask to check in". A double tap
 * on the person's card sends a heart too.
 *
 * Pets and anybody who is not a Casa user get nothing at all: the server's
 * `/api/v1/messages/meta` says who can be sent to, and this file keeps no rule
 * of its own. A send that did not reach a phone says so on the card in the
 * server's words ("Vida hasn't enabled notifications in CasaHub") and nothing
 * pretends it went.
 *
 * A push opens `casa://map/<sender>/msg/<id>`: the Map, focused on the sender,
 * with their note on the card and one tap to send a heart back (or "I'm okay"
 * for a check-in).
 *
 * The styles live here (one <style> injected once) rather than in
 * styles.css, so this feature does not collide with the other work on that
 * file. They use the house's own variables and `map-pill`.
 */
import { esc } from './parts.js?v=114';

const firstName = (p) => String((p && (p.name || p.key)) || '').split(/\s+/)[0];

export const DOUBLE_TAP_MS = 350;

/** "2 min ago", short. */
export function noteAgo(ms, now = Date.now()) {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  return `${Math.round(h / 24)} d ago`;
}

/** The route a push lands on: `map/<key>/msg/<id>` gives the note id, else null. */
export function noteIdOf(route) {
  const m = /^map\/[^/]+\/msg\/(\d+)$/.exec(String(route || ''));
  return m ? Number(m[1]) : null;
}

/** The meta row for a person, or null: no row means "no Message for them". */
export const peerOf = (ms, key) => (ms.meta && Array.isArray(ms.meta.peers) ? ms.meta.peers.find((x) => x.key === key) : null) || null;

/** A note that came in, on the card: who, when, and one tap back. */
export function inboxHtml(note, p, ms) {
  if (!note || note.mine || note.from !== p.key) return '';
  const who = firstName(p);
  const busy = ms.busy === 'reply';
  const answered = !!note.answered_ms || ms.replied === note.id;
  const btn = answered
    ? `<span class="msg-done">${note.kind === 'checkin' ? 'You told them you’re okay' : 'Heart sent back'} ✓</span>`
    : note.kind === 'checkin'
      ? `<button class="map-pill msg-main" data-msg-reply="okay" type="button"${busy ? ' disabled' : ''}>${busy ? 'Sending…' : '👋 I’m okay'}</button>`
      : `<button class="map-pill msg-main" data-msg-reply="heart" type="button"${busy ? ' disabled' : ''}>${busy ? 'Sending…' : '❤️ Send a heart back'}</button>`;
  return `<section class="msg-in" aria-label="Note from ${esc(who)}"><p><b>💌 ${esc(who)}</b><s>${esc(noteAgo(note.ts, ms.now || Date.now()))}</s></p>`
    + `<q>${esc(note.text)}</q>${btn}</section>`;
}

/** The picker, the note and the check-in, under "More". */
export function composerHtml(p, peer, ms, meta) {
  const who = firstName(p);
  const busy = !!ms.busy;
  const emoji = (meta.emoji || []).map((e) => `<button class="msg-emo" data-msg-emoji="${esc(e)}" type="button" aria-label="Send ${esc(e)}"${busy ? ' disabled' : ''}>${esc(e)}</button>`).join('');
  const max = meta.max_len || 140;
  const draft = ms.draft || '';
  const left = max - [...draft].length;
  const thread = (ms.thread || []).slice(0, 3).map((m) => `<li class="${m.mine ? 'mine' : ''}"><b>${m.mine ? 'You' : esc(who)}</b> ${esc(m.text)}<s>${esc(noteAgo(m.ts, ms.now || Date.now()))}${m.mine && m.result !== 'sent' && m.result !== 'partial' ? ' · not delivered' : ''}</s></li>`).join('');
  return `<div class="msg-more" role="group" aria-label="Send ${esc(who)} something">`
    + `<div class="msg-emos">${emoji}</div>`
    + `<form class="msg-form" data-msg-form><input id="msg-text" class="msg-text" type="text" maxlength="${max}" placeholder="A little note for ${esc(who)}…" value="${esc(draft)}" autocomplete="off" enterkeyhint="send">`
    + `<button class="map-pill" type="submit"${busy || !draft.trim() ? ' disabled' : ''}>Send</button></form>`
    + `<p class="msg-left${left < 20 ? ' low' : ''}" aria-live="polite">${left < 40 ? `${left} left` : ''}</p>`
    + (thread ? `<ul class="msg-thread">${thread}</ul>` : '')
    + `<p class="msg-small"><button class="msg-link" data-msg-checkin type="button"${busy ? ' disabled' : ''}>Ask ${esc(who)} to check in</button>`
    + ` · <button class="msg-link" data-msg-mute="${peer.muted ? '0' : '1'}" type="button">${peer.muted ? `Unmute ${esc(who)}` : `Mute notes from ${esc(who)}`}</button></p>`
    + '</div>';
}

/**
 * The card's love block for person `p`, or '' when they cannot be sent to
 * (a pet, yourself, somebody who is not a Casa user).
 */
export function loveHtml(p, ms, note) {
  if (!p || p.is_me) return '';
  const inbox = inboxHtml(note, p, ms);
  const peer = peerOf(ms, p.key);
  if (!peer || !peer.can) return inbox;
  const who = firstName(p);
  const sending = ms.busy === 'love';
  const prop = ms.prop && ms.prop.key === p.key && ms.prop.text ? ms.prop.text : null;
  const sent = ms.sent && ms.sent.key === p.key ? `<p class="msg-sent" role="status">Sent: <q>${esc(ms.sent.text)}</q></p>` : '';
  const err = ms.err && ms.err.key === p.key ? `<p class="map-fail msg-err" role="alert">${esc(ms.err.msg)}</p>` : '';
  const hint = !peer.devices ? `<p class="msg-hint">${esc(who)} hasn’t enabled notifications in CasaHub yet.</p>` : '';
  const open = ms.open === p.key;
  return `${inbox}<section class="msg-love" data-msg-card="${esc(p.key)}">`
    + `<button class="map-pill msg-main msg-big" data-msg-love="${esc(p.key)}" type="button"${ms.busy || !prop ? ' disabled' : ''} aria-label="Send ${esc(who)}: ${esc(prop || 'thinking of you')}">`
    + `<span class="msg-lbl">${sending ? 'Sending…' : '💕 Thinking of you'}</span><span class="msg-prev">${prop ? esc(prop) : '…'}</span></button>`
    + `<button class="map-pill quiet msg-shuf" data-msg-shuffle="${esc(p.key)}" type="button" aria-label="Shuffle the message"${ms.busy ? ' disabled' : ''}>🔀</button>`
    + `<button class="map-pill quiet" data-msg-open="${esc(p.key)}" type="button" aria-expanded="${open}">${open ? 'Less' : 'More'}</button>`
    + `${sent}${hint}${err}${open ? composerHtml(p, peer, ms, ms.meta) : ''}</section>`;
}

const CSS = `
.msg-love,.msg-in{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin:0 2px 10px}
.msg-main{font-size:12.5px;padding:7px 14px;color:#ffd6e6;background:linear-gradient(135deg,hsl(335 70% 52% / .38),hsl(15 80% 60% / .3));box-shadow:inset 0 0 0 .75px hsl(335 70% 70% / .45)}
.msg-big{flex:1 1 150px;min-width:0;display:flex;flex-direction:column;align-items:flex-start;gap:1px;text-align:left;border-radius:16px;padding:8px 14px}
.msg-lbl{font-size:12.5px}
.msg-prev{font-size:15px;line-height:1.25;color:var(--ink);white-space:normal;overflow-wrap:anywhere}
.msg-shuf{font-size:16px;padding:8px 12px}
.msg-sent{flex-basis:100%;margin:0 2px;font-size:11.5px;color:var(--mute)}
.msg-sent q{quotes:none;color:var(--ink-2)}
.msg-hint,.msg-err{flex-basis:100%;margin:2px 2px 0;font-size:11.5px}
.msg-hint{color:var(--mute)}
.msg-more{flex-basis:100%;display:grid;gap:8px;margin-top:4px;padding:10px;border-radius:14px;background:rgba(255,255,255,.05);box-shadow:inset 0 0 0 .75px rgba(255,255,255,.08)}
.msg-emos{display:grid;grid-template-columns:repeat(8,1fr);gap:4px}
.msg-emo{font-size:21px;line-height:1;padding:6px 0;border-radius:10px;background:rgba(255,255,255,.06);cursor:pointer;border:0}
.msg-emo:active{transform:scale(1.25)}
.msg-form{display:flex;gap:6px;align-items:center}
.msg-text{flex:1;min-width:0;font:inherit;font-size:16px;padding:7px 11px;border-radius:999px;border:0;color:var(--ink);background:rgba(255,255,255,.08);box-shadow:inset 0 0 0 .75px rgba(255,255,255,.12)}
.msg-left{margin:-4px 8px 0;font-size:10.5px;color:var(--mute);min-height:0}
.msg-left:empty{display:none}
.msg-left.low{color:hsl(20 85% 65%)}
.msg-thread{list-style:none;margin:0;padding:0;display:grid;gap:4px;font-size:12px;color:var(--ink-2)}
.msg-thread li s{text-decoration:none;color:var(--mute);margin-left:6px;font-size:10.5px}
.msg-thread li.mine b{color:var(--mute)}
.msg-small{margin:0;font-size:11px;color:var(--mute)}
.msg-link{font:inherit;color:var(--ink-2);background:none;border:0;padding:0;text-decoration:underline;text-underline-offset:2px;cursor:pointer}
.msg-in{flex-direction:column;align-items:flex-start;padding:10px 12px;border-radius:14px;background:hsl(335 60% 50% / .12);box-shadow:inset 0 0 0 .75px hsl(335 60% 70% / .25)}
.msg-in p{margin:0;display:flex;gap:8px;align-items:baseline;font-size:12px}
.msg-in p s{text-decoration:none;color:var(--mute);font-size:11px}
.msg-in q{font-size:15px;quotes:none;color:var(--ink)}
.msg-done{font-size:11.5px;color:var(--mute)}
.msg-float{position:fixed;z-index:9999;pointer-events:none;font-size:26px;animation:msg-up 1.5s ease-out forwards}
@keyframes msg-up{0%{opacity:0;transform:translate(0,0) scale(.6)}15%{opacity:1}100%{opacity:0;transform:translate(var(--dx),-140px) scale(1.15)}}
@media (prefers-reduced-motion: reduce){.msg-float{display:none}}
`;

function injectCss() {
  if (typeof document === 'undefined' || document.getElementById('msg-css')) return;
  const s = document.createElement('style');
  s.id = 'msg-css';
  s.textContent = CSS;
  document.head.appendChild(s);
}

/** A few hearts float up from where the tap was. Decoration only. */
export function floatHearts(at, text) {
  if (typeof document === 'undefined') return;
  const glyphs = [...String(text || '💕')].filter((c) => /\p{Extended_Pictographic}/u.test(c));
  const use = glyphs.length ? glyphs : ['💕'];
  const x = at ? at.x : innerWidth / 2, y = at ? at.y : innerHeight / 2;
  for (let i = 0; i < 7; i++) {
    const el = document.createElement('span');
    el.className = 'msg-float';
    el.setAttribute('aria-hidden', 'true');
    el.textContent = use[i % use.length];
    el.style.left = `${x - 13 + (i - 3) * 6}px`;
    el.style.top = `${y - 13}px`;
    el.style.setProperty('--dx', `${(i - 3) * 14}px`);
    el.style.animationDelay = `${i * 70}ms`;
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 1800 + i * 70);
  }
}

/**
 * The controller. `deps`: api, apiJson, banner, paint (repaint the dock),
 * people() (the rows the Map has), selected() (the selected key).
 */
export function createMessages(deps) {
  const { api, apiJson, banner, paint } = deps;
  const ms = { meta: null, metaAt: 0, open: null, busy: null, err: null, draft: '', thread: null, threadFor: null, note: null, replied: null, prop: null, sent: null, now: Date.now(), lastTap: null, focus: null };
  const bodyOf = async (r) => { try { return await r.json(); } catch { return {}; } };
  const person = (key) => (deps.people() || []).find((p) => p.key === key) || null;

  async function loadMeta(force = false) {
    if (!force && ms.meta && Date.now() - ms.metaAt < 60_000) return;
    try {
      ms.meta = await apiJson('/api/v1/messages/meta');
      ms.metaAt = Date.now();
    } catch { /* An older server, or no Map: no Message button, nothing broken. */ }
    if (ms.sel && ms.meta) void ensureProp(ms.sel);
    paint();
  }

  /** The note the button will send, from the server. `shuffle` asks for a different one. */
  async function loadProp(key, shuffle = false) {
    const peer = peerOf(ms, key);
    if (!peer || !peer.can) return;
    const not = shuffle && ms.prop && ms.prop.key === key ? ms.prop.text : '';
    const mine = (ms.propSeq = (ms.propSeq || 0) + 1);
    if (!shuffle || !ms.prop || ms.prop.key !== key) ms.prop = { key, text: null };
    try {
      const d = await apiJson(`/api/v1/people/${encodeURIComponent(key)}/message/propose${not ? `?not=${encodeURIComponent(not)}` : ''}`);
      if (mine === ms.propSeq) ms.prop = { key, text: d.text };
    } catch {
      if (mine === ms.propSeq) { ms.prop = { key, text: null }; ms.err = { key, msg: 'Couldn’t pick a message. Tap shuffle to try again.' }; }
    }
    paint();
  }

  function ensureProp(key) {
    if (!ms.prop || ms.prop.key !== key || (!ms.prop.text && !ms.propLoading)) { ms.propLoading = true; return loadProp(key).finally(() => { ms.propLoading = false; }); }
  }

  async function loadThread(key) {
    try {
      const d = await apiJson(`/api/v1/messages?with=${encodeURIComponent(key)}`);
      if (ms.open === key) { ms.thread = d.messages || []; ms.threadFor = key; paint(); }
    } catch { /* the thread is a nicety; the send itself reports its own failures */ }
  }

  async function loadNote(id) {
    try {
      ms.note = await apiJson(`/api/v1/messages/${id}`);
    } catch { ms.note = null; }
    paint();
  }

  /** Send to `key`. `body` is the request; `at` where the tap was, for the hearts. */
  async function send(key, body, at) {
    if (ms.busy) return;
    const p = person(key);
    ms.busy = body.kind === 'love' ? 'love' : 'more'; ms.err = null; paint();
    let r = null, d = {};
    try {
      r = await api(`/api/v1/people/${encodeURIComponent(key)}/message`, { method: 'POST', body: JSON.stringify(body) });
      d = await bodyOf(r);
    } catch { r = null; }
    ms.busy = null;
    if (!r || !r.ok) {
      ms.err = { key, msg: d.reason || (r ? `Couldn’t send (${r.status}).` : 'Couldn’t send: no connection.') };
      paint();
      return;
    }
    if (body.kind === 'text') ms.draft = '';
    const who = firstName(p);
    if (body.kind === 'love') { ms.sent = { key, text: d.text }; ms.prop = { key, text: null }; void loadProp(key); }
    floatHearts(at, d.text);
    banner(body.kind === 'checkin' ? `Asked ${who} to check in.` : d.warning || `Sent to ${who} ${body.kind === 'text' ? '' : d.text || ''}`.trim(), d.warning ? undefined : 'ok');
    if (ms.open === key) void loadThread(key);
    paint();
  }

  async function reply(kind, at) {
    const note = ms.note;
    if (!note || ms.busy) return;
    ms.busy = 'reply'; ms.err = null; paint();
    let r = null, d = {};
    try {
      r = await api(`/api/v1/messages/${note.id}/reply`, { method: 'POST', body: JSON.stringify({ kind }) });
      d = await bodyOf(r);
    } catch { r = null; }
    ms.busy = null;
    if (!r || !r.ok) {
      ms.err = { key: note.from, msg: d.reason || 'Couldn’t send that back. Try again.' };
      paint();
      return;
    }
    ms.replied = note.id;
    floatHearts(at, d.text);
    banner(kind === 'okay' ? `Told ${firstName(person(note.from))} you’re okay.` : `Sent ${firstName(person(note.from))} ${d.text}`, 'ok');
    paint();
  }

  async function mute(key, on) {
    const r = await api('/api/v1/messages/mute', { method: 'PUT', body: JSON.stringify({ person: key, muted: on }) }).catch(() => null);
    if (!r || !r.ok) { ms.err = { key, msg: 'Couldn’t change that. Try again.' }; paint(); return; }
    await loadMeta(true);
  }

  /** Send the previewed note; with none to show yet there is nothing to send. */
  function sendLove(key, at) {
    const t = ms.prop && ms.prop.key === key ? ms.prop.text : null;
    if (!t) return;
    return send(key, { kind: 'love', text: t }, at);
  }

  const point = (ev) => (ev && ev.clientX != null ? { x: ev.clientX, y: ev.clientY } : null);

  return {
    state: ms,
    html(p, note = ms.note) { ms.now = Date.now(); return ms.meta || note ? loveHtml(p, ms, note) : ''; },

    /** The Map's route landed: `key` selected, `route` the full hash route. */
    show(key, route) {
      injectCss();
      if (ms.open && ms.open !== key) { ms.open = null; ms.thread = null; }
      ms.err = null; ms.sel = key;
      if (ms.sent && ms.sent.key !== key) ms.sent = null;
      const id = noteIdOf(route);
      if (id != null && (!ms.note || ms.note.id !== id)) void loadNote(id);
      if (id == null && ms.note && ms.note.from !== key) ms.note = null;
      void loadMeta();
      if (ms.meta) void ensureProp(key);
    },

    /** One of ours? Then it is handled and the caller stops. */
    click(ev) {
      const t = ev.target;
      const love = t.closest?.('[data-msg-love]');
      if (love) { sendLove(love.dataset.msgLove, point(ev)); return true; }
      const shuf = t.closest?.('[data-msg-shuffle]');
      if (shuf) { if (!ms.busy) void loadProp(shuf.dataset.msgShuffle, true); return true; }
      const more = t.closest?.('[data-msg-open]');
      if (more) {
        const k = more.dataset.msgOpen;
        ms.open = ms.open === k ? null : k; ms.err = null;
        if (ms.open) void loadThread(k);
        paint();
        return true;
      }
      const emo = t.closest?.('[data-msg-emoji]');
      if (emo && ms.open) { send(ms.open, { kind: 'emoji', emoji: emo.dataset.msgEmoji }, point(ev)); return true; }
      if (t.closest?.('[data-msg-checkin]') && ms.open) { send(ms.open, { kind: 'checkin' }, point(ev)); return true; }
      const mu = t.closest?.('[data-msg-mute]');
      if (mu && ms.open) { void mute(ms.open, mu.dataset.msgMute === '1'); return true; }
      const rep = t.closest?.('[data-msg-reply]');
      if (rep) { reply(rep.dataset.msgReply, point(ev)); return true; }
      return !!t.closest?.('.msg-more');
    },

    submit(ev) {
      if (!ev.target.matches?.('[data-msg-form]')) return false;
      ev.preventDefault();
      const text = ms.draft.trim();
      if (text && ms.open) send(ms.open, { kind: 'text', text }, null);
      return true;
    },

    input(ev) {
      if (ev.target.id !== 'msg-text') return false;
      ms.draft = ev.target.value;
      /* Update the counter and the Send button in place: a repaint would
         take the keyboard away mid-word. */
      const form = ev.target.closest('.msg-more');
      const left = (ms.meta?.max_len || 140) - [...ms.draft].length;
      const c = form?.querySelector('.msg-left');
      if (c) { c.textContent = left < 40 ? `${left} left` : ''; c.classList.toggle('low', left < 20); }
      const b = form?.querySelector('.msg-form button[type=submit]');
      if (b) b.disabled = !!ms.busy || !ms.draft.trim();
      return true;
    },

    /** Before the dock's innerHTML is replaced: remember the caret. */
    beforePaint(root) {
      const el = root?.querySelector?.('#msg-text');
      ms.focus = el && document.activeElement === el ? { s: el.selectionStart, e: el.selectionEnd } : null;
    },
    /** After: give it back, so the 20-second repaint never eats a half-typed note. */
    afterPaint(root) {
      if (!ms.focus) return;
      const el = root?.querySelector?.('#msg-text');
      if (el) { el.focus({ preventScroll: true }); try { el.setSelectionRange(ms.focus.s, ms.focus.e); } catch { /* not a text input */ } }
      ms.focus = null;
    },

    /**
     * A double tap on the selected person's card (not on a button or the
     * text box) sends a heart. Our own timing rather than `dblclick`, which a
     * phone's web view does not reliably raise.
     */
    pointerUp(ev, key) {
      if (!key || ev.target.closest?.('button, input, a, .msg-more, [data-map-tripcard], li')) { ms.lastTap = null; return false; }
      if (!ev.target.closest?.('[data-msg-card], .fun-card, .map-rowact, [data-msg-tap]')) { ms.lastTap = null; return false; }
      const peer = peerOf(ms, key);
      if (!peer || !peer.can) return false;
      const now = Date.now();
      const last = ms.lastTap;
      if (last && last.key === key && now - last.t < DOUBLE_TAP_MS && Math.abs(ev.clientX - last.x) < 24 && Math.abs(ev.clientY - last.y) < 24) {
        ms.lastTap = null;
        sendLove(key, point(ev));
        return true;
      }
      ms.lastTap = { key, t: now, x: ev.clientX, y: ev.clientY };
      return false;
    },
  };
}
