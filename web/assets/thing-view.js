/*
 * The page behind a Home tile.
 *
 * Same glass-over-photograph vocabulary as the Home screen, because this is
 * still the guest-facing half of the app — not Lab's instrument panel. It
 * draws whatever /api/v1/thing/:id hands over and knows nothing about Home
 * Assistant: no entity ids beyond the one it is showing, no `max_plus`, no
 * segment ids, no `heat_cool`.
 */
import { svg } from './icons.js?v=133';
import { esc } from './parts.js?v=133';

/* The back chevron, in Home's colours rather than Lab's cyan.
   The subtitle is WHERE it is and nothing else: the hero below says what it
   is doing, and an earlier pass that repeated the state here read as a
   stutter down the page. */
function head(d, where) {
  return `<div class="dhd home">
      <button class="back" data-back="1" type="button">${svg('chevron_left')}<span>Home</span></button>
      <h2>${esc(d.name)}</h2>
      ${d.area ? `<p>${esc(where)} ${esc(d.area)}</p>` : ''}
    </div>`;
}

/** A figure with its own caption — "100 %" over "battery". */
const figure = (value, unit, caption, cls = '') => `<span class="fig ${cls}">
    <b>${esc(value)}<i>${esc(unit)}</i></b><s>${esc(caption)}</s></span>`;

const chips = (items, attr, current) => `<div class="segs">${
  items.map((o) => `<button class="seg${o.id === current ? ' sel' : ''}" ${attr}="${esc(o.id)}"
     type="button">${esc(o.label)}</button>`).join('')}</div>`;

/* ----------------------------------------------------------- vacuum ---- */

export function vacuumDetailHtml(d, sel = []) {
  const chosen = d.rooms.filter((r) => sel.includes(r.area_id));
  const roomsBlock = d.rooms.length
    ? `<div class="grid rooms">${d.rooms.map((r) => `
        <button class="tile rm${sel.includes(r.area_id) ? ' on' : ''}${r.on_map ? '' : ' dead'}"
          style="--h:258 62%" data-room="${esc(r.area_id)}" type="button">
          <span class="chip">${svg(sel.includes(r.area_id) ? 'check' : 'cleaning_services')}</span>
          <b class="nm">${esc(r.name)}</b>
          ${r.on_map ? '' : '<s>not on its map</s>'}
        </button>`).join('')}</div>
       <button class="go${chosen.length ? '' : ' off'}" data-clean="1" type="button">
         ${chosen.length === 0 ? 'Pick a room'
           : chosen.length === 1 ? `Clean the ${esc(chosen[0].name.toLowerCase())}`
           : `Clean ${chosen.length} rooms`}</button>`
    : `<p class="note">${esc(d.rooms_note || 'No rooms to pick from.')}${
        d.unmapped.length ? ` It calls them ${d.unmapped.map((u) => esc(u.name)).join(', ')}.` : ''}</p>`;

  return `
    ${head(d, 'Lives in the')}
    ${d.problems.length ? `<div class="glass trouble">${
      d.problems.map((p) => `<p>${svg('error')}<span>${esc(p)}</span></p>`).join('')}</div>` : ''}
    <section class="glass vhero">
      <span class="chip big">${svg('cleaning_services')}</span>
      <span class="vh"><b>${esc(d.headline)}</b>${d.sub ? `<s>${esc(d.sub)}</s>` : ''}</span>
      ${d.battery != null ? figure(Math.round(d.battery), '%', 'battery', d.battery <= 20 ? 'low' : '') : ''}
    </section>
    <div class="vacts">
      ${d.can.start && !d.busy ? `<button data-vac="start" type="button">${svg('play_arrow')}<span>Clean everywhere</span></button>` : ''}
      ${d.busy && d.can.pause ? `<button data-vac="pause" type="button">${svg('pause')}<span>Pause</span></button>` : ''}
      ${d.state === 'paused' && d.can.start ? `<button data-vac="start" type="button">${svg('play_arrow')}<span>Carry on</span></button>` : ''}
      ${d.can.dock && d.state !== 'docked' ? `<button data-vac="return_to_base" type="button">${svg('home')}<span>Back to the dock</span></button>` : ''}
      ${d.can.locate ? `<button data-vac="locate" type="button">${svg('search')}<span>Make it beep</span></button>` : ''}
    </div>
    ${d.can.rooms ? `<section class="room"><h2>Clean a room</h2>${roomsBlock}</section>` : ''}
    ${d.fan_speeds.length ? `<section class="room"><h2>Suction</h2>${
      chips(d.fan_speeds, 'data-fan', d.fan_speed)}</section>` : ''}
    ${d.care.length ? `<section class="room"><h2>Looking after it</h2><ul class="rows care">${
      d.care.map((c) => `<li class="${c.state}"><span class="rn"><b>${esc(c.label)}</b></span>
        <span class="rv">${esc(c.value)}</span></li>`).join('')}</ul>${
      d.lifetime ? `<p class="note">${esc(d.lifetime)}</p>` : ''}</section>` : ''}
  `;
}

/* ---------------------------------------------------------- climate ---- */

export function climateDetailHtml(d) {
  const u = esc(d.unit);
  const stepper = (which, label, value) => `<div class="setrow">
      <em>${esc(label)}</em>
      <button data-temp="${which}:-1" type="button" aria-label="Lower">−</button>
      <b>${value == null ? '—' : Math.round(value)}<i>${u}</i></b>
      <button data-temp="${which}:1" type="button" aria-label="Raise">+</button>
    </div>`;

  return `
    ${head(d, 'In the')}
    <section class="glass vhero">
      <span class="chip big warm">${svg('thermostat')}</span>
      <span class="vh"><b>${d.current == null ? '—' : Math.round(d.current)}<i>${u}</i></b>
        <s>${esc(d.sub)}</s></span>
      ${d.humidity != null ? figure(Math.round(d.humidity), '%', 'humidity') : ''}
    </section>
    ${d.mode === 'off' ? '<p class="note">The system is off. Pick a mode below to start it.</p>'
      : d.target.kind === 'range'
        ? `<section class="room"><h2>Hold between</h2>
            ${stepper('low', 'Low', d.target.low)}${stepper('high', 'High', d.target.high)}</section>`
        : d.target.kind === 'single'
          ? `<section class="room"><h2>Set to</h2>${stepper('set', 'Target', d.target.value)}</section>`
          : ''}
    ${d.modes.length ? `<section class="room"><h2>Mode</h2>${chips(d.modes, 'data-mode', d.mode)}</section>` : ''}
    ${d.fan_modes.length ? `<section class="room"><h2>Fan</h2>${chips(d.fan_modes, 'data-fanmode', d.fan_mode)}</section>` : ''}
    ${d.presets.length ? `<section class="room"><h2>Preset</h2>${chips(d.presets, 'data-preset', d.preset ?? 'none')}</section>` : ''}
  `;
}

export function detailHtml(d, sel) {
  if (!d) return '<p class="empty">loading…</p>';
  return d.kind === 'vacuum' ? vacuumDetailHtml(d, sel) : climateDetailHtml(d);
}

/** The banner for a tap that failed: the server's reason when it gave one. */
export const actionFailure = (name, body) => (body?.detail
  ? `That did not work. ${body.detail}`
  : `That did not work. ${name} is unchanged.`);
