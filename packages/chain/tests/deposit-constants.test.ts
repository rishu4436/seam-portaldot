import { describe, expect, it } from "vitest";
import {
  codeDepositUpperBoundForSpec,
  depositConstantsForSpec,
  estimateReviveInstantiateDeposit,
} from "../src/deposit-constants.js";

describe("V3 deposit constants keyed by spec", () => {
  it("keeps spec 3002 values and records the spec 3003 cut", () => {
    expect(depositConstantsForSpec(3002)).toMatchObject({
      depositPerByte: 6_000_000_000_000n,
      depositPerItem: 15_000_000_000_000n,
    });
    expect(depositConstantsForSpec(3003)).toMatchObject({
      depositPerByte: 1_200_000_000_000n,
      depositPerItem: 3_000_000_000_000n,
    });
  });
  it("is fail-closed for unreviewed or missing specs", () => {
    for (const s of [3001, 3004, undefined]) expect(depositConstantsForSpec(s)).toBeUndefined();
    expect(codeDepositUpperBoundForSpec(100, 3004)).toBeUndefined();
    expect(estimateReviveInstantiateDeposit(3004, { codeBytes: 100 })).toBeUndefined();
  });
  it("upper bound includes the 30 % code-hash lockup", () => {
    expect(codeDepositUpperBoundForSpec(11544, 3002)).toBe((69_279_000_000_000_000n * 130n) / 100n);
    expect(codeDepositUpperBoundForSpec(11544, 3003)).toBe((13_855_800_000_000_000n * 130n) / 100n);
    expect(() => codeDepositUpperBoundForSpec(-1, 3003)).toThrow();
  });
  it("planning estimate matches the spec 3003 measurement and the spec 3002 fit", () => {
    // DepositProbeSmall: init code 494 B, live + dry-run deposit 8.9919 tPOT
    expect(estimateReviveInstantiateDeposit(3003, { codeBytes: 494 })).toBe(899_190_000_000_000n);
    expect(estimateReviveInstantiateDeposit(3002, { codeBytes: 0, runtimeBytes: 0 })).toBe(
      1_350_000_000_000_000n,
    );
  });
});
