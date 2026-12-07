// Live Portaldot V3 reads made directly from the browser (public RPC, CORS-enabled). Read-only; nothing is signed.
import type { NativePool } from "@seam/chain/browser";
import { RpcError, httpTransport } from "../lib/chainclient";
import { V3_HTTPS_RPC } from "../lib/v3facts";
import { withReadTimeout } from "../lib/read-timeout";

export type { NativePool };
export interface PoolSnapshot {
  pools: NativePool[];
  block: number;
  readAt: number;
}

let send: Send | undefined;
// Plain HTTPS JSON-RPC to the public V3 node. Reads only; readNativeSwapContext checks the runtime it decodes against.
// Pool discovery fans out to many reads; the public node drops bursts, so at most 3 run at once and a transport
// failure is retried with backoff (reads are idempotent).
const rpc = () => (send ??= limited(httpTransport(V3_HTTPS_RPC, undefined, 20_000), 3));
type Send = ReturnType<typeof httpTransport>;
function limited(inner: Send, max: number): Send {
  let active = 0;
  const queue: (() => void)[] = [];
  const acquire = () =>
    active < max ? (active++, Promise.resolve()) : new Promise<void>((r) => queue.push(r));
  const release = () => {
    const next = queue.shift();
    if (next) next();
    else active--;
  };
  return async (method, params) => {
    await acquire();
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          return await inner(method, params);
        } catch (e) {
          if (e instanceof RpcError || attempt >= 3) throw e;
          await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
        }
      }
    } finally {
      release();
    }
  };
}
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
