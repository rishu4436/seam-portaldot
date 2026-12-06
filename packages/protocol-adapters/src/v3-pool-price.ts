/**
 * Read-only native-DEX mid price for one asset on Portaldot V3: tPOT per whole asset unit, from AssetConversion pool
 * reserves at the latest finalized block. A mid price is not an executable quote; thin pools are refused.
 */
import { discoverNativePools, readNativeSwapContext, type RpcSend } from "@seam/chain";
import { poolMidPriceWad } from "./portaldot-portfolio.js";

export interface PoolPrice {
  assetId: number;
  symbol: string;
  priceWad: bigint;
  /** Float convenience for analytics (backtests, paper trading); settlement must use priceWad. */
  price: number;
  block: { number: number; hash: string };
  nativeReserve: string;
  assetReserve: string;
  source: string;
}

export async function readV3PoolPrice(
  send: RpcSend,
  assetId: number,
  opts: { minNativeReserve?: bigint } = {},
): Promise<PoolPrice> {
  const ctx = await readNativeSwapContext(send);
  const pool = (await discoverNativePools(send, ctx)).find((p) => p.assetId === assetId);
  if (!pool) throw new Error(`no native pool for asset ${assetId}`);
  if (BigInt(pool.nativeReserve) < (opts.minNativeReserve ?? 10n ** 14n))
    throw new Error(
      `pool ${assetId} is too thin for a price (native reserve ${pool.nativeReserve})`,
    );
  const priceWad = poolMidPriceWad(pool);
  return {
    assetId,
    symbol: pool.symbol,
    priceWad,
    price: Number(priceWad) / 1e18,
    block: ctx.block,
    nativeReserve: pool.nativeReserve,
    assetReserve: pool.assetReserve,
    source: `portaldot-v3 AssetConversion reserves @ #${ctx.block.number} (mid price)`,
  };
}
