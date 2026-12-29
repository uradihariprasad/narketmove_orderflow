import type { FlowTracker } from "./orderflow";

export interface OrderBookLevel { p: number; q: number }
export interface OrderBookSnapshot {
  capturedAt: number;
  bids: OrderBookLevel[];
  asks: OrderBookLevel[];
  levels: 0 | 1 | 5;
  quality: string;
}

export interface CandidateOrderEvidence {
  score: number | null;
  detail: string;
}

const clamp = (value: number) => Math.max(0, Math.min(100, value));
const finitePositive = (value: number) => Number.isFinite(value) && value > 0;

/**
 * REST-poll based aggressor-side estimate. It is NOT exchange-classified
 * market-order flow: FlowTracker attributes cumulative-volume increments by
 * quote/tick rule, so the result is usable only as low-weight supporting
 * evidence and only when attribution coverage is adequate.
 */
export function scoreEstimatedAggressiveFlow(input: {
  side: "SUPPORT" | "RESISTANCE";
  flow: ReturnType<FlowTracker["windowSummary"]> | null;
  futuresPriceChangePct2m: number | null;
  candidatePrice: number;
  spot: number;
  atr: number;
  now: number;
}): CandidateOrderEvidence {
  const { flow } = input;
  if (!flow || flow.totalVolume <= 0 || flow.classifiedVolume <= 0) {
    return { score: null, detail: "Estimated aggressive trade pressure unavailable: no attributable recent futures volume" };
  }
  const age = flow.lastObservedAt === null ? Number.POSITIVE_INFINITY : input.now - flow.lastObservedAt;
  if (age < -2_000 || age > 25_000 || flow.observations < 2 || flow.coveragePct < 40) {
    return { score: null, detail: `Estimated flow rejected: age ${Number.isFinite(age) ? Math.round(age / 1000) : "n/a"}s, ${flow.observations} observations, ${flow.coveragePct.toFixed(1)}% attribution coverage; require fresh observations and >=40% coverage` };
  }
  const reach = Math.max(input.atr * 1.25, input.spot * 0.0025);
  const distance = Math.abs(input.candidatePrice - input.spot);
  if (distance > reach) {
    return { score: null, detail: `Candidate ${distance.toFixed(2)} points from spot, outside near-level flow relevance band ${reach.toFixed(2)}; no candidate-local trade-flow evidence` };
  }
  const buyShare = flow.buyVolume / flow.classifiedVolume;
  const sellShare = flow.sellVolume / flow.classifiedVolume;
  const priceChange = input.futuresPriceChangePct2m;
  if (priceChange === null || !Number.isFinite(priceChange)) {
    return { score: null, detail: "Fresh estimated flow exists, but synchronized 2m Futures price response is unavailable; directional pressure cannot be confirmed" };
  }
  const favourableMove = input.side === "SUPPORT" ? priceChange : -priceChange;
  const directShare = input.side === "SUPPORT" ? buyShare : sellShare;
  // Only score estimated aggression when it is aligned with price moving away
  // from the candidate. Opposing aggression is NOT labelled absorption: proving
  // absorption requires level contact, executed volume and a verified hold.
  const priceResponse = clamp(favourableMove * 10_000);
  const proximity = clamp((1 - distance / reach) * 100) / 100;
  const score = clamp(directShare * 100 * (priceResponse / 100) * (0.65 + proximity * 0.35));
  return {
    score,
    detail: `ESTIMATED poll-level directional pressure only (not exchange aggressor prints or verified absorption): buy ${(buyShare * 100).toFixed(1)}% / sell ${(sellShare * 100).toFixed(1)}% of classified volume; 2m Futures price ${priceChange >= 0 ? "+" : ""}${priceChange.toFixed(3)}%; ${input.side === "SUPPORT" ? "buying" : "selling"} pressure is ${favourableMove > 0 ? "aligned with" : "not aligned with"} price response; attribution ${flow.coveragePct.toFixed(1)}%; ${flow.quoteRuleCount} quote-rule / ${flow.tickRuleCount} tick-rule classifications; candidate distance ${distance.toFixed(2)} points`,
  };
}

/**
 * Score persistent displayed liquidity at the candidate price using several
 * fresh Futures depth snapshots already mapped into spot coordinates.
 * A single large snapshot cannot earn a high score. Quantity recovery is
 * described as observed replenishment proxy, never proof of order identity.
 */
