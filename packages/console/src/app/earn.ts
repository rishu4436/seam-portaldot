// Earn in the browser: live nomination-pool reads and the wallet-signed member actions. Reads go to the public V3 node;
// the only writes are calls the user signs in their own wallet (the same prepare / sign / verify / dry-run / submit-once
// path as Shield's revoke). Every figure shown comes from the chain; SEAM computes no yield.
import { blake2AsHex } from "@polkadot/util-crypto";
import type { Hex, RuntimeFacts } from "@seam/compiler/facts";
import type { EarnAction, EarnCheck, EarnOverview, EarnPosition } from "@seam/chain/browser";
import { readContext, v3Send } from "./chain";
import { withReadTimeout } from "../lib/read-timeout";

export type { EarnAction, EarnCheck, EarnOverview, EarnPosition };
export type { EarnPool, EarnChunk } from "@seam/chain/browser";

export interface EarnData {
  overview: EarnOverview;
  /** Null when signed out. */
  position: EarnPosition | null;
}

/** Reads every pool and (when an address is given) that account's position at one finalized block. */
export async function loadEarn(who: string | null, force = false): Promise<EarnData> {
  const c = await import("@seam/chain/browser");
  const ctx = await readContext(force);
  const [overview, position] = await Promise.all([
    withReadTimeout(c.readEarnOverview(v3Send(), ctx), 45_000),
    who ? withReadTimeout(c.readEarnPosition(v3Send(), ctx, who), 45_000) : Promise.resolve(null),
  ]);
  return { overview, position };
}

/** The unsigned call for an action, checked by decoding it back. Throws on invalid input. */
async function earnCall(
  facts: RuntimeFacts,
  who: string,
  a: EarnAction,
  spans: number,
): Promise<Hex> {
  const c = await import("@seam/chain/browser");
  switch (a.kind) {
    case "join":
      return c.earnJoinCall(facts, a.poolId, a.amount);
    case "bond_extra":
      return c.earnBondExtraCall(facts, { kind: "free", amount: a.amount });
    case "compound":
      return c.earnBondExtraCall(facts, { kind: "rewards" });
    case "claim_payout":
      return c.earnClaimPayoutCall(facts);
    case "unbond":
      return c.earnUnbondCall(facts, who, a.points);
    case "withdraw_unbonded":
      return c.earnWithdrawUnbondedCall(facts, who, spans);
  }
}

export interface EarnReview {
  signer: string;
  poolId: number;
  action: EarnAction;
  snapshot: EarnData;
  callHex: Hex;
  fee: bigint;
  nonce: number;
  check: EarnCheck;
  block: number;
}

/** Builds the call, reads a live fee estimate and checks it against the signer's real balance. Nothing is signed. */
export async function reviewEarn(who: string, data: EarnData, a: EarnAction): Promise<EarnReview> {
  const c = await import("@seam/chain/browser");
  const ctx = await readContext(true);
  const member = data.position?.member;
  const poolId = a.kind === "join" ? a.poolId : member?.poolId;
  if (poolId == null) throw new Error("Refresh your pool position and check again.");
  const callHex = await earnCall(ctx.facts, who, a, member?.slashingSpans ?? 0);
  const p = await withReadTimeout(c.prepareNativeCall(v3Send(), who, callHex, ctx), 30_000);
  const check = c.checkEarnAction({
    action: a,
    overview: data.overview,
    position: { wallet: data.position?.wallet ?? null, member: data.position?.member ?? null },
    fee: BigInt(p.fee),
  });
  return {
    signer: who,
    poolId,
    action: a,
    snapshot: data,
    callHex,
    fee: BigInt(p.fee),
    nonce: p.nonce,
    check,
    block: ctx.block.number,
  };
}

export interface EarnSubmission {
  hash: Hex;
  fromBlock: number;
  status: "sending" | "submitted" | "unknown";
}

