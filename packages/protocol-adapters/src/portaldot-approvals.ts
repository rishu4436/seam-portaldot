/**
 * Approval discovery for Portaldot V3 Assets: lists every allowance an owner has granted on the
 * given assets (Assets.Approvals is keyed asset -> owner -> delegate, so one prefix scan per
 * asset finds all delegates). Read-only, at one finalized block.
 */
import { encodeAddress } from "@polkadot/util-crypto";
import { decodeRuntime, readNativeSwapContext, type RpcSend } from "@seam/chain";

export interface AssetApproval {
  assetId: number;
  owner: string;
  delegate: string;
  amount: bigint;
  /** Native deposit held while the approval exists (returned on cancel). */
  deposit: bigint;
}

type Entry = {
  keyPrefix(...args: unknown[]): Uint8Array;
  meta: { type: { asMap: { value: unknown } } };
};

const hex = (u: Uint8Array) => "0x" + Buffer.from(u).toString("hex");

export async function discoverAssetApprovals(
  send: RpcSend,
  owner: string,
  assetIds: number[],
): Promise<{
  block: { number: number; hash: string };
  approvals: AssetApproval[];
  complete: boolean;
}> {
  if (assetIds.length > 64) throw new Error("At most 64 assets per scan.");
  const ctx = await readNativeSwapContext(send);
  const rt = decodeRuntime(ctx.facts);
  const entry = (rt.decorated().query as unknown as { assets: { approvals: Entry } }).assets
    .approvals;
  const r = rt.registry as unknown as {
    createLookupType(t: unknown): string;
    createTypeUnsafe(
      t: string,
      p: unknown[],
      o: { isPedantic: boolean },
    ): Record<string, { toBigInt(): bigint }>;
  };
  const valueType = r.createLookupType(entry.meta.type.asMap.value);
  const approvals: AssetApproval[] = [];
  let complete = true;
  for (const assetId of assetIds) {
    const prefix = hex(entry.keyPrefix(assetId, owner));
    const keys = (await send("state_getKeysPaged", [
      prefix,
      100,
      null,
      ctx.block.hash,
    ])) as string[];
    if (!Array.isArray(keys)) throw new Error("Invalid approvals key page.");
    if (keys.length === 100) complete = false;
    for (const key of keys) {
      if (!key.startsWith(prefix) || key.length !== prefix.length + 2 * (16 + 32))
        throw new Error("Unexpected approvals key layout.");
      const delegate = encodeAddress("0x" + key.slice(-64), 42);
      const raw = (await send("state_getStorage", [key, ctx.block.hash])) as string | null;
      if (!raw) continue;
      const v = r.createTypeUnsafe(valueType, [raw], { isPedantic: true });
      approvals.push({
        assetId,
        owner,
        delegate,
        amount: v.amount.toBigInt(),
        deposit: v.deposit.toBigInt(),
      });
    }
  }
  return { block: ctx.block, approvals, complete };
}
