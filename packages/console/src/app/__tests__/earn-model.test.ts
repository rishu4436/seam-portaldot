import { describe, expect, it } from "vitest";
import { commissionText, daysPerEra, pointsForAmount, unlockText } from "../earn";

const o = { bondingEras: 672, bondingDays: 168 };
describe("Earn display helpers", () => {
  it("converts an amount to pool points at the chain's own ratio, rounding up and never above the member's points", () => {
    expect(pointsForAmount(5n, 10n, 10n)).toBe(5n);
    expect(pointsForAmount(5n, 20n, 10n)).toBe(10n); // 2 points per unit
    expect(pointsForAmount(1n, 10n, 3n)).toBe(4n); // ceil(10/3)
    expect(pointsForAmount(99n, 10n, 10n)).toBe(10n); // capped
    expect(pointsForAmount(0n, 10n, 10n)).toBe(0n);
    expect(pointsForAmount(5n, 0n, 0n)).toBe(0n);
  });
  it("reports eras and days only from the chain's constants", () => {
    expect(daysPerEra(o)).toBe(0.25);
    expect(daysPerEra({ bondingEras: 672, bondingDays: null })).toBeNull();
    expect(unlockText(917, 245, o)).toBe("In 672 eras (about 168 days)");
    expect(unlockText(900, 900, o)).toBe("Unlocked");
    expect(unlockText(901, 900, { bondingEras: 672, bondingDays: null })).toBe("In 1 eras");
    expect(unlockText(901, null, o)).toBe("era 901");
  });
  it("shows commission exactly as parts per billion, and none when unset", () => {
    expect(commissionText(1_000_000_000)).toBe("100%");
    expect(commissionText(50_000_000)).toBe("5%");
    expect(commissionText(12_345_000)).toBe("1.23%");
    expect(commissionText(0)).toBe("0%");
    expect(commissionText(null)).toBe("None set");
  });
});
