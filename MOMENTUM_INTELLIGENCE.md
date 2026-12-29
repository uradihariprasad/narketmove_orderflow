# Momentum Intelligence — 2026-12-29

## Purpose
A separate directional-momentum classification. It does not alter or contribute to the Dynamic S/R score.

## Strike focus
Use the resolved ATM strike and the three listed strikes on either side (ATM ±3). Only these nearby strikes contribute to the primary options-positioning momentum calculation. A complete ladder remains available for other diagnostics.

## Evidence weights (fixed 100-point denominator)
| Contributor | Weight |
|---|---:|
| 2m CE/PE OI + matched premium posture | 25 |
| 5m CE/PE OI + matched premium posture | 20 |
| 15m CE/PE OI + matched premium posture | 10 |
| Underlying spot price behaviour | 20 |
| Futures price + relative volume | 20 |
| Futures OI positioning | 5 |
| Total | 100 |

Missing inputs reduce coverage and do not cause weight redistribution. The displayed score is an evidence-confluence score, not a probability.

## Removed from momentum scoring
- Estimated Delta/CVD: no verified aggressor-side trade feed is available.
- Total OI concentration: context only; it does not independently indicate direction.
- Session OI as a directional input: a matched session premium baseline is not present in the current payload, so it is not substituted with a 15m premium delta.
- EMA and Bollinger Bands: not required.
- Market depth: resting liquidity, not executed aggression.

## Stage classification
- EARLY_MOMENTUM: 2m and 5m option positioning align and underlying price begins confirming, while 15m is not yet fully aligned.
- CONTINUATION: 2m/5m/15m positioning align and both underlying price and Futures participation confirm.
- EARLY_REVERSAL: 2m positioning reverses against the 5m/15m bias and underlying price plus Futures direction confirm the new direction.
- EXHAUSTION: broader positioning remains established but short-term positioning/price weakens and a separate Futures weakening/opposition observation exists. This is a caution, not a reversal call.
- CONFLICTING: near-term and broader evidence disagree.
- WAITING_FOR_CONFIRMATION: positioning exists without price confirmation.
- INSUFFICIENT_DATA: evidence coverage is inadequate.

## Important implementation caveat
Spot price changes are derived from available closed chart candles. If the selected chart timeframe is 5m, a true 2m spot-price change cannot be derived from that candle series; the detail line displays the available derived windows. Futures 2m price/volume uses the Futures intelligence observation history. No synthetic candle or missing baseline is created.

## Validation status
The pure momentum and supporting market modules pass standalone strict TypeScript compilation. Full Next.js typecheck, Vitest suite, production build and live Upstox validation were not completed because project dependencies are not installed in this environment.
