/**
 * Read-only Portaldot V3 portfolio: native balance, Assets pallet holdings and native-DEX LP
 * positions for one account at one finalized block, valued in tPOT from pool reserves.
 *
 * Prices are pool mid prices (reserve ratios), not executable quotes and not USD. Assets without
 * a native pool are reported as unpriced, never as zero. LP positions are expanded into their
 * underlying legs, so the LP token is never counted on top of what it represents.
 */
import {
  decodeRuntime,
  discoverNativePoolsReport,
  readAccountReadiness,
  readNativeSwapContext,
  storageKey,
  type NativePool,
  type NativeSwapContext,
  type RpcSend,
} from "@seam/chain";
import {
  WAD,
  mulDiv,
  pow10,
  valuePortfolio,
  type Holding,
  type PortfolioValuation,
} from "@seam/finance";
import { NATIVE_ASSET, assetKeyFor } from "./portaldot-native-dex.js";
import { portfolioRpc } from "./portfolio-rpc.js";

export const NATIVE_DECIMALS = 14;

export interface LpPosition {
  lpTokenId: number;
  assetId: number;
  balance: bigint;
  supply: bigint;
  /** Underlying amounts owned through the LP share (rounded down). */
  nativeAmount: bigint;
  assetAmount: bigint;
}

export interface V3PortfolioInput {
  address: string;
  block: { number: number; hash: string };
  observedAt: number;
  native: { free: bigint; reserved: bigint; frozen: bigint } | null;
  assets: { assetId: number; balance: bigint }[];
  /** Asset ids whose balance could not be read. */
  unreadable: string[];
  pools: NativePool[];
  lp: { lpTokenId: number; assetId: number; balance: bigint; supply: bigint }[];
  discoveryComplete: boolean;
}

export interface V3Portfolio {
  address: string;
  network: string;
  block: { number: number; hash: string };
  quoteCurrency: "tPOT";
  priceSource: string;
  holdings: Holding[];
  lpPositions: LpPosition[];
  valuation: PortfolioValuation;
  /** Problems that make the totals a lower bound. */
  incomplete: string[];
}

/** Mid price of one whole asset unit in whole tPOT, as WAD. */
export function poolMidPriceWad(pool: NativePool): bigint {
  const native = BigInt(pool.nativeReserve);
  const asset = BigInt(pool.assetReserve);
  if (native <= 0n || asset <= 0n) throw new Error(`pool ${pool.assetId} has no reserves`);
  return mulDiv(native * pow10(pool.decimals), WAD, asset * pow10(NATIVE_DECIMALS));
}

