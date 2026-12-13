// Shield in the browser: live allowance scan, pre-sign analysis of any native call, and the revoke flow.
// Reads go straight to the public V3 node. The only write is a revoke the user signs in their own wallet.
import type { Analysis } from "@seam/shield";
import type { Hex } from "@seam/compiler/facts";
import { blake2AsHex } from "@polkadot/util-crypto";
import { mappedAccountOf, readApprovals, readContext, v3Send, type NativeApproval } from "./chain";
import { sameWalletAccount } from "../lib/extensionsigner";
import { withReadTimeout } from "../lib/read-timeout";

/** The runtime Shield's rules were reviewed against. A different live runtime is a blocking finding. */
export const REVIEWED_RUNTIME = {
  genesisHash: "0xd4f9acbcf7f52388d8b095abe3c198d19fc510e0343e643e87cfbccb155283bd",
  specName: "portaldot-v3",
  specVersion: 3003,
};
/** Network-fee ceiling for anything SEAM asks a wallet to sign from Shield: 1 tPOT (14 decimals). */
export const SHIELD_FEE_LIMIT = 10n ** 14n;
/** Allowances at or above 2^127 are unlimited in practice. */
export const UNLIMITED = 2n ** 127n;

export interface OwnedApproval extends NativeApproval {
  ownerKind: "native" | "kvm";
}

/** Scans every registered asset for allowances granted by the given owners (native SS58 and/or a MetaMask H160). */
export async function scanApprovals(
  owners: { native?: string | null; kvm?: string | null },
  force = false,
) {
  const c = await import("@seam/chain/browser");
  const ctx = await readContext(force);
  const { ids, complete: allAssets } = await withReadTimeout(
    c.listNativeAssetIds(v3Send(), ctx),
    30_000,
  );
  const out: OwnedApproval[] = [];
  let complete = allAssets;
  // Pin every read to the same finalized block, even when discovery outlives the context cache.
  for (const [kind, owner] of [
    ["native", owners.native],
    ["kvm", owners.kvm ? mappedAccountOf(owners.kvm) : null],
  ] as const) {
    if (!owner) continue;
    const r = await readApprovals(owner, ids, ctx);
    complete &&= r.complete;
    out.push(...r.approvals.map((a) => ({ ...a, ownerKind: kind })));
  }
  return { approvals: out, assets: ids.length, complete, block: ctx.block.number };
}

export interface CallReview {
  decoded: { pallet: string; method: string; args: Record<string, unknown> };
  analysis: Analysis;
  fee: bigint;
  nonce: number;
  block: number;
}

/**
 * Decodes call bytes with the live runtime, reads the signer's real balances and a fee estimate, and runs Shield.
 * Any read that fails throws: no analysis is better than one built on guesses.
 */
export async function reviewCall(
  signer: string,
  callHex: string,
  snapshot?: Awaited<ReturnType<typeof readContext>>,
): Promise<CallReview> {
  const [c, s] = await Promise.all([import("@seam/chain/browser"), import("@seam/shield")]);
  const ctx = snapshot ?? (await readContext(true));
  const text = callHex.trim().toLowerCase();
  const decoded = c.decodeNativeCall(ctx.facts, text);
  const fp = ctx.facts.fingerprint;
  const base = {
    signer,
    chain: { genesisHash: fp.genesisHash, specName: fp.specName, specVersion: fp.specVersion },
    expected: REVIEWED_RUNTIME,
    nowSeconds: Math.floor(Date.now() / 1000),
    allow: {},
  };
  // First pass only to learn which assets the call spends; balances are read for exactly those.
  const pre = s.analyzeTransaction([decoded], {
    ...base,
    balances: {},
    fee: { estimate: 0n, limit: SHIELD_FEE_LIMIT },
  });
  const assetIds = Object.keys(pre.totals.spends)
    .filter((a) => a.startsWith("asset:"))
    .map((a) => a.slice(6))
    .slice(0, 16);
  const [prepared, ready] = await Promise.all([
    withReadTimeout(c.prepareNativeCall(v3Send(), signer, text as Hex, ctx), 30_000),
    withReadTimeout(
      c.readAccountReadiness(v3Send(), ctx.facts, signer, assetIds, { at: ctx.block.hash }),
      45_000,
    ),
  ]);
  const balances: Record<string, bigint> = {};
  if (ready.native.known)
    balances.native = BigInt(ready.native.value.free) - BigInt(ready.native.value.frozen);
  for (const a of ready.assets)
    if (a.balance.known) balances[`asset:${a.assetId}`] = BigInt(a.balance.value.balance);
  const fee = BigInt(prepared.fee);
  const analysis = s.analyzeTransaction([decoded], {
    ...base,
    balances,
    fee: { estimate: fee, limit: SHIELD_FEE_LIMIT },
  });
  return { decoded, analysis, fee, nonce: prepared.nonce, block: ctx.block.number };
}

