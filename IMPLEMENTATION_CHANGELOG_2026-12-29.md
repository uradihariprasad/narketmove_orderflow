# Implementation changelog — 2026-12-29

## Dynamic S/R
- Final fixed 100-point model: Total OI 2; 2m OI+premium 7; 5m OI+premium 8; 15m OI+premium 3; session OI 2; migration 2; structure 22; verified reactions 26; Futures OI 4; Futures price/relative volume 6; Futures profile 3; estimated aggressive trade pressure 8; persistent Futures limit liquidity 7.
- Removed generic spot/option-book and one-snapshot depth score rows to avoid double counting and misrepresenting option-premium books as underlying-index liquidity.
- Primary selection requires price confirmation and at least 60% evidence coverage; OI-only candidates remain candidates.
- Kept Immediate level selection proximity-based.

## Momentum
- Added a separate Momentum Intelligence engine and panel.
- Focuses on ATM ±3 strikes.
- Scores 2m/5m/15m CE/PE OI + matched premium posture, underlying price, Futures price/relative volume and Futures OI.
- Stages: EARLY_MOMENTUM, CONTINUATION, EARLY_REVERSAL, EXHAUSTION, CONFLICTING, WAITING_FOR_CONFIRMATION, INSUFFICIENT_DATA.
- Removed estimated Delta/CVD from momentum classification.
- Does not score total OI concentration or substitute 15m premium for missing session premium.
- Uses a fixed 100-point denominator; missing sources reduce coverage and are not redistributed.

## Validation
- Strict standalone TypeScript checks passed for the market S/R and momentum calculation modules.
- Full application typecheck, Vitest suite, Next.js production build and live Upstox validation were not completed because project dependencies could not be installed in this environment.


### Order-flow and limit-liquidity integration
- Added `orderBookIntelligence.ts` with candidate-local estimated aggressive-flow scoring and persistent Futures limit-liquidity scoring.
- Added `FlowTracker.windowSummary()` for recent buy/sell/unknown poll-increment volume with attribution coverage. Flow increments retain their quote-rule/tick-rule method.
- Engine now records only newly received two-sided Futures depth snapshots (not carried-forward cache values), bounded to 12 snapshots / 120 seconds.
- Each snapshot is mapped to spot coordinates using the latest synchronized Futures basis before S/R scoring. Missing basis means no limit-liquidity score.
- Replaced generic spot/option and single-snapshot depth rows with 8-point estimated aggressive trade pressure and 7-point persistent Futures limit liquidity.
- Revised all 13 S/R weights to exactly 100 and raised Primary level minimum coverage to 60%.
- Added tests for stale/low-coverage flow rejection, candidate proximity, repeated bid/ask liquidity, one-shot depth rejection, and FlowTracker window summaries.
- Limitation: exact market-order aggressor classification is unavailable from this REST polling surface. The 8-point flow component is explicitly estimated and cannot be represented as exact market-order data.


## Final audit correction
- Tightened estimated aggressive-flow scoring: only quote/tick-rule classified flow aligned with a favourable 2-minute Futures price response can earn directional-pressure points.
- Removed the previous passive-absorption proxy. Poll-level cumulative-volume deltas do not prove that opposing market orders were absorbed at a tested level; absorption now remains unclaimed unless level contact, executed volume and a verified hold are independently available.
- Updated regression tests to cover aligned directional flow and reject opposing flow being mislabelled as support pressure.