/** Pure valuation step, separated from chain reads for testing. */
export function buildV3Portfolio(input: V3PortfolioInput, network: string): V3Portfolio {
  const src = `portaldot-v3 AssetConversion reserves @ #${input.block.number} (mid price, not executable)`;
  const prov = { source: src, observedAt: input.observedAt };
  const balanceProv = {
    source: `portaldot-v3 state @ #${input.block.number}`,
    observedAt: input.observedAt,
  };
  const poolById = new Map(input.pools.map((p) => [p.assetId, p]));
  const nativePrice = { priceWad: WAD, provenance: prov };
  const priceFor = (assetId: number) => {
    const p = poolById.get(assetId);
    return p ? { priceWad: poolMidPriceWad(p), provenance: prov } : null;
  };
  const decimalsFor = (assetId: number) => poolById.get(assetId)?.decimals;
  const holdings: Holding[] = [];
  const incomplete: string[] = [];
  if (input.native) {
    holdings.push({
      id: "native:free",
      assetId: NATIVE_ASSET,
      kind: "token",
      amount: input.native.free,
      decimals: NATIVE_DECIMALS,
      price: nativePrice,
      balanceProvenance: balanceProv,
    });
    if (input.native.reserved > 0n)
      holdings.push({
        id: "native:reserved",
        assetId: NATIVE_ASSET,
        kind: "token",
        amount: input.native.reserved,
        decimals: NATIVE_DECIMALS,
        price: nativePrice,
        balanceProvenance: balanceProv,
      });
  } else incomplete.push("native balance unreadable");
  for (const a of input.assets) {
    if (a.balance === 0n) continue;
    const decimals = decimalsFor(a.assetId);
    holdings.push({
      id: `asset:${a.assetId}`,
      assetId: assetKeyFor(a.assetId),
      kind: "token",
      amount: a.balance,
      // Without a pool the decimals are unknown here; the holding stays unpriced.
      decimals: decimals ?? 0,
      price: decimals === undefined ? null : priceFor(a.assetId),
      balanceProvenance: balanceProv,
    });
  }
  const lpPositions: LpPosition[] = [];
  for (const l of input.lp) {
    if (l.balance === 0n) continue;
    const pool = poolById.get(l.assetId);
    if (!pool || l.supply <= 0n) {
      incomplete.push(`LP token ${l.lpTokenId} could not be expanded`);
      continue;
    }
    const pos: LpPosition = {
      ...l,
      nativeAmount: mulDiv(BigInt(pool.nativeReserve), l.balance, l.supply),
      assetAmount: mulDiv(BigInt(pool.assetReserve), l.balance, l.supply),
    };
    lpPositions.push(pos);
    holdings.push(
      {
        id: `lp:${l.lpTokenId}:native`,
        assetId: NATIVE_ASSET,
        kind: "lp",
        amount: pos.nativeAmount,
        decimals: NATIVE_DECIMALS,
        price: nativePrice,
        balanceProvenance: balanceProv,
      },
      {
        id: `lp:${l.lpTokenId}:asset:${l.assetId}`,
        assetId: assetKeyFor(l.assetId),
        kind: "lp",
        amount: pos.assetAmount,
        decimals: pool.decimals,
        price: priceFor(l.assetId),
        balanceProvenance: balanceProv,
      },
    );
  }
  if (input.unreadable.length)
    incomplete.push(`unreadable asset balances: ${input.unreadable.join(", ")}`);
  if (!input.discoveryComplete)
    incomplete.push("asset discovery stopped before the last asset class");
  const valuation = valuePortfolio(holdings, [], input.observedAt, 300);
  if (valuation.unpriced.length)
    incomplete.push(`no native pool price for ${valuation.unpriced.join(", ")}`);
  if (incomplete.length) valuation.complete = false;
  return {
    address: input.address,
    network,
    block: input.block,
    quoteCurrency: "tPOT",
    priceSource: src,
    holdings,
    lpPositions,
    valuation,
    incomplete,
  };
}

type Num = { toBigInt(): bigint };
type Entry = ((...a: unknown[]) => Uint8Array) & { meta: unknown };

async function balancesAt(
  send: RpcSend,
  ctx: NativeSwapContext,
  address: string,
  maxPages: number,
) {
  const at = ctx.block.hash;
  const { assets: entries } = decodeRuntime(ctx.facts).decorated().query;
  // The kernel validates discovery keys, balances and asset data. Prefetch a page together
  // instead of waiting for each group of four asset details and then four account balances.
  const balanceRpc: RpcSend = async (method, params) => {
    const page = await send(method, params);
    if (method === "state_getKeysPaged" && Array.isArray(page) && page.length <= 32) {
      const keys: string[] = [];
      for (const key of page) {
        // V3 Assets.Asset is Blake2_128Concat(u32). Never speculate on a non-round-tripping key.
        if (typeof key !== "string" || !/^0x[0-9a-f]{104}$/i.test(key)) return page;
        const id = Number.parseInt(key.slice(-8).match(/../g)!.reverse().join(""), 16);
        if (storageKey(entries.asset, id) !== key.toLowerCase()) return page;
        keys.push(key.toLowerCase(), storageKey(entries.account, id, address));
      }
      await Promise.allSettled(keys.map((key) => send("state_getStorage", [key, at])));
    }
    return page;
  };
  let after: string | undefined;
  let native: V3PortfolioInput["native"] = null;
  const assets: V3PortfolioInput["assets"] = [];
  const unreadable: string[] = [];
  let complete = false;
  for (let page = 0; page < maxPages; page += 1) {
    const r = await readAccountReadiness(balanceRpc, ctx.facts, address, [], {
      discover: true,
      after,
      at,
      pageSize: 32,
    });
    if (page === 0 && r.native.known)
      native = {
        free: BigInt(r.native.value.free),
        reserved: BigInt(r.native.value.reserved),
        frozen: BigInt(r.native.value.frozen),
      };
    for (const a of r.assets) {
      if (a.balance.known)
        assets.push({ assetId: Number(a.assetId), balance: BigInt(a.balance.value.balance) });
      else unreadable.push(a.assetId);
    }
    if (!r.discovery || r.discovery.reason) break;
    if (r.discovery.complete || !r.discovery.nextCursor) {
      complete = true;
      break;
    }
    after = r.discovery.nextCursor;
  }

  // The public node rate-limits bursts (HTTP 503); re-read failed balances in small batches.
  for (let attempt = 0; attempt < 3 && unreadable.length; attempt += 1) {
    await new Promise((r) => setTimeout(r, 750 * (attempt + 1)));
    const retry = unreadable.splice(0);
    for (let i = 0; i < retry.length; i += 16) {
      const ids = retry.slice(i, i + 16);
      try {
        const r = await readAccountReadiness(send, ctx.facts, address, ids, { at });
        for (const a of r.assets) {
          if (a.balance.known)
            assets.push({ assetId: Number(a.assetId), balance: BigInt(a.balance.value.balance) });
          else unreadable.push(a.assetId);
        }
      } catch {
        unreadable.push(...ids);
      }
    }
  }

  return { native, assets, unreadable, discoveryComplete: complete };
}

