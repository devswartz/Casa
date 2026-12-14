# Agent profiler: design and feasibility

Goal: show where every token and second of agent execution goes, by activity, in the Usage tab.
Status: design plus a working prototype (`docs/ops/profiler-prototype/profile.mjs`). Nothing is deployed.

## Answer first

- **Feasible from data we already collect.** Claude Code transcripts carry per-response usage, thinking tokens and thinking time, tool calls, tool-result sizes, error flags, timestamps and compaction records. The runner's `scanner.mjs` already reads every transcript.
- On one real 45-minute worker session (Stavro deploy worker `c6ac0a53`, Opus 5.5, $14.27) the prototype attributed:
  - **100 % of tokens.** Its price-weighted total equals the session's own `cost-state` record ($14.27) exactly.
  - **100 % of execution time.** 2,489 s attributed vs 2,479 s of API plus tool time in `cost-state`. The 219 s it spent waiting for messages are reported separately.
- **33 % of tokens are attributed exactly** from usage fields: reasoning, compaction, fixed context and cache invalidation. **The other 67 % is a best estimate:** the context cost is split by size, and the category comes from tool names and matching patterns in the Bash command. Bash was 227 of the 254 calls.
- Biggest findings:
  - In the worker, compaction cost **17 % of tokens and 11 % of time** (4 compactions at the 150K point in 45 minutes).
  - In the Casa manager, **38 %** went to manager/worker messages and **19 %** to rebuilding the prompt cache after more than 1 hour idle (the cache expires after 1 hour).

## 1. What casa records today

| Source | What it has | Gaps for profiling |
|---|---|---|
| `claude_usage` (270K rows) | One row per model response: 4 token types, 5m/1h cache writes, tool **names**, sidechain, agent id, cwd | No tool-result sizes, no errors, no thinking tokens, no timing per call |
| `claude_turns` (16K) | Per turn: tokens, `duration_ms`, `duration_api_ms`, turns | Turn-level only |
| `claude_events` (477K, casa sessions only) | `tool` (name, input), `result`, `turn` (usage, ms, `context`, `compactions`), `note`, `team` | Only sessions casa started. Stores content. Usage is per turn, not per call |
| `claude_usage_weights` | Price weights per model (Opus 5.5: in 4, out 20, read 0.2, write ×1.25 / ×2) | n/a |
| `claude_handoffs` | Rotations (fresh session takes over) | No token cost |
| `runner/src/context.mjs` | Compaction points (worker 150K, manager 300K backstop, nudges) | Policy only, no measurement |
| `docs/ops/token-economy.md` | 10-day analysis: about 170K average context, 43 % of cost from turns over 200K | One-off analysis |

Check: `claude_usage` for manager session `a3e33a40` has 1,640 rows with output 626,313 and cache_read 250,449,097, the same as the transcript. The scanner is complete for that session.

## 2. Transcript fields (Claude Code 2.1.333)

| Signal | Field | Reliable? |
|---|---|---|
| Tokens per response | `assistant.message.usage` (in, out, cache_read, cache_creation split 5m/1h). One line per content block, so **dedupe by `message.id`, per-field max** (as the scanner does) | Exact |
| Thinking | `usage.output_tokens_details.thinking_tokens`; time in `assistant.thinkingDurationMs`; `effort` per response. Thinking text is empty (signature only) | Exact |
| Tool calls | `tool_use` blocks: `name`, `input`, `id` | Exact |
| Tool results | `user.message.content[].tool_result` (`tool_use_id`, `content`, `is_error`); `toolUseResult` (`interrupted`, `persistedOutputSize` when large output is spilled to `tool-results/`) | Exact sizes |
| Timing | `timestamp` on every line; `toolInputStreamMs`; hook `attachment.durationMs` | About ±1 s wall clock |
| Compaction | `system/compact_boundary.compactMetadata`: `trigger`, `preTokens`, `postTokens`, `durationMs`; summary is a `user` line with `isCompactSummary` | Exact |
| Hidden calls | Compaction requests are **not** logged as messages. `cost-state.modelUsage` minus the transcript sum gives them (worker: 854K units, about 10K in + 33K out + 574K cache-read tokens over 4 compactions) | Exact, at session end |
| Session totals | `cost-state`: `totalCostUSD`, `totalAPIDuration`, `totalToolDuration`, `totalDuration` | Exact |
| Team messages | `user` text starting `[team]` (manager → worker); manager side: `mcp__casa__*` tool calls | Exact by name or prefix |
| Subagents | `<session>/subagents/agent-*.jsonl`, `isSidechain` | Exact files; linking to the parent call needs `agentId` |