export interface RevokeReview extends CallReview {
  signer: string;
  approval: OwnedApproval;
  callHex: Hex;
}

/** Build and analyze the same revoke at the same finalized block. */
export async function reviewRevoke(signer: string, approval: OwnedApproval): Promise<RevokeReview> {
  if (approval.ownerKind !== "native" || !sameWalletAccount(signer, approval.owner))
    throw new Error("This allowance belongs to another account. Rescan your allowances.");
  const c = await import("@seam/chain/browser");
  const ctx = await readContext(true);
  const callHex = c.cancelApprovalCall(ctx.facts, approval.assetId, approval.delegate);
  const review = await reviewCall(signer, callHex, ctx);
  return { ...review, signer, approval, callHex };
}

/** Recheck the exact allowance before requesting a signature. A closed review cannot broadcast. */
export async function submitRevoke(
  signer: string,
  review: RevokeReview,
  sign: (payload: unknown) => Promise<{ signature: string }>,
  signal: AbortSignal,
  onBroadcast: (hash: Hex) => void,
): Promise<Hex> {
  signal.throwIfAborted();
  const a = review.approval;
  if (
    a.ownerKind !== "native" ||
    signer !== review.signer ||
    !sameWalletAccount(signer, a.owner) ||
    review.analysis.decision === "block"
  )
    throw new Error("Check this allowance again with its original account.");
  const c = await import("@seam/chain/browser");
  const ctx = await readContext(true);
  const fp = ctx.facts.fingerprint;
  if (
    fp.genesisHash.toLowerCase() !== REVIEWED_RUNTIME.genesisHash ||
    fp.specName !== REVIEWED_RUNTIME.specName ||
    fp.specVersion !== REVIEWED_RUNTIME.specVersion
  )
    throw new Error("The chain or runtime changed. Review this allowance again.");
  const callHex = c.cancelApprovalCall(ctx.facts, a.assetId, a.delegate);
  const send = v3Send();
  const [p, scan] = await withReadTimeout(
    Promise.all([
      c.prepareNativeCall(send, signer, callHex, ctx),
      c.readNativeApprovals(send, ctx, signer, [a.assetId]),
    ]),
    45_000,
  );
  const current = scan.approvals.find(
    (row) => row.assetId === a.assetId && sameWalletAccount(row.delegate, a.delegate),
  );
  if (
    callHex !== review.callHex ||
    p.nonce !== review.nonce ||
    BigInt(p.fee) !== review.fee ||
    !current ||
    !sameWalletAccount(current.owner, signer) ||
    current.amount !== a.amount ||
    current.deposit !== a.deposit
  )
    throw new Error("The allowance, account or fee changed. Close this review and rescan.");
  if (BigInt(p.fee) > SHIELD_FEE_LIMIT)
    throw new Error("The network fee is above Shield's 1 tPOT limit.");
  signal.throwIfAborted();
  const { signature } = await sign(p.request.payload);
  signal.throwIfAborted();
  return c.submitPreparedNativeCall(
    async (method, params) => {
      signal.throwIfAborted();
      if (method === "author_submitExtrinsic") onBroadcast(blake2AsHex(params[0] as Hex, 256));
      return send(method, params);
    },
    p,
    signature,
  );
}
