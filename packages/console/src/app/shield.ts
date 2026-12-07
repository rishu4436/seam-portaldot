// Shield in the browser: live allowance scan, pre-sign analysis of any native call, and the revoke flow.
// Reads go straight to the public V3 node. The only write is a revoke the user signs in their own wallet.
import type { Analysis } from "@seam/shield";
import type { Hex } from "@seam/compiler/facts";
import { mappedAccountOf, readApprovals, readContext, v3Send, type NativeApproval } from "./chain";
import { withReadTimeout } from "../lib/read-timeout";

/** The runtime Shield's rules were reviewed against. A different live runtime is a blocking finding. */
export const REVIEWED_RUNTIME = {
  genesisHash: "0xd4f9acbcf7f52388d8b095abe3c198d19fc510e0343e643e87cfbccb155283bd",
  specName: "portaldot-v3",
  specVersion: 3002,
};
/** Network-fee ceiling for anything SEAM asks a wallet to sign from Shield: 1 tPOT (14 decimals). */
export const SHIELD_FEE_LIMIT = 10n ** 14n;
/** Allowances at or above 2^127 are unlimited in practice. */
export const UNLIMITED = 2n ** 127n;

export interface OwnedApproval extends NativeApproval {
  ownerKind: "native" | "kvm";
}

/** Scans every registered asset for allowances granted by the given owners (native SS58 and/or a MetaMask H160). */
export async function scanApprovals(owners: { native?: string | null; kvm?: string | null }) {
  const c = await import("@seam/chain/browser");
  const ctx = await readContext();
  const { ids, complete: allAssets } = await withReadTimeout(
    c.listNativeAssetIds(v3Send(), ctx),
    30_000,
  );
  const out: OwnedApproval[] = [];
  let complete = allAssets;
  let block = ctx.block.number;
  for (const [kind, owner] of [
    ["native", owners.native],
    ["kvm", owners.kvm ? mappedAccountOf(owners.kvm) : null],
  ] as const) {
    if (!owner) continue;
    const r = await readApprovals(owner, ids);
    complete &&= r.complete;
    block = r.block.number;
    out.push(...r.approvals.map((a) => ({ ...a, ownerKind: kind })));
  }
  return { approvals: out, assets: ids.length, complete, block };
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
export async function reviewCall(signer: string, callHex: string): Promise<CallReview> {
  const [c, s] = await Promise.all([import("@seam/chain/browser"), import("@seam/shield")]);
  const ctx = await readContext(true);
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

/** Builds the revoke call for an allowance the signed-in native account granted. */
export async function revokeCallHex(a: NativeApproval): Promise<Hex> {
  const c = await import("@seam/chain/browser");
  const ctx = await readContext(true);
  return c.cancelApprovalCall(ctx.facts, a.assetId, a.delegate);
}

/**
 * Wallet-signed revoke: rebuild the exact request at a fresh block, ask the wallet (the user reviews it there),
 * verify the signed bytes, dry-run, then submit once. Returns the transaction hash.
 */
export async function submitRevoke(
  signer: string,
  callHex: Hex,
  sign: (payload: unknown) => Promise<{ signature: string }>,
): Promise<Hex> {
  const c = await import("@seam/chain/browser");
  const ctx = await readContext(true);
  const p = await c.prepareNativeCall(v3Send(), signer, callHex, ctx);
  if (BigInt(p.fee) > SHIELD_FEE_LIMIT)
    throw new Error("The network fee is above Shield's 1 tPOT limit.");
  const { signature } = await sign(p.request.payload);
  return c.submitPreparedNativeCall(v3Send(), p, signature);
}
