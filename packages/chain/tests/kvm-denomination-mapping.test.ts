import { describe, expect, it } from "vitest";
import {
  DenominationError,
  V3_TESTNET_OBSERVED as D,
  denominationFrom,
  evmToNative,
  fallbackAccountId,
  floorToRepresentable,
  formatUnitsExact,
  h160OfAccountId,
  isEthDerived,
  isRepresentableEvmAmount,
  nativeToEvm,
  parseEvm,
  parseNative,
  parseUnitsExact,
  resolveH160,
  sameBalance,
} from "../src/index.js";

// Values observed live on Portaldot V3 testnet, 2026-12-07 (evidence/testnet-v3/kvm/kvm-probes-*.json).
const WALLET_ID = "0x80270a11d7b2e2b8b2dfb1ca3a45ab3b3f2339613709108c72f04074a8048467";
const WALLET_H160 = "0x81ed1dfbec067703fdca3daa7efcbeff4ba101ec";
const EVM_KEY = "0x3fF56307212D525628832B35DE2150aC04A0DeCf";

describe("denomination (14 native / 18 EVM, ratio 10^4)", () => {
  it("builds from live values and refuses inconsistent ones", () => {
    expect(denominationFrom({ tokenDecimals: 14, nativeToEthRatio: "10000" })).toMatchObject({
      ratio: 10_000n,
    });
    expect(() => denominationFrom({ tokenDecimals: 14, nativeToEthRatio: 1000 })).toThrow(
      DenominationError,
    );
    expect(() => denominationFrom({ tokenDecimals: 19, nativeToEthRatio: 1 })).toThrow(
      /tokenDecimals/,
    );
    expect(() => denominationFrom({ tokenDecimals: Number.NaN, nativeToEthRatio: 1 })).toThrow();
    expect(denominationFrom({ tokenDecimals: 18, nativeToEthRatio: 1 }).ratio).toBe(1n);
  });
  it("converts exactly and rejects nonrepresentable amounts", () => {
    expect(nativeToEvm(1n, D)).toBe(10_000n);
    expect(evmToNative(10_000n, D)).toBe(1n);
    expect(evmToNative(0n, D)).toBe(0n);
    for (const bad of [1n, 9_999n, 10_001n, 10n ** 18n + 1n])
      expect(() => evmToNative(bad, D)).toThrow(
        expect.objectContaining({ code: "NONREPRESENTABLE" }),
      );
    expect(() => evmToNative(-10_000n, D)).toThrow(expect.objectContaining({ code: "NEGATIVE" }));
    expect(() => nativeToEvm(-1n, D)).toThrow(expect.objectContaining({ code: "NEGATIVE" }));
    expect(isRepresentableEvmAmount(10n ** 18n, D)).toBe(true);
    expect(isRepresentableEvmAmount(10n ** 18n + 4160n, D)).toBe(false);
    expect(floorToRepresentable(5833382015003954160n, D)).toBe(5833382015003950000n);
  });
  it("round-trips the boundary values with bigint (no float)", () => {
    const max = 2n ** 128n - 1n; // u128 native balance
    expect(evmToNative(nativeToEvm(max, D), D)).toBe(max);
    expect(nativeToEvm(10n ** 14n, D)).toBe(10n ** 18n); // 1 tPOT
  });
  it("parses decimal input exactly and rejects excess precision", () => {
    expect(parseNative("1.5", D)).toEqual({
      planck: 150_000_000_000_000n,
      wei: 1_500_000_000_000_000_000n,
    });
    expect(parseNative("0.00000000000001", D).planck).toBe(1n);
    expect(() => parseNative("0.000000000000001", D)).toThrow(
      expect.objectContaining({ code: "TOO_PRECISE" }),
    );
    expect(parseEvm("0.00000000000001", D)).toEqual({ planck: 1n, wei: 10_000n });
    expect(() => parseEvm("0.000000000000000001", D)).toThrow(
      expect.objectContaining({ code: "NONREPRESENTABLE" }),
    );
    expect(() => parseUnitsExact("-1", 14)).toThrow(
      expect.objectContaining({ code: "BAD_DECIMAL" }),
    );
    expect(() => parseUnitsExact("1e5", 14)).toThrow();
    expect(parseUnitsExact("2.000", 0)).toBe(2n);
    expect(formatUnitsExact(150_000_000_000_000n, 14)).toBe("1.5");
    expect(formatUnitsExact(-1n, 14)).toBe("-0.00000000000001");
    expect(formatUnitsExact(0n, 14)).toBe("0");
  });
});

describe("account mapping (KVM guide §2.3, checked against live Revive storage)", () => {
  it("derives the keccak H160 of a native account (matches live OriginalAccount and ReviveApi.address)", () => {
    expect(h160OfAccountId(WALLET_ID)).toBe(WALLET_H160);
  });
  it("fallback is H160 ++ 12×0xEE and reverses", () => {
    const fb = fallbackAccountId(EVM_KEY);
    expect(fb).toBe("0x3ff56307212d525628832b35de2150ac04a0decfeeeeeeeeeeeeeeeeeeeeeeee");
    expect(isEthDerived(fb)).toBe(true);
    expect(h160OfAccountId(fb)).toBe(EVM_KEY.toLowerCase());
    expect(isEthDerived(WALLET_ID)).toBe(false);
  });
  it("resolves like the runtime: OriginalAccount first, else fallback; rejects a mapping that does not hash back", () => {
    const m = resolveH160(WALLET_H160, WALLET_ID);
    expect(m).toMatchObject({ kind: "mapped", accountId: WALLET_ID });
    expect(sameBalance(WALLET_ID, m)).toBe(true);
    const unmapped = resolveH160(WALLET_H160, null);
    expect(unmapped.kind).toBe("fallback");
    expect(sameBalance(WALLET_ID, unmapped)).toBe(false);
    expect(() => resolveH160(EVM_KEY, WALLET_ID)).toThrow(/does not hash back/);
  });
  it("rejects malformed inputs", () => {
    expect(() => fallbackAccountId("0x1234")).toThrow();
    expect(() => h160OfAccountId("0x" + "zz".repeat(32))).toThrow();
  });
});