## 3. Prototype method (one sentence each)

- **Output tokens:** thinking tokens go to *reasoning*; the rest is split over the response's tool calls by input size (text goes to *productive*).
- **Context ("carry"):** each request re-reads everything before it. The context growth between requests (exact) is split by size over what arrived: tool results, `[team]` messages, summaries. Each item then pays one cache write and a cache read on every later request until the next compaction. Reads are scaled so each request sums to its real `cache_read`.
- **Cache invalidation:** a cache write more than 2K tokens above the growth. It is marked *TTL expiry* when it follows more than 1 h of idle time.
- **Large outputs:** anything a tool result carries beyond 4K tokens goes here instead of the call's category.
- **Failed attempts:** `is_error` or interrupted results, except build/test.
- **Repeats:** the same normalised Read path, Grep pattern or Bash command seen earlier; for build/test, re-running with no edit in between.
- **Time:** model time runs from the trigger line to the last block, with thinking time going to *reasoning*. Tool time runs from the `tool_use` line to the `tool_result` line, with parallel calls sharing the interval. Compaction time is `durationMs`. Waiting for workers or for Devon (`wait_for_workers`, `AskUserQuestion`) is excluded from execution time.

Run: `node docs/ops/profiler-prototype/profile.mjs <transcript.jsonl> [--json]`. It prints only names, counts and sizes, and handles a 30 MB transcript in 0.3 s.

## 4. Measured: worker `c6ac0a53` (45 min, 254 calls, 4 compactions)

| Category | Tokens % | of which output / context | Seconds | Time % | Calls |
|---|---:|---|---:|---:|---:|
| Productive (edits, ssh, scripts, replies) | 29.3 | 2.06M / 2.11M | 1,056 | 42.4 | 106 |
| Compaction/handoff | 16.9 | hidden 0.85M / 1.56M | 263 | 10.6 | 4 |
| File reads | 14.0 | 0.13M / 1.88M | 83 | 3.3 | 56 (4 repeats, 0.7 %) |
| Build/test | 9.2 | 0.75M / 0.57M | 340 | 13.6 | 27 (0 pure re-runs) |
| Fixed context (system + task) | 9.1 | 0 / 1.30M | 0 | 0 | n/a |
| Exploration | 7.3 | 0.13M / 0.92M | 92 | 3.7 | 46 |
| Reasoning (thinking) | 6.9 | 0.99M / 0 | 527 | 21.2 | n/a |
| Large outputs (>4K tokens per result) | 3.5 | 0 / 0.51M | 0 | 0 | n/a |
| Failed attempts | 2.0 | 0.13M / 0.15M | 70 | 2.8 | 10 |
| Manager/worker messages | 1.6 | 0.13M / 0.10M | 58 | 2.3 | 9 |
| Cache invalidation | 0 | 0 | 0 | 0 | 0 |
| Planning | 0 | 0 | 0 | 0 | 0 |

Units are price-weighted tokens (1M units = $1 at list price). Total: 14.27M units, 2,489 s.

**Manager `a3e33a40`** (Casa manager, 9 days, mostly Sonnet 5.5, $65.65; 1,054 calls; 12 compactions):

| Category | Tokens % | Time % |
|---|---:|---:|
| Manager/worker messages | 38.3 (output 5.6, context 32.6) | 44.5 |
| Cache invalidation (25 of 30 events after more than 1 h idle) | 24.6 (19.4 from TTL expiry) | 0 |
| Compaction/handoff | 17.1 | 10.5 |
| Fixed context | 8.0 | 0 |
| Productive | 5.0 | 22.8 |
| Exploration + file reads | 2.8 | 2.6 |
| Reasoning | 1.8 | 14.9 |
| Failed attempts | 1.6 | 4.7 |
| Large outputs | 0.9 | 0 |

Failed attempts include 28 of 312 `start_worker` calls that returned an error.

Positive control: the worker shows 0 cache invalidations, and the same detector finds 30 in the manager, so the zero is a real result, not a blind spot.

