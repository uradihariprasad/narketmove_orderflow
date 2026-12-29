import type { OiIntelligence, OiWindow, StrikePosture } from "./oiIntelligence";
import { classifyPosture } from "./oiIntelligence";
import type { FuturesIntelligence } from "./futuresIntelligence";
import type { Candle } from "./types";

export type MomentumStage =
  | "EARLY_MOMENTUM"
  | "CONTINUATION"
  | "EARLY_REVERSAL"
  | "EXHAUSTION"
  | "CONFLICTING"
  | "WAITING_FOR_CONFIRMATION"
  | "INSUFFICIENT_DATA";

export interface MomentumIntelligence {
  direction: "BULLISH" | "BEARISH" | "NEUTRAL";
  stage: MomentumStage;
  confirmation: "CONFIRMED" | "PENDING" | "CONFLICTING";
  score: number;
  coverage: number;
  focusStrikes: number[];
  evidence: { key: string; score: number | null; weight: number; detail: string }[];
  updatedAt: number;
}

const WEIGHTS = { oi2m: 25, oi5m: 20, oi15m: 10, spotPrice: 20, futuresPriceVolume: 20, futuresOi: 5 } as const;
const clamp = (n: number) => Math.max(0, Math.min(100, n));
const sign = (n: number | null | undefined, threshold = 0) => n == null || !Number.isFinite(n) || Math.abs(n) <= threshold ? 0 : Math.sign(n);
const average = (values: number[]) => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;

function candleChange(candles: Candle[], minutes: number): number | null {
  const closed = candles.filter((c) => c.closed).sort((a, b) => a.t - b.t);
  if (closed.length < 2) return null;
  const intervals = closed.slice(1).map((c, i) => c.t - closed[i].t).filter((n) => n > 0).sort((a, b) => a - b);
  const interval = intervals.length ? intervals[Math.floor(intervals.length / 2)] : 0;
  // Never label a 5m/15m candle delta as a 2m observation.
  if (!interval || interval > minutes * 60_000 * 1.25) return null;
  const last = closed[closed.length - 1];
  const target = last.t - minutes * 60_000;
  const base = [...closed].reverse().find((c) => c.t <= target);
  if (!base) return null;
  const elapsed = last.t - base.t;
  if (elapsed < minutes * 60_000 * 0.65 || elapsed > minutes * 60_000 * 1.6) return null;
  return base.c > 0 ? ((last.c - base.c) / base.c) * 100 : null;
}

function windowPostureScore(
  window: OiWindow,
  oi: OiIntelligence,
  underlyingChange: number | null
): { score: number | null; detail: string } {
  if (window.status !== "OK") return { score: null, detail: window.reason };
  const focus = new Set(oi.focusStrikes);
  const premium = new Map(oi.premiumChanges.map((p) => [p.strike, p]));
  const directional: number[] = [];
  for (const row of window.rows) {
    if (!focus.has(row.strike)) continue;
    const p = premium.get(row.strike);
    for (const side of ["CE", "PE"] as const) {
      const change = side === "CE" ? row.ceChange : row.peChange;
      const prem = !p ? null : window.windowMs <= 2 * 60_000
        ? (side === "CE" ? p.ce2m : p.pe2m)
        : window.windowMs <= 5 * 60_000
          ? (side === "CE" ? p.ce5m : p.pe5m)
          : (side === "CE" ? p.ce15m : p.pe15m);
      if (change == null || prem == null || change === 0) continue;
      const classified = classifyPosture(side, change, prem, underlyingChange);
      let dir = 0;
      switch (classified.posture) {
        case "POSSIBLE_CALL_BUYING": dir = 1; break;
        case "POSSIBLE_CALL_WRITING": dir = -1; break;
        case "POSSIBLE_PUT_WRITING": dir = 1; break;
        case "POSSIBLE_PUT_BUYING": dir = -1; break;
        case "POSSIBLE_CALL_UNWINDING": dir = prem > 0 ? 1 : -1; break;
        case "POSSIBLE_PUT_UNWINDING": dir = prem > 0 ? -1 : 1; break;
        default: break;
      }
      if (dir !== 0) directional.push(dir);
    }
  }
  const score = average(directional);
  if (score === null) return { score: null, detail: "No premium-confirmed directional posture in ATM ±3 strikes" };
  return { score: clamp(50 + score * 50), detail: `${directional.length} premium-confirmed CE/PE observations across ATM ±3; directional bias ${score > 0.1 ? "bullish" : score < -0.1 ? "bearish" : "mixed"}` };
}

