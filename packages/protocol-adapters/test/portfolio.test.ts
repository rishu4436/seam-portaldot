import { describe, expect, it } from "vitest";
import { formatWad } from "@seam/finance";
import { buildV3Portfolio, poolMidPriceWad, type V3PortfolioInput } from "../src/index.js";

const pool = (assetId: number, decimals: number, nativeReserve: string, assetReserve: string) => ({
  assetId,
  symbol: `A${assetId}`,
  decimals,
  nativeReserve,
  assetReserve,
  minBalance: "1",
  feePpm: 3000,
});

const base: V3PortfolioInput = {
  address: "5Test",
  block: { number: 10, hash: "0xabc" },
  observedAt: 1_800_000_000,
  native: { free: 5n * 10n ** 14n, reserved: 10n ** 14n, frozen: 0n },
  assets: [],
  unreadable: [],
  pools: [pool(1, 10, String(200n * 10n ** 14n), String(100n * 10n ** 10n))],
  lp: [],
  discoveryComplete: true,
};

describe("V3 portfolio valuation", () => {
  it("prices assets from pool reserve ratios with exact decimals", () => {
    // 200 tPOT : 100 asset -> 2 tPOT per asset
    expect(formatWad(poolMidPriceWad(base.pools[0]))).toBe("2");
    const p = buildV3Portfolio(
      { ...base, assets: [{ assetId: 1, balance: 25n * 10n ** 9n }] },
      "polkadot:x",
    );
    // 5 free + 1 reserved + 2.5 asset * 2 = 11 tPOT
    expect(formatWad(p.valuation.grossAssetsWad)).toBe("11");
    expect(p.valuation.complete).toBe(true);
    expect(p.incomplete).toEqual([]);
    expect(p.priceSource).toMatch(/mid price, not executable/);
  });

  it("reports assets without a pool as unpriced, never zero", () => {
    const p = buildV3Portfolio(
      { ...base, assets: [{ assetId: 77, balance: 1000n }] },
      "polkadot:x",
    );
    expect(p.valuation.unpriced).toEqual(["asset:77"]);
    expect(p.valuation.complete).toBe(false);
    expect(p.incomplete.join()).toMatch(/no native pool price for asset:77/);
    expect(formatWad(p.valuation.grossAssetsWad)).toBe("6");
  });

  it("expands LP tokens into underlying legs without double counting", () => {
    const p = buildV3Portfolio(
      {
        ...base,
        native: { free: 0n, reserved: 0n, frozen: 0n },
        lp: [{ lpTokenId: 9, assetId: 1, balance: 25n, supply: 100n }],
      },
      "polkadot:x",
    );
    expect(p.lpPositions[0]).toMatchObject({
      nativeAmount: 50n * 10n ** 14n,
      assetAmount: 25n * 10n ** 10n,
    });
    // 50 tPOT + 25 asset * 2 = 100 tPOT; the LP token itself is not a holding
    expect(formatWad(p.valuation.grossAssetsWad)).toBe("100");
    expect(p.holdings.map((h) => h.id)).toEqual(["native:free", "lp:9:native", "lp:9:asset:1"]);
  });

  it("flags incomplete discovery, unreadable balances and missing native balance", () => {
    const p = buildV3Portfolio(
      {
        ...base,
        native: null,
        unreadable: ["5"],
        discoveryComplete: false,
        lp: [{ lpTokenId: 3, assetId: 99, balance: 1n, supply: 1n }],
      },
      "polkadot:x",
    );
    expect(p.incomplete).toEqual([
      "native balance unreadable",
      "LP token 3 could not be expanded",
      "unreadable asset balances: 5",
      "asset discovery stopped before the last asset class",
    ]);
    expect(p.valuation.complete).toBe(false);
  });
});
