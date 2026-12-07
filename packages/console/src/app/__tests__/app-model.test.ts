import { describe, expect, it } from "vitest";
import {
  EVM_PER_NATIVE,
  amount,
  evmToNative,
  midPrice,
  nativeToEvm,
  parseAmount,
  pretty,
  units,
} from "../format";
import { MODULES, moduleById } from "../modules";
import { allocation, holdingLabel, valueWad, type Holding } from "../portfolio-model";
import { KVM, reviveH160 } from "../wallet";

describe("exact amount formatting", () => {
  it("formats base units without floats and keeps unavailable distinct from zero", () => {
    expect(units("123456", 4)).toBe("12.3456");
    expect(units("100", 2)).toBe("1");
    expect(units("5", 3)).toBe("0.005");
    expect(units("-1500", 3)).toBe("-1.5");
    expect(units(10n ** 30n + 1n, 18)).toBe("1000000000000.000000000000000001");
    expect(units(null, 18)).toBe("—");
    expect(units("1.5", 2)).toBe("—");
    expect(units("12", -1)).toBe("—");
    expect(units("0", 14)).toBe("0");
  });
  it("groups and truncates for display, never rounding up", () => {
    expect(pretty("1234567.98765")).toBe("1,234,567.9876");
    expect(pretty("0.00001")).toBe("<0.0001");
    expect(pretty("0")).toBe("0");
    expect(amount("99999999", 4, 2)).toBe("9,999.99");
  });
  it("parses typed amounts and refuses excess precision", () => {
    expect(parseAmount("1.5", 14)).toBe(150000000000000n);
    expect(parseAmount("0001", 0)).toBe(1n);
    expect(() => parseAmount("1.123", 2)).toThrow(/At most 2 decimal/);
    expect(() => parseAmount("-1", 2)).toThrow();
    expect(() => parseAmount("1e5", 2)).toThrow();
  });
});

describe("native (14 dp) vs KVM/EVM (18 dp) denominations", () => {
  it("converts exactly at 10^4 wei per native unit", () => {
    expect(EVM_PER_NATIVE).toBe(10_000n);
    expect(nativeToEvm(1n)).toBe(10_000n);
    expect(nativeToEvm(10n ** 14n)).toBe(10n ** 18n); // 1 tPOT
    expect(evmToNative(10n ** 18n)).toBe(10n ** 14n);
    expect(evmToNative(0n)).toBe(0n);
  });
  it("rejects amounts that are not representable natively instead of rounding", () => {
    expect(() => evmToNative(1n)).toThrow(/Not representable/);
    expect(() => evmToNative(10n ** 18n + 9_999n)).toThrow(/Not representable/);
    expect(() => evmToNative(-10_000n)).toThrow();
    for (const n of [0n, 1n, 999_999_999n, 2n ** 128n]) expect(evmToNative(nativeToEvm(n))).toBe(n);
  });
  it("documents the KVM network identity", () => {
    expect(KVM.chainId).toBe(420420777);
    expect(Number.parseInt(KVM.chainIdHex, 16)).toBe(KVM.chainId);
    expect(KVM.decimals).toBe(18);
  });
  it("derives the revive H160 of a native account from keccak256(public key)", () => {
    // Alice's well-known dev key; the derivation is deterministic and lower-case hex.
    const h = reviveH160("5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY");
    expect(h).toMatch(/^0x[0-9a-f]{40}$/);
    expect(h).toBe(reviveH160("5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY"));
  });
});

describe("pool prices", () => {
  it("computes the mid price with integer maths across decimals", () => {
    // 200 tPOT (14 dp) vs 50 units of a 10-dp asset -> 4 tPOT per unit
    expect(midPrice((200n * 10n ** 14n).toString(), (50n * 10n ** 10n).toString(), 10)).toBe("4");
    expect(midPrice("0", "1", 0)).toBe("—");
    expect(midPrice((1n * 10n ** 14n).toString(), "3", 0, 4)).toBe("0.3333");
  });
});

describe("portfolio model", () => {
  const h = (o: Partial<Holding>): Holding => ({
    id: "native:free",
    assetId: "native",
    kind: "token",
    amount: "0",
    decimals: 14,
    price: null,
    ...o,
  });
  it("values holdings exactly and leaves unpriced ones null (not zero)", () => {
    expect(
      valueWad(h({ amount: String(3n * 10n ** 14n), price: { priceWad: String(10n ** 18n) } })),
    ).toBe(3n * 10n ** 18n);
    expect(valueWad(h({ amount: "5" }))).toBeNull();
  });
  it("allocates in basis points of the priced total only", () => {
    const a = allocation([
      h({ amount: String(3n * 10n ** 14n), price: { priceWad: String(10n ** 18n) } }),
      h({
        id: "asset:7",
        kind: "token",
        amount: "1",
        decimals: 0,
        price: { priceWad: String(10n ** 18n) },
      }),
      h({ id: "asset:8", amount: "100", decimals: 0, price: null }),
    ]);
    expect(a).toEqual([
      { label: "tPOT", bps: 7500 },
      { label: "Asset 7", bps: 2500 },
    ]);
  });
  it("labels holdings in plain language", () => {
    expect(holdingLabel({ id: "native:reserved", kind: "token" })).toBe("tPOT (reserved)");
    expect(holdingLabel({ id: "lp:3:asset", kind: "lp" })).toBe("LP #3 · asset side");
  });
});

describe("module registry", () => {
  it("every blocked module explains why and what would unblock it, and nothing blocked claims testnet", () => {
    for (const m of MODULES.filter((x) => x.status === "blocked")) {
      expect(m.blocker, m.id).toBeTruthy();
      expect(m.unblock?.length, m.id).toBeGreaterThan(0);
    }
    expect(
      MODULES.filter((m) => m.status === "blocked")
        .map((m) => m.id)
        .sort(),
    ).toEqual(["bridge", "earn", "lending", "perps", "rwa"]);
  });
  it("ids are unique and resolvable", () => {
    const ids = MODULES.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(moduleById(id)?.id).toBe(id);
    expect(moduleById("nope")).toBeUndefined();
  });
});

describe("Shield account mapping", () => {
  it("maps a KVM H160 to its native fallback account and back", async () => {
    const { mappedAccountOf, h160OfMapped } = await import("../chain");
    const h = "0x1B7158bf70b019f065007bc0f5a6f1a22ed321c4";
    const acc = mappedAccountOf(h);
    expect(acc).toBe("0x1b7158bf70b019f065007bc0f5a6f1a22ed321c4" + "ee".repeat(12));
    expect(h160OfMapped(acc)).toBe(h.toLowerCase());
    expect(h160OfMapped("0x" + "11".repeat(32))).toBeNull();
    expect(() => mappedAccountOf("0x1234")).toThrow();
  });
  it("Shield is a registered, non-blocked module", () => {
    expect(moduleById("shield")?.status).toBe("read-only");
  });
});
