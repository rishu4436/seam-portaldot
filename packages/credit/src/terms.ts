import { getAddress } from "viem";
// Exact (bigint) loan-term math for SEAM P2P credit. Mirrors the on-chain rules of contracts/credit
// (SeamP2PCredit.yul, deployed; reference/SeamP2PCreditReference.sol, readable specification).

/** Revive ERC-20 precompile for a Portaldot Assets-pallet asset: assetId (4 bytes) ++ 12 zero bytes ++ 0x00010000. */
export function assetPrecompileAddress(assetId: number): `0x${string}` {
  if (!Number.isInteger(assetId) || assetId < 0 || assetId > 0xffffffff)
    throw new RangeError("assetId must be u32");
  return `0x${assetId.toString(16).padStart(8, "0")}${"0".repeat(24)}00010000`;
}
export function isAssetPrecompile(a: string): boolean {
  return /^0x[0-9a-fA-F]{8}0{24}00010000$/.test(a);
}
export function assetIdOfPrecompile(a: string): number {
  if (!isAssetPrecompile(a)) throw new Error("not an Assets precompile address");
  return parseInt(a.slice(2, 10), 16);
}
export const SECONDS_PER_YEAR = 365n * 24n * 3600n;
export const BPS = 10_000n;
export const MIN_DURATION = 60n;
export const MAX_DURATION = 3650n * 24n * 3600n;
export const MAX_GRACE = 30n * 24n * 3600n;

export type LoanKind = "request" | "offer";
export type LoanState = "none" | "open" | "active" | "repaid" | "defaulted" | "cancelled";
export const KINDS: readonly LoanKind[] = ["request", "offer"];
export const STATES: readonly LoanState[] = [
  "none",
  "open",
  "active",
  "repaid",
  "defaulted",
  "cancelled",
];

/** On-chain limits: amounts are packed into 96/128-bit fields. */
export const MAX_AMOUNT = (1n << 96n) - 1n;
/** interest < 2^127 so that principal + interest (and therefore `repaid`) always fits its 128-bit field. */
export const MAX_INTEREST = (1n << 127n) - 1n;

export interface LoanTerms {
  principalToken: `0x${string}`;
  collateralToken: `0x${string}`;
  principal: bigint;
  /** Fixed total interest in principal-token base units. */
  interest: bigint;
  collateral: bigint;
  duration: bigint;
  gracePeriod: bigint;
  /** Unix seconds; an open loan cannot be filled after this. */
  openUntil: bigint;
}

/** Simple (non-compounding) interest for a fixed term, rounded UP so the lender is never short-changed. */
export function interestForApr(principal: bigint, aprBps: bigint, durationSec: bigint): bigint {
  if (principal < 0n || aprBps < 0n || durationSec < 0n) throw new RangeError("negative input");
  const num = principal * aprBps * durationSec;
  const den = BPS * SECONDS_PER_YEAR;
  return (num + den - 1n) / den;
}

/** Effective APR in basis points (floored) implied by a fixed interest amount. */
export function aprBpsOf(principal: bigint, interest: bigint, durationSec: bigint): bigint {
  if (principal <= 0n || durationSec <= 0n)
    throw new RangeError("principal and duration must be > 0");
  return (interest * BPS * SECONDS_PER_YEAR) / (principal * durationSec);
}

export interface TermsIssue {
  code: string;
  message: string;
}

