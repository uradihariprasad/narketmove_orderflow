/**
 * Unified Support & Resistance decision layer.
 *
 * ROOT CAUSE THIS FIXES: `srEngine.buildZones()` (price-structure zones) and
 * `oiIntelligence.buildOiZones()` (OI-derived candidates) were computed by
 * two engines that never met. The chart consumed only structural zones; the
 * OI tab consumed only OI zones; nothing produced an IMMEDIATE vs PRIMARY
 * distinction. This module is the single decision layer both consume.
 *
 * It combines existing structural/OI outputs with independent candidate
 * discovery from premium-confirmed option levels, spot-mapped futures profile,
 * closed-candle swing pivots and volume-backed VWAP. It selects four levels
 * with two DIFFERENT rules:
 *   - IMMEDIATE = proximity (nearest valid level on the correct side)
 *   - PRIMARY   = strength  (highest confluence on the correct side)
 * so the two can legitimately be different levels.
 *
 * Invariants:
 *  - OI-only candidates remain unconfirmed until the structural engine observes qualifying price action.
 *  - A support is always below spot; a resistance always above.
 *  - When no reliable level exists, an explicit unavailable state is returned.
 */

import { round4, istDateKey } from "./types";
import type { Candle, Zone } from "./types";
import type { OiWindow, TotalOiRow, OiZone, StrikePosture } from "./oiIntelligence";
import type { OptionChainSrLevel, OptionChainSrTrend } from "./optionChainSR";
import type { FuturesIntelligence } from "./futuresIntelligence";
import { scoreEstimatedAggressiveFlow, scorePersistentLimitLiquidity } from "./orderBookIntelligence";
import type { OrderBookSnapshot } from "./orderBookIntelligence";
import type { FlowTracker } from "./orderflow";

// ------------------------------------------------------------------- types

export type SrRole = "IMMEDIATE_SUPPORT" | "PRIMARY_SUPPORT" | "SECONDARY_SUPPORT" | "IMMEDIATE_RESISTANCE" | "PRIMARY_RESISTANCE" | "SECONDARY_RESISTANCE";

export type SupportState =
  | "STRONG_SUPPORT" | "SUPPORT_STRENGTHENING" | "WEAK_SUPPORT"
  | "SUPPORT_WEAKENING" | "SUPPORT_BREAKDOWN_RISK" | "BROKEN";
export type ResistanceState =
  | "STRONG_RESISTANCE" | "RESISTANCE_STRENGTHENING" | "WEAK_RESISTANCE"
  | "RESISTANCE_WEAKENING" | "RESISTANCE_BREAKOUT_RISK" | "BROKEN";
export type SrState = SupportState | ResistanceState;

export interface SrEvidence {
  k: string;
  detail: string;
  weight: number;
  maxWeight?: number;
  source: "STRUCTURE" | "PROFILE" | "VWAP" | "OI_2M" | "OI_5M" | "OI_15M" | "OI_SESSION" | "OI_TOTAL" | "PREMIUM" | "REACTION" | "DEPTH" | "FUTURES";
}

export interface UnifiedLevel {
  id: string;
  role: SrRole;
  side: "SUPPORT" | "RESISTANCE";
  /** Representative price plus the zone band it came from. */
  price: number;
  lower: number;
  upper: number;
  distancePct: number;
  state: SrState;
  /** 0..100 transparent confluence score. NOT a probability. */
  score: number;
  /** Change versus the closest matching prior snapshot; null for a new zone. */
  scoreChange: number | null;
  scoreTrend: "RISING" | "FALLING" | "STABLE" | "NEW" | "COVERAGE_CHANGED";
  strengthLabel: "STRONG" | "MODERATE" | "WEAK" | "VERY_WEAK" | "LOW_COVERAGE" | "UNCONFIRMED";
  coverage: number;
  scoreBreakdown: { key: string; label: string; configuredWeight: number; weight: number; score: number | null; contribution: number; detail: string }[];
  /** Price confirmation is granted only by qualifying price action, never OI alone. */
  provenance: "STRUCTURAL" | "OI_CANDIDATE" | "CONFLUENCE";
  priceConfirmed: boolean;
  confirmation: "CONFIRMED" | "CANDIDATE";
  evidence: SrEvidence[];
  contributingStrikes: number[];
  invalidation: string;
  updatedAt: number;
}

export interface UnifiedSR {
  instrumentKey: string;
  spot: number | null;
  immediateSupport: UnifiedLevel | null;
  primarySupport: UnifiedLevel | null;
  immediateResistance: UnifiedLevel | null;
  primaryResistance: UnifiedLevel | null;
  /** Every merged candidate, for chart overlays and the summary panel. */
  all: UnifiedLevel[];
  /** Two nearest active candidates on each side, ordered by distance to spot. */
  nearestSupports: UnifiedLevel[];
  nearestResistances: UnifiedLevel[];
  unavailable: { support: string | null; resistance: string | null };
  notes: string[];
  updatedAt: number;
  /** Futures aggregate is diagnostic; eligible component evidence is scored once per candidate. */
  futuresIntelligence?: FuturesIntelligence | null;
}

export interface UnifiedSrInput {
  instrumentKey: string;
  spot: number | null;
  /** Existing price-structure zones from srEngine.buildZones(). */
  structural: Zone[];
  /** Closed chart candles used to evaluate each candidate even without a prebuilt structural zone. */
  candles?: Candle[];
  /** Real option-chain top-of-book quotes for the candidate strike ladder. */
  optionDepth?: { capturedAt: number; rows: { strike: number; ceBid: number | null; ceAsk: number | null; peBid: number | null; peAsk: number | null; ceBidQty: number | null; ceAskQty: number | null; peBidQty: number | null; peAskQty: number | null }[] } | null;
  /** Existing OI candidates from oiIntelligence.buildOiZones(). */
  oiZones: OiZone[];
  /** OI windows for strengthening / weakening evaluation. */
  w2?: OiWindow | null;
  w5?: OiWindow | null;
  w15?: OiWindow | null;
  session?: OiWindow | null;
  totalOi?: TotalOiRow[];
  postures?: StrikePosture[];
  optionLevels?: OptionChainSrLevel[];
  optionDataStatus?: "LIVE" | "STALE" | "UNAVAILABLE";
  optionDataAgeMs?: number | null;
  /** Legacy single-snapshot field retained for input compatibility; intentionally not scored. */
  depth?: { bids?: { p: number; q: number }[]; asks?: { p: number; q: number }[]; levels: 0 | 1 | 5; quality: string; capturedAt: number } | null;
  /** Recent Futures depth snapshots already translated into spot-price coordinates. */
  futuresDepthHistory?: OrderBookSnapshot[];
  /** Recent poll-increment Futures flow; always labelled ESTIMATED, never exact market-order flow. */
  estimatedFuturesFlow?: ReturnType<FlowTracker["windowSummary"]> | null;
  atr?: number | null;
  /** Previously emitted levels — enables hysteresis against flickering. */
  previous?: UnifiedSR | null;
  futuresIntelligence?: FuturesIntelligence | null;
  now?: number;
}

// ------------------------------------------------------------- scoring

