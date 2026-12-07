// Live Portaldot V3 reads made directly from the browser (public RPC, CORS-enabled). Read-only; nothing is signed.
import type { NativePool } from "@seam/chain/browser";
import { httpTransport, transportFor } from "../lib/chainclient";
import { V3_HTTPS_RPC } from "../lib/v3facts";
import { withReadTimeout } from "../lib/read-timeout";

export type { NativePool };
export interface PoolSnapshot {
  pools: NativePool[];
  block: number;
  readAt: number;
}

let send: ReturnType<typeof transportFor> | undefined;
const rpc = () => (send ??= transportFor(V3_HTTPS_RPC, { readDeadline: 10_000, readRounds: 1 }));
let head: ReturnType<typeof httpTransport> | undefined;
let cached: { at: number; p: Promise<PoolSnapshot> } | undefined;

/** Every native DEX pool (assetConversion.pools) at one block. Cached for 30 s per page. */
export function readPools(force = false): Promise<PoolSnapshot> {
  if (!force && cached && Date.now() - cached.at < 30_000) return cached.p;
  const p = withReadTimeout(
    (async () => {
      // Loaded on demand: the runtime decoder is large and only needed on pages that read pools.
      const { readNativeSwapContext, discoverNativePools } = await import("@seam/chain/browser");
      const ctx = await readNativeSwapContext(rpc());
      const pools = await discoverNativePools(rpc(), ctx);
      return { pools, block: ctx.block.number, readAt: Date.now() };
    })(),
    45_000,
  ).catch((e: unknown) => {
    throw new Error(
      `The Portaldot V3 node could not be read (${e instanceof Error ? e.message : String(e)}). Nothing is shown rather than stale numbers.`,
    );
  });
  cached = { at: Date.now(), p };
  p.catch(() => (cached = undefined));
  return p;
}

/** Latest native block number (cheap header read) for the network status pill. */
export async function readBestBlock(): Promise<number> {
  const h = (await (head ??= httpTransport(V3_HTTPS_RPC, undefined, 8000))(
    "chain_getHeader",
    [],
  )) as { number?: string } | null;
  if (!h?.number) throw new Error("No header.");
  return Number.parseInt(h.number, 16);
}
