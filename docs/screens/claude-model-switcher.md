# Claude page: session sheet Model switcher

The ⋯ sheet's **Model** row shows one pill per model family (and flavour, e.g. a 1M-context
variant), the newest version only, labelled like "Opus 4.8". The pills wrap and share the row, so
nothing scrolls sideways on a phone.

- The runner's model list (`supportedModels()`) is the only source. "Newest" is a numeric version
  parse of each id (`claude-opus-4-8`) or, failing that, its label ("Opus 4.8"), so a new model
  appears with no code change. `modelPills()` in `web/assets/session-sheet.js`.
- An unversioned alias ("opus") shows only when its family has no versioned option.
- A session on an older model keeps working: that model gets an extra pill, "Opus 4.6 (current)".
- Picking a pill sends the option's real value, as before (`data-ss-set="model"`). Plain taps only.

## Opus / Sonnet 5.6 (2026-12-21)

The runner's SDK 0.3.354 (bundled Claude Code 2.1.354) lists `opus` as "Opus 5.6" and `sonnet` as
"Sonnet 5.6", with the previous versions as explicit ids (`claude-opus-5-5`, `claude-sonnet-5-5`).
Because the alias's label parses to 5.6, it wins its family, so the pills read Opus 5.6 · Fable 5.2 ·
Sonnet 5.6 · Haiku 5.5. A session reporting `claude-opus-5-6` selects the `opus` pill; one still on
`claude-opus-5-5` keeps an extra "Opus 5.5 (current)" pill. No UI code changed for this; the test
`test/model-label.test.mjs` pins that list.
