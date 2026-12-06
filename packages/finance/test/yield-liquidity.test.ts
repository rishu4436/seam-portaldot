import { describe, expect, it } from "vitest";
import {
  WAD,
  aprToApy,
  apyToApr,
  concentratedAmounts,
  constantProductImpermanentLoss,
  constantProductQuote,
  evaluateReallocation,
  formatWad,
  lpPerformance,
  minimumReceived,
  netYield,
  rangeStatus,
  sqrtPriceWad,
  wad,
} from "../src/index.js";

describe("APR/APY", () => {
  it("converts with compounding and inverts exactly", () => {
    const apy = aprToApy(wad("0.10"), 365n);
    expect(formatWad(apy, 6)).toBe("0.105156");
    const apr = apyToApr(apy, 365n);
    expect(aprToApy(apr, 365n)).toBe(apy);
    expect(aprToApy(wad("0.10"), 1n)).toBe(wad("0.10"));
  });
});

describe("netYield", () => {
  const now = 1_800_000_000;
  it("keeps base and incentive yield separate and subtracts fees", () => {
    const y = netYield(
      [
        {
          label: "interest",
          aprWad: wad("0.04"),
          kind: "variable",
          source: "base",
          observedAt: now,
          provider: "x",
        },
        {
          label: "rewards",
          aprWad: wad("0.02"),
          kind: "estimated",
          source: "incentive",
          rewardAsset: "R",
          observedAt: now - 7200,
          provider: "x",
        },
      ],
      { performanceFeeBps: 1000n, managementAprWad: wad("0.005") },
      now,
      3600,
    );
    expect(y.baseAprWad).toBe(wad("0.04"));
    expect(y.incentiveAprWad).toBe(wad("0.02"));
    expect(y.feeAprWad).toBe(wad("0.011"));
    expect(y.netAprWad).toBe(wad("0.049"));
    expect(y.variable).toBe(true);
    expect(y.staleComponents).toEqual(["rewards"]);
  });
});

describe("evaluateReallocation", () => {
  const base = {
    principal: 10_000n * WAD,
    currentNetAprWad: wad("0.04"),
    candidateNetAprWad: wad("0.05"),
    horizonSeconds: 31_536_000n,
    minNetBenefit: 10n * WAD,
  };
  it("recommends when the net benefit after costs clears the threshold", () => {
    const d = evaluateReallocation({ ...base, switchingCost: 20n * WAD });
    expect(d.grossGain).toBe(100n * WAD);
    expect(d.netBenefit).toBe(80n * WAD);
    expect(d.recommend).toBe(true);
    expect(d.breakEvenSeconds).toBe(6_307_200n);
  });
  it("refuses churn when costs eat the gain", () => {
    expect(evaluateReallocation({ ...base, switchingCost: 95n * WAD }).recommend).toBe(false);
    expect(
      evaluateReallocation({ ...base, candidateNetAprWad: wad("0.03"), switchingCost: 0n })
        .breakEvenSeconds,
    ).toBeNull();
  });
});

describe("liquidity", () => {
  it("constant-product IL matches the closed form", () => {
    expect(constantProductImpermanentLoss(WAD)).toBe(0n);
    expect(formatWad(constantProductImpermanentLoss(wad("2")), 4)).toBe("-0.0572");
    expect(formatWad(constantProductImpermanentLoss(wad("4")), 2)).toBe("-0.2");
    expect(formatWad(constantProductImpermanentLoss(wad("0.25")), 2)).toBe("-0.2");
  });
  it("concentrated positions are single-sided out of range", () => {
    const range = {
      sqrtLowerWad: sqrtPriceWad(wad("1500")),
      sqrtUpperWad: sqrtPriceWad(wad("2500")),
    };
    expect(rangeStatus({ ...range, sqrtPriceWad: sqrtPriceWad(wad("1000")) })).toBe("below-range");
    const below = concentratedAmounts(1000n * WAD, {
      ...range,
      sqrtPriceWad: sqrtPriceWad(wad("1000")),
    });
    expect(below.amount1Wad).toBe(0n);
    expect(below.amount0Wad > 0n).toBe(true);
    const above = concentratedAmounts(1000n * WAD, {
      ...range,
      sqrtPriceWad: sqrtPriceWad(wad("3000")),
    });
    expect(above.amount0Wad).toBe(0n);
    const inside = concentratedAmounts(1000n * WAD, {
      ...range,
      sqrtPriceWad: sqrtPriceWad(wad("2000")),
    });
    expect(inside.status).toBe("in-range");
    expect(inside.amount0Wad > 0n && inside.amount1Wad > 0n).toBe(true);
    expect(() => rangeStatus({ sqrtLowerWad: 2n, sqrtUpperWad: 1n, sqrtPriceWad: 1n })).toThrow();
  });
  it("reports fees separately from price effect", () => {
    const r = lpPerformance({
      entryAmount0Wad: WAD,
      entryAmount1Wad: 2000n * WAD,
      currentAmount0Wad: wad("0.7071"),
      currentAmount1Wad: wad("2828.4"),
      currentPriceWad: 4000n * WAD,
      accruedFeesWad: 50n * WAD,
    });
    expect(r.holdValueWad).toBe(6000n * WAD);
    expect(r.priceEffectWad < 0n).toBe(true);
    expect(r.netVersusHoldWad).toBe(r.priceEffectWad + 50n * WAD);
  });
  it("constant-product quotes include fee and impact", () => {
    const q = constantProductQuote(1000n, 1_000_000n, 1_000_000n, 30n);
    expect(q.amountOut).toBe(996n);
    expect(q.priceImpactWad).toBe(wad("0.004"));
    expect(minimumReceived(996n, 50n)).toBe(991n);
    expect(() => constantProductQuote(0n, 1n, 1n, 30n)).toThrow();
    expect(() => minimumReceived(1n, 10_001n)).toThrow();
  });
});
