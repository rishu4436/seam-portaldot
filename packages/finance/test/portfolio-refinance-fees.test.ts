import { describe, expect, it } from "vitest";
import {
  DEFAULT_FEE_CONFIG,
  STANDARD_SCENARIOS,
  WAD,
  averageCostPnl,
  compareRefinance,
  quoteFees,
  stressPortfolio,
  valuePortfolio,
  wad,
  type Holding,
} from "../src/index.js";

const now = 1_800_000_000;
const prov = { source: "test", observedAt: now };
const h = (
  id: string,
  assetId: string,
  amount: bigint,
  price: string | null,
  extra: Partial<Holding> = {},
): Holding => ({
  id,
  assetId,
  kind: "token",
  amount,
  decimals: 18,
  price: price === null ? null : { priceWad: wad(price), provenance: prov },
  balanceProvenance: prov,
  ...extra,
});

describe("valuePortfolio", () => {
  it("does not double count underlying legs represented by a priced LP token", () => {
    const holdings = [
      h("lp", "pool:A-B", WAD, "300", { kind: "lp", represents: ["a-in-lp", "b-in-lp"] }),
      h("a-in-lp", "A", WAD, "100"),
      h("b-in-lp", "B", 2n * WAD, "100"),
      h("wallet-a", "A", WAD, "100"),
    ];
    const v = valuePortfolio(holdings, [], now, 60);
    expect(v.grossAssetsWad).toBe(400n * WAD);
    expect(v.representedByWrapper.sort()).toEqual(["a-in-lp", "b-in-lp"]);
    expect(v.complete).toBe(true);
  });
  it("treats unavailable prices as unavailable, not zero, and flags stale data", () => {
    const holdings = [
      h("x", "X", WAD, null),
      h("y", "Y", WAD, "5", {
        price: { priceWad: wad("5"), provenance: { source: "s", observedAt: now - 600 } },
      }),
    ];
    const v = valuePortfolio(
      holdings,
      [
        {
          id: "d",
          assetId: "USD",
          amount: 2n * WAD,
          decimals: 18,
          price: { priceWad: WAD, provenance: prov },
        },
      ],
      now,
      60,
    );
    expect(v.unpriced).toEqual(["x"]);
    expect(v.stale).toEqual(["y"]);
    expect(v.complete).toBe(false);
    expect(v.netWorthWad).toBe(3n * WAD);
    expect(v.allocation[0]).toEqual({ assetId: "Y", valueWad: 5n * WAD, shareBps: 10_000n });
  });
  it("rejects duplicate ids and negative balances", () => {
    expect(() => valuePortfolio([h("a", "A", 1n, "1"), h("a", "A", 1n, "1")], [], now, 60)).toThrow(
      /duplicate/,
    );
    expect(() => valuePortfolio([h("a", "A", -1n, "1")], [], now, 60)).toThrow(/negative/);
  });
});

describe("stressPortfolio", () => {
  it("applies scenario shocks", () => {
    const r = stressPortfolio(
      [h("e", "ETH", WAD, "1000"), h("u", "USDC", 1000n * WAD, "1")],
      [],
      STANDARD_SCENARIOS(["ETH"], ["USDC"]),
      now,
    );
    expect(r.map((x) => x.changeWad)).toEqual([-200n * WAD, -500n * WAD, -100n * WAD]);
    expect(r[1].changeBps).toBe(-2500n);
  });
});

describe("averageCostPnl", () => {
  it("computes realized and unrealized P&L", () => {
    const r = averageCostPnl(
      [
        { units: 2n * WAD, quoteWad: 200n * WAD },
        { units: -WAD, quoteWad: 150n * WAD },
      ],
      120n * WAD,
      18,
    );
    expect(r.realizedWad).toBe(50n * WAD);
    expect(r.costBasisWad).toBe(100n * WAD);
    expect(r.unrealizedWad).toBe(20n * WAD);
    expect(r.incompleteHistory).toBe(false);
  });
  it("flags incomplete history instead of inventing cost basis", () => {
    const r = averageCostPnl([{ units: -WAD, quoteWad: 10n * WAD }], WAD, 18);
    expect(r.incompleteHistory).toBe(true);
    expect(r.unrealizedWad).toBeNull();
  });
});

describe("compareRefinance", () => {
  const input = {
    current: {
      label: "A",
      principalWad: 10_000n * WAD,
      aprWad: wad("0.10"),
      healthFactorWad: wad("1.8"),
    },
    candidate: {
      label: "B",
      principalWad: 10_000n * WAD,
      aprWad: wad("0.06"),
      healthFactorWad: wad("1.8"),
    },
    costs: {
      originationFeeWad: 50n * WAD,
      gasWad: 5n * WAD,
      slippageWad: 20n * WAD,
      bridgeOrExitFeeWad: 0n,
    },
    horizonSeconds: 31_536_000n,
    minNetSavingsWad: 100n * WAD,
    atomicVerified: false,
  };
  it("computes net savings and break-even and labels non-atomic execution", () => {
    const r = compareRefinance(input);
    expect(r.netSavingsWad).toBe(325n * WAD);
    expect(r.recommend).toBe(true);
    expect(r.execution).toBe("multi-step");
    expect(r.breakEvenSeconds).toBe(5_913_000n);
  });
  it("blocks when liquidation risk rises", () => {
    const r = compareRefinance({
      ...input,
      candidate: { ...input.candidate, healthFactorWad: wad("0.95") },
    });
    expect(r.recommend).toBe(false);
    expect(r.reasons).toContain("candidate position would be liquidatable");
  });
});

describe("fees", () => {
  it("is disabled by default and needs owner authorization to enable", () => {
    expect(quoteFees(1_000_000n, "USDC", []).seamFee).toBe(0n);
    expect(DEFAULT_FEE_CONFIG.enabled).toBe(false);
    expect(() =>
      quoteFees(1n, "USDC", [], { enabled: true, executionFeeBps: 10n, maxExecutionFeeBps: 30n }),
    ).toThrow(/owner authorization/);
    const q = quoteFees(
      1_000_000n,
      "USDC",
      [{ kind: "network", label: "gas", amount: 3n, asset: "POT" }],
      {
        enabled: true,
        executionFeeBps: 10n,
        maxExecutionFeeBps: 30n,
        ownerAuthorizationRef: "decision-001",
        recipient: "0xabc",
      },
    );
    expect(q.seamFee).toBe(1000n);
    expect(q.lines).toHaveLength(2);
    expect(() => quoteFees(1n, "X", [], { ...DEFAULT_FEE_CONFIG, executionFeeBps: 31n })).toThrow(
      /ceiling/,
    );
  });
});