/** Hysteresis: a new level must beat the incumbent by this margin to replace it. */
const REPLACE_MARGIN = 8;
/** Zones closer than this fraction of ATR are treated as the same level. */
const CLUSTER_ATR_FRACTION = 0.5;

function changeAt(w: OiWindow | null | undefined, strike: number, side: "CE" | "PE"): number | null {
  if (!w || w.status !== "OK") return null;
  const r = w.rows.find((x) => x.strike === strike);
  return side === "CE" ? r?.ceChange ?? null : r?.peChange ?? null;
}

/**
 * Evaluate OI behaviour around a level and translate it into a lifecycle
 * state plus evidence. Rising Call OI is NEVER automatically resistance and
 * rising Put OI is NEVER automatically support: premium direction and the
 * underlying's reaction are required to separate writing from buying.
 */
function evaluateOiBehaviour(
  side: "SUPPORT" | "RESISTANCE",
  strikes: number[],
  inp: UnifiedSrInput
): { evidence: SrEvidence[]; strengthening: number; weakening: number } {
  const evidence: SrEvidence[] = [];
  const optSide: "CE" | "PE" = side === "RESISTANCE" ? "CE" : "PE";
  let strengthening = 0;
  let weakening = 0;

  const sum = (w: OiWindow | null | undefined) =>
    strikes.reduce<number | null>((acc, s) => {
      const v = changeAt(w, s, optSide);
      if (v === null) return acc;
      return (acc ?? 0) + v;
    }, null);

  const c2 = sum(inp.w2);
  const c5 = sum(inp.w5);
  const c15 = sum(inp.w15);
  const cS = sum(inp.session);

  evidence.push({
    k: `2m ${optSide} OI`,
    detail: c2 === null ? (inp.w2?.reason ?? "unavailable") : `${c2 > 0 ? "+" : ""}${Math.round(c2)} contracts (${c2 > 0 ? "addition" : c2 < 0 ? "reduction" : "unchanged"}; premium posture is scored in the option-chain component)`,
    weight: 0, maxWeight: 0, source: "OI_2M",
  });

  // 5-minute window = short-term change
  if (c5 !== null) {
    evidence.push({
      k: `5m ${optSide} OI`,
      detail: `${c5 > 0 ? "+" : ""}${Math.round(c5)} contracts (${c5 > 0 ? "addition" : c5 < 0 ? "reduction" : "unchanged"}; positioning requires premium confirmation)`,
      weight: 0, maxWeight: 0,
      source: "OI_5M",
    });
  } else {
    evidence.push({ k: "5m OI", detail: inp.w5?.reason ?? "unavailable", weight: 0, maxWeight: 0, source: "OI_5M" });
  }

  // 15-minute window = broader context
  if (c15 !== null) {
    evidence.push({
      k: `15m ${optSide} OI`,
      detail: `${c15 > 0 ? "+" : ""}${Math.round(c15)} contracts (${c15 > 0 ? "addition" : c15 < 0 ? "reduction" : "unchanged"}; positioning requires premium confirmation)`,
      weight: 0, maxWeight: 0,
      source: "OI_15M",
    });
  } else {
    evidence.push({ k: "15m OI", detail: inp.w15?.reason ?? "unavailable", weight: 0, maxWeight: 0, source: "OI_15M" });
  }

  // session = context only, never the sole determinant
  if (cS !== null) {
    evidence.push({
      k: `session ${optSide} OI`,
      detail: `${cS > 0 ? "+" : ""}${Math.round(cS)} contracts since the session reference`,
      weight: 0, maxWeight: 0,
      source: "OI_SESSION",
    });
  }

  // premium behaviour distinguishes possible writing from buying
  const relevant = (inp.optionDataStatus === "LIVE" ? inp.postures ?? [] : [])
    .filter((p) => strikes.includes(p.strike) && p.side === optSide);
  for (const p of relevant) {
    const writing = p.posture === "POSSIBLE_CALL_WRITING" || p.posture === "POSSIBLE_PUT_WRITING";
    const buying = p.posture === "POSSIBLE_CALL_BUYING" || p.posture === "POSSIBLE_PUT_BUYING";
    evidence.push({
      k: `premium @ ${p.strike}`,
      detail: p.note,
      // Premium-confirmed posture is directional evidence; raw OI change alone is not.
      weight: 0,
      maxWeight: 0,
      source: "PREMIUM",
    });
    if (writing && p.oiChange > 0) strengthening++;
    if ((buying && p.oiChange > 0) || (p.posture.includes("UNWINDING") && p.oiChange < 0)) weakening++;
  }

  // total OI concentration as background context
  const conc = (inp.totalOi ?? []).filter((t) => strikes.includes(t.strike));
  if (conc.length > 0) {
    const oi = conc.reduce((a, t) => a + ((optSide === "CE" ? t.ceOi : t.peOi) ?? 0), 0);
    const peak = Math.max(...(inp.totalOi ?? []).map((t) => (optSide === "CE" ? t.ceOi : t.peOi) ?? 0), 1);
    const ratio = oi / peak;
    evidence.push({
      k: `${optSide} OI concentration`,
      detail: `${Math.round(ratio * 100)}% of the peak ${optSide} OI at this expiry`,
      // Total OI concentration is scored once through the existing option-chain
      // component; this diagnostic row is not another score contribution.
      weight: 0,
      maxWeight: 0,
      source: "OI_TOTAL",
    });
  }
  return { evidence, strengthening, weakening };
}

/** Translate independent price behaviour + premium-confirmed posture into lifecycle state. */
function resolveState(
  side: "SUPPORT" | "RESISTANCE",
  strengthening: number,
  weakening: number,
  optionTrend: OptionChainSrTrend | null,
  priceConfirmed: boolean,
  accepted: boolean,
  score: number,
  coverage: number,
  structuralState: Zone["state"] | null,
  scoreChange: number | null
): SrState {
  // A confirmed traversal is terminal for this zone. It remains visible in
  // diagnostics but is excluded from active nearest-level selection.
  if (accepted || structuralState === "BROKEN") return "BROKEN";

  const optionStrengthening = optionTrend === "STRENGTHENING";
  const optionWeakening = optionTrend === "WEAKENING";
  const rising = scoreChange !== null && scoreChange >= 4;
  const falling = scoreChange !== null && scoreChange <= -4;
  const strongerEvidence = strengthening > weakening && (strengthening > 0 || optionStrengthening);
  const weakerEvidence = weakening > strengthening && (weakening > 0 || optionWeakening);

  if (side === "SUPPORT") {
    if (structuralState === "BREAKDOWN_RISK") return "SUPPORT_BREAKDOWN_RISK";
    // A stable-coverage total-score move takes priority over a single
    // conflicting sub-signal; the component breakdown still exposes it.
    if (falling) return "SUPPORT_WEAKENING";
    if (rising) return "SUPPORT_STRENGTHENING";
    if (weakerEvidence || optionWeakening || structuralState === "WEAKENING") return "SUPPORT_WEAKENING";
    if (strongerEvidence || optionStrengthening || structuralState === "STRENGTHENING") return "SUPPORT_STRENGTHENING";
    if (priceConfirmed && coverage >= 80 && score >= 80) return "STRONG_SUPPORT";
    return "WEAK_SUPPORT";
  }

  if (structuralState === "BREAKOUT_RISK") return "RESISTANCE_BREAKOUT_RISK";
  if (falling) return "RESISTANCE_WEAKENING";
  if (rising) return "RESISTANCE_STRENGTHENING";
  if (weakerEvidence || optionWeakening || structuralState === "WEAKENING") return "RESISTANCE_WEAKENING";
  if (strongerEvidence || optionStrengthening || structuralState === "STRENGTHENING") return "RESISTANCE_STRENGTHENING";
  if (priceConfirmed && coverage >= 80 && score >= 80) return "STRONG_RESISTANCE";
  return "WEAK_RESISTANCE";
}