## 5. Reliable now vs needs new instrumentation

| Category | From transcripts today | Needs |
|---|---|---|
| Reasoning | **Exact** (thinking tokens + ms) | Labelling "excessive" needs a baseline per effort level |
| Compaction | **Exact** (boundary + hidden calls) | Handoff cost: join `claude_handoffs` (writer session) |
| Cache invalidation | **Exact** from usage; TTL vs mid-session split | The *reason* (tool-set change, model switch) |
| Large outputs | **Exact** sizes; token split estimated | n/a |
| Messages | Exact by tool name / `[team]` prefix, per side | Linking both sides (brief cost in manager + its carry in worker) by message id |
| Build/test | Pattern match on the command (heuristic) | Runner-side command labels; test pass/fail |
| Exploration / reads | Tool names exact; Bash pattern match heuristic | **Repeats across sessions** (hashed keys stored per project) |
| Failed attempts | Proxy: errored calls | **Real failed implementations**: edits later reverted (git diff churn per worktree), tests failing after an edit |
| Planning | No signal (no TodoWrite or plan mode used) | Detect plan-like long text and re-planning; manager "phase" marks |
| Seconds per call | Good from timestamps (±1 s) | Exact `durationMs` per call (SDK hook `PostToolUse`) |
| Subagents | Files present, tokens readable | Link `agentId` to the parent `Agent` call |

## 6. Data model

Keep content on the runner. Ship features only.

`claude_calls`: one row per tool call.

| Field | Note |
|---|---|
| `tool_use_id` PK, `session_id`, `runner`, `msg_id` | `msg_id` joins `claude_usage` |
| `ts_use`, `ts_result` | ms |
| `tool` | Tool name |
| `cls`, `cls_v` | Category assigned on the runner, plus the classifier's version |
| `key_hash` | HMAC of the normalised path, pattern or command, salted per project, so repeats can be found without storing content |
| `in_bytes`, `out_bytes`, `persisted_bytes` | Sizes |
| `is_error`, `interrupted`, `sidechain`, `agent_id` | Flags |

`claude_marks`: one row per event that changes the context.

| Field | Note |
|---|---|
| `session_id`, `ts`, `kind` | `compact`, `summary`, `team_in`, `prompt`, `rotate`, `cost_state` |
| `trigger`, `pre_tokens`, `post_tokens`, `duration_ms`, `bytes` | |
| `hidden_units` | Only on `cost_state` |

`claude_usage` gains `thinking_tokens`, `thinking_ms`, `first_ts`, `last_ts`, `effort`.

`claude_profile`: derived, one row per session × category.

| Field | Note |
|---|---|
| `units`, `out_units`, `carry_units`, `seconds`, `calls`, `repeat_units` | |
| `algo_v` | Recomputed by the server when a session goes idle or when the algorithm changes |

Size: about 150 bytes per call. `claude_events` holds 148K tool calls, which comes to about 25 MB in `claude_calls`. Prune `claude_calls` after 90 days; keep `claude_profile` indefinitely.

## 7. Where to hook

- **Runner, inside `scanner.mjs`.** It already reads every transcript on every machine, not only casa sessions, and parses assistant lines. Add:
  - user-line parsing for result sizes and errors,
  - compaction records and `cost-state`,
  - the command classifier and key hashing.

  Ship the new rows in the existing acked `scan` frame (`SCAN_V` 2). The runner must do the classifying, because command text never leaves the machine.
- **Server.** Run the attribution (carry, invalidation, time) over the stored features, so the algorithm can change without updating any runner. Results go to `claude_profile`.
- **Not via SDK events in `session.mjs`.** They only see casa sessions, while the shared account limit is spent by every session.

## 8. What Devon sees (Usage tab, "Where it went")

- **One stacked bar each for tokens and time.** Covers the chosen period; filter by project, role (manager/worker/deploy) or session. Each category shows its $ amount and its %.
- **Top offenders.** The sessions with the highest non-productive %, the largest single results, the most compactions, and cache-expiry events (manager went idle for more than 1 h).
- **Trend.** Weekly share per category, to check whether a change (for example the 150K compaction point) helped.
- **Per-session card.** The same 12 rows as section 4, on the session's own page.
- **Stale data is a visible fault.** A runner whose last scan is old shows that on the card. Missing data is never shown as an empty bar.

