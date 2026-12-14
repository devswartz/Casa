/*
 * SDK messages -> casa session events.
 *
 * Pure. casa stores and replays these, the phone renders them, and neither
 * ever sees an SDK message raw. Keeping the translation here (rather than in
 * casa) means casa does not depend on the SDK's types, and a second runner on
 * another machine produces exactly the same events.
 *
 * Event kinds (field `k`):
 *   text      assistant prose                          {text, parent}
 *   thinking  assistant thinking, clipped              {text, parent}
 *   tool      a tool call                              {id, name, input, parent}
 *   result    a tool's output                          {id, text, error, files, parent}
 *   turn      a finished turn: cost/usage as reported  {subtype, cost, usage, ms, turns, error}
 *   limit     a subscription rate-limit event          {info}
 *   note      something worth a line                   {text}
 *
 * Images inside tool results (the Read tool on a .png, say) are lifted out
 * and handed to `takeImage`, which uploads them to casa and returns a file id,
 * so a screenshot Claude looked at shows up on the phone too.
 */

export const MAX_TEXT = 20_000;
export const MAX_INPUT = 40_000;

export function clip(s, n = MAX_TEXT) {
  const t = String(s ?? '');
  return t.length > n ? `${t.slice(0, n)}\n… (${t.length - n} more characters not shown)` : t;
}

/** Tool input, bounded: big Write contents are the usual offender. */
export function clipInput(input) {
  const json = JSON.stringify(input ?? {});
  if (json.length <= MAX_INPUT) return input ?? {};
  const out = {};
  for (const [k, v] of Object.entries(input ?? {})) {
    out[k] = typeof v === 'string' ? clip(v, Math.floor(MAX_INPUT / 4)) : v;
  }
  return JSON.stringify(out).length <= MAX_INPUT * 1.5 ? out : { _clipped: clip(json, MAX_INPUT) };
}

const imageOf = (b) => (b?.type === 'image' && b.source?.type === 'base64' && b.source.data
  ? { mime: b.source.media_type || 'image/png', data: b.source.data } : null);

/** One tool_result block's content, as text plus any images. */
function resultBody(content) {
  if (typeof content === 'string') return { text: content, images: [] };
  const parts = [];
  const images = [];
  for (const b of Array.isArray(content) ? content : []) {
    if (b?.type === 'text') parts.push(b.text);
    else if (imageOf(b)) images.push(imageOf(b));
  }
  return { text: parts.join('\n'), images };
}

/**
 * @param {object} m       an SDKMessage
 * @param {(img:{mime,data}, hint:string) => Promise<string|null>} [takeImage]
 * @returns {Promise<object[]>} zero or more events
 */
