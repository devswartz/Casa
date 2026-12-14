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

Mechanism: the runner sets Claude Code's own `CLAUDE_CODE_AUTO_COMPACT_WINDOW` = point + 33000 in each session's env. This was verified on Claude Code 2.1.332/2.1.333 via `getContextUsage().autoCompactThreshold`: 183000 gives exactly 150000. `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` is **not** honoured for this; it left the point at 967000. Claude Code compacts between model calls, after tool results are in, so no tool call is cut off. A `CLAUDE_CODE_AUTO_COMPACT_WINDOW` in a runner's config `extraEnv` overrides all of the above.

Outside casa (a terminal `claude`), the same effect: `export CLAUDE_CODE_AUTO_COMPACT_WINDOW=183000`, or `"autoCompactWindow": 183000` in `~/.claude/settings.json`.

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
