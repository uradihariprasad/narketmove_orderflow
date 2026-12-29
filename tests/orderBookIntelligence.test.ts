import { describe, expect, it } from "vitest";
import { scoreEstimatedAggressiveFlow, scorePersistentLimitLiquidity, type OrderBookSnapshot } from "../src/lib/market/orderBookIntelligence";

const NOW = Date.parse("2026-12-29T11:00:00+05:30");

describe("estimated aggressive trade pressure", () => {
  const goodFlow = {
    minutes: 2, buyVolume: 200, sellVolume: 700, unknownVolume: 100,
    classifiedVolume: 900, totalVolume: 1000, coveragePct: 90,
    observations: 5, lastObservedAt: NOW, quoteRuleCount: 4, tickRuleCount: 1,
  };

  it("scores aligned estimated buying pressure at nearby support without claiming absorption", () => {
    const result = scoreEstimatedAggressiveFlow({
      side: "SUPPORT", flow: { ...goodFlow, buyVolume: 700, sellVolume: 200 }, futuresPriceChangePct2m: 0.01,
      candidatePrice: 24990, spot: 25000, atr: 100, now: NOW,
    });
    expect(result.score).not.toBeNull();
    expect(result.score!).toBeGreaterThan(60);
    expect(result.detail).toContain("ESTIMATED");
    expect(result.detail).toContain("not exchange aggressor prints");
    expect(result.detail).toContain("not verified absorption");
  });

  it("does not award support pressure for opposing sell flow even if price response is positive", () => {
    const result = scoreEstimatedAggressiveFlow({
      side: "SUPPORT", flow: goodFlow, futuresPriceChangePct2m: 0.01,
      candidatePrice: 24990, spot: 25000, atr: 100, now: NOW,
    });
    expect(result.score).toBe(0);
    expect(result.detail).toContain("not aligned");
  });

  it("does not score stale or low-attribution flow", () => {
    const result = scoreEstimatedAggressiveFlow({
      side: "RESISTANCE", flow: { ...goodFlow, lastObservedAt: NOW - 60_000, coveragePct: 20 },
      futuresPriceChangePct2m: 0.01, candidatePrice: 25010, spot: 25000, atr: 100, now: NOW,
    });
    expect(result.score).toBeNull();
    expect(result.detail).toContain("rejected");
  });

  it("does not attach global flow to a distant candidate", () => {
    const result = scoreEstimatedAggressiveFlow({
      side: "SUPPORT", flow: goodFlow, futuresPriceChangePct2m: 0.01,
      candidatePrice: 24500, spot: 25000, atr: 100, now: NOW,
    });
    expect(result.score).toBeNull();
    expect(result.detail).toContain("outside near-level flow relevance band");
  });
});

describe("persistent limit liquidity", () => {
  const snapshots: OrderBookSnapshot[] = [0, 10_000, 20_000].map((age) => ({
    capturedAt: NOW - age,
    levels: 5,
    quality: "LIVE",
    bids: [{ p: 24900, q: 5000 }, { p: 24899, q: 100 }, { p: 24898, q: 120 }],
    asks: [{ p: 25001, q: 100 }, { p: 25002, q: 110 }, { p: 25003, q: 90 }],
  }));

  it("rewards repeated candidate-level bid liquidity at support", () => {
    const result = scorePersistentLimitLiquidity({
      side: "SUPPORT", snapshots, candidatePrice: 24900, lower: 24895, upper: 24905,
      spot: 25000, atr: 100, now: NOW,
    });
    expect(result.score).not.toBeNull();
    expect(result.score!).toBeGreaterThan(40);
    expect(result.detail).toContain("3/3 snapshots");
    expect(result.detail).toContain("can be cancelled or modified");
  });

  it("requires multiple fresh snapshots and does not reward a one-shot wall", () => {
    const result = scorePersistentLimitLiquidity({
      side: "RESISTANCE", snapshots: [snapshots[2]], candidatePrice: 25001,
      lower: 24995, upper: 25005, spot: 25000, atr: 100, now: NOW,
    });
    expect(result.score).toBeNull();
    expect(result.detail).toContain("require >=3");
  });

  it("scores ask-side liquidity for resistance, not bid-side liquidity", () => {
    const result = scorePersistentLimitLiquidity({
      side: "RESISTANCE", snapshots, candidatePrice: 25002, lower: 24998, upper: 25005,
      spot: 25000, atr: 100, now: NOW,
    });
    expect(result.score).not.toBeNull();
    expect(result.detail).toContain("ask limit liquidity");
  });
});