interface Candidate {
  price: number;
  lower: number;
  upper: number;
  side: "SUPPORT" | "RESISTANCE";
  provenance: "STRUCTURAL" | "OI_CANDIDATE" | "CONFLUENCE";
  priceConfirmed: boolean;
  evidence: SrEvidence[];
  strikes: number[];
  invalidation: string;
  structuralState: Zone["state"] | null;
  zone: Zone | null;
}

/** Merge independent structural, options, futures-profile and live-price candidates. */
function mergeCandidates(inp: UnifiedSrInput): Candidate[] {
  const spot = inp.spot;
  if (spot === null || !Number.isFinite(spot)) return [];
  const atr = inp.atr && inp.atr > 0 ? inp.atr : Math.max(spot * 0.002, 0.05);
  const tol = Math.max(atr * CLUSTER_ATR_FRACTION, spot * 0.00015);
  const reach = Math.max(atr * 6, spot * 0.012);
  const out: Candidate[] = [];

  const addCandidate = (candidate: Candidate) => {
    if (!Number.isFinite(candidate.price) || candidate.price <= 0) return;
    const distance = Math.abs(candidate.price - spot);
    // Candidate side is determined by its spot-mapped price, never by the
    // source label. A support must be below spot and resistance above it.
    if ((candidate.side === "SUPPORT" && candidate.price >= spot) ||
        (candidate.side === "RESISTANCE" && candidate.price <= spot)) return;
    if (distance < Math.max(spot * 0.00002, 0.01) || distance > reach) return;
    const near = out.find((c) => c.side === candidate.side && Math.abs(c.price - candidate.price) <= tol);
    if (near) {
      // Keep the established structural band/identity while retaining every
      // independent source as evidence on the merged candidate.
      near.evidence.push(...candidate.evidence);
      near.strikes.push(...candidate.strikes);
      if ((near.provenance === "OI_CANDIDATE" && candidate.provenance === "STRUCTURAL") ||
          (near.provenance === "STRUCTURAL" && candidate.provenance === "OI_CANDIDATE")) {
        near.provenance = "CONFLUENCE";
      }
      if (!near.zone && candidate.zone) {
        near.zone = candidate.zone;
        near.lower = candidate.lower;
        near.upper = candidate.upper;
        near.structuralState = candidate.structuralState;
      }
      near.priceConfirmed = near.priceConfirmed || candidate.priceConfirmed;
      return;
    }
    out.push(candidate);
  };

  // 1. Existing price-structure zones.
  for (const z of inp.structural) {
    const side: "SUPPORT" | "RESISTANCE" = z.mid < spot ? "SUPPORT" : "RESISTANCE";
    const reactions = z.touches.filter((t) => t.reaction !== "PASS").length;
    const ev: SrEvidence[] = [
      { k: "structural zone", detail: `${z.state.toLowerCase()} · ${z.confirmationStatus.toLowerCase()} (raw confluence ${z.score.toFixed(2)})`, weight: 0, maxWeight: 0, source: "STRUCTURE" },
    ];
    if (reactions > 0) ev.push({ k: "price reactions", detail: `${reactions} confirmed reaction(s) at this zone scored separately in the price-reaction component`, weight: 0, maxWeight: 0, source: "REACTION" });
    for (const source of z.sources.slice(0, 6)) {
      const src: SrEvidence["source"] = source.kind.startsWith("PROFILE") ? "PROFILE" : source.kind === "VWAP" ? "VWAP" : "STRUCTURE";
      ev.push({ k: source.kind.toLowerCase().replace(/_/g, " "), detail: source.detail, weight: 0, maxWeight: 0, source: src });
    }
    addCandidate({
      price: z.mid, lower: z.lower, upper: z.upper, side,
      provenance: z.provenanceGroup === "OI_CANDIDATE" ? "OI_CANDIDATE" : "STRUCTURAL",
      priceConfirmed: z.confirmationStatus === "CONFIRMED", evidence: ev,
      strikes: [], invalidation: `sustained close beyond ${round4(z.invalidation)}`,
      structuralState: z.state, zone: z,
    });
  }

  // 2. OI-derived strike candidates.
  for (const oz of inp.oiZones) {
    const oiEv: SrEvidence = {
      k: "options OI candidate",
      detail: `${oz.classification.replace(/_/g, " ").toLowerCase()} at strike ${oz.strike} (diagnostic OI score ${oz.score.toFixed(0)}; confirmation requires independent evidence)`,
      weight: 0, maxWeight: 0, source: "OI_TOTAL",
    };
    addCandidate({
      price: oz.strike, lower: oz.strike, upper: oz.strike, side: oz.kind,
      provenance: "OI_CANDIDATE", priceConfirmed: false, evidence: [oiEv],
      strikes: [oz.strike], invalidation: oz.invalidation, structuralState: null, zone: null,
    });
  }

  // 3. Premium-confirmed option-chain levels can independently seed a candidate
  // even when the OI-zone classifier did not emit that strike.
  if (inp.optionDataStatus === "LIVE") {
    for (const level of inp.optionLevels ?? []) {
      if (level.confidence === "INSUFFICIENT" || level.score < 15) continue;
      addCandidate({
        price: level.strike, lower: level.strike, upper: level.strike, side: level.side,
        provenance: "OI_CANDIDATE", priceConfirmed: false,
        evidence: [{ k: "options premium positioning candidate", detail: `${level.writerSignal.replace(/_/g, " ").toLowerCase()} · ${level.trend.toLowerCase()} · option-chain score ${level.score.toFixed(1)}/100; candidate only until price reaction confirms`, weight: 0, maxWeight: 0, source: "PREMIUM" }],
        strikes: [level.strike], invalidation: `sustained close beyond ${level.strike}`, structuralState: null, zone: null,
      });
    }
  }

  // 4. Futures profile levels mapped into spot coordinates. POC/VAH/VAL and
  // HVNs/LVNs are candidate references, not automatic support/resistance proof.
  const mapped = inp.futuresIntelligence?.spotMappedProfile;
  if (mapped && inp.futuresIntelligence?.status !== "UNAVAILABLE" &&
      inp.futuresIntelligence?.status !== "STALE") {
    const profileRefs: { name: string; price: number }[] = [];
    for (const [name, value] of [["POC", mapped.poc], ["VAH", mapped.vah], ["VAL", mapped.val]] as const) {
      if (typeof value === "number" && Number.isFinite(value)) profileRefs.push({ name, price: value });
    }
    mapped.hvn.forEach((price, i) => { if (Number.isFinite(price)) profileRefs.push({ name: `HVN ${i + 1}`, price }); });
    mapped.lvn.forEach((price, i) => { if (Number.isFinite(price)) profileRefs.push({ name: `LVN ${i + 1}`, price }); });
    for (const ref of profileRefs) {
      const side = ref.price < spot ? "SUPPORT" : "RESISTANCE";
      const band = Math.max(atr * 0.08, spot * 0.00005);
      addCandidate({
        price: ref.price, lower: ref.price - band, upper: ref.price + band, side,
        provenance: "STRUCTURAL", priceConfirmed: false,
        evidence: [{ k: `futures ${ref.name} candidate`, detail: `Futures ${ref.name} mapped to spot at ${ref.price.toFixed(2)}; profile confluence is scored separately and does not confirm rejection`, weight: 0, maxWeight: 0, source: "PROFILE" }],
        strikes: [], invalidation: `sustained close beyond ${ref.price.toFixed(2)}`, structuralState: null, zone: null,
      });
    }
  }

  // 5. Closed-candle swing pivots independently seed price-reaction candidates.
  // Only confirmed 2-left/2-right pivots are used; the current open candle is
  // never allowed to create a structural candidate.
  const bars = (inp.candles ?? []).filter((c) => c.closed && [c.o, c.h, c.l, c.c].every(Number.isFinite) && c.h >= c.l);
  const pivotCandidates: { side: "SUPPORT" | "RESISTANCE"; price: number; t: number }[] = [];
  for (let i = 2; i < bars.length - 2; i++) {
    const b = bars[i];
    if (b.l <= Math.min(bars[i - 1].l, bars[i - 2].l, bars[i + 1].l, bars[i + 2].l)) {
      pivotCandidates.push({ side: "SUPPORT", price: b.l, t: b.t });
    }
    if (b.h >= Math.max(bars[i - 1].h, bars[i - 2].h, bars[i + 1].h, bars[i + 2].h)) {
      pivotCandidates.push({ side: "RESISTANCE", price: b.h, t: b.t });
    }
  }
  // Cluster nearby pivots into one candidate to avoid a card per candle.
  const pivotGroups: typeof pivotCandidates[] = [];
  for (const pivot of pivotCandidates) {
    if (Math.abs(pivot.price - spot) > reach) continue;
    const group = pivotGroups.find((g) => g[0].side === pivot.side && Math.abs(g.reduce((sum, x) => sum + x.price, 0) / g.length - pivot.price) <= tol);
    if (group) group.push(pivot); else pivotGroups.push([pivot]);
  }
  for (const group of pivotGroups) {
    const side = group[0].side;
    const price = group.reduce((sum, x) => sum + x.price, 0) / group.length;
    const band = Math.max(atr * 0.12, spot * 0.00008);
    addCandidate({
      price, lower: price - band, upper: price + band, side,
      provenance: "STRUCTURAL", priceConfirmed: false,
      evidence: [{ k: "closed-candle swing candidate", detail: `${group.length} confirmed ${side.toLowerCase()} pivot(s) clustered from closed candles; reaction confirmation is scored independently`, weight: 0, maxWeight: 0, source: "STRUCTURE" }],
      strikes: [], invalidation: `sustained close beyond ${price.toFixed(2)}`, structuralState: null, zone: null,
    });
  }

  // 6. A volume-weighted intraday VWAP is an independent candidate only when
  // actual positive candle volume exists; index candles with zero volume do
  // not get a fabricated VWAP.
  const volumeBars = bars.filter((c) => Number.isFinite(c.v) && c.v > 0);
  const volumeSum = volumeBars.reduce((sum, c) => sum + c.v, 0);
  if (volumeBars.length >= 10 && volumeSum > 0) {
    const vwap = volumeBars.reduce((sum, c) => sum + ((c.h + c.l + c.c) / 3) * c.v, 0) / volumeSum;
    if (Number.isFinite(vwap)) {
      const side = vwap < spot ? "SUPPORT" : "RESISTANCE";
      const band = Math.max(atr * 0.1, spot * 0.00005);
      addCandidate({
        price: vwap, lower: vwap - band, upper: vwap + band, side,
        provenance: "STRUCTURAL", priceConfirmed: false,
        evidence: [{ k: "volume-weighted VWAP candidate", detail: `VWAP ${vwap.toFixed(2)} calculated from ${volumeBars.length} closed volume-bearing candles; candidate reference, not automatic support/resistance`, weight: 0, maxWeight: 0, source: "VWAP" }],
        strikes: [], invalidation: `sustained close beyond ${vwap.toFixed(2)}`, structuralState: null, zone: null,
      });
    }
  }

  return out;
}

