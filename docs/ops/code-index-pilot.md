# Code-index MCP pilot (2026-12-14)

Question: can a code-intelligence MCP server stop agents re-exploring casa with grep/glob/read?
**Short answer: not yet, and not on its own.** On casa questions the indexes were never more complete than `rg`, and they made a session **cheaper only when the question is one symbol's callers**. Left to choose, agents ignored the tools or used them and then re-checked everything with `rg`.
Recommendation: **thin wrapper over codegraph, piloted on ct105 workers only**, with grep still first-class (details at the end).

Legend: **M** = measured on CT105 against a clone of casa at `71e0b9e` (1,078 files). **E** = estimated.
Sandbox: everything lives in `/home/agent/code-index-pilot/` (isolated HOME, npm prefix, uv). No global config was touched.

## 1. Options surveyed (GitHub, 2026-12-14)

| Server | Engine / langs | Tools | Index & updates | Worktrees | Licence, maturity |
|---|---|---|---|---|---|
| **oraios/serena** 2.1.0 | LSP (tsserver etc.), 30+ langs | 21 (find_symbol, find_referencing_symbols, overview, rename/replace/insert, memories). Default claude-code mode is a 2-tool REPL. | `.serena/cache` per project, LSP stays live | one project per server = per worktree | GPL-3.0 (SolidLSP MIT), 32k★, active |
| **colbymchenry/codegraph** 1.6.7 | tree-sitter, ~35 langs | 1 (`codegraph_explore`); more behind `CODEGRAPH_MCP_TOOLS` | `.codegraph/` SQLite per checkout, file-watcher auto-sync | detects a nested worktree borrowing the main index and warns (`src/sync/worktree.ts`) | MIT, 80k★, created 2026-01, fast-moving. Telemetry ON by default (`--no-telemetry`) |
| **DeusData/codebase-memory-mcp** 0.13.0 | tree-sitter in C, 165 langs | 17 (search_graph, trace_path, search_code, ADR, …) | per-user daemon, index in `~/.cache` | each worktree = separate project (`ignore_worktrees` opt) | MIT, 50k★, its installer adds hooks |
| jgravelle/jcodemunch-mcp | tree-sitter, 81 langs | 90+ behind 6 | per project | – | non-commercial only |
| isaacphi/mcp-language-server | proxies any LSP (Go) | ~6 | none (LSP) | per server | BSD-3, last push 2026-03 |
| ktnyt/cclsp | LSP proxy | ~6 | none | per server | MIT, 2026-02 |
| johnhuang316/code-index-mcp | tree-sitter + search | ~15 | per project | – | MIT, last push 2026-07 |
| wrale/mcp-server-tree-sitter | – | – | – | – | archived |

All three tested servers run on Windows (workpc/homepc): Serena needs Python/uv plus a language server; codegraph is Node; cbm ships a static binary.

## 2. Cost to run (M)

| | Serena | codegraph | cbm |
|---|---|---|---|
| First index | 14.5 s, 86 MB | 9.9 s, 68 MB | 6.3 s, 91 MB |
| Server start → first answer | ~1 s + 2–3 s LSP warm-up | 0.13 s + 13 ms | 0.7 s + 25 ms |
| RAM per session | **1,868 MB** (with tsserver) | 212 MB | 107 MB (shared daemon) |
| tools/list | 25.2k chars (21 tools) | 1.9k chars (1 tool) | 21.9k chars (17 tools) |
| Server `instructions` | 130 chars | **6.7k chars** | 1.1k chars |
| Added to every prompt, Claude Code 2.1.332 | **+384 tok (M)**: schemas deferred behind ToolSearch | **+2,080 tok (M)**: mostly its instructions | ~+400 tok (E) |

Serena's 1.9 GB per session rules it out for 8 parallel workers on a 24 GB box.

## 3. Five questions, tool output only, no model (M)

Each answer is graded against ground truth worked out by hand. The grep column is an expert who already knows what to search for.

