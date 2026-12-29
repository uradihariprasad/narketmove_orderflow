# Unified Options + Futures + Price Action scoring

## Current unified 100-point candidate-level model

| Input | Weight |
|---|---:|
| Options total OI concentration | 2 |
| 2-minute OI + premium posture | 7 |
| 5-minute OI + premium posture | 8 |
| 15-minute OI + premium context | 3 |
| Session cumulative OI | 2 |
| Strike migration | 2 |
| Structural context | 22 |
| Verified price reactions | 26 |
| Futures OI positioning | 4 |
| Futures price + relative volume | 6 |
| Futures Volume Profile confluence | 3 |
| Estimated aggressive trade pressure | 8 |
| Persistent Futures limit liquidity | 7 |
| **Total** | **100** |

The Futures aggregate score remains diagnostic; it is never added again to the candidate score. Premium remains embedded in OI+premium posture. The former generic spot/option top-book and single-snapshot Futures depth score rows were removed to avoid treating non-underlying option books or one-off displayed quantities as proven candidate defence.

## Candidate-side directional interpretation

- Support: bullish Futures positioning / upward price-volume context is aligned; bearish context is opposing.
- Resistance: bearish Futures positioning / downward price-volume context is aligned; bullish context is opposing.
- Futures OI and price-volume are withheld for candidates farther than `max(2 × ATR, 0.3% of spot)` from the current spot.
- Mapped Futures profile uses VAL/POC for support and VAH/POC for resistance. Profile evidence is unavailable when the nearest relevant profile level is farther than 1.5 ATR.
- Futures limit liquidity uses at least three fresh, two-sided depth snapshots spanning at least 15 seconds. Each Futures book is mapped to spot coordinates using the current synchronized basis. One-off depth snapshots are not scored.
- Limit-liquidity score combines repeated presence in the candidate band, relative displayed quantity versus the visible book, and quantity stability. A quantity recovery is only a replenishment proxy; the feed does not expose persistent order identity.
- Aggressive trade pressure uses FlowTracker poll-increment volume classification. It is an ESTIMATED quote/tick-rule proxy, not exchange-reported market-order aggressor data. It requires recent attributable volume, >=40% attribution coverage, and a synchronized Futures price response aligned with the candidate side. Opposing aggression is not labelled absorption: proving absorption requires level contact, executed volume and a verified hold.
- Basis is a coordinate conversion, not an independent score bonus.
- Price-volume requires fresh 2-minute price/volume deltas and at least three historical 2-minute volume baselines for a median relative-volume reference.
- Options premium is embedded in the OI+premium posture and is not awarded a second independent bonus.
- Exact CVD/Delta and exact buyer/seller-initiated market-order classification have zero weight because the available Upstox REST polling surface does not expose trade-by-trade aggressor flags. The 8-point component is explicitly ESTIMATED and must not be described as exact market-order flow.
- OI-only candidates remain unconfirmed until qualifying price action confirms them.

## Calculation and coverage

`final score = sum((component_score / 100) × configured_weight)`

`coverage = sum(available configured weights)`

Unavailable inputs contribute zero points and reduce coverage. Weights are not redistributed. Component contributions sum to the final score, subject to rounding.

Primary-level eligibility requires price confirmation and at least 60% evidence coverage. STRONG status still requires at least 80% coverage:
- STRONG: score >=80
- MODERATE: score >=60
- WEAK: score >=40
- VERY_WEAK: score <40
- LOW_COVERAGE: coverage <60
- UNCONFIRMED: no qualifying price confirmation

These are transparent heuristic starting weights, not empirically optimized parameters. Historical walk-forward validation is required before describing them as optimal or predictive probabilities.

## Data quality and operational limitations

- The 10-second recomputation cadence does not guarantee every upstream feed changes every 10 seconds.
- Per-field Futures OI, volume and price baselines retain independent observation timestamps.
- Spot/Futures quotes must be LIVE and fresh; future-dated timestamps are rejected.
- Futures depth history is held in process memory, bounded to 12 snapshots / 120 seconds; a process restart restarts the persistence warm-up.
- The Futures depth history is translated using the latest synchronized basis for the short rolling window; basis movement during that window can introduce small mapping error.
- Displayed limit quantities can be modified/cancelled and do not reveal queue position or order identity.
- Poll-level aggressive-flow estimates can combine multiple trades between polls and may misclassify volume; they are low-weight supporting evidence only.
- Futures profile is approximate candle-volume allocation, not trade-level volume-at-price.
- Futures profile cache must be recent; missing/stale profile data reduces coverage.
- Selected stock Futures contract is promoted to quote priority, but other F&O instruments remain rotation-polled.
- Full Next.js build, Vitest, live Upstox validation and historical outcome calibration must be run in an environment with installed project dependencies and valid market credentials.