// Evidence hierarchy: verified price behaviour first, then structure,
// near-term options positioning, Futures participation, and finally liquidity.
// Fixed denominator = 100. Missing observations reduce coverage; no redistribution.
const SCORE_WEIGHTS = {
  OPTIONS_TOTAL_OI: 2,
  OPTIONS_2M: 7,
  OPTIONS_5M: 8,
  OPTIONS_15M: 3,
  OPTIONS_SESSION: 2,
  STRIKE_MIGRATION: 2,
  STRUCTURE_CONTEXT: 22,
  PRICE_REACTION: 26,
  FUTURES_OI: 4,
  FUTURES_PRICE_VOLUME: 6,
  FUTURES_PROFILE: 3,
  AGGRESSIVE_TRADE_PRESSURE: 8,
  PERSISTENT_LIMIT_LIQUIDITY: 7,
} as const;

function getCandleContext(
  candidate: Candidate,
  candles: Candle[],
  atr: number,
  spot: number
): { context: number | null; reaction: number | null; reactionCount: number; contextDetail: string; reactionDetail: string } {
  const bars = candles.filter((c) => c.closed && [c.o, c.h, c.l, c.c].every(Number.isFinite) && c.h >= c.l);
  if (bars.length < 20) return { context: null, reaction: null, reactionCount: 0, contextDetail: `Only ${bars.length} closed candles available; at least 20 required for candidate-local structure`, reactionDetail: `Only ${bars.length} closed candles available; reaction history is still collecting` };
  const tolerance = Math.max(atr * 0.18, spot * 0.00015);
  const lower = candidate.zone?.lower ?? candidate.price - tolerance;
  const upper = candidate.zone?.upper ?? candidate.price + tolerance;
  const pivots: number[] = [];
  for (let i = 2; i < bars.length - 2; i++) {
    const b = bars[i];
    const isPivot = candidate.side === "SUPPORT"
      ? b.l <= Math.min(bars[i - 1].l, bars[i - 2].l, bars[i + 1].l, bars[i + 2].l)
      : b.h >= Math.max(bars[i - 1].h, bars[i - 2].h, bars[i + 1].h, bars[i + 2].h);
    const pivotPrice = candidate.side === "SUPPORT" ? b.l : b.h;
    if (isPivot && Math.abs(pivotPrice - candidate.price) <= tolerance) pivots.push(pivotPrice);
  }
  const dates = [...new Set(bars.map((b) => istDateKey(b.t)))].sort();
  const previous = dates.length > 1 ? bars.filter((b) => istDateKey(b.t) === dates[dates.length - 2]) : [];
  const priorReference = previous.length
    ? candidate.side === "SUPPORT" ? Math.min(...previous.map((b) => b.l)) : Math.max(...previous.map((b) => b.h))
    : null;
  const priorConfluence = priorReference !== null && Math.abs(priorReference - candidate.price) <= tolerance;
  const context = Math.min(100, pivots.length * 25 + (priorConfluence ? 30 : 0));

  // Count distinct touch episodes, not every candle in one continuous visit.
  let reactions = 0;
  let lastEpisodeEnd = -10;
  const excursion = Math.max(atr * 0.12, spot * 0.00008);
  for (let i = 0; i < bars.length - 1; i++) {
    const b = bars[i];
    const touches = b.l <= upper && b.h >= lower;
    if (!touches || i <= lastEpisodeEnd) continue;
    const lookahead = bars.slice(i + 1, Math.min(bars.length, i + 4));
    const rejected = lookahead.some((next) => candidate.side === "SUPPORT"
      ? next.c > upper + excursion
      : next.c < lower - excursion);
    if (rejected) {
      reactions++;
      lastEpisodeEnd = i + 3;
    }
  }
  const reaction = Math.min(100, reactions * 35);
  return {
    context, reaction, reactionCount: reactions,
    contextDetail: `${pivots.length} candidate-local ${candidate.side.toLowerCase()} pivot(s) within ${tolerance.toFixed(2)} points${priorConfluence ? "; prior-session extreme confluence confirmed" : "; no prior-session extreme confluence"}; candle-derived context score ${context.toFixed(0)}/100`,
    reactionDetail: `${reactions} distinct candle rejection episode(s) found from ${bars.length} closed bars; continuous touch candles are deduplicated; reaction score ${reaction.toFixed(0)}/100`,
  };
}