export function buildMomentumIntelligence(
  oi: OiIntelligence | null,
  futures: FuturesIntelligence | null,
  candles: Candle[],
  now = Date.now()
): MomentumIntelligence {
  if (!oi || !oi.focusStrikes.length) {
    return { direction: "NEUTRAL", stage: "INSUFFICIENT_DATA", confirmation: "PENDING", score: 0, coverage: 0, focusStrikes: [], evidence: [], updatedAt: now };
  }

  const spot2 = candleChange(candles, 2);
  const spot5 = candleChange(candles, 5);
  const spot15 = candleChange(candles, 15);
  const p2 = windowPostureScore(oi.windows.w2, oi, spot2 ?? futures?.priceChangePct2m ?? null);
  const p5 = windowPostureScore(oi.windows.w5, oi, spot5);
  const p15 = windowPostureScore(oi.windows.w15, oi, spot15);

  const futPrice = futures?.priceChangePct2m ?? null;
  const futVolume = futures?.relativeVolume2m ?? null;
  const futInterp = futures?.interpretation ?? "INSUFFICIENT_DATA";
  const futDir = futInterp === "LONG_BUILDUP" || futInterp === "SHORT_COVERING" ? 1
    : futInterp === "SHORT_BUILDUP" || futInterp === "LONG_UNWINDING" ? -1
      : sign(futPrice, 0.0005);
  const futPvScore = futPrice !== null && futVolume !== null
    ? clamp(50 + sign(futPrice, 0.0005) * Math.min(50, Math.max(0, futVolume - 0.5) * 35))
    : null;
  const futOiScore = futures?.oiChangePct !== null && futures?.oiChangePct !== undefined && futInterp !== "INSUFFICIENT_DATA" && futInterp !== "MIXED"
    ? clamp(50 + futDir * Math.min(50, Math.abs(futures.oiChangePct) * 10))
    : null;

  const priceDir = sign(spot2, 0.0005) || sign(spot5, 0.0005) || sign(spot15, 0.0005);
  const oi2Dir = sign(p2.score === null ? null : p2.score - 50, 5);
  const oi5Dir = sign(p5.score === null ? null : p5.score - 50, 5);
  const oi15Dir = sign(p15.score === null ? null : p15.score - 50, 5);
  const broadDir = oi5Dir || oi15Dir;
  const aligned2and5 = oi2Dir !== 0 && oi5Dir !== 0 && oi2Dir === oi5Dir;
  const alignedBroad = aligned2and5 && oi15Dir === oi2Dir;
  const priceConfirms = priceDir !== 0 && (oi2Dir === 0 || priceDir === oi2Dir);
  const futuresConfirms = futDir !== 0 && (oi2Dir === 0 || futDir === oi2Dir);
  const reversal = oi2Dir !== 0 && broadDir !== 0 && oi2Dir !== broadDir && priceDir === oi2Dir && futuresConfirms;
  const fading = broadDir !== 0 && (oi2Dir === 0 || oi2Dir !== broadDir)
    && (priceDir === 0 || priceDir !== broadDir)
    && (futVolume !== null && futVolume < 0.8 || futDir !== 0 && futDir !== broadDir);

  const weighted = [
    { key: "OI_2M", label: "ATM ±3 · 2m CE/PE OI + premium", value: p2.score, weight: WEIGHTS.oi2m, detail: p2.detail },
    { key: "OI_5M", label: "ATM ±3 · 5m CE/PE OI + premium", value: p5.score, weight: WEIGHTS.oi5m, detail: p5.detail },
    { key: "OI_15M", label: "ATM ±3 · 15m CE/PE OI + premium", value: p15.score, weight: WEIGHTS.oi15m, detail: p15.detail },
    { key: "SPOT_PRICE", label: "Underlying price confirmation", value: spot2 !== null || spot5 !== null || spot15 !== null ? clamp(50 + (priceDir || 0) * 50) : null, weight: WEIGHTS.spotPrice, detail: `2m ${spot2?.toFixed(3) ?? "n/a"}%; 5m ${spot5?.toFixed(3) ?? "n/a"}%; 15m ${spot15?.toFixed(3) ?? "n/a"}%` },
    { key: "FUTURES_PRICE_VOLUME", label: "Futures price + relative volume", value: futPvScore, weight: WEIGHTS.futuresPriceVolume, detail: `2m price ${futPrice?.toFixed(3) ?? "n/a"}%; relative volume ${futVolume?.toFixed(2) ?? "n/a"}x` },
    { key: "FUTURES_OI", label: "Futures OI positioning", value: futOiScore, weight: WEIGHTS.futuresOi, detail: `${futInterp}; OI change ${futures?.oiChangePct?.toFixed(3) ?? "n/a"}%` },
  ];
  const coverage = weighted.reduce((sum, x) => sum + (x.value === null ? 0 : x.weight), 0);
  // Fixed 100-point denominator: missing evidence reduces the score and coverage;
  // weights are never redistributed across whichever sources happen to be live.
  const score = weighted.reduce((sum, x) => sum + (x.value === null ? 0 : x.value / 100 * x.weight), 0);
  const direction = oi2Dir || oi5Dir || oi15Dir || (futDir || priceDir);
  let stage: MomentumStage = "WAITING_FOR_CONFIRMATION";
  let confirmation: MomentumIntelligence["confirmation"] = "PENDING";
  if (coverage < 40) stage = "INSUFFICIENT_DATA";
  else if (reversal) { stage = "EARLY_REVERSAL"; confirmation = "CONFIRMED"; }
  else if (fading) stage = "EXHAUSTION";
  else if (alignedBroad && priceConfirms && futuresConfirms) { stage = "CONTINUATION"; confirmation = "CONFIRMED"; }
  else if (aligned2and5 && priceConfirms) stage = "EARLY_MOMENTUM";
  else if (oi2Dir !== 0 && broadDir !== 0 && oi2Dir !== broadDir) { stage = "CONFLICTING"; confirmation = "CONFLICTING"; }
  else if (direction !== 0 && !priceConfirms) stage = "WAITING_FOR_CONFIRMATION";
  const directionLabel = direction > 0 ? "BULLISH" : direction < 0 ? "BEARISH" : "NEUTRAL";
  return {
    direction: directionLabel,
    stage,
    confirmation,
    score: Math.round(score * 10) / 10,
    coverage: Math.round(coverage),
    focusStrikes: oi.focusStrikes,
    evidence: weighted.map((x) => ({ key: x.key, score: x.value === null ? null : Math.round(x.value * 10) / 10, weight: x.weight, detail: x.detail })),
    updatedAt: now,
  };
}