export async function normalize(m, takeImage) {
  const parent = m?.parent_tool_use_id ?? null;
  if (m?.type === 'assistant') {
    const out = [];
    for (const b of m.message?.content ?? []) {
      if (b.type === 'text' && b.text) out.push({ k: 'text', text: clip(b.text), parent });
      else if (b.type === 'thinking' && b.thinking) out.push({ k: 'thinking', text: clip(b.thinking, 4000), parent });
      else if (b.type === 'tool_use') out.push({ k: 'tool', id: b.id, name: b.name, input: clipInput(b.input), parent });
    }
    if (m.error) out.push({ k: 'note', level: 'error', text: `Claude reported an error: ${m.error}` });
    return out;
  }
  if (m?.type === 'user') {
    const content = m.message?.content;
    if (!Array.isArray(content)) return [];
    const out = [];
    for (const b of content) {
      if (b?.type !== 'tool_result') continue;
      const { text, images } = resultBody(b.content);
      const files = [];
      for (const img of images) {
        const fid = takeImage ? await takeImage(img, b.tool_use_id) : null;
        if (fid) files.push(fid);
      }
      out.push({ k: 'result', id: b.tool_use_id, text: clip(text), error: b.is_error === true, files, parent });
    }
    return out;
  }
  if (m?.type === 'result') {
    return [{
      k: 'turn',
      subtype: m.subtype,
      // total_cost_usd is deliberately NOT carried. On a subscription it is a
      // notional API-equivalent price, and shown anywhere it reads as spend.
      usage: m.usage ? {
        input: m.usage.input_tokens ?? 0,
        output: m.usage.output_tokens ?? 0,
        cache_read: m.usage.cache_read_input_tokens ?? 0,
        cache_write: m.usage.cache_creation_input_tokens ?? 0,
      } : null,
      ms: m.duration_ms ?? null,
      api_ms: m.duration_api_ms ?? null,
      turns: m.num_turns ?? null,
      models: m.modelUsage && typeof m.modelUsage === 'object' ? Object.keys(m.modelUsage) : [],
      // For later usage analytics ONLY, as a relative weight between turns.
      // It is total_cost_usd, and it is never to be shown or labelled as money.
      relative_weight: typeof m.total_cost_usd === 'number' ? m.total_cost_usd : null,
      error: m.subtype === 'success' ? null : clip((m.errors ?? []).join('\n') || m.subtype, 2000),
    }];
  }
  if (m?.type === 'rate_limit_event' && m.rate_limit_info) {
    const i = m.rate_limit_info;
    return [{
      k: 'limit',
      info: {
        status: i.status, type: i.rateLimitType ?? null, resetsAt: i.resetsAt ?? null,
        utilization: i.utilization ?? null, overage: overageOf(i),
      },
      windows: windowsOf(i),
    }];
  }
  if (m?.type === 'system' && m.subtype === 'compact_boundary') {
    // `compact` is for usage analysis (casa keeps the event body as it is).
    const c = m.compact_metadata ?? {};
    const k = (n) => (Number.isFinite(n) ? `${Math.round(n / 1000)}K` : null);
    const sizes = k(c.pre_tokens) ? `: ${k(c.pre_tokens)}${k(c.post_tokens) ? ` -> ${k(c.post_tokens)}` : ''} tokens` : '';
    return [{
      k: 'note', text: `Conversation compacted${c.trigger === 'auto' ? ' automatically' : ''}${sizes}`,
      compact: { trigger: c.trigger ?? null, pre: c.pre_tokens ?? null, post: c.post_tokens ?? null },
    }];
  }
  if (m?.type === 'system' && m.subtype === 'api_retry') {
    return [{ k: 'note', level: 'warn', text: `Retrying after an API error${m.error ? `: ${String(m.error).slice(0, 200)}` : ''}` }];
  }
  return [];
}

/** Is this rate-limit report saying the session is now on paid overage? */
export const overageOf = (i) => i?.isUsingOverage === true || i?.overageInUse === true;

/**
 * The subscription's own usage windows, from a rate_limit_event:
 * `rate_limit_info.unifiedWindows.{five_hour,seven_day}.{utilization,resetsAt,status}`.
 * Present at runtime in CLI 2.1.332 although the SDK's typings omit it, so it
 * is read defensively and anything malformed is dropped rather than guessed.
 */
export function windowsOf(i) {
  const w = i?.unifiedWindows;
  if (!w || typeof w !== 'object') return null;
  const out = {};
  for (const key of ['five_hour', 'seven_day']) {
    const x = w[key];
    if (x && Number.isFinite(x.utilization)) {
      out[key] = { utilization: x.utilization, resetsAt: Number.isFinite(x.resetsAt) ? x.resetsAt : null, status: x.status ?? null };
    }
  }
  return Object.keys(out).length ? out : null;
}

/** The live text of a partial-message stream event, or null. */
export function deltaText(m) {
  if (m?.type !== 'stream_event') return null;
  const e = m.event;
  if (e?.type === 'content_block_delta' && e.delta?.type === 'text_delta') return e.delta.text ?? null;
  return null;
}

/**
 * A stored transcript message (getSessionMessages) back into events, for the
 * read-only view of a session the runner did not start. The user's own typed
 * prompts are included here, since casa never saw them.
 */
export async function normalizeStored(m) {
  if (m?.type === 'user') {
    const c = m.message?.content;
    if (typeof c === 'string') return c.trim() ? [{ k: 'user', text: clip(c) }] : [];
    if (Array.isArray(c) && !c.some((b) => b?.type === 'tool_result')) {
      const text = c.filter((b) => b?.type === 'text').map((b) => b.text).join('\n');
      return text.trim() ? [{ k: 'user', text: clip(text) }] : [];
    }
  }
  return normalize(m, null);
}
