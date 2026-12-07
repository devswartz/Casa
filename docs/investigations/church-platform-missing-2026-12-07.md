# Church Platform missing from the Claude page (2026-12-07)

**Answer:** "Church Platform" is registered and its machine (Work PC) is online,
but the Claude page's Projects list is built from *sessions*, not from
registered projects. Church Platform has no session at all, so there is no row.
Starting a session in it (New session -> Work PC -> Church Platform) makes it appear.
Nothing was changed.

## Evidence (read-only, live overview at 2026-12-07)
- `GET /api/v1/claude`: runner `workpc` online, v0.1.0, project list includes
  `Church Platform` -> `C:\Users\Devon\source\repos\Church-Platform`.
  ct105 and homepc list nothing church-like; no folder named *church* under /home/agent.
- `hidden_projects` is `[]` (not hidden); `rejected` is `[]`.
- Zero sessions with project "Church Platform" in the 320 served sessions (the
  459 truncated are workers only; top-level sessions are always served), and
  none in `/api/v1/claude/archived`.
- Same for Work PC's `Blender Models`, `Service app planning`, `repos`: registered, no sessions, not listed.

## Cause
`homeProjects()` in `web/assets/claude-view.js` returns rows from sessions only
(`teamsOf` + top-level sessions). Rows older than 24 h sit behind "See older (N)"
(`splitOlder`). A project with no session is never a row, and the empty state
reads "Nothing active in the last 24 hours." That hides the project rather than
failing visibly. The "New project" picker and "Already on <machine>" list do show it.

## Possible fix (needs a decision, so not done)
List every registered project (per runner) as a row, with "No sessions yet" and
a tap to start one, instead of deriving the list from sessions only.
