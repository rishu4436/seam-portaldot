// Earn in the browser: live nomination-pool reads and the wallet-signed member actions. Reads go to the public V3 node;
// the only writes are calls the user signs in their own wallet (the same prepare / sign / verify / dry-run / submit-once
// path as Shield's revoke). Every figure shown comes from the chain; SEAM computes no yield.
import type { Hex } from "@seam/compiler/facts";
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
export async function earnCall(who: string, a: EarnAction, spans = 0): Promise<Hex> {
  const c = await import("@seam/chain/browser");
  const { facts } = await readContext();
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
  const spans = data.position?.member?.slashingSpans ?? 0;
  const callHex = await earnCall(who, a, spans);
  const p = await withReadTimeout(c.prepareNativeCall(v3Send(), who, callHex, ctx), 30_000);
  const check = c.checkEarnAction({
    action: a,
    overview: data.overview,
    position: { wallet: data.position?.wallet ?? null, member: data.position?.member ?? null },
    fee: BigInt(p.fee),
  });
  return { callHex, fee: BigInt(p.fee), nonce: p.nonce, check, block: ctx.block.number };
}

/**
 * Wallet-signed submit: rebuild the exact request at a fresh block, ask the wallet (the user reviews it there), verify the
 * signed bytes, dry-run, then submit once. Returns the transaction hash.
 */
export async function submitEarn(
  signer: string,
  callHex: Hex,
  sign: (payload: unknown) => Promise<{ signature: string }>,
): Promise<Hex> {
  const c = await import("@seam/chain/browser");
  const ctx = await readContext(true);
  const p = await c.prepareNativeCall(v3Send(), signer, callHex, ctx);
  if (BigInt(p.fee) > c.EARN_FEE_LIMIT)
    throw new Error("The network fee is above SEAM's 1 tPOT limit for Earn.");
  const { signature } = await sign(p.request.payload);
  return c.submitPreparedNativeCall(v3Send(), p, signature);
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
