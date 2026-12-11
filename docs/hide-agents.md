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

## Sub-managers always fold (2026-12-11)

Folding a project into its lead no longer depends on **Hide agents**. Devon's
account had it off, so the five `Suite *` cards stayed on the list even though
the lead links were set (checked live: `project_leads` held all five ->
`Suite`). Now a project whose lead is another project on the same runner never
draws its own card; it is a row in the lead card's "N sub-managers" button
(tap: name, state, agents working / done, last activity; tap a row to open
it). The lead card's status line and crew bar count the parts' agents, and
"N need you" shows on the button when any part (or its agents) needs Devon.
The lead is the stored one (`claude_projects.lead`) or, with none, the longest
other project on the runner whose name plus a space starts this one's
("Suite Files" -> "Suite"). **Hide agents -> options -> Show every project as
its own card** (`hide_agents.flat`) restores the flat list.

## Needs-you list (2026-12-11)

A folded sub-manager no longer adds its own "Done · Suite Documents" card.
The server tags each need with `lead` / `lead_sid` (`topLeadOf`, same rule as
the fold above; a lead with no live manager folds nothing) and a team card with
`crew` counts. `foldNeeds` (needs-view.js) merges sub-manager team cards into
the lead's card ("+ 5 sub-managers: 180 workers: 178 done · 2 stopped", a button
per part opens it; with no lead card yet one is made on the lead's session).
Questions, plans, approvals, faults and notifies from a part stay, titled
"Suite › Suite Documents". The tab badge counts the folded list. A part's
"Your team finished" push is skipped (it is in the lead's). **Show every
project as its own card** (`flat`) restores the old list.
