// Live Portaldot V3 reads made directly from the browser (public RPC, CORS-enabled). Read-only; nothing is signed.
import type { NativeApproval, NativePool, NativeSwapContext } from "@seam/chain/browser";
import { RpcError, httpTransport } from "../lib/chainclient";
import { V3_HTTPS_RPC } from "../lib/v3facts";
import { withReadTimeout } from "../lib/read-timeout";
import { apiBase } from "./api";

export type { NativePool };
export interface PoolSnapshot {
  pools: NativePool[];
  /** Pools that exist but cannot be traded (frozen, empty or unsupported). */
  unusable: number[];
  /** Pools whose reads failed even after a retry: the list is incomplete. */
  failed: number[];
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

/**
 * The SEAM API's cached pool snapshot (one server-side read shared by all visitors, CORS-enabled), when an API is
 * configured. Shape-checked; anything unexpected falls back to reading the node directly.
 */
async function poolsFromApi(): Promise<PoolSnapshot | null> {
  const base = apiBase();
  if (!base) return null;
  const r = await fetch(`${base}/v1/markets/pools`, { headers: { accept: "application/json" } });
  if (!r.ok || !/json/i.test(r.headers.get("content-type") ?? "")) return null;
  const j = (await r.json()) as Partial<PoolSnapshot> & { cachedAt?: number };
  if (!Array.isArray(j.pools) || typeof j.block !== "number") return null;
  return {
    pools: j.pools,
    unusable: Array.isArray(j.unusable) ? j.unusable : [],
    failed: Array.isArray(j.failed) ? j.failed : [],
    block: j.block,
    readAt: typeof j.cachedAt === "number" ? j.cachedAt : Date.now(),
  };
}

/** Every native DEX pool (assetConversion.pools) at one block. Cached for 30 s per page. */
export function readPools(force = false): Promise<PoolSnapshot> {
  if (!force && cached && Date.now() - cached.at < 30_000) return cached.p;
  const p = withReadTimeout(
    (async () => {
      const viaApi = await poolsFromApi().catch(() => null);
      if (viaApi) return viaApi;
      // Loaded on demand: the runtime decoder is large and only needed on pages that read pools.
      const { readNativeSwapContext, discoverNativePoolsReport } =
        await import("@seam/chain/browser");
      const ctx = await readNativeSwapContext(rpc());
      const r = await discoverNativePoolsReport(rpc(), ctx);
      if (!r.pools.length && r.failed.length) throw new Error(r.failed[0]!.error);
      return {
        pools: r.pools,
        unusable: r.unusable,
        failed: r.failed.map((f) => f.assetId),
        block: ctx.block.number,
        readAt: Date.now(),
      };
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

let ctxCache: { at: number; p: Promise<NativeSwapContext> } | undefined;
/** Finalized runtime context (facts + block), reused for 20 s. Used by Shield reads and wallet requests. */
export function readContext(force = false): Promise<NativeSwapContext> {
  if (!force && ctxCache && Date.now() - ctxCache.at < 20_000) return ctxCache.p;
  const p = withReadTimeout(
    import("@seam/chain/browser").then((c) => c.readNativeSwapContext(rpc())),
    30_000,
  );
  ctxCache = { at: Date.now(), p };
  p.catch(() => (ctxCache = undefined));
  return p;
}
/** The rate-limited V3 transport (reads, plus the single submit of a wallet-signed transaction). */
export const v3Send = () => rpc();

/**
 * The pallet-revive account that a KVM (H160) wallet maps to on the native side: the H160 followed by twelve 0xEE
 * bytes. Allowances granted from MetaMask through the asset precompiles are stored under this account.
 */
export function mappedAccountOf(h160: string): string {
  if (!/^0x[0-9a-fA-F]{40}$/.test(h160)) throw new Error("Invalid H160.");
  return h160.toLowerCase() + "ee".repeat(12);
}
/** If a native account is an EVM-mapped one (…EEEE suffix), its H160. */
export function h160OfMapped(accountHex: string): string | null {
  const h = accountHex.toLowerCase();
  return /^0x[0-9a-f]{40}(ee){12}$/.test(h) ? h.slice(0, 42) : null;
}

export async function readApprovals(owner: string, assetIds: number[]) {
  const c = await import("@seam/chain/browser");
  const ctx = await readContext();
  return withReadTimeout(c.readNativeApprovals(rpc(), ctx, owner, assetIds), 45_000);
}
export type { NativeApproval };