/** Same checks the contract enforces (BadTerms) plus caller-side sanity checks. Empty array = acceptable. */
export function validateTerms(t: LoanTerms, nowSec: bigint): TermsIssue[] {
  const out: TermsIssue[] = [];
  const zero = /^0x0{40}$/i;
  if (zero.test(t.principalToken) || zero.test(t.collateralToken))
    out.push({ code: "ZERO_TOKEN", message: "token address is zero" });
  if (t.principalToken.toLowerCase() === t.collateralToken.toLowerCase())
    out.push({ code: "SAME_TOKEN", message: "principal and collateral token must differ" });
  if (t.principal <= 0n || t.principal > MAX_AMOUNT)
    out.push({ code: "PRINCIPAL", message: "principal must be 1..2^96-1" });
  if (t.collateral <= 0n || t.collateral > MAX_AMOUNT)
    out.push({ code: "COLLATERAL", message: "collateral must be 1..2^96-1" });
  if (t.interest < 0n || t.interest > MAX_INTEREST)
    out.push({ code: "INTEREST", message: "interest must be 0..2^127-1" });
  if (!isAssetPrecompile(t.principalToken) || !isAssetPrecompile(t.collateralToken))
    out.push({
      code: "NOT_ASSET",
      message: "tokens must be Portaldot Assets-pallet precompile addresses",
    });
  if (t.duration < MIN_DURATION || t.duration > MAX_DURATION)
    out.push({ code: "DURATION", message: `duration must be ${MIN_DURATION}..${MAX_DURATION} s` });
  if (t.gracePeriod < 0n || t.gracePeriod > MAX_GRACE)
    out.push({ code: "GRACE", message: `grace period must be 0..${MAX_GRACE} s` });
  if (t.openUntil <= nowSec || t.openUntil >= 1n << 40n)
    out.push({ code: "OPEN_UNTIL", message: "openUntil must be in the future (and < 2^40)" });
  return out;
}

/** Decoded loan record (from the five packed storage words returned by `loan(id)`). */
export interface RawLoan {
  kind: number;
  state: number;
  borrower: `0x${string}`;
  lender: `0x${string}`;
  principalToken: `0x${string}`;
  collateralToken: `0x${string}`;
  principal: bigint;
  interest: bigint;
  collateral: bigint;
  repaid: bigint;
  duration: bigint;
  gracePeriod: bigint;
  openUntil: bigint;
  startedAt: bigint;
}

const mask = (bits: number) => (1n << BigInt(bits)) - 1n;
const hexAddr = (v: bigint) => getAddress(`0x${(v & mask(160)).toString(16).padStart(40, "0")}`);

/**
 * Decode the packed words w0..w4 (see contracts/credit/SeamP2PCredit.yul):
 * w0 borrower|kind<<160|state<<168|startedAt<<176|duration<<216, w1 lender|openUntil<<160|grace<<200,
 * w2 principalToken|principal<<160, w3 collateralToken|collateral<<160, w4 interest|repaid<<128.
 */
export function decodeLoanWords(words: readonly (`0x${string}` | bigint)[]): RawLoan {
  if (words.length !== 5) throw new Error("expected 5 loan words");
  const [w0, w1, w2, w3, w4] = words.map((w) => BigInt(w)) as [
    bigint,
    bigint,
    bigint,
    bigint,
    bigint,
  ];
  return {
    borrower: hexAddr(w0),
    kind: Number((w0 >> 160n) & 0xffn),
    state: Number((w0 >> 168n) & 0xffn),
    startedAt: (w0 >> 176n) & mask(40),
    duration: w0 >> 216n,
    lender: hexAddr(w1),
    openUntil: (w1 >> 160n) & mask(40),
    gracePeriod: w1 >> 200n,
    principalToken: hexAddr(w2),
    principal: w2 >> 160n,
    collateralToken: hexAddr(w3),
    collateral: w3 >> 160n,
    interest: w4 & mask(128),
    repaid: w4 >> 128n,
  };
}

export type LoanPhase =
  | "open"
  | "open-expired"
  | "current"
  | "in-grace"
  | "claimable-default"
  | "repaid"
  | "defaulted"
  | "cancelled"
  | "none";

