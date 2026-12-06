/**
 * Live, read-only check of the native DEX adapter against the Portaldot V3 testnet. Opt-in with
 * SEAM_LIVE_V3=1 (network access). Quotes only; nothing is signed or submitted.
 */
import { describe, expect, it } from "vitest";
import { createJsonRpcTransport } from "@seam/chain";
import { NATIVE_ASSET, PortaldotNativeDexAdapter, runAdapterContract } from "../src/index.js";

const live = process.env.SEAM_LIVE_V3 === "1";
const ACCOUNT = process.env.SEAM_LIVE_ACCOUNT ?? "5ExjaoAwuDG42GbnX6GQBdhNugSv59nXj2HKiUXoS7qkhFV1";

describe.skipIf(!live)("PortaldotNativeDexAdapter (live V3 testnet, read-only)", () => {
  const adapter = new PortaldotNativeDexAdapter(
    createJsonRpcTransport("https://test-node-v3.portaldot.dev", { timeoutMs: 20_000 }),
  );
  it("reads health, pools and assets", async () => {
    const h = await adapter.getHealth();
    expect(h.ok).toBe(true);
    expect(h.runtime).toEqual({ specName: "portaldot-v3", specVersion: 3002 });
    const pools = await adapter.getLiquidity();
    expect(pools.length).toBeGreaterThan(0);
    expect(pools.every((p) => p.assets[0] === NATIVE_ASSET && BigInt(p.reserves[0]) > 0n)).toBe(
      true,
    );
  }, 60_000);
  it("passes the adapter contract with a real quote", async () => {
    const pools = await adapter.getLiquidity();
    // Deepest pool, 0.5% of its tPOT reserve (capped at 0.1 tPOT) to stay inside the reviewed test limits.
    const pool = [...pools].sort((a, b) =>
      BigInt(b.reserves[0]) > BigInt(a.reserves[0]) ? 1 : -1,
    )[0];
    const cap = 10n ** 13n;
    const amount = BigInt(pool.reserves[0]) / 200n < cap ? BigInt(pool.reserves[0]) / 200n : cap;
    const checks = await runAdapterContract(adapter, {
      account: ACCOUNT,
      sell: NATIVE_ASSET,
      buy: pool.assets[1],
      amountIn: amount.toString(),
      slippageBps: 100,
      feeLimit: "10000000000000",
    });
    expect(checks.filter((c) => !c.ok)).toEqual([]);
  }, 120_000);
});