function getStructuralScores(zone: Zone | null, candidate: Candidate, candles: Candle[], atr: number, spot: number): { context: number | null; reaction: number | null; reactionCount: number; candleConfirmed: boolean; contextDetail: string; reactionDetail: string } {
  const candle = getCandleContext(candidate, candles, atr, spot);
  if (!zone) return { ...candle, candleConfirmed: candle.reactionCount >= 2 && (candle.context ?? 0) >= 25 };
  const breakdown = zone.breakdown ?? [];
  const verifiedReactions = zone.touches.filter((t) => t.reaction === "BOUNCE" || t.reaction === "REJECTION");
  const reactionCount = verifiedReactions.length;
  const reactionPart = breakdown.find((x) => x.k === "verified reactions");
  const reactionRaw = reactionCount > 0 ? (reactionPart?.v ?? Math.min(2, reactionCount * 0.5)) : null;
  const contextRaw = breakdown.length
    ? breakdown.filter((x) => x.k !== "verified reactions").reduce((sum, x) => sum + x.v, 0)
    : zone.score;
  return {
    context: Math.max(0, Math.min(100, contextRaw / 5.1 * 100)),
    reaction: reactionRaw === null ? candle.reaction : Math.max(0, Math.min(100, reactionRaw / 2 * 100)),
    reactionCount: reactionRaw === null ? candle.reactionCount : reactionCount,
    candleConfirmed: reactionRaw === null && candle.reactionCount >= 2 && (candle.context ?? 0) >= 25,
    contextDetail: `Structural sources, recency and profile confluence: ${contextRaw.toFixed(2)} raw points; lifecycle ${zone.state.toLowerCase()}`,
    reactionDetail: reactionRaw === null ? candle.reactionDetail : `${reactionCount} verified structural reaction(s); reaction evidence ${reactionRaw.toFixed(2)}/2 raw points`,
  };
}

function matchingOptionLevels(candidate: Candidate, inp: UnifiedSrInput, atr: number, spot: number): OptionChainSrLevel[] {
  const all = inp.optionLevels ?? [];
  if (!all.length) return [];
  const strikes = [...new Set(all.map((x) => x.strike))].sort((a, b) => a - b);
  const gaps = strikes.slice(1).map((x, i) => x - strikes[i]).filter((x) => x > 0).sort((a, b) => a - b);
  const interval = gaps.length ? gaps[Math.floor(gaps.length / 2)] : 0;
  // Map the level to a small local strike cluster, not only one exact/near-exact strike.
  // This prevents ordinary strike spacing from making all OI evidence disappear.
  // Match only the actual contributing strikes or the immediate neighbouring
  // strike interval. ATR-based multi-strike tolerances incorrectly attached
  // unrelated option walls to broad structural zones.
  const tolerance = interval > 0 ? interval * 1.05 : spot * 0.0005;
  return all
    .filter((level) => level.side === candidate.side)
    .filter((level) => candidate.strikes.includes(level.strike) || Math.abs(level.strike - candidate.price) <= tolerance)
    .sort((a, b) => Math.abs(a.strike - candidate.price) - Math.abs(b.strike - candidate.price))
    .slice(0, 3);
}

