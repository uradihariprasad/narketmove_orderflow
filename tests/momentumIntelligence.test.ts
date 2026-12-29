import { describe, expect, it } from "vitest";
import { buildMomentumIntelligence } from "../src/lib/market/momentumIntelligence";
import type { OiIntelligence } from "../src/lib/market/oiIntelligence";

const emptyWindow = (label: string) => ({
  label, windowMs: 120_000, status: "COLLECTING" as const,
  reason: "collecting history", baselineAt: null, currentAt: Date.now(),
  actualSpanMs: null, rows: [],
});

describe("Momentum Intelligence", () => {
  it("does not fabricate momentum when option history is unavailable", () => {
    const result = buildMomentumIntelligence(null, null, []);
    expect(result.stage).toBe("INSUFFICIENT_DATA");
    expect(result.coverage).toBe(0);
    expect(result.score).toBe(0);
  });

  it("uses only the provided ATM ±3 focus strikes", () => {
    const oi = {
      focusStrikes: [24900, 24950, 25000, 25050, 25100, 25150, 25200],
      premiumChanges: [],
      windows: {
        w2: emptyWindow("2m"), w5: emptyWindow("5m"),
        w15: emptyWindow("15m"), session: emptyWindow("session"),
      },
    } as unknown as OiIntelligence;
    const result = buildMomentumIntelligence(oi, null, []);
    expect(result.focusStrikes).toEqual(oi.focusStrikes);
    expect(result.stage).toBe("INSUFFICIENT_DATA");
  });

  it("keeps Futures and spot confirmation as separate evidence contributors", () => {
    const oi = {
      focusStrikes: [24900, 24950, 25000, 25050, 25100, 25150, 25200],
      premiumChanges: [],
      windows: {
        w2: emptyWindow("2m"), w5: emptyWindow("5m"),
        w15: emptyWindow("15m"), session: emptyWindow("session"),
      },
    } as unknown as OiIntelligence;
    const result = buildMomentumIntelligence(oi, null, []);
    expect(result.evidence.map((x) => x.key)).toContain("SPOT_PRICE");
    expect(result.evidence.map((x) => x.key)).toContain("FUTURES_PRICE_VOLUME");
    expect(result.evidence.map((x) => x.key)).toContain("FUTURES_OI");
    expect(result.evidence.reduce((sum, x) => sum + x.weight, 0)).toBe(100);
  });
});
