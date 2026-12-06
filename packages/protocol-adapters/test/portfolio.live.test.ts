/** Live, read-only V3 portfolio read. Opt-in with SEAM_LIVE_V3=1. */
import { describe, expect, it } from "vitest";
import { createJsonRpcTransport } from "@seam/chain";
import { NATIVE_ASSET, readV3Portfolio } from "../src/index.js";

const live = process.env.SEAM_LIVE_V3 === "1";
const ACCOUNT = process.env.SEAM_LIVE_ACCOUNT ?? "5ExjaoAwuDG42GbnX6GQBdhNugSv59nXj2HKiUXoS7qkhFV1";

describe.skipIf(!live)("readV3Portfolio (live V3 testnet, read-only)", () => {
  it("reads and values the account at one finalized block", async () => {
    const send = createJsonRpcTransport("https://test-node-v3.portaldot.dev", {
      timeoutMs: 20_000,
    });
    const p = await readV3Portfolio(send, ACCOUNT);
    expect(p.block.number).toBeGreaterThan(0);
    const free = p.holdings.find((h) => h.id === "native:free");
    expect(free?.assetId).toBe(NATIVE_ASSET);
    expect(p.valuation.grossAssetsWad).toBeGreaterThan(0n);
    for (const h of p.holdings)
      if (h.price) expect(h.price.provenance.source).toContain(`#${p.block.number}`);
  }, 120_000);
});