function calculateScore(
  candidate: Candidate,
  optionLevels: OptionChainSrLevel[],
  futures: FuturesIntelligence | null | undefined,
  estimatedFuturesFlow: ReturnType<FlowTracker["windowSummary"]> | null,
  futuresDepthHistory: OrderBookSnapshot[],
  optionDataStatus: UnifiedSrInput["optionDataStatus"],
  optionDataAgeMs: UnifiedSrInput["optionDataAgeMs"],
  atr: number,
  spot: number,
  candles: Candle[],
  now: number,
): { score: number; coverage: number; breakdown: UnifiedLevel["scoreBreakdown"]; priceConfirmedByCandles: boolean } {
  const structure = getStructuralScores(candidate.zone, candidate, candles, atr, spot);
  const weightedLocalValue = (pick: (level: OptionChainSrLevel) => number | null): number | null => {
    const valid = optionLevels.map((level) => ({ level, value: pick(level) }))
      .filter((x): x is { level: OptionChainSrLevel; value: number } => x.value !== null);
    if (!valid.length) return null;
    const weights = valid.map(({ level }) => 1 / Math.max(Math.abs(level.strike - candidate.price), 1));
    const total = weights.reduce((a, b) => a + b, 0);
    return valid.reduce((sum, x, i) => sum + x.value * weights[i], 0) / total;
  };
  const optionEvidence = optionLevels.map((x) => `${x.strike}: ${x.writerSignal}, ${x.trend}`).join("; ");
  const parts = [
    { key: "TOTAL_OI", label: "Options total OI concentration", value: weightedLocalValue((x) => x.components.totalOi), max: 10, weight: SCORE_WEIGHTS.OPTIONS_TOTAL_OI, detail: "Nearby strike total CE/PE OI concentration" },
    { key: "OI_PREMIUM_2M", label: "2-minute OI + premium posture", value: weightedLocalValue((x) => x.components.rapid2m), max: 25, weight: SCORE_WEIGHTS.OPTIONS_2M, detail: "Fast OI change confirmed by option premium direction" },
    { key: "OI_PREMIUM_5M", label: "5-minute OI + premium posture", value: weightedLocalValue((x) => x.components.oi5m), max: 25, weight: SCORE_WEIGHTS.OPTIONS_5M, detail: "Short-term positioning persistence" },
    { key: "OI_PREMIUM_15M", label: "15-minute OI + premium context", value: weightedLocalValue((x) => x.components.oi15m), max: 5, weight: SCORE_WEIGHTS.OPTIONS_15M, detail: "Broader positioning context" },
    { key: "OI_SESSION", label: "Session cumulative OI", value: weightedLocalValue((x) => x.components.sessionOi), max: 5, weight: SCORE_WEIGHTS.OPTIONS_SESSION, detail: "Session OI with fast writer confirmation" },
    { key: "STRIKE_MIGRATION", label: "Strike migration", value: weightedLocalValue((x) => x.components.migration), max: 5, weight: SCORE_WEIGHTS.STRIKE_MIGRATION, detail: "Premium-confirmed strike migration" },
  ];
  const rows: Array<{ key: string; label: string; score: number | null; configuredWeight: number; detail: string }> = parts.map((x) => ({
    key: x.key, label: x.label,
    score: x.value === null ? null : Math.max(0, Math.min(100, x.value / x.max * 100)),
    configuredWeight: x.weight,
    detail: x.value === null
      ? `${x.detail} — ${optionDataStatus ?? "UNAVAILABLE"}${optionDataAgeMs == null ? "" : ` (${Math.round(optionDataAgeMs / 1000)}s old)`}; ${
          optionLevels.length
            ? `nearby option rows exist, but this ${x.key.includes("2M") ? "2m" : x.key.includes("5M") ? "5m" : x.key.includes("15M") ? "15m" : "positioning"} component has no fresh matched OI + premium observation (baseline may still be collecting or outside its time tolerance)`
            : "no same-side option rows matched this candidate's strike tolerance"
        }`
      : `${x.detail} — ${x.value.toFixed(1)}/${x.max}; ${optionEvidence || "no nearby option strikes"}`,
  }));
  const aggressiveFlow = scoreEstimatedAggressiveFlow({
    side: candidate.side, flow: estimatedFuturesFlow,
    futuresPriceChangePct2m: futures?.priceChangePct2m ?? null,
    candidatePrice: candidate.price, spot, atr, now,
  });
  const limitLiquidity = scorePersistentLimitLiquidity({
    side: candidate.side, snapshots: futuresDepthHistory, candidatePrice: candidate.price,
    lower: candidate.lower, upper: candidate.upper, spot, atr, now,
  });
  rows.push(
    { key: "STRUCTURE_CONTEXT", label: "Structural context", score: structure.context, configuredWeight: SCORE_WEIGHTS.STRUCTURE_CONTEXT, detail: structure.contextDetail },
    { key: "PRICE_REACTION", label: "Verified price reactions", score: structure.reaction, configuredWeight: SCORE_WEIGHTS.PRICE_REACTION, detail: structure.reactionDetail },
    { key: "AGGRESSIVE_TRADE_PRESSURE", label: "Aggressive trade pressure (estimated)", score: aggressiveFlow.score, configuredWeight: SCORE_WEIGHTS.AGGRESSIVE_TRADE_PRESSURE, detail: aggressiveFlow.detail },
    { key: "PERSISTENT_LIMIT_LIQUIDITY", label: "Persistent Futures limit liquidity", score: limitLiquidity.score, configuredWeight: SCORE_WEIGHTS.PERSISTENT_LIMIT_LIQUIDITY, detail: limitLiquidity.detail },
  );

  const fc = (key: string) => futures?.components.find((x) => x.key === key && x.status === "LIVE") ?? null;
  const oi = fc("oi");
  let oiScore: number | null = null;
  const interp = futures?.interpretation;
  const futuresDistance = futures?.spotPrice !== null && futures?.spotPrice !== undefined
    ? Math.abs(candidate.price - futures.spotPrice) : null;
  const futuresReach = futures?.spotPrice ? Math.max(atr * 2, futures.spotPrice * 0.003) : null;
  const futuresRelevance = futuresDistance !== null && futuresReach !== null
    ? Math.max(0, Math.min(1, 1 - futuresDistance / futuresReach)) : 0;
  if (oi && interp && interp !== "INSUFFICIENT_DATA") {
    const bullish = interp === "LONG_BUILDUP" || interp === "SHORT_COVERING";
    const bearish = interp === "SHORT_BUILDUP" || interp === "LONG_UNWINDING";
    // Smooth saturation avoids tiny percentage changes instantly maxing the
    // Futures OI component; OI remains contextual and candidate-distance weighted.
    const oiMagnitude = Math.abs(futures?.oiChangePct ?? 0);
    const intensity = 100 * (1 - Math.exp(-oiMagnitude / 0.15));
    const aligned = candidate.side === "SUPPORT" ? bullish : bearish;
    oiScore = aligned ? intensity * futuresRelevance : 0;
  }
  rows.push({ key: "FUTURES_OI", label: "Futures OI positioning", score: oiScore, configuredWeight: SCORE_WEIGHTS.FUTURES_OI,
    detail: oiScore === null ? (futures?.components.find((x) => x.key === "oi")?.detail ?? "Fresh Futures OI plus timestamped baseline not yet available")
      : `${interp} evaluated against ${candidate.side.toLowerCase()} candidate; candidate distance ${futuresDistance?.toFixed(2) ?? "n/a"} points; relevance ${(futuresRelevance * 100).toFixed(0)}%; opposing/mixed positioning earns zero defence points` });

  const pv = fc("priceVolume"), delta = futures?.priceChangePct2m ?? null, vol = futures?.volumeDelta2m ?? null;
  let pvScore: number | null = null;
  if (pv && delta !== null && vol !== null && vol >= 0) {
    const relativeVolume = futures?.relativeVolume2m ?? 0;
    const intensity = Math.min(100, Math.max(0, (relativeVolume - 0.5) * 40 + Math.abs(delta) * 400));
    const aligned = candidate.side === "SUPPORT" ? delta > 0 : delta < 0;
    // A valid but low-volume or opposing observation is an assessed zero, not missing data.
    pvScore = aligned ? intensity * futuresRelevance : 0;
  }
  rows.push({ key: "FUTURES_PRICE_VOLUME", label: "Futures price + volume context", score: pvScore, configuredWeight: SCORE_WEIGHTS.FUTURES_PRICE_VOLUME,
    detail: pvScore === null ? (futures?.components.find((x) => x.key === "priceVolume")?.detail ?? "Fresh Futures price and volume baseline not yet available")
      : `2m price change ${delta!.toFixed(3)}%; volume delta ${Math.round(vol!)}; relative volume ${(futures?.relativeVolume2m ?? 0).toFixed(2)}x; ${candidate.side === "SUPPORT" ? "positive" : "negative"} price direction is required; relevance ${(futuresRelevance * 100).toFixed(0)}%` });

  const profile = futures?.spotMappedProfile;
  const profileLive = !!fc("profile") && !!profile;
  let profileScore: number | null = null;
  let profileDetail = "Fresh mapped Futures POC/VAH/VAL unavailable";
  if (profileLive) {
    const refs = candidate.side === "SUPPORT"
      ? [{ p: profile!.val, score: 80, name: "VAL" }, { p: profile!.poc, score: 65, name: "POC" }, { p: profile!.vah, score: 40, name: "VAH" }]
      : [{ p: profile!.vah, score: 80, name: "VAH" }, { p: profile!.poc, score: 65, name: "POC" }, { p: profile!.val, score: 40, name: "VAL" }];
    const nearest = refs.filter((x): x is { p: number; score: number; name: string } => x.p !== null && Number.isFinite(x.p))
      .map((x) => ({ ...x, distance: Math.abs(candidate.price - x.p) })).sort((a, b) => a.distance - b.distance)[0];
    if (nearest) {
      const reach = Math.max(atr * 1.5, 0.05);
      if (nearest.distance <= reach) {
        const proximity = Math.max(0, 1 - nearest.distance / reach);
        profileScore = 50 + (nearest.score - 50) * proximity;
        profileDetail = `Mapped Futures ${nearest.name} ${nearest.p.toFixed(2)}; ${nearest.distance.toFixed(2)} points from candidate (within ${reach.toFixed(2)}-point relevance band)`;
      } else {
        profileScore = 0;
        profileDetail = `Mapped Futures profile is live, but nearest ${nearest.name} is ${nearest.distance.toFixed(2)} points away (relevance band ${reach.toFixed(2)}); assessed with zero candidate confluence`;
      }
    } else {
      profileScore = 0;
      profileDetail = "Mapped Futures profile is live but contains no finite POC/VAH/VAL candidate references; assessed with zero confluence";
    }
  }
  rows.push({ key: "FUTURES_PROFILE", label: "Futures Volume Profile confluence", score: profileScore, configuredWeight: SCORE_WEIGHTS.FUTURES_PROFILE, detail: profileDetail });

  const coverage = rows.reduce((sum, row) => sum + (row.score === null ? 0 : row.configuredWeight), 0);
  const breakdown = rows.map((row) => ({
    key: row.key, label: row.label, configuredWeight: round4(row.configuredWeight),
    weight: row.score === null ? 0 : round4(row.configuredWeight), score: row.score,
    contribution: row.score === null ? 0 : round4(row.score / 100 * row.configuredWeight), detail: row.detail,
  }));
  return { score: round4(breakdown.reduce((sum, row) => sum + row.contribution, 0)), coverage: round4(coverage), breakdown, priceConfirmedByCandles: structure.candleConfirmed };
}

