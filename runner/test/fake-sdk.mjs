/*
 * A scripted stand-in for @anthropic-ai/claude-agent-sdk. Spends nothing.
 *
 * It behaves like the real thing where the runner depends on it: `options.env`
 * is what decides `apiKeySource` (a planted ANTHROPIC_API_KEY wins, exactly as
 * verified against the real CLI on 2026-12-01), `accountInfo()` answers before
 * any prompt, and nothing is "sent" until the prompt iterable yields.
 */
import { existsSync } from 'node:fs';

/** What the real SDK (0.3.333) says when the spawn fails with ENOENT: a missing cwd gives exactly this. */
export const LAUNCH_FAILED = "Claude Code native binary at C:\\fake\\claude.exe exists but failed to launch. This usually means the binary does not match this system's libc — e.g. spawning a musl-linked binary on a glibc Linux host fails because the musl dynamic loader (/lib/ld-musl-*) is missing. Specify a matching binary with options.pathToClaudeCodeExecutable.";

/**
 * `checkCwd`: accountInfo fails the way the real SDK does when the working
 * directory is missing (Work PC 2026-12-09). `failLaunches`: that many
 * launches fail first (a transient failure). `resolveModel`: what `init` reports for
 * the model asked for (the real one turns an alias into a full id).
 */
export function fakeSdk({ script, initMode, accountOverride, checkCwd = false, failLaunches = 0, resolveModel = (m) => m } = {}) {
  let failsLeft = failLaunches;
  const calls = { queries: [], prompts: [], interrupts: 0, modes: [], models: [], renamed: [] };

  function query({ prompt, options }) {
    const env = options.env ?? {};
    const apiKeySource = env.ANTHROPIC_API_KEY ? 'ANTHROPIC_API_KEY' : 'none';
    // inject(messages): a turn nobody prompted, the way the real SDK resumes a
    // session when one of its background tasks finishes.
    const injected = [];
    let poke = null;
    const inject = (msgs) => { injected.push(msgs); poke?.(); };
    calls.queries.push({ options, inject });
    let interrupted = false;
    const it = prompt[Symbol.asyncIterator]();
    const gen = (async function* () {
      let first = true;
      let next = null;
      while (true) {
        next ??= it.next().then((r) => ({ r }));
        const got = await Promise.race([next, new Promise((res) => { poke = res; if (injected.length) res(); })]);
        poke = null;
        if (!got) { for (const m of injected.shift()) yield m; continue; }
        next = null;
        const { value, done } = got.r;
        if (done) return;
        calls.prompts.push(value);
        if (first) {
          first = false;
          yield {
            type: 'system', subtype: 'init', apiKeySource, permissionMode: (typeof initMode === 'function' ? initMode(options) : initMode) ?? options.permissionMode,
            model: resolveModel(options.model) ?? 'claude-test', cwd: options.cwd, claude_code_version: '0.0.0-fake',
            tools: ['Bash', 'Read'], session_id: options.sessionId ?? options.resume,
          };
        }
        for await (const m of (script ?? defaultScript)(value, options, () => interrupted)) yield m;
      }
    })();
    return Object.assign(gen, {
      accountInfo: async () => {
        if (checkCwd && options.cwd && !existsSync(options.cwd)) throw new Error(LAUNCH_FAILED);
        if (failsLeft > 0) { failsLeft -= 1; throw new Error('Claude Code process exited with code 3221225794'); }
        return (typeof accountOverride === 'function' ? accountOverride(options) : accountOverride) ?? ({
        tokenSource: env.CLAUDE_CODE_OAUTH_TOKEN ? 'CLAUDE_CODE_OAUTH_TOKEN' : undefined,
        ...(env.ANTHROPIC_API_KEY ? { apiKeySource: 'ANTHROPIC_API_KEY' } : {}),
        apiProvider: 'firstParty',
      });
      },
      supportedModels: async () => [{ value: 'default', displayName: 'Default' }, { value: 'haiku', displayName: 'Haiku' }],
      supportedCommands: async () => [{ name: 'review', description: 'Review', argumentHint: '' }],
      interrupt: async () => { interrupted = true; calls.interrupts += 1; },
      setPermissionMode: async (mode) => { calls.modes.push(mode); return { mode }; },
      setModel: async (m) => { calls.models.push(m); },
    });
  }

  return {
    calls,
    query,
    tool: (name, description, shape, handler) => ({ name, description, shape, handler }),
    createSdkMcpServer: ({ name, tools }) => ({ type: 'sdk', name, tools }),
    renameSession: async (sid, title) => { calls.renamed.push([sid, title]); },
    listSessions: async () => [],
    getSessionMessages: async () => [],
    getSessionInfo: async () => undefined,
  };
}

/** Say hi, then finish. */
export async function* defaultScript() {
  yield { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hi' } } };
  yield { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'Hi there' }] } };
  yield { type: 'result', subtype: 'success', usage: { input_tokens: 10, output_tokens: 3 }, duration_ms: 900, num_turns: 1 };
}

/** Ask to run a tool, and report what the answer was. */
export function askScript(tool = 'Bash', input = { command: 'touch x' }) {
  return async function* (_msg, options) {
    yield { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'tool_use', id: 'tu1', name: tool, input }] } };
    const ac = new AbortController();
    const r = await options.canUseTool(tool, input, { signal: ac.signal, suggestions: [{ type: 'addRules', rules: [{ toolName: tool }], behavior: 'allow', destination: 'localSettings' }] });
    yield { type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: `answer:${r.behavior}:${JSON.stringify(r.updatedInput ?? r.message)}` }] } };
    yield { type: 'result', subtype: 'success', usage: { input_tokens: 5, output_tokens: 5 }, duration_ms: 10, num_turns: 2, _answer: r };
  };
}

/** Any zod chain (z.object({...}).describe(...).optional(), z.enum([...]) …) is accepted and ignored. */
const chain = () => new Proxy(() => {}, { get: (_t, k) => (k === 'then' ? undefined : () => chain()), apply: () => chain() });
export const fakeZ = new Proxy({}, { get: () => () => chain() });

export const TOKEN = 'sk-ant-oat01-' + 'A'.repeat(40);

/**
 * A turn refused for the subscription's usage limit, shaped like CLI 2.1.333's
 * (transcripts on CT105, 2026-12-02): a rejected rate_limit_event, then the
 * CLI's synthetic assistant message with `error: 'rate_limit'`, then the result.
 * `resetsAt` in seconds, or null for a limit that came with no reset time.
 */
export function* limitTurn(resetsAt, type = 'five_hour') {
  yield { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', ...(resetsAt ? { resetsAt } : {}), rateLimitType: type, isUsingOverage: false } };
  yield { type: 'assistant', parent_tool_use_id: null, error: 'rate_limit', message: { id: `lim-${Math.random()}`, model: '<synthetic>', content: [{ type: 'text', text: "You've hit your 5-hour limit · resets 11:30am (America/Chicago)" }] } };
  yield { type: 'result', subtype: 'success', is_error: true, num_turns: 1, usage: { input_tokens: 0, output_tokens: 0 } };
}
