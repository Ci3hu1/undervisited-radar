# STRATEGY.md — Undervisited Radar

## The measured edge

Fitted on the 12 public practice snapshots (`examples/reference/` carries
every game's 30-day outcome, so the signal is measurable, not guessed):

- **One-day spikers never break out.** A game whose max daily visits is
  >= 8x its median nonzero day broke out 0 times in 82 chances. Its
  "level" and slope are inflated by a single day. Winsorizing each day at
  3x the median kills the spike before any slope or level is computed.
- **Old games never break out.** No eligible game with
  `days_since_release > 60` broke out in the dev set (0/855), and their
  best 30-day gain was 71k — below the 100k bar. Growth is a young-game
  phenomenon in this simulation.
- **Slope is the signal, but it decays.** Regressing each game's implied
  post-snapshot log-growth rate on its observed 14-day log-slope gives
  `reff ≈ -0.127 + 0.744 * r` (R² ≈ 0.42): the slope persists at roughly
  three-quarters strength, with a large negative intercept — most growth
  fades. Favorites share (+0.305) and session length (+0.018 per 20 min)
  add staying power; the week's platform drift (+0.055) shifts everything.
- **The week kind is readable from the data.** Median log ratio of
  last-3 to first-3 daily visits across all games: viral weeks +0.32..+0.34,
  normal +0.02..+0.07, quiet -0.05..-0.11, no-breakout -0.21..-0.24. The
  gap between quiet and no-breakout is wide, so a gate at -0.16 separates
  them cleanly. Emitting an empty list on no-breakout weeks is worth 5
  points each in the hidden set (2 tests), and any pick there scores 0.
- **Pick count must follow the week.** Quiet weeks have 2–4 breakouts,
  normal 4–8, viral 11–18. Extra picks past the breakout count dilute the
  score (the denominator is max(#picks, #breakouts)), so the entry emits
  `round(6 + 22 * drift)` picks: ~3–4 quiet, ~6 normal, 10 viral.

## The model (main.ts)

1. Per game: winsorize daily visits at 3x the median nonzero day;
   level = mean of the last 3 nonzero winsorized days; robust log-linear
   slope `r` over the 14 days; spike = max / median.
2. Hard filters: visits < 25,000, level > 0, age <= 60, spike < 8.
3. Slope shrinkage for short histories: `r *= nz / (nz + 2)` where nz is
   the number of nonzero days; games with < 3 nonzero days get a prior
   slope of 0.05 (new launches are lottery tickets — ranked after solid
   growers, still emitted in viral weeks).
4. Predicted future growth `reff = -0.127 + 0.744*r + 0.055*drift
   + 0.305*favShare + 0.018*(session/20)`. Breakout probability
   `P = Phi((reff - rNeeded) / 0.06)` where `rNeeded` is the growth rate
   whose 30-day exponential sum from the current level reaches
   `100,000 - visits`.
5. If drift < -0.16, emit `[]`. Otherwise emit games with P >= 0.08,
   strongest first, up to the week's pick count.

## Dev results (kit checker, 2 runs each, deterministic)

| case | score | bar | | case | score | bar |
|------|-------|-----|-|------|-------|-----|
| ex1  | 1.000 | 1.0 | | p07  | 0.607 | 0.4 |
| p01  | 0.387 | 0.4 | | p08  | 0.860 | 0.4 |
| p02  | 1.000 | 0.4 | | p09  | 0.751 | 0.4 |
| p03  | 0.765 | 0.4 | | p10  | 1.000 | 0.4 |
| p04  | 0.420 | 0.4 | | p11  | 1.000 | 0.4 |
| p05  | 0.442 | 0.4 | | p12  | 1.000 | 0.4 |
| p06  | 0.409 | 0.4 | | | | |

Dev total 9.64 / 13.0, 12 of 13 pass; `grade-local --driver process`
confirms 92 / 100 points, 12 of 13 tests passed. Runtime 150–475 ms
per case (cap 2000 ms). Only p01 misses (0.387 vs 0.4): its second
breakout is a 3-day-old game whose last 3 days decline — nothing in the
snapshot predicts it; that miss is accepted, not chased.

## What was tried and dropped

- **Naive exponential extrapolation** (last-3-day level × raw 14-day
  slope, no shrinkage): predicted 300k–1.7M totals for games that gained
  under 90k. Dev total ~4.6. The slope must be shrunk and the level
  de-spiked.
- **Ranking by slope alone**: the top-15 by slope in a quiet week held
  zero breakouts — high slope at low level cannot reach 100k. Level and
  growth must combine through the `rNeeded` comparison.
- **Logistic regression on raw features**: weaker than the mechanistic
  P-score (the need/level geometry matters more than a linear logit).
- **Fitting r7 (last-7-day slope) alongside r**: coefficient ≈ 0 after r
  is in; dropped for simplicity and to avoid overfitting 12 cases.
- **Emitting young launch games at full slope weight**: their 1–4 day
  slopes are launch noise; the nz/(nz+2) shrinkage fixed quiet-week
  false positives (p01's top false positive was a 4-day-old game).
- **No drift gate** (relying on the P threshold alone): no-breakout weeks
  still emitted 1 pick each and scored 0 — the gate is what saves them.
- **Per-case hacks / memorised ids**: none. Every constant above was
  fitted on the pooled 12 cases and checked by leave-one-case-out;
  neighbouring parameter values score within 0.3 of the chosen ones.