/** A changed fee, nonce, position or call requires a new review. Never retry after a lost submit response. */
export async function submitEarn(
  signer: string,
  review: EarnReview,
  sign: (payload: unknown) => Promise<{ signature: string }>,
  signal: AbortSignal,
  onBroadcast: (tx: EarnSubmission) => void,
): Promise<EarnSubmission> {
  signal.throwIfAborted();
  if (!review.check.ok || signer !== review.signer) throw new Error("Check this action again.");
  const c = await import("@seam/chain/browser");
  const ctx = await readContext(true);
  const send = v3Send();
  const a = review.action;
  const bonding = a.kind === "join" || a.kind === "bond_extra" || a.kind === "compound";
  const priorTerms = review.snapshot.overview;
  const [p, position, overview] = await withReadTimeout(
    Promise.all([
      c.prepareNativeCall(send, signer, review.callHex, ctx),
      c.readEarnPosition(send, ctx, signer),
      // A pool can change its commission without changing the signer's balance or nonce.
      bonding && priorTerms.block.hash !== ctx.block.hash
        ? c.readEarnOverview(send, ctx)
        : priorTerms,
    ]),
    45_000,
  );
  signal.throwIfAborted();
  if (bonding) {
    const before = priorTerms.pools.find((pool) => pool.id === review.poolId);
    const now = overview.pools.find((pool) => pool.id === review.poolId);
    if (
      !before ||
      !now ||
      before.commissionPpb !== now.commissionPpb ||
      before.state !== now.state ||
      (a.kind === "join" && priorTerms.minJoinBond !== overview.minJoinBond) ||
      priorTerms.bondingEras !== overview.bondingEras ||
      priorTerms.bondingDays !== overview.bondingDays ||
      priorTerms.existentialDeposit !== overview.existentialDeposit
    )
      throw new Error(
        "Pool terms changed. Close this review, refresh your position and check again.",
      );
  }
  const poolId = a.kind === "join" ? a.poolId : position.member?.poolId;
  const rebuilt = await earnCall(ctx.facts, signer, a, position.member?.slashingSpans ?? 0);
  const checked = c.checkEarnAction({
    action: a,
    overview,
    position,
    fee: BigInt(p.fee),
  });
  const prior = review.snapshot.position?.member;
  if (
    poolId !== review.poolId ||
    !checked.ok ||
    rebuilt !== review.callHex ||
    p.nonce !== review.nonce ||
    BigInt(p.fee) !== review.fee ||
    checked.freeAfter !== review.check.freeAfter ||
    (a.kind === "unbond" &&
      (position.member?.points !== prior?.points || position.member?.bonded !== prior?.bonded))
  )
    throw new Error("Your account, fee or pool changed. Refresh your position and check again.");
  signal.throwIfAborted();
  const { signature } = await sign(p.request.payload);
  signal.throwIfAborted();
  const fromBlock = ctx.block.number + 1;
  let attempted: Hex | undefined;
  try {
    const hash = await c.submitPreparedNativeCall(
      async (method, params) => {
        signal.throwIfAborted();
        if (method === "author_submitExtrinsic") {
          // Preserve the exact signed hash even if the HTTP response is lost.
          attempted = blake2AsHex(params[0] as Hex, 256);
          onBroadcast({ hash: attempted, fromBlock, status: "sending" });
        }
        return send(method, params);
      },
      p,
      signature,
    );
    return { hash, fromBlock, status: "submitted" };
  } catch (error) {
    if (!attempted) throw error;
    return { hash: attempted, fromBlock, status: "unknown" };
  }
}

/** Scan finalized blocks only. An absent hash or missing event is not a successful transaction. */
export async function checkSubmission(tx: EarnSubmission) {
  const c = await import("@seam/chain/browser");
  const ctx = await readContext(true);
  if (ctx.block.number < tx.fromBlock) return null;
  const result = await withReadTimeout(
    c.lookupTxByHash(v3Send(), {
      txHash: tx.hash,
      fromBlock: tx.fromBlock,
      toBlock: ctx.block.number,
      maxBlocks: 64, // prepareNativeCall's mortality window
    }),
  );
  if (result.status === "unknown") throw new Error(result.reason);
  return result.status === "found" ? result : null;
}

/** Points to unbond for a typed amount: ceil(amount × points ÷ bonded), never above the member's points. */
export function pointsForAmount(amount: bigint, points: bigint, bonded: bigint): bigint {
  if (amount <= 0n || bonded <= 0n || points <= 0n) return 0n;
  const p = (amount * points + bonded - 1n) / bonded;
  return p > points ? points : p;
}

/** Whole days an era lasts, from the chain's own bonding duration; null when the runtime did not report one. */
export const daysPerEra = (o: Pick<EarnOverview, "bondingEras" | "bondingDays">) =>
  o.bondingDays !== null && o.bondingEras > 0 ? o.bondingDays / o.bondingEras : null;

/** "unlocks in 672 eras (about 168 days)" for a chunk, or "unlocked" once its era has been reached. */
export function unlockText(
  era: number,
  currentEra: number | null,
  o: Pick<EarnOverview, "bondingEras" | "bondingDays">,
): string {
  if (currentEra === null) return "era " + era;
  if (era <= currentEra) return "Unlocked";
  const eras = era - currentEra;
  const d = daysPerEra(o);
  return "In " + eras + " eras" + (d !== null ? " (about " + Math.round(eras * d) + " days)" : "");
}

/** Commission (parts per billion) -> percentage text; "None" when unset. */
export const commissionText = (ppb: number | null) =>
  ppb === null ? "None set" : (ppb / 10_000_000).toFixed(ppb % 10_000_000 ? 2 : 0) + "%";
