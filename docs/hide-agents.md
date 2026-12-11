# Hide agents that report to a manager

Claude home → Projects header → **Hide agents** switch (▾ beside it: all
projects or only chosen ones). Code: `web/assets/agent-visibility.js`,
`src/claude-groups.ts`.

- **Saved per user on the server** (`GET/PUT /api/v1/claude/view-prefs`
  `{hide_agents:{on,scope,projects}}`); localStorage `casa.claude.hideAgents` is
  only the device's copy for the first paint. Never chosen = **on**. An account
  with no choice takes the first device's old per-device choice.
- Workers (rows with `parent_id`) fold into an "N agents" button on their
  manager's row. Anything that needs Devon stays visible.
- **Project leads.** Each project has its own top-level manager, so the data
  had no link between, e.g., the five Suite part projects on workpc and the
  `Suite` project (diagnosed 2026-12-10: six separate manager rows even with the
  setting on). A project can name a lead project on the same runner:
  `PUT /api/v1/claude/projects/<runner>/<project>/lead {"lead":"Suite"}` (`null`
  clears; cycles refused; agents add `"from":"agent","as":"<name>"`), or
  Projects → Edit → *Reports to*. Stored in `claude_projects.lead`, sent as
  `overview.project_leads`. With the setting on, the part's manager (and its
  team) folds into the lead manager's row ("5 managers · 34 agents"), unless it
  or one of its agents needs Devon. No live lead manager = nothing folds.