export function scorePersistentLimitLiquidity(input: {
  side: "SUPPORT" | "RESISTANCE";
  snapshots: OrderBookSnapshot[];
  candidatePrice: number;
  lower: number;
  upper: number;
  spot: number;
  atr: number;
  now: number;
}): CandidateOrderEvidence {
  const fresh = input.snapshots
    .filter((s) => s.quality === "LIVE" && s.levels > 0 && Number.isFinite(s.capturedAt)
      && input.now - s.capturedAt >= -2_000 && input.now - s.capturedAt <= 35_000
      && s.bids.length > 0 && s.asks.length > 0)
    .sort((a, b) => a.capturedAt - b.capturedAt)
    .slice(-6);
  if (fresh.length < 3 || fresh[fresh.length - 1].capturedAt - fresh[0].capturedAt < 15_000) {
    return { score: null, detail: `Persistent Futures limit-liquidity unavailable: ${fresh.length} fresh two-sided depth snapshots; require >=3 spanning >=15s` };
  }
  const reach = Math.max(input.atr * 1.5, input.spot * 0.003);
  const distance = Math.abs(input.candidatePrice - input.spot);
  if (distance > reach) {
    return { score: null, detail: `Candidate ${distance.toFixed(2)} points from spot, outside visible Futures depth relevance band ${reach.toFixed(2)}; book does not cover this level` };
  }
  const tolerance = Math.max(input.atr * 0.08, input.spot * 0.00008);
  const low = input.lower - tolerance;
  const high = input.upper + tolerance;
  const sideRows = fresh.map((snapshot) => {
    const rows = input.side === "SUPPORT" ? snapshot.bids : snapshot.asks;
    const valid = rows.filter((row) => finitePositive(row.p) && finitePositive(row.q));
    const localQty = valid.filter((row) => row.p >= low && row.p <= high).reduce((sum, row) => sum + row.q, 0);
    const allQty = valid.reduce((sum, row) => sum + row.q, 0);
    const medianLevelQty = valid.length ? [...valid.map((row) => row.q)].sort((a, b) => a - b)[Math.floor(valid.length / 2)] : 0;
    const relativeWall = medianLevelQty > 0 ? localQty / medianLevelQty : 0;
    const visible = valid.length > 0 && Math.max(...valid.map((row) => row.p)) >= low && Math.min(...valid.map((row) => row.p)) <= high;
    return { localQty, allQty, relativeWall, visible, depthLevelQuality: Math.min(snapshot.levels / 5, 1) };
  });
  const visibleSnapshots = sideRows.filter((row) => row.visible).length;
  if (visibleSnapshots < Math.ceil(fresh.length / 2)) {
    return { score: null, detail: `Candidate band is outside the visible ${input.side === "SUPPORT" ? "bid" : "ask"} price range in most fresh Futures depth snapshots; no level-specific limit-liquidity evidence` };
  }
  const totalSideQty = sideRows.reduce((sum, row) => sum + row.allQty, 0);
  if (!(totalSideQty > 0)) return { score: 0, detail: "Fresh two-sided depth snapshots contain no positive displayed quantity on the relevant book side" };
  const present = sideRows.filter((row) => row.localQty > 0).length;
  if (present === 0) {
    return { score: 0, detail: `Fresh Futures depth snapshots cover the candidate price band, but no displayed ${input.side === "SUPPORT" ? "bid" : "ask"} quantity was present there` };
  }
  const persistence = present / sideRows.length * 100;
  const relativeWallMedian = [...sideRows.map((row) => row.relativeWall)].sort((a, b) => a - b)[Math.floor(sideRows.length / 2)];
  const sizeStrength = clamp((relativeWallMedian - 1) / 4 * 100);
  const quantities = sideRows.map((row) => row.localQty);
  const mean = quantities.reduce((a, b) => a + b, 0) / quantities.length;
  const variance = quantities.reduce((sum, value) => sum + (value - mean) ** 2, 0) / quantities.length;
  const cv = mean > 0 ? Math.sqrt(variance) / mean : 2;
  const stability = clamp(100 / (1 + cv));
  const depthLevelQuality = sideRows.reduce((sum, row) => sum + row.depthLevelQuality, 0) / sideRows.length;
  const rawScore = persistence * 0.45 + sizeStrength * 0.35 + stability * 0.20;
  // A one-level quote is useful for best-bid/ask context, but cannot establish
  // a multi-level wall; cap its influence relative to a five-level book.
  const score = clamp(rawScore * (0.5 + depthLevelQuality * 0.5));
  const recovery = quantities.some((value, index) => index >= 2 && value >= quantities[index - 1] * 1.2 && quantities[index - 1] < quantities[index - 2] * 0.8);
  return {
    score,
    detail: `Futures ${input.side === "SUPPORT" ? "bid" : "ask"} limit liquidity mapped to spot: ${present}/${sideRows.length} snapshots showed quantity in candidate band; median wall/median-level ratio ${relativeWallMedian.toFixed(2)}x; stability ${stability.toFixed(0)}/100${recovery ? "; quantity recovery observed (replenishment proxy, not order identity proof)" : ""}; ${depthLevelQuality * 5} average depth levels; displayed orders can be cancelled or modified`,
  };
}