## 9. Cost and privacy

- **Cost.** The prototype parses a 30 MB transcript in 0.3 s. As an incremental scan step the cost is negligible next to what the scanner already does. No model calls.
- **Privacy:**
  - Only tool names, categories, sizes, counts, timings, salted hashes and token numbers leave the runner. No prompts, file contents, commands, paths or results.
  - The salt stays on the runner.
  - `claude_events` already stores tool inputs for casa sessions. This design adds no new content.

## 10. Phases

| Phase | What | Effort |
|---|---|---|
| **1 (smallest useful)** | On the runner, per session going idle: run the prototype logic and ship 12 summary rows. Server stores them in `claude_profile`. Usage tab: the stacked bars plus the per-session card | About 1 worker-day |
| 2 | Per-call rows (`claude_calls`, `claude_marks`), server-side attribution, top offenders, repeats across sessions via hashes, subagent linking | 2–3 days |
| 3 | New instrumentation: per-call `durationMs` (hook), git churn for failed attempts, test pass/fail, planning detection, a manager-idle cache alert | Each item separate |

## 11. Would "persistent project state" pay off? (estimate)

Measured on the worker above, plus team spend from `claude_usage` for the last 14 days. Casa team: workers $499, manager $75, deploy $39. All casa-run sessions: workers $6,098, managers $1,186, deploy $435.

| Idea | Measured target | Estimated saving | Confidence |
|---|---|---|---|
| Code index + decisions file | Exploration + reads = **21 %** tokens, 7 % time. But orientation before the first edit was only **3.1 %** (first edit at 2.7 min), and exact repeats only **0.7 %**. Most reading is targeted reads of files being changed | **About 5–8 % tokens, 1–2 min** per worker like this one | Guess for anything beyond orientation and repeats. Repeat re-orientation across sessions is not yet measurable (needs phase 2 hashes) |
| Deterministic verify stage (returns failures only) | Build/test **9.2 %** (carry 4.0 %, output 5.2 %, mostly writing test commands) + large outputs **3.5 %**. Test wall time 340 s | **About 5–8 % tokens.** Time barely changes: the tests still run, unless verify moves off the model's critical path | Carry and large-output share measured; the share of command-writing saved is a guess |
| Scoped worker context (follows from the two above) | Compaction **17 %** tokens, **11 %** time: 4 compactions in 45 min | If context grows half as fast, about half the compactions: **about 8 %** | Guess (assumes compactions scale with context growth) |
| Scheduler / task graph | Worker side messages **1.6 %**. Manager side messages **38 %** of the manager, but the manager is **about 12 %** of team spend, so about 5 % of team spend. Manager TTL expiry is about 19 % of the manager, about 2–3 % of team spend | Taking polling and merge bookkeeping off the model: **about 2–3 % of team spend** | Medium. Manager share measured on one manager plus a 14-day aggregate |

Verdict:

- An index plus a verify stage plausibly saves **10–15 %** of worker tokens, and more if it also cuts compactions. That is real but not transformative: about 30 % of a worker's spend is the work itself.
- Coordination overhead is **not** big enough on token grounds to justify a full scheduler.
- Cheaper fixes target the measured hot spots:
  - **Manager cache expiry.** Compact before going idle; or a keep-warm ping every ~55 min, since reading a cached context costs 1/40 of rewriting it, so pinging pays off for idle gaps under about 40 h.
  - **Shorter `start_worker` briefs.**
  - **Fix the 9 % of `start_worker` calls that error.**
- Planning is unmeasured (0 detected), so "repeated architectural planning" is neither confirmed nor ruled out.

## 12. Limits of the prototype

- Tokens are split by size as if every byte cost the same; images are counted at a nominal size.
- Bash classification is pattern matching. *Productive* is the leftover bucket (ssh, python3, heredoc writes, podman).
- Repeats are exact-key matches within a session only.
- Assumes earlier responses' thinking stays in context the way their other output does.
- Subagent transcripts are counted, not attributed (neither session had any).
- `cost-state` exists only once a process ends, and covers the whole session across resumes. Live sessions get no hidden-call total.
- Two sessions measured: one worker in full, one manager as a summary. Treat the percentages as one sample each, not a fleet average.
