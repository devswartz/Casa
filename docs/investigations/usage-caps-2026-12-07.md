# Claude plan caps: what casa's usage data says (2026-12-07)

Devon's question: *"With the data we are gathering on usage, can you tell what the usage cap is on my
plans, and does that change depending on the day?"*

> **Update, 2026-12-07: personal is now on Ultra.** From 2026-12-07 the personal account has no 5-hour
> window, only the weekly one, and its weekly cap is much larger than work's. The per-account cap numbers
> below were measured before the upgrade: they still describe work, but are **outdated for personal**
> (its 5-hour figures no longer apply at all). Routing changed with it: `docs/ops/no-default-account.md`.

## Short answer

- **Weekly cap: about 1,100 casa usage units on both accounts** (work ≈ 1,120, personal ≈ 1,070). This is
  the best-measured number here: the weekly meter tracked casa's own count within about 1 point all week.
- **5-hour cap: work ≈ 115 units. Personal ≈ 89 units, but only ≈ 64 on weekday mornings and middays.**
- **Does it change by time? Yes, on the personal account only.** From 7 am to 1 pm Chicago time on
  weekdays (Anthropic's published peak window, 5–11 am Pacific), the personal account's **5-hour meter
  runs about 1.4× faster** for the same work. Its weekly meter does not, and neither of the work account's
  meters does. We have not seen a day-of-week effect beyond that, but we only have one week of data.
- In everyday terms, one usage unit is about 20 replies of typical casa agent work. So the 5-hour window
  holds about 2,400 replies on work, about 1,700 on personal off-peak and about 1,200 on personal at peak.
  The week holds about 20,000–23,000 replies.

## What casa records (where the data lives)

All of it is in `casa.db` on CT117. It was analysed from a read-only `.backup` copy; the live DB was never written.

| table | content | span used |
|---|---|---|
| `claude_ratelimits` | Anthropic's own meter readings: `five_hour_util`, `seven_day_util` (0–1, **whole-percent resolution**), each window's `*_resets` (rounded to 10 min), status. Comes from every casa session's `rate_limit_event`, plus idle `snapshot` probes. | 8,279 readings, 2026-12-01 → 12-07 (work 5,296; personal 2,983) |
| `claude_usage` | One row per model reply, scanned from transcripts on every runner (ct105, workpc, homepc): model, `input`, `output`, `cache_read`, `cache_write`, split into `cw_5m`/`cw_1h`. | 28,866 work and 13,792 personal replies since 12-01 |
| `claude_usage_weights` | casa's relative weights per model (the notional API price ratios; see `src/usage.ts` `DEFAULT_WEIGHTS`). | |

**Unit used throughout: the casa "wu" (weighted unit)**, exactly as `src/usage.ts` `weighted()` computes it:
`Σ tokens × model weight / 1e6`, where cache reads, 5-minute writes (1.25× input) and 1-hour writes (2× input)
each get their own weight. It is a ratio scale, not money. In casa's typical mix (≈70–85% Opus 5.5, the rest
Sonnet 5.5; 0% plain input, ~25% output, ~40% cache reads, ~33% cache writes by weight), **1 wu ≈ 20 replies
≈ 2.5 M tokens (almost all cache reads) ≈ 16 k output tokens.**

**Account attribution.** A reply from a casa session counts against the account the session actually ran on.
A reply from a non-casa session (tmux/interactive `claude`, cron, Claude Desktop) is counted against the runner's
*default* account, which is a guess. That was about 24% of work's rows since 12-01 (about 5% of its wu in the current week) and 0% of personal's since 12-04.
I tested the alternative, moving CT105's non-casa sessions to personal, and it fit **worse** on both accounts
(5h residual sd 6.1 → 10.7 points on work). So the stored attribution is the one used.

## Method

1. **5-hour cap.** Group readings by `five_hour_resets`; window start = reset − 5 h. For each window, the wu
   attributed to the account from window start to the last reading, against that reading's utilisation.
   I dropped windows that began before logging, and kept only windows that reached at least 15% for the fits, so
   the 1% rounding stays small. Fit: utilisation = wu / cap, through the origin, and again with an intercept,
   which would show up as unseen use. Cross-check: **segments** between consecutive readings at least 45 min
   apart inside one window (Δ% against wu in between). That gives more samples and is independent of where the
   window starts.
2. **7-day cap.** The same thing against `seven_day_util`, from reset − 7 d, plus an increment fit from the
   first reading. The increment fit avoids relying on transcript coverage before logging began.