| Question | grep/rg baseline | Serena | codegraph (symbol query) | cbm |
|---|---|---|---|---|
| Q1 `decide()`: definition and all callers incl. tests/tools | 3 calls, 15.1k, **complete** | 1 call, 1.0k, only the 2 same-file callers ✗. With a `runner/jsconfig.json`: 34.5k, complete | 1 call, 12.0k, **complete** (incl. 61 test sites, flags the other `decide`s) | 2 calls, 0.7k, complete but no line numbers |
| Q2 how asset `?v=` versioning works | 5 calls, 16.1k, complete | 2 calls, 1.8k, code callers only ✗ (misses Dockerfile, sw.js, shell.js) | 1–2 calls, 2.6–9.4k, partial ✗ | grep-mode search, 2.6k, partial |
| Q3 route for the money month view → handler → test | 3 calls, 1.8k, complete | 1 call, 1.0k, misses the test ✗ | 1 call, 1.8k, **complete** | 1 call, 5.1k, misses the test ✗ |
| Q4 who uses which export of `runner/src/context.mjs` | 2 calls, 1.6k, complete | **wrong** (`{}`) without jsconfig. With it: ~14 calls, ~9k, complete | 1 call, 24.9k blast radius, right files ✓ | 1 call, 1.4k, function names only, partial |
| Q5 tests covering iMessage contact-name lookup | 5 calls, 17.1k, complete | 2 calls, 5.6k, finds no tests ✗ | 1 call, 1.3k, finds 1 of 2 tests ✗ | 1 call, 0.7k, no tests, 1 false match ✗ |
| **Complete answers** | **5/5** | 0/5 as-is, 2/5 with jsconfig | **2/5** (+Q4 files) | 1/5 |

Why the indexes miss things in casa specifically:
- **Tests import `../dist/X.js` dynamically** (`await import(...)`), so neither an LSP nor a tree-sitter graph links `test/*.mjs` to `src/*.ts`. codegraph partly recovers this through unresolved text references.
- **`runner/` has no jsconfig.** tsserver treats each `.mjs` as its own project, so Serena finds no cross-file references (it returned `{}` for Q4). tree-sitter tools do not care.
- **Non-code wiring** (Dockerfile sed, `sw.js`, literal `?v=83` in 79 files) is text, not symbols. Only grep sees it.
- codegraph's **free-text** queries were noisy (~25k chars, drifting into unrelated `call`/python imports). Its **symbol-form** queries ("who calls `X`?") were precise.

## 4. Headless `claude -p`, with and without an index (M)

Opus 5.5 (with Haiku sub-calls), run in the clone, using `--strict-mcp-config` and a temporary `--mcp-config` file. Tokens are per run; Q1 is the mean of 3 runs. The first runs paid cache creation, so compare **total input** (cache_read + cache_creation), not dollars. Uncached input was 8–16 tokens in every run.

| Run | Turns | Secs | Total input | cache_read | cache_create | Output | Cost | Used the index? | Answer |
|---|---|---|---|---|---|---|---|---|---|
| Q1 none (×3) | 4.7 | 19.6 | **157.5k** | 139.3k | 18.2k | 2.1k | $0.214 | – | 3/3 complete |
| Q1 codegraph (×3) | 6.0 | 20.7 | **263.3k (+67 %)** | 238.4k | 24.8k | 2.1k | $0.288 | 1 explore, then 4 Bash, every run | 3/3 complete |
| Q1 serena (×3) | 4.7 | 19.5 | 164.7k (+5 %) | 146.3k | 18.4k | 2.0k | $0.217 | **never** (Bash only) | 3/3 complete |
| Q1 codegraph, nudged | 5 | 21.9 | 212.2k | 175.7k | 36.5k | 2.1k | $0.369 | 1 explore + 3 Bash | complete |
| Q1 serena, nudged | 5 | 21.5 | 182.7k | 143.4k | 39.3k | 1.6k | $0.374 | ToolSearch + find_symbol + refs + 1 Bash | complete |
| Q4 none | 3 | 11.1 | 82.7k | 67.6k | 15.2k | 1.0k | $0.156 | – | complete |
| Q4 codegraph | 3 | 11.2 | 89.2k | 72.4k | 16.8k | 1.0k | $0.170 | no | complete |
| Q4 serena | 3 | 11.5 | 84.6k | 77.0k | 7.6k | 1.1k | $0.099 | no | complete |
| Q4 codegraph, nudged | 5 | 18.9 | 195.0k (2.4×) | 165.6k | 29.4k | 1.9k | $0.307 | 1 explore + 3 Bash | complete |
| Q4 serena, nudged | **19** | 32.4 | 264.6k (3.2×) | 227.8k | 36.8k | 3.6k | $0.413 | 13 × find_referencing_symbols | complete |

