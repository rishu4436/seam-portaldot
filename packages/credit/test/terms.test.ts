import { getAddress } from "viem";
import { describe, expect, it } from "vitest";
import {
  assetIdOfPrecompile,
  assetPrecompileAddress,
  decodeLoanWords,
  aprBpsOf,
  assertCreditExecutionAllowed,
  coverageBps,
  interestForApr,
  loanView,
  validateTerms,
  type RawLoan,
} from "../src/index.js";

const A = assetPrecompileAddress(806707);
const B = assetPrecompileAddress(806708);
const Z = "0x0000000000000000000000000000000000000000" as const;

describe("asset precompile addresses", () => {
  it("round-trips asset ids (verified live: 0x00864ae8…00010000 is DUCAT 8801000)", () => {
    expect(assetPrecompileAddress(8801000)).toBe("0x00864ae800000000000000000000000000010000");
    expect(assetIdOfPrecompile("0x000c4f3300000000000000000000000000010000")).toBe(806707);
    expect(() => assetIdOfPrecompile("0x00000000000000000000000000000000000000a1")).toThrow();
    expect(() => assetPrecompileAddress(-1)).toThrow();
  });
  it("decodes packed loan words", () => {
    const w0 = 0xabn | (1n << 160n) | (2n << 168n) | (1000n << 176n) | (600n << 216n);
    const w1 = 0xcdn | (5000n << 160n) | (60n << 200n);
    const w2 = BigInt(A) | (7n << 160n);
    const w3 = BigInt(B) | (9n << 160n);
    const w4 = 3n | (2n << 128n);
    expect(decodeLoanWords([w0, w1, w2, w3, w4])).toEqual({
      borrower: getAddress("0x00000000000000000000000000000000000000ab"),
      kind: 1,
      state: 2,
      startedAt: 1000n,
      duration: 600n,
      lender: getAddress("0x00000000000000000000000000000000000000cd"),
      openUntil: 5000n,
      gracePeriod: 60n,
      principalToken: getAddress(A),
      principal: 7n,
      collateralToken: getAddress(B),
      collateral: 9n,
      interest: 3n,
      repaid: 2n,
    });
  });
});

describe("terms math", () => {
  it("interest rounds up and APR round-trips", () => {
    expect(interestForApr(1_000_000_000n, 1200n, 30n * 86400n)).toBe(9_863_014n);
    expect(interestForApr(1n, 1n, 1n)).toBe(1n);
    expect(interestForApr(0n, 1200n, 100n)).toBe(0n);
    expect(aprBpsOf(1_000_000_000n, 9_863_014n, 30n * 86400n)).toBe(1200n);
    expect(() => interestForApr(-1n, 1n, 1n)).toThrow();
  });
  it("validates like the contract", () => {
    const ok = {
      principalToken: A,
      collateralToken: B,
      principal: 1n,
      interest: 0n,
      collateral: 1n,
      duration: 60n,
      gracePeriod: 0n,
      openUntil: 101n,
    };
    expect(validateTerms(ok, 100n)).toEqual([]);
    expect(validateTerms({ ...ok, collateralToken: A }, 100n).map((i) => i.code)).toContain(
      "SAME_TOKEN",
    );
    expect(
      validateTerms({ ...ok, duration: 59n, openUntil: 100n }, 100n).map((i) => i.code),
    ).toEqual(["DURATION", "OPEN_UNTIL"]);
  });
  it("loan phases", () => {
    const raw: RawLoan = {
      kind: 0,
      state: 2,
      borrower: A,
      lender: B,
      principalToken: A,
      collateralToken: B,
      principal: 100n,
      interest: 10n,
      collateral: 5n,
      repaid: 30n,
      duration: 100n,
      gracePeriod: 50n,
      openUntil: 0n,
      startedAt: 1000n,
    };
    expect(loanView(1n, raw, 1050n)).toMatchObject({
      phase: "current",
      outstanding: 80n,
      maturity: 1100n,
      claimableAt: 1151n,
    });
    expect(loanView(1n, raw, 1120n).phase).toBe("in-grace");
    expect(loanView(1n, raw, 1151n).phase).toBe("claimable-default");
    expect(
      loanView(1n, { ...raw, state: 1, lender: Z, startedAt: 0n, openUntil: 10n }, 11n),
    ).toMatchObject({
      phase: "open-expired",
      lender: null,
      maturity: null,
    });
    expect(() => loanView(1n, { ...raw, state: 9 }, 0n)).toThrow();
  });
  it("coverage needs fresh verified prices on both sides", () => {
    const p = (priceWad: bigint, decimals: number, observedAt = 1000) => ({
      priceWad,
      decimals,
      source: "t",
      observedAt,
    });
    expect(coverageBps(100n, 1n, null, p(1n, 0), 1000).bps).toBeNull();
    expect(coverageBps(100n, 1n, p(10n ** 18n, 0), p(10n ** 18n, 0, 0), 1000).reason).toMatch(
      /stale/,
    );
    // 1000 USD debt (6 dp, $1), 1 ETH collateral (18 dp, $2000) -> 200%
    expect(
      coverageBps(1000_000000n, 10n ** 18n, p(10n ** 18n, 6), p(2000n * 10n ** 18n, 18), 1000).bps,
    ).toBe(20000n);
  });
  it("execution gate fails closed", () => {
    const g = {
      chainId: 420420777,
      network: "testnet" as const,
      principalToken: A,
      collateralToken: B,
      allowedAssetIds: [806707, 806708],
    };
    expect(() => assertCreditExecutionAllowed(g)).not.toThrow();
    expect(() => assertCreditExecutionAllowed({ ...g, network: "mainnet" })).toThrow(
      "CREDIT_MAINNET_DISABLED",
    );
    expect(() => assertCreditExecutionAllowed({ ...g, chainId: 1 })).toThrow(
      "CREDIT_UNSUPPORTED_CHAIN",
    );
    expect(() => assertCreditExecutionAllowed({ ...g, allowedAssetIds: [806707] })).toThrow(
      "CREDIT_TOKEN_NOT_ALLOWLISTED",
    );
  });
});
