import { describe, expect, it } from "vitest";
import {
  WAD,
  divRound,
  formatUnits,
  formatWad,
  isqrt,
  mulDiv,
  parseUnits,
  wad,
  wadPow,
  wadSqrt,
} from "../src/index.js";

describe("parseUnits / formatUnits", () => {
  it("round-trips exact values at 14 decimals (Portaldot native)", () => {
    expect(parseUnits("979.01234567890123", 14)).toBe(97901234567890123n);
    expect(formatUnits(97901234567890123n, 14)).toBe("979.01234567890123");
    expect(formatUnits(10n ** 14n, 14)).toBe("1");
    expect(formatUnits(-1n, 6)).toBe("-0.000001");
    expect(formatUnits(5n, 0)).toBe("5");
  });
  it("rejects excess precision instead of silently truncating", () => {
    expect(() => parseUnits("1.0000001", 6)).toThrow(/7 fractional digits/);
    expect(parseUnits("1.0000005", 6, "half-even")).toBe(1_000_000n);
    expect(parseUnits("1.0000015", 6, "half-even")).toBe(1_000_002n);
    expect(parseUnits("1.0000001", 6, "up")).toBe(1_000_001n);
  });
  it("rejects malformed input", () => {
    for (const bad of ["", "1e18", "0x10", "1.", ".5", "1,0", "NaN", "--1"]) {
      expect(() => parseUnits(bad, 18)).toThrow();
    }
    expect(() => parseUnits("1", -1)).toThrow();
    expect(() => parseUnits("1", 1.5)).toThrow();
  });
  it("does not lose precision where floats would", () => {
    expect(parseUnits("0.1", 18) + parseUnits("0.2", 18)).toBe(parseUnits("0.3", 18));
    expect(formatUnits(2n ** 128n, 18)).toBe("340282366920938463463.374607431768211456");
  });
});

describe("rounding", () => {
  it("implements floor, ceil and banker's rounding including negatives", () => {
    expect(divRound(7n, 2n, "down")).toBe(3n);
    expect(divRound(7n, 2n, "up")).toBe(4n);
    expect(divRound(-7n, 2n, "down")).toBe(-4n);
    expect(divRound(-7n, 2n, "up")).toBe(-3n);
    expect(divRound(5n, 2n, "half-even")).toBe(2n);
    expect(divRound(7n, 2n, "half-even")).toBe(4n);
    expect(divRound(-5n, 2n, "half-even")).toBe(-2n);
    expect(divRound(-19n, 10n, "half-even")).toBe(-2n);
    expect(divRound(-11n, 10n, "half-even")).toBe(-1n);
    expect(divRound(-15n, 10n, "half-even")).toBe(-2n);
    expect(divRound(10n, -3n, "down")).toBe(-4n);
    expect(() => divRound(1n, 0n)).toThrow(/division by zero/);
  });
  it("mulDiv rounds once", () => {
    expect(mulDiv(10n, 10n, 3n)).toBe(33n);
    expect(mulDiv(10n, 10n, 3n, "up")).toBe(34n);
  });
});

describe("roots and powers", () => {
  it("isqrt is exact floor", () => {
    for (const n of [0n, 1n, 2n, 3n, 4n, 15n, 16n, 17n, 10n ** 36n, 10n ** 36n - 1n, 2n ** 255n]) {
      const r = isqrt(n);
      expect(r * r <= n).toBe(true);
      expect((r + 1n) * (r + 1n) > n).toBe(true);
    }
    expect(() => isqrt(-1n)).toThrow();
  });
  it("wadSqrt and wadPow", () => {
    expect(wadSqrt(4n * WAD)).toBe(2n * WAD);
    expect(formatWad(wadSqrt(2n * WAD), 9)).toBe("1.414213562");
    expect(wadPow(wad("1.1"), 2n)).toBe(wad("1.21"));
    expect(wadPow(wad("5"), 0n)).toBe(WAD);
  });
});
