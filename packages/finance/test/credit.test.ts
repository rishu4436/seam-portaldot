import { describe, expect, it } from "vitest";
import {
  WAD,
  compoundInterest,
  formatWad,
  liquidationPrice,
  maxBorrowForHealthFactor,
  shockedSummary,
  simpleInterest,
  summarizeCredit,
  wad,
  type CreditPosition,
} from "../src/index.js";

const eth = (amount: string) => ({
  assetId: "eip155:1/slip44:60",
  amount: BigInt(amount) * 10n ** 18n,
  decimals: 18,
  priceWad: wad("2000"),
  ltvBps: 8000n,
  liquidationThresholdBps: 8250n,
});
const usdcDebt = (amount: string) => ({
  assetId: "eip155:1/erc20:0xa0b8",
  amount: BigInt(amount) * 10n ** 6n,
  decimals: 6,
  priceWad: WAD,
});

describe("summarizeCredit", () => {
  it("computes health factor, LTV and borrowing power", () => {
    const p: CreditPosition = { collateral: [eth("10")], debt: [usdcDebt("10000")] };
    const s = summarizeCredit(p);
    expect(s.collateralValueWad).toBe(wad("20000"));
    expect(s.debtValueWad).toBe(wad("10000"));
    expect(s.healthFactorWad).toBe(wad("1.65"));
    expect(s.currentLtvBps).toBe(5000n);
    expect(s.availableToBorrowWad).toBe(wad("6000"));
    expect(s.liquidatable).toBe(false);
  });
  it("reports no health factor when there is no debt, not infinity or zero", () => {
    const s = summarizeCredit({ collateral: [eth("1")], debt: [] });
    expect(s.healthFactorWad).toBeNull();
    expect(s.liquidatable).toBe(false);
  });
  it("flags liquidation when HF < 1", () => {
    const s = summarizeCredit({ collateral: [eth("1")], debt: [usdcDebt("1700")] });
    expect(s.liquidatable).toBe(true);
    expect(s.availableToBorrowWad).toBe(0n);
  });
  it("rejects invalid risk parameters", () => {
    expect(() =>
      summarizeCredit({ collateral: [{ ...eth("1"), liquidationThresholdBps: 7000n }], debt: [] }),
    ).toThrow(/between LTV/);
    expect(() =>
      summarizeCredit({ collateral: [{ ...eth("1"), amount: -1n }], debt: [] }),
    ).toThrow();
  });
});

describe("liquidationPrice", () => {
  it("is the price where HF = 1", () => {
    const p: CreditPosition = { collateral: [eth("10")], debt: [usdcDebt("10000")] };
    const lp = liquidationPrice(p, "eip155:1/slip44:60")!;
    // 10000 / (10 * 0.825) = 1212.1212...
    expect(formatWad(lp, 4)).toBe("1212.1212");
    const at = shockedSummary(p, { "eip155:1/slip44:60": (lp * WAD) / wad("2000") });
    expect(at.healthFactorWad! >= WAD - 10n ** 6n).toBe(true);
    expect(at.healthFactorWad! <= WAD + 10n ** 6n).toBe(true);
  });
  it("returns null with no debt and 0 when other collateral already covers", () => {
    expect(liquidationPrice({ collateral: [eth("1")], debt: [] }, "eip155:1/slip44:60")).toBeNull();
    const other = { ...eth("100"), assetId: "other" };
    expect(
      liquidationPrice(
        { collateral: [eth("1"), other], debt: [usdcDebt("100")] },
        "eip155:1/slip44:60",
      ),
    ).toBe(0n);
    expect(
      liquidationPrice({ collateral: [eth("1")], debt: [usdcDebt("1")] }, "missing"),
    ).toBeNull();
  });
});

describe("maxBorrowForHealthFactor", () => {
  it("respects both the target HF and the LTV limit", () => {
    const p: CreditPosition = { collateral: [eth("10")], debt: [] };
    // HF 1.5 => 16500/1.5 = 11000; LTV limit 16000 => 11000
    expect(
      maxBorrowForHealthFactor(p, { assetId: "usdc", decimals: 6, priceWad: WAD }, wad("1.5")),
    ).toBe(11000n * 10n ** 6n);
    // HF 1.0 => 16500 but LTV caps at 16000
    expect(maxBorrowForHealthFactor(p, { assetId: "usdc", decimals: 6, priceWad: WAD }, WAD)).toBe(
      16000n * 10n ** 6n,
    );
    expect(() =>
      maxBorrowForHealthFactor(p, { assetId: "usdc", decimals: 6, priceWad: WAD }, wad("0.9")),
    ).toThrow();
  });
});

describe("interest", () => {
  it("simple interest for one year at 5%", () => {
    expect(simpleInterest(1_000_000n, wad("0.05"), 31_536_000n)).toBe(50_000n);
  });
  it("rounds interest owed up", () => {
    expect(simpleInterest(1n, wad("0.05"), 1n)).toBe(1n);
  });
  it("daily compounding exceeds simple and matches (1+r/365)^365", () => {
    const c = compoundInterest(10n ** 18n, wad("0.10"), 31_536_000n, 86_400n);
    expect(formatWad(c, 6)).toBe("0.105156");
    expect(c > simpleInterest(10n ** 18n, wad("0.10"), 31_536_000n)).toBe(true);
  });
});