3. **Time dependence.** Split each window's or segment's wu into Anthropic's peak window (weekdays 05:00–11:00
   America/Los_Angeles = 07:00–13:00 Chicago) and the rest, and fit a separate cost for each. Also: by day of
   week, weekday vs weekend, and by hour of day (Chicago).
4. **Separating "peak costs more" from "unseen use at peak"** (Devon's phone and claude.ai are used in the
   daytime too): fit the 5h meter and the 7d meter on **the same segments**. Use casa doesn't see would push
   *both* meters up. A peak-hour 5-hour adjustment pushes only the 5h one, because Anthropic said weekly limits
   are unchanged.
5. **Model and token weights.** Segment regressions with wu split by model family, and by token type.

## Numbers

### 5-hour window

| | work | personal |
|---|---|---|
| usable windows (≥15% used) | 22 (17) | 20 (12) |
| single fit: cap5 | **114.9 wu** (slope ±2.3%), residual sd 6.1 pts | 78.6 wu (±5.1%), residual sd 11.0 pts, a poor fit because it mixes peak and off-peak |
| per-window median wu per 1% (IQR) | 1.13 (1.05–1.19) | 0.86 (0.67–0.90) |
| peak / off-peak fit, by window | off-peak 116 wu, peak 113 wu (×1.03) | **off-peak 89 wu, peak 63 wu (×1.42)** |
| same fit, 45-min segments (87 / 64) | 1% = 1.16 vs 1.12 wu (×1.04) | 1% = 0.92 vs 0.79 wu |
| intercept (unseen use per window) | +4.3 ± 3.4 pts | −2.5 ± 9.3 pts (none detectable) |

Per-window detail for personal: the four mostly-peak windows came out at 0.57, 0.62, 0.64 and 0.68 wu per 1%.
Seven of the eight pure off-peak windows came out at 0.85–0.95; the eighth, at 1.27, began before logging was
clean. Work's mostly-peak windows (1.00–1.20) sit inside its off-peak spread (0.95–1.34).

Personal by Chicago hour, weekdays: 06:00 0.70 · 07:00 0.59 · 08:00 0.61 · 09:00 0.69 · 11:00 0.49 ·
12:00 0.65 · 14–15:00 ~0.68 · 16–17:00 0.85. On weekends every hour from 07:00 to 20:00 sat at 0.83–1.02.
(Each hourly figure rests on 1–8 short segments, so read the shape, not single hours.)

### 7-day window

| | work | personal |
|---|---|---|
| current window | Wed 12-02 10:00 → Wed 12-09 10:00 CT | Fri 12-04 04:00 → Fri 12-11 04:00 CT |
| readings | 4,348 | 2,620 |
| cumulative wu per 1%, through the week | 11.0 – 11.5, steady (87% = 959 wu) | 10.0 – 10.75, steady (46% = 488 wu) |
| increment fit | 1% = 11.19 wu, **cap7 ≈ 1,120 wu**, residual sd 0.64 pts | 1% = 10.76 wu, **cap7 ≈ 1,076 wu**, residual sd 0.40 pts |
| meter cost at peak vs off-peak | ×0.98 (±5%) | ×0.93 (±6%), i.e. **no peak penalty** |

The weekly windows are **fixed** (same reset time every week: work Wednesdays 10:00 CT, personal Fridays
04:00 CT), not rolling. The 5-hour windows start at the first use after the previous one ends.

### The decisive peak test (`w7peak.py`)

On the same 1-hour segments for personal, peak-hour use moved the **5-hour meter 1.37× as fast** per wu as
off-peak use did (±2–3%), while it moved the **weekly meter 0.93×** as fast. Put another way: in mostly-peak
segments, each 1% of weekly used 16.3% of the 5-hour meter, against 11.7% off-peak. If casa were simply
missing phone or claude.ai use at peak, both meters would rise. Only the 5-hour one did. **The personal account
has Anthropic's peak-hour 5-hour adjustment. The work account, with 13 mostly-peak segments covering 310 wu,
shows none: ×0.97.** A difference that large would have been easy to see.

### Day of week

There is only one week of data, so each weekday is seen once and day of week cannot be separated from that day's
workload. Weekday off-peak against weekend: work 1.15 vs 1.05 wu per 1% (50 / 15 segments, within noise).
Personal 0.87 vs 0.89 (24 / 27 segments, the same). **No evidence of a weekday/weekend difference apart from the
personal account's peak hours.**

