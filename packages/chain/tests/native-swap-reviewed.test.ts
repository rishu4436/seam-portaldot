import { describe, expect, it } from "vitest";
import { NATIVE_SWAP_LAYOUT, NATIVE_SWAP_REVIEWED, NATIVE_SWAP_SPEC } from "../src/index.js";

describe("native swap reviewed runtimes", () => {
  it("lists only reviewed specs, each with a distinct 32-byte layout hash", () => {
    expect(Object.keys(NATIVE_SWAP_REVIEWED).map(Number)).toEqual([3002, 3003]);
    for (const h of Object.values(NATIVE_SWAP_REVIEWED)) expect(h).toMatch(/^0x[0-9a-f]{64}$/);
    expect(new Set(Object.values(NATIVE_SWAP_REVIEWED)).size).toBe(2);
  });
  it("the current spec is the newest reviewed one and unknown specs are not accepted", () => {
    expect(NATIVE_SWAP_SPEC).toBe(3003);
    expect(NATIVE_SWAP_LAYOUT).toBe(NATIVE_SWAP_REVIEWED[NATIVE_SWAP_SPEC]);
    expect(Object.hasOwn(NATIVE_SWAP_REVIEWED, 3004)).toBe(false);
  });
});