export interface LoanView {
  id: bigint;
  kind: LoanKind;
  state: LoanState;
  phase: LoanPhase;
  borrower: `0x${string}` | null;
  lender: `0x${string}` | null;
  principalToken: `0x${string}`;
  collateralToken: `0x${string}`;
  principal: bigint;
  interest: bigint;
  collateral: bigint;
  repaid: bigint;
  totalDue: bigint;
  outstanding: bigint;
  aprBps: bigint | null;
  maturity: bigint | null;
  claimableAt: bigint | null;
  secondsToMaturity: bigint | null;
  duration: bigint;
  gracePeriod: bigint;
  openUntil: bigint;
  /** Always present: P2P loans here have no oracle and no price-based liquidation. */
  riskNotes: string[];
}

const ZERO = "0x0000000000000000000000000000000000000000";

export function loanView(id: bigint, raw: RawLoan, nowSec: bigint): LoanView {
  const kind = KINDS[raw.kind];
  const state = STATES[raw.state];
  if (!kind || !state) throw new Error(`unknown loan kind/state ${raw.kind}/${raw.state}`);
  const totalDue = raw.principal + raw.interest;
  const active = state === "active";
  const maturity = raw.startedAt > 0n ? raw.startedAt + raw.duration : null;
  const claimableAt = maturity !== null ? maturity + raw.gracePeriod + 1n : null;
  let phase: LoanPhase;
  if (state === "open") phase = nowSec > raw.openUntil ? "open-expired" : "open";
  else if (active)
    phase =
      nowSec >= claimableAt! ? "claimable-default" : nowSec > maturity! ? "in-grace" : "current";
  else phase = state;
  return {
    id,
    kind,
    state,
    phase,
    borrower: raw.borrower === ZERO ? null : raw.borrower,
    lender: raw.lender === ZERO ? null : raw.lender,
    principalToken: raw.principalToken,
    collateralToken: raw.collateralToken,
    principal: raw.principal,
    interest: raw.interest,
    collateral: raw.collateral,
    repaid: raw.repaid,
    totalDue,
    outstanding: active ? totalDue - raw.repaid : 0n,
    aprBps:
      raw.principal > 0n && raw.duration > 0n
        ? aprBpsOf(raw.principal, raw.interest, raw.duration)
        : null,
    maturity,
    claimableAt,
    secondsToMaturity: active && maturity !== null ? maturity - nowSec : null,
    duration: raw.duration,
    gracePeriod: raw.gracePeriod,
    openUntil: raw.openUntil,
    riskNotes: [
      "No oracle and no price-based liquidation: if collateral falls below the debt, the lender still only receives the collateral at default.",
      "If the borrower does not repay in full by maturity + grace, the lender may claim all collateral; partial repayments are not refunded.",
      "Only test assets on test networks; the contract refuses other chain ids and is not independently audited.",
    ],
  };
}

export interface Valuation {
  /** Value of one whole token in a common quote unit, WAD (1e18). */
  priceWad: bigint;
  decimals: number;
  source: string;
  observedAt: number;
}

/**
 * Collateral coverage (collateral value / outstanding debt value) in basis points. Returns null with a reason
 * when either side has no verified valuation: unavailable data is not zero, and SEAM never guesses prices.
 */
export function coverageBps(
  outstanding: bigint,
  collateral: bigint,
  debtPrice: Valuation | null,
  collateralPrice: Valuation | null,
  nowSec: number,
  maxAgeSec = 300,
): { bps: bigint | null; reason?: string } {
  if (!debtPrice || !collateralPrice)
    return { bps: null, reason: "no verified price for one of the assets" };
  for (const p of [debtPrice, collateralPrice])
    if (nowSec - p.observedAt > maxAgeSec)
      return { bps: null, reason: `stale price from ${p.source}` };
  if (outstanding === 0n) return { bps: null, reason: "no outstanding debt" };
  const debtValue = (outstanding * debtPrice.priceWad) / 10n ** BigInt(debtPrice.decimals);
  const colValue =
    (collateral * collateralPrice.priceWad) / 10n ** BigInt(collateralPrice.decimals);
  if (debtValue === 0n) return { bps: null, reason: "debt value rounds to zero" };
  return { bps: (colValue * BPS) / debtValue };
}