// -------------------------------------------------------------------- main

export function buildUnifiedSR(inp: UnifiedSrInput): UnifiedSR {
  const now = inp.now ?? Date.now();
  const spot = inp.spot;
  const notes: string[] = [
    "IMMEDIATE levels are selected by proximity; PRIMARY levels by confluence strength — they are deliberately different rules and may differ.",
    "Candidate discovery combines structural zones, OI strikes, premium-confirmed option levels, spot-mapped Futures profile references, closed-candle pivots and volume-backed VWAP. Each source remains evidence, not automatic confirmation.",
    "OI/profile/VWAP/pivot candidates remain unconfirmed until qualifying price behaviour validates the zone; a source reference alone never confirms a level.",
    "Unified candidate score uses a fixed 100-point allocation: options positioning 24%; structural context 22%; verified reactions 26%; Futures OI/price-volume/profile 13%; estimated aggressive trade pressure 8%; persistent Futures limit liquidity 7%. Unavailable evidence reduces coverage and is never redistributed.",
    "Aggressive trade pressure is ESTIMATED from REST-polled cumulative-volume increments using quote/tick rules; it is not exchange-classified aggressor flow. Persistent limit liquidity requires multiple fresh two-sided Futures depth snapshots mapped into spot coordinates; a single snapshot cannot earn persistence points.",
    "Verified price reactions and structural context contribute 48 points. Options positioning contributes 24 points; Futures OI, price/volume and profile contribute 13 points; estimated aggressive flow and persistent limit liquidity contribute 15 points. Premium is embedded in OI+premium posture and is not counted again.",
    "Unavailable inputs are not redistributed. Score is the weighted contribution against the fixed 100-point allocation; coverage reports available configured weight.",
    `Option-chain evidence: ${inp.optionDataStatus ?? "UNAVAILABLE"}${inp.optionDataAgeMs == null ? "" : ` · ${Math.round(inp.optionDataAgeMs / 1000)}s old`}; option evidence is evaluated per component/window; one stale aggregate timestamp does not discard independently valid calculated components.`,
    "Futures limit liquidity is evaluated from repeated fresh two-sided depth snapshots at the candidate price band after basis mapping. Index spot has no directly executable order book; option depth is not misrepresented as underlying-index liquidity.",
    "Futures evidence is evaluated separately against each candidate support/resistance; basis is used for price-coordinate mapping, not as an independent score bonus.",
  ];

  if (spot === null || !Number.isFinite(spot)) {
    return {
      instrumentKey: inp.instrumentKey, spot: null,
      immediateSupport: null, primarySupport: null, immediateResistance: null, primaryResistance: null,
      all: [], nearestSupports: [], nearestResistances: [], unavailable: { support: "no spot price reference", resistance: "no spot price reference" },
      notes, updatedAt: now,
    };
  }

  const atr = inp.atr && inp.atr > 0 ? inp.atr : Math.max(spot * 0.002, 0.05);
  const merged = mergeCandidates(inp);
  const levels: UnifiedLevel[] = [];

  for (const c of merged) {
    /**
     * Enforce correct sidedness against the representative price. A zone
     * whose band straddles spot is RE-SIDED rather than discarded, so a level
     * price is pressing into is never silently dropped from the output.
     */
    if (c.side === "SUPPORT" && c.price > spot) c.side = "RESISTANCE";
    if (c.side === "RESISTANCE" && c.price < spot) c.side = "SUPPORT";

    const oi = evaluateOiBehaviour(c.side, c.strikes, inp);
    const optionLevels = matchingOptionLevels(c, inp, atr, spot);
    const scored = calculateScore(c, optionLevels, inp.futuresIntelligence, inp.estimatedFuturesFlow ?? null, inp.futuresDepthHistory ?? [], inp.optionDataStatus, inp.optionDataAgeMs, atr, spot, inp.candles ?? [], now);
    const evidence = [...c.evidence, ...oi.evidence];

    for (const part of scored.breakdown) {
      evidence.push({
        k: part.label,
        detail: part.detail,
        weight: part.contribution,
        maxWeight: part.configuredWeight,
        source: part.key.startsWith("OI_") || part.key === "TOTAL_OI" || part.key === "STRIKE_MIGRATION" ? "PREMIUM"
          : part.key === "PERSISTENT_LIMIT_LIQUIDITY" ? "DEPTH"
          : part.key === "AGGRESSIVE_TRADE_PRESSURE" || part.key.startsWith("FUTURES_") ? "FUTURES"
          : part.key === "PRICE_REACTION" ? "REACTION" : "STRUCTURE",
      });
    }

    // "accepted beyond" = price has moved decisively through the level
    const accepted = c.side === "SUPPORT" ? spot < c.lower - atr * 0.5 : spot > c.upper + atr * 0.5;
    const prior = (inp.previous?.all ?? [])
      .filter((level) => level.side === c.side && level.state !== "BROKEN")
      .map((level) => ({ level, distance: Math.abs(level.price - c.price) }))
      .filter((x) => x.distance <= Math.max(atr * 0.5, spot * 0.0005))
      .sort((a, b) => a.distance - b.distance)[0]?.level ?? null;
    const scoreChange = prior ? round4(scored.score - prior.score) : null;
    const priceConfirmed = c.priceConfirmed || scored.priceConfirmedByCandles;
    // A score can move simply because a feed became available/stale. Do not
    // call that strengthening/weakening; compare directional score movement
    // only when the evidence coverage is materially unchanged.
    const coverageStable = !!prior && Math.abs(scored.coverage - prior.coverage) <= 1;
    const scoreTrend: UnifiedLevel["scoreTrend"] = !prior ? "NEW"
      : !coverageStable ? "COVERAGE_CHANGED"
      : (scoreChange ?? 0) >= 1 ? "RISING" : (scoreChange ?? 0) <= -1 ? "FALLING" : "STABLE";
    const strengtheningOptions = optionLevels.filter((x) => x.trend === "STRENGTHENING").length;
    const weakeningOptions = optionLevels.filter((x) => x.trend === "WEAKENING").length;
    const optionTrend: OptionChainSrTrend | null = strengtheningOptions > weakeningOptions ? "STRENGTHENING"
      : weakeningOptions > strengtheningOptions ? "WEAKENING"
      : optionLevels.length ? "STABLE" : null;
    const state = resolveState(
      c.side, oi.strengthening, oi.weakening, optionTrend,
      priceConfirmed, accepted, scored.score, scored.coverage, c.structuralState, coverageStable ? scoreChange : null
    );
    const strengthLabel: UnifiedLevel["strengthLabel"] = state === "BROKEN"
      ? "VERY_WEAK"
      : !priceConfirmed
      ? "UNCONFIRMED"
      : scored.coverage < 60 ? "LOW_COVERAGE"
      : scored.score >= 80 ? "STRONG"
      : scored.score >= 60 ? "MODERATE"
      : scored.score >= 40 ? "WEAK" : "VERY_WEAK";

    levels.push({
      id: `${inp.instrumentKey}|${c.side}|${round4(c.price)}`,
      role: c.side === "SUPPORT" ? "IMMEDIATE_SUPPORT" : "IMMEDIATE_RESISTANCE", // refined below
      side: c.side,
      price: round4(c.price),
      lower: round4(c.lower),
      upper: round4(c.upper),
      distancePct: round4(((c.price - spot) / spot) * 100),
      state,
      score: scored.score,
      scoreChange,
      scoreTrend,
      strengthLabel,
      coverage: scored.coverage,
      scoreBreakdown: scored.breakdown,
      provenance: c.provenance === "OI_CANDIDATE" && priceConfirmed ? "CONFLUENCE" : c.provenance,
      priceConfirmed,
      confirmation: priceConfirmed ? "CONFIRMED" : "CANDIDATE",
      evidence,
      contributingStrikes: [...new Set(c.strikes)],
      invalidation: c.invalidation,
      updatedAt: now,
    });
  }

  const supports = levels.filter((l) => l.side === "SUPPORT" && l.state !== "BROKEN");
  const resistances = levels.filter((l) => l.side === "RESISTANCE" && l.state !== "BROKEN");

  // IMMEDIATE = proximity (nearest to spot), tie-break on confirmation then score
  const byProximity = (a: UnifiedLevel, b: UnifiedLevel) => {
    const da = Math.abs(a.price - spot);
    const db = Math.abs(b.price - spot);
    if (Math.abs(da - db) > 1e-9) return da - db;
    if (a.priceConfirmed !== b.priceConfirmed) return a.priceConfirmed ? -1 : 1;
    return b.score - a.score;
  };
  // PRIMARY = strength (highest confluence), tie-break on proximity
  const byStrength = (a: UnifiedLevel, b: UnifiedLevel) =>
    b.score - a.score || Math.abs(a.price - spot) - Math.abs(b.price - spot);

  const immediateSupportCandidate = [...supports].sort(byProximity)[0] ?? null;
  const immediateResistanceCandidate = [...resistances].sort(byProximity)[0] ?? null;

  // Hysteresis: keep the incumbent primary unless a challenger clears the margin
  const pickPrimary = (pool: UnifiedLevel[], prev: UnifiedLevel | null): UnifiedLevel | null => {
    // Primary means confirmed price behaviour plus sufficient evidence, not
    // merely the highest-scoring OI candidate.
    const eligible = pool.filter((level) =>
      level.priceConfirmed && level.confirmation === "CONFIRMED"
      && level.coverage >= 60 && level.state !== "BROKEN"
    );
    const sorted = [...eligible].sort(byStrength);
    const top = sorted[0] ?? null;
    if (!top || !prev) return top;
    const incumbent = eligible.find((l) => Math.abs(l.price - prev.price) < 1e-9);
    if (!incumbent) return top;
    return top.score >= incumbent.score + REPLACE_MARGIN ? top : incumbent;
  };
  const primarySupportCandidate = pickPrimary(supports, inp.previous?.primarySupport ?? null);
  const primaryResistanceCandidate = pickPrimary(resistances, inp.previous?.primaryResistance ?? null);
  const nearestSupports = [...supports].sort(byProximity).slice(0, 2);
  const nearestResistances = [...resistances].sort(byProximity).slice(0, 2);
  const immediateSupport = immediateSupportCandidate ? { ...immediateSupportCandidate, role: "IMMEDIATE_SUPPORT" as const } : null;
  const immediateResistance = immediateResistanceCandidate ? { ...immediateResistanceCandidate, role: "IMMEDIATE_RESISTANCE" as const } : null;
  const primarySupport = primarySupportCandidate ? { ...primarySupportCandidate, role: "PRIMARY_SUPPORT" as const } : null;
  const primaryResistance = primaryResistanceCandidate ? { ...primaryResistanceCandidate, role: "PRIMARY_RESISTANCE" as const } : null;

  return {
    instrumentKey: inp.instrumentKey,
    spot,
    immediateSupport,
    primarySupport,
    immediateResistance,
    primaryResistance,
    all: levels.sort((a, b) => a.price - b.price),
    nearestSupports: nearestSupports.map((level, index) => ({ ...level, role: index === 0 ? "IMMEDIATE_SUPPORT" : "SECONDARY_SUPPORT" })),
    nearestResistances: nearestResistances.map((level, index) => ({ ...level, role: index === 0 ? "IMMEDIATE_RESISTANCE" : "SECONDARY_RESISTANCE" })),
    unavailable: {
      support: supports.length === 0 ? "no valid support zone below the current price" : null,
      resistance: resistances.length === 0 ? "no valid resistance zone above the current price" : null,
    },
    notes,
    updatedAt: now,
  };
}