What this shows:
1. **Nobody needed the index to be right.** Every arm answered Q1 and Q4 correctly.
2. **The index adds a step; it does not replace any.** codegraph's answer has no line numbers, so the agent re-ran `rg` to get them. Each extra turn re-reads the whole context, so total input went **up 67 %**.
3. **Agents do not pick the index unprompted.** Serena was never used without a nudge. The box's CLAUDE.md ("prefer Bash", "use `rg --no-ignore`") pulls them to rg.
4. **Nudged, it got worse.** Per-export questions turn into one LSP call each (19 turns on Q4).
5. The cheapest Q1 run of all was the plain-grep one ($0.138, 4 turns).

## 5. Fit with casa

| Topic | Finding |
|---|---|
| Shared vs per-worktree index | Workers each have their own worktree (`.claude/worktrees/<name>` or `~/.config/casa-runner/worktrees/...`). A per-worktree index costs ~10 s and ~70 MB per worker (M), which is acceptable. A **shared main index is wrong for workers**: their edits are exactly what it would not see (codegraph warns about this; cbm indexes each worktree separately anyway). Best (E): copy main's `.codegraph/` into the new worktree, then let auto-sync re-index the diff. |
| Prompt overhead | Deferred schemas make tool count nearly free (+384 tok, M). Server **instructions are not deferred**: codegraph's add 2.1k tok to every request (M). At ~200 requests per worker-hour (E) that is ~0.4M cache-read tokens per hour, so the wrapper should drop or shorten them. |
| Lifecycle | A codegraph `serve --mcp` process (plus its watchdog) outlived its MCP client in this pilot and had to be killed by hand (M). The wrapper must reap it at session end (procguard). |
| Startup | codegraph and cbm are under 1 s. Serena needs 3–4 s before its first answer, plus 1.9 GB. |
| Windows (workpc/homepc) | All three are supported upstream. Untested here, since workpc is offline and homepc asleep. |
| casa blind spots | dist dynamic imports (tests ↔ src); no `runner/jsconfig.json` (LSP tools only); Dockerfile/sw.js/asset-literal wiring. |
| Layers 4–5 we would build | **Semantic notes** ("why is X like this", invariants, rules such as no tar into `/opt/casa`) and **engineering history** (which worker report or commit changed X and why). Serena "memories" and cbm "ADR" are just free-text files; neither links to git or to worker reports. We would have to build both, e.g. an index over `git log -L` / blame plus the runner's worker reports and `docs/`, keyed by symbol. This is where the real "stop re-exploring" win is (E), because the code-structure questions are already cheap with rg. |

## 6. Recommendation

**Thin wrapper over codegraph** (not as-is, not our own yet):
- MIT, fast, 212 MB, tree-sitter (no jsconfig needed), auto-sync, worktree-aware. It was the only server that answered the hardest caller question (Q1) completely in one call.
- The wrapper: `--no-telemetry`; replace its 6.7k-char instructions with ~3 lines ("for *who calls / what uses symbol X*, call codegraph_explore with the symbol name, then use rg for lines"); seed each worker worktree's index from main.
- Not Serena (1.9 GB per session, blind on `runner/`, GPL). Not cbm (incomplete answers, a hidden per-user daemon, an installer that edits hooks).
- **Do not expect token savings from structure lookup alone.** Measured, it costs more unless the answer saves a follow-up grep. The bigger lever is layers 4–5 (notes + history), which no surveyed server provides.

**Smallest next step (one runner, opt-in):**
1. Add an optional per-project `mcpServers` entry to the runner's session options (`runner/src/session.mjs` currently passes only `{ casa: casaMcp }`). Enable it only for **ct105 workers on project Casa**, using a stdio entry `codegraph serve --mcp --no-telemetry` with cwd = the worktree.
2. At worker spawn, copy `.codegraph/` from the main checkout if present, then `codegraph sync` (only the diff); else `codegraph init` (~10 s, M).
3. Run it for a week. Compare per-worker `turn.context` and turns against non-indexed workers using the token-economy events (`docs/ops/token-economy.md`), and count how often `codegraph_explore` is called.
4. Keep it only if workers that use it finish with less total input. Otherwise drop it and spend the effort on layer 4–5 notes.

## Reproduce

`/home/agent/code-index-pilot/`:
- `env.sh`: the isolated environment.
- `scripts/mcpcall.mjs <server.json> <calls.json>`: raw MCP calls; results are in `scripts/runs/`.
- `headless/run.sh <none|codegraph|serena> <id> "<prompt>"` and `headless/summarize.py`.
- `repo/`: the clone, with `runner/jsconfig.json` as an experiment only.

Delete the whole directory when done. Nothing outside it was changed.
