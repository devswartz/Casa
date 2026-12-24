# Token economy: keeping long Claude sessions cheap

## Findings (usage analysis, 10 days to 2026-12-14)

1. Every turn re-sends the whole conversation, so cost per turn grows with context, not with the work done in the turn.
2. Average context per turn was **170K tokens**.
3. **43 % of all cost** came from turns with more than 200K of context.
4. Only **5 compactions** happened in 10 days across all runners.
5. Cause: Opus 5.5 has a 1M window, and Claude Code auto-compacts at window minus 33K, so the default point is **~967K**.
6. One manager lived **208 h** and reached **966K** context, just under that point.
7. **73 % of messages were Bash-first turns**: many small shell round trips, each re-reading the full context.
8. Long, unfiltered command output (full test logs, whole files) is the fastest way to grow context, and it stays in context for every later turn.
9. Devon's decisions: managers stay on **Opus**. Workers are **not** defaulted to Sonnet, because Sonnet misses too much on real work.
10. So the saving has to come from **context control and fewer turns**, not from a cheaper model.
11. Runner change (this doc's companion): workers and deploy workers auto-compact at **150K**.
12. Managers get one message at **150K**, and again every 50K of growth after that: "compact_self now, or rotate_self at the next phase end".
13. Managers have a **300K** auto-compact backstop, so none can run to 966K unnoticed again.
14. Every compaction is now logged and recorded on the session's events, with its size before and after. Every turn event carries `context`.
15. Next analysis: count `note` events with `compact`, and compare `turn.context` distributions before and after this change.

## Settings (casa-runner; details in `runner/README.md` "Context control")

| What | Default | Env (wins) | `config.jsonc` `compact.` |
|---|---|---|---|
| Worker / deploy auto-compact point | 150000 | `CASA_COMPACT_WORKER_AT` | `workerAt` |
| Manager auto-compact backstop | 300000 | `CASA_COMPACT_MANAGER_AT` | `managerAt` |
| Plain phone chat | 0 (Claude Code default, ~967K) | `CASA_COMPACT_PHONE_AT` | `phoneAt` |
| Manager nudge, first at | 150000 (0 = never) | `CASA_MANAGER_NUDGE_AT` | `nudgeAt` |
| Manager nudge, again per growth of | 50000 | `CASA_MANAGER_NUDGE_EVERY` | `nudgeEvery` |
| Idle manager compacted from (conversation at turn end: context minus the fixed base) | 80000 (0 = never) | `CASA_MANAGER_IDLE_COMPACT_AT` | `idleCompactAt` |
| ... after this many idle minutes | 50 (under the 1 h cache life) | `CASA_MANAGER_IDLE_COMPACT_MIN` | `idleCompactMin` |
| Manager told to rotate_self past (hours since start) | 48 (0 = never) | `CASA_MANAGER_ROTATE_HOURS` | `rotateHours` |
| ... or past this many compactions | 3 (0 = never) | `CASA_MANAGER_ROTATE_COMPACTIONS` | `rotateCompactions` |

Mechanism: the runner sets Claude Code's own `CLAUDE_CODE_AUTO_COMPACT_WINDOW` = point + 33000 in each session's env. This was verified on Claude Code 2.1.332/2.1.333 via `getContextUsage().autoCompactThreshold`: 183000 gives exactly 150000. `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` is **not** honoured for this; it left the point at 967000. Claude Code compacts between model calls, after tool results are in, so no tool call is cut off. A `CLAUDE_CODE_AUTO_COMPACT_WINDOW` in a runner's config `extraEnv` overrides all of the above.

Outside casa (a terminal `claude`), the same effect: `export CLAUDE_CODE_AUTO_COMPACT_WINDOW=183000`, or `"autoCompactWindow": 183000` in `~/.claude/settings.json`.

## Manager overhead (agent profiler, 2026-12-14; `docs/ops/agent-profiler.md`)

Findings:
- Managers spent **38 %** of their tokens on manager/worker messages. A `get_result` was 40-46 KB; `list_workers` reached ~490 KB. Each stays in context and is re-read on every later turn.
- **14-25 %** went on re-writing the prompt cache after idle gaps over 1 h.
- One Notivelo manager ran **312 h** with **9 compactions**.
- `start_worker` failed 28 of 312 times (casa) and 40 times (Notivelo).

Changes (runner; `runner/README.md` "Teams" and "Context control"):

1. **Compact by default.** `get_result`, `list_workers` and `wait_for_workers` return short forms. `detail: true` gives the old full output unchanged, so old callers still work. Measured: a real `get_result` went from 20 KB+ (the DB copy is truncated, so this is a lower bound) to 3.3 KB. `list_workers` for 8 active and 30 finished workers went from 27.7 KB to 2.4 KB.
2. **Idle compaction.** A manager idle with at least 80K of conversation (its context minus the ~110K every request carries, which a compaction cannot remove) gets `/compact` after 50 idle minutes, while the cache is still warm. It is the same session, and it never runs mid-turn. After that it idle-closes as before.
3. **Rotate nudge.** Past 48 h or 3 compactions, the manager is told to `rotate_self` at its next phase end. It is told once, then at most every 24 h, and rotation is never forced.
4. **start_worker errors, cheaper and rarer.**

`start_worker` errors in casa.db (all projects, 3136 calls, about 300 errors, 2026-12-02 to 12-14):

| Cause | Count | Now |
|---|---:|---|
| Reply-first gate denied the call (Devon owed a reply) | 129 | The call is kept. After the reply, `start_worker {"again":true}` starts it without re-sending the brief. |
| Concurrency cap | 51 | The message lists the active workers. The call is kept for `again`. |
| No account with room (mostly work at 92 % of 5h) | 28 | The call is kept for `again`. |
| Empty `scope.paths` | 22 | Accepted as the whole tree (a sub-manager's worker: its own scope), with a warning. |
| Sub-manager scope outside its own | ~11 | The message says to narrow it, or to report blocked and ask for a wider scope. |
| Runner draining for an update | 10 | The call is kept for `again`. |
| Scope lock (old behaviour; now only a hint) | ~9 | Already a hint. Past 3 hints, they collapse to one line. |
| Absolute paths | 8 | Accepted and made relative when inside the project. Otherwise the message says to give relative paths. |
| Disk low | 6 | The call is kept for `again`. |
| Glob patterns | 4 | The glob's directory is used, with a warning. |
| Missing `scope` object (MCP validation) | 4 | `scope` is optional now. |
| Other (manager lost, git rev-parse, depth cap) | 5 | Unchanged. |

## CLAUDE.md snippet for other projects (managers and workers)

Paste as is:

```markdown
## Token economy (every turn re-reads the whole conversation)

- Batch shell work: one Bash call that runs several commands (`a && b; c`) beats several calls.
- Long output goes to a file; read only what matters: `cmd > /tmp/out.log 2>&1; tail -n 40 /tmp/out.log` or `grep -n 'FAIL\|Error' /tmp/out.log | head -20`.
- Never dump full test output into the conversation. Report pass/fail counts and the failing test names only.
- Limit every listing and log: `| tail -n 40`, `| head -n 40`, `git log --oneline -20`, `git diff --stat` before `git diff`.
- Prefer Grep and offset/limit reads over reading whole files. Never `cat` a large file to find one function.
- Use Explore or other sub-agents only for genuine fan-out (many independent places to search). Do not use them for a lookup you can do in two calls.
- Context hygiene: past ~150K tokens, compact (or, as a manager, `compact_self`); at the end of a phase, rotate (hand off to a fresh session).
- Models: Opus for design, review and subtle debugging. Sonnet only for mechanical tasks with clear instructions: deploys, test runs, simple ports and renames.
```