### How the caps relate

| | work | personal |
|---|---|---|
| 5-hour windows per week | ≈ 9.7 | ≈ 12 off-peak, ≈ 17 at peak |
| 5h cap in replies | ≈ 2,400 | ≈ 1,700 off-peak, ≈ 1,200 peak |
| 7d cap in replies | ≈ 23,500 | ≈ 20,300 |
| 7d cap in tokens (typical mix) | ≈ 3.1 B, ≈ 18 M output | ≈ 2.6 B, ≈ 17 M output |

The two weekly caps match within about 5%, so the two plans look the same size per week. The 5-hour caps
differ: work's is ~25% larger even off-peak. I can't tell why from this data. One possibility is a different
plan type on the work account; the data does not say. The CT105 browser login (`~/.claude`) reports
`default_claude_max_5x`, but which of the two accounts that login is was not established.

## Model and token weighting (secondary finding)

Segment fits split by model family suggest that **Anthropic charges Sonnet relatively more than casa's weights
assume.** On work, 1% of the 5h meter = 1.23 Opus-wu but 0.92 Sonnet-wu (±5% / ±10%). On personal it is 0.83 vs
0.51 (±6% / ±12%). So a Sonnet token costs about 0.65–0.8× an Opus token against the meter, where casa's table
says 0.5×. Moderate confidence: the two accounts agree in direction but not in size. The split by token type
(output / cache read / cache write) is too noisy to use (±17–110%). Consequence: any cap in wu holds only for
roughly this model mix. A Sonnet-heavy week would fill the meter faster than its wu suggest.

## Caveats and residuals

- **Only one week**, and with whole-percent readings. Fine for the weekly cap, adequate for the 5-hour cap,
  thin for hour-of-day, and inadequate for day of week.
- **Unseen use.** Personal's 5h meter rose 2–5% in four windows (12-01 to 12-03) where casa saw zero use.
  That is real use outside casa: phone, claude.ai, or a CT105 interactive session counted against work. None
  has appeared since 12-04. Work showed one 1% blip. In the current weekly windows casa accounts for the meter
  within about 5%.
- **The previous weekly windows don't fit as cleanly.** Work 11-25 → 12-02 gave ~12–19 wu per 1%, and personal
  11-27 → 12-04 gave ~14–15. Before 12-01, transcripts were attributed by runner default and casa wasn't yet
  reading the meter, so wu were counted against the wrong account. Work's increment fit inside that window
  (12.1 wu per 1%) is 8% above the current week's. That could be a small cap change or leftover misattribution;
  one window can't tell them apart.
- `claude-opus-4-8` and `claude-sonnet-4-6` have no casa weight. Here they took Opus 5 / Sonnet 5 weights; they
  are under 0.1% of use.
- Peak window boundaries came from press coverage of Anthropic's March 2026 change (weekdays 5–11 am PT). The
  hourly data is consistent with it. Personal's slow weekday afternoon (14–15 CT) is unexplained and rests on
  thin samples.

## What extra logging would settle the rest

1. **Record the real account for non-casa sessions** (CT105 tmux/cron, Claude Desktop, workpc CLI). Today they
   fall back to the runner default. This is the biggest source of attribution error.
2. **Keep collecting for 4+ weeks.** Day of week needs each weekday seen several times, ideally with similar
   loads.
3. **Store the sub-windows the API already reports** (`seven_day_opus`, `seven_day_sonnet`).
   `runner/src/accounts.mjs` reads them, but `claude_ratelimits` keeps only five_hour/seven_day. Also store each
   token's plan tier (`rateLimitTier`), so a cap difference can be tied to a plan.
4. **One controlled calibration run per model** (a fixed Sonnet-only and Opus-only job off-peak, on an idle
   account) to pin the Sonnet:Opus weight, then update `claude_usage_weights` to match.

Scripts: `docs/investigations/usage-caps-2026-12-07/` (read-only, run against a DB copy).
Sources for the peak window:
[TechRadar](https://www.techradar.com/ai-platforms-assistants/claude/claude-is-limiting-usage-more-aggressively-during-peak-hours-heres-what-changed),
[The Register](https://www.theregister.com/2026/03/26/anthropic_tweaks_usage_limits),
[gHacks](https://www.ghacks.net/2026/03/27/anthropic-reduces-claude-session-limits-during-peak-hours-for-free-pro-and-max-users/).
