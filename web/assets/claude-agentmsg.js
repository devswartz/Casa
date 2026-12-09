/*
 * Agent-to-agent messages in a manager's chat: another project's manager
 * (message_project), an agent's nudge through the admin API, and casa's
 * "[team]" worker updates. They are for the AGENT, not for Devon, so the page
 * shows each run of them as one compact collapsed row. Rendering only: the
 * agent still receives the full text. Pure functions, no DOM.
 */

const FROM = /^\[From the (.+?) manager \(([^)]*)\)[^\]]*\]\s*/;
const PREVIEW = 80;

/**
 * Who sent this event, if it is an agent message; null for anything else.
 * Prefers the fields the server sets (xp / agent on the user event, by:'runner'
 * for casa's own notices) and falls back to the text prefix for older events.
 * -> { key, label, machine, kind: 'manager'|'agent'|'team' }
 */
export function agentSender(e) {
  if (!e || e.k !== 'user' || e.command) return null;
  const text = String(e.text ?? '');
  const m = FROM.exec(text);
  if (e.xp || m) {
    const name = m?.[1] || String(e.by || e.agent || '').replace(/ manager$/, '') || 'Another';
    return { key: `m:${name}|${m?.[2] || ''}`, label: `${name} manager`, machine: m?.[2] || '', kind: 'manager' };
  }
  if (e.agent) return { key: `a:${e.agent}`, label: String(e.agent), machine: '', kind: 'agent' };
  if (e.by === 'runner' && text.startsWith('[team]')) return { key: 'team', label: 'Team update', machine: '', kind: 'team' };
  return null;
}

/** The text a person would want to read first: no routing header, one line, ~80 characters. */
export function agentPreview(e, max = PREVIEW) {
  const body = String(e.text ?? '').replace(FROM, '').replace(/^\[team\]\s*/, '').replace(/\s+/g, ' ').trim();
  return body.length > max ? `${body.slice(0, max).trimEnd()}…` : body;
}

/**
 * Consecutive agent messages from the same sender become one group. Anything
 * between (even one other event) ends it. `items` are {e, seq} events; returns
 * [{ sender, items: [...] }] for groups and [{ item }] for everything else.
 */
export function groupAgentRuns(items) {
  const out = [];
  let g = null;
  for (const item of items) {
    const sender = agentSender(item.e);
    if (!sender) { g = null; out.push({ item }); continue; }
    if (g && g.sender.key === sender.key) g.items.push(item);
    else { g = { sender, items: [item] }; out.push(g); }
  }
  return out;
}

/** Row title: "Church Platform manager (Work PC)" for one message; "· 3 messages" for a group. */
export function agentTitle(sender, n) {
  const who = sender.machine ? `${sender.label} (${sender.machine})` : sender.label;
  return n > 1 ? `${sender.label} · ${n} messages` : who;
}