async function liquidityAt(send: RpcSend, ctx: NativeSwapContext, address: string) {
  const at = ctx.block.hash;
  const { pools, failed } = await discoverNativePoolsReport(send, ctx);
  // LP tokens: AssetConversion.Pools[(Native, WithId(id))] -> lp token id in PoolAssets.
  const q = decodeRuntime(ctx.facts).decorated().query as unknown as {
    assetConversion: { pools: Entry };
    poolAssets: { asset: Entry; account: Entry };
  };
  const { registry } = decodeRuntime(ctx.facts);
  const read = async (entry: Entry, args: unknown[]) => {
    const raw = (await send("state_getStorage", [storageKey(entry, ...args), at])) as string | null;
    if (!raw || raw === "0x") return null;
    const meta = entry.meta as {
      type: { isMap: boolean; asMap: { value: unknown }; asPlain: unknown };
    };
    const t = meta.type.isMap ? meta.type.asMap.value : meta.type.asPlain;
    const r = registry as unknown as {
      createLookupType(t: unknown): string;
      createTypeUnsafe(t: string, p: unknown[], o: { isPedantic: boolean }): unknown;
    };
    const v = r.createTypeUnsafe(r.createLookupType(t), [raw], { isPedantic: true }) as {
      isSome?: boolean;
      unwrap?: () => unknown;
    };
    return (v.isSome === undefined ? v : v.isSome ? v.unwrap!() : null) as Record<
      string,
      Num
    > | null;
  };
  const results = await Promise.allSettled(
    pools.map(async (pool) => {
      const info = await read(q.assetConversion.pools, [
        [{ Native: null }, { WithId: pool.assetId }],
      ]);
      if (!info?.lpToken) throw new Error("Pool has no LP token.");
      const lpTokenId = Number(info.lpToken.toBigInt());
      const acct = await read(q.poolAssets.account, [lpTokenId, address]);
      const balance = acct ? acct.balance.toBigInt() : 0n;
      if (balance === 0n) return null;
      const asset = await read(q.poolAssets.asset, [lpTokenId]);
      return {
        lpTokenId,
        assetId: pool.assetId,
        balance,
        supply: asset?.supply?.toBigInt() ?? 0n,
      };
    }),
  );
  const lp: V3PortfolioInput["lp"] = [];
  const unreadable = failed.map(({ assetId }) => `pool-${assetId}`);
  results.forEach((r, i) => {
    if (r.status === "rejected") unreadable.push(`lp-for-${pools[i].assetId}`);
    else if (r.value) lp.push(r.value);
  });
  return { pools, lp, unreadable };
}

/** Read everything at the current finalized block and value it. */
export async function readV3Portfolio(
  raw: RpcSend,
  address: string,
  options: { maxAssetPages?: number; now?: () => number } = {},
): Promise<V3Portfolio> {
  const send = portfolioRpc(raw);
  const ctx = await readNativeSwapContext(send);
  const [account, liquidity] = await Promise.all([
    balancesAt(send, ctx, address, options.maxAssetPages ?? 8),
    liquidityAt(send, ctx, address),
  ]);
  const nowS = Math.floor((options.now ?? Date.now)() / 1000);
  return buildV3Portfolio(
    {
      address,
      block: ctx.block,
      observedAt: nowS,
      ...account,
      ...liquidity,
      unreadable: [...account.unreadable, ...liquidity.unreadable],
    },
    NATIVE_ASSET.split("/")[0],
  );
}
