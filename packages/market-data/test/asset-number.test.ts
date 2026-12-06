import { describe, expect, it } from "vitest";
import { AssetRegistry, assetKey, assetRef, numberToWad, parseAssetKey } from "../src/index.js";

describe("asset identity", () => {
  it("normalizes EVM addresses and round-trips keys", () => {
    const a = assetRef("eip155:1", "erc20", "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48");
    expect(assetKey(a)).toBe("eip155:1/erc20:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
    expect(parseAssetKey(assetKey(a))).toEqual(a);
  });
  it("rejects malformed identifiers and tickers", () => {
    expect(() => assetRef("ETH", "native", "eth")).toThrow();
    expect(() => assetRef("eip155:1", "erc20", "USDC")).toThrow(/invalid ERC-20/);
    expect(() => parseAssetKey("USDC")).toThrow();
    expect(() => parseAssetKey("eip155:1/ticker:USDC")).toThrow(/unknown namespace/);
  });
  it("refuses conflicting provider mappings", () => {
    const r = new AssetRegistry();
    const eth = assetRef("eip155:1", "slip44", "60");
    const weth = assetRef("eip155:1", "erc20", "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2");
    r.add({ asset: eth, provider: "coingecko", providerId: "ethereum", verifiedBy: "test" });
    expect(() =>
      r.add({ asset: weth, provider: "coingecko", providerId: "ethereum", verifiedBy: "test" }),
    ).toThrow(/already mapped/);
    expect(() =>
      r.add({ asset: eth, provider: "coingecko", providerId: "weth", verifiedBy: "test" }),
    ).toThrow(/already maps/);
    expect(r.providerId(eth, "coingecko")).toBe("ethereum");
    expect(r.assetFor("coingecko", "ethereum")).toEqual(eth);
    expect(r.providerId(weth, "coingecko")).toBeUndefined();
  });
});

describe("numberToWad", () => {
  it("uses shortest decimal representation", () => {
    expect(numberToWad(0.1)).toBe(10n ** 17n);
    expect(numberToWad(67123.45)).toBe(67123450000000000000000n);
    expect(numberToWad(1e-7)).toBe(10n ** 11n);
    expect(numberToWad(1.5e-20)).toBe(0n);
    expect(numberToWad(1e21)).toBe(10n ** 39n);
    expect(() => numberToWad(-1)).toThrow();
    expect(() => numberToWad(NaN)).toThrow();
  });
});
