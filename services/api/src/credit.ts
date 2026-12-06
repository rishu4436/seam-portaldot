/**
 * Read-only P2P credit routes plus an unsigned-calldata builder. The API never signs: it validates terms with the same
 * rules the contract enforces, then returns the exact approvals and the call the user's wallet will review and sign.
 */
import { z } from "zod";
import {
  CREDIT_DEPLOYMENTS,
  aprBpsOf,
  compareCreditRefinancing,
  assetPrecompileAddress,
  creditCalldata,
  creditDeploymentFor,
  validateTerms,
  type LoanTerms,
  type LoanView,
} from "@seam/credit";
import { HttpError } from "./http.js";

export interface CreditReadOptions {
  /** EVM chain id of the deployment the reader points at (420420777 = Portaldot V3 testnet). */
  chainId: number;
  loan: (id: bigint) => Promise<LoanView>;
  loansOf: (account: `0x${string}`) => Promise<LoanView[]>;
  /** Credit contract address (needed for refinancing steps). */
  contract?: `0x${string}`;
  /** Open offers and requests. */
  market?: () => Promise<LoanView[]>;
  tokenBalance?: (token: `0x${string}`, who: `0x${string}`) => Promise<bigint>;
}

/** Storage deposit V3 reserves for `open` (measured 2026-12-07: 23.049 tPOT incl. a first-time asset account). */
export const OPEN_STORAGE_DEPOSIT_TPOT = "23.05";

const uint = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,38})$/, "a non-negative integer in base units, as a string")
  .transform((s) => BigInt(s));
const assetId = z.number().int().min(0).max(0xffffffff);
export const buildSchema = z
  .object({
    chainId: z.number().int(),
    kind: z.enum(["request", "offer"]),
    principalAssetId: assetId,
    collateralAssetId: assetId,
    principal: uint,
    interest: uint,
    collateral: uint,
    durationSec: uint,
    gracePeriodSec: uint,
    openForSec: uint,
  })
  .strict();

export function buildCreditOpen(input: unknown, nowSec: bigint) {
  const b = buildSchema.parse(input);
  const d = creditDeploymentFor(b.chainId);
  if (!d)
    throw new HttpError(
      422,
      "No verified SEAM credit deployment on this chain.",
      "credit-not-deployed",
    );
  const allowed = new Set(d.assets.map((a) => a.assetId));
  if (!allowed.has(b.principalAssetId) || !allowed.has(b.collateralAssetId))
    throw new HttpError(422, "Asset not verified for this deployment.", "credit-asset-not-allowed");
  const terms: LoanTerms = {
    principalToken: assetPrecompileAddress(b.principalAssetId),
    collateralToken: assetPrecompileAddress(b.collateralAssetId),
    principal: b.principal,
    interest: b.interest,
    collateral: b.collateral,
    duration: b.durationSec,
    gracePeriod: b.gracePeriodSec,
    openUntil: nowSec + b.openForSec,
  };
  const issues = validateTerms(terms, nowSec);
  if (issues.length)
    throw new HttpError(
      422,
      `Invalid loan terms: ${issues.map((i) => i.message).join("; ")}.`,
      "credit-bad-terms",
    );
  // The opener escrows collateral (request) or principal (offer); approvals are exact, never unlimited.
  const escrowToken = b.kind === "request" ? terms.collateralToken : terms.principalToken;
  const escrowAmount = b.kind === "request" ? terms.collateral : terms.principal;
  return {
    network: d.network,
    contract: d.credit,
    terms,
    aprBps: aprBpsOf(terms.principal, terms.interest, terms.duration),
    steps: [
      {
        what: "approve exact escrow amount",
        to: escrowToken,
        data: creditCalldata.approve(d.credit, escrowAmount),
      },
      {
        what: `open ${b.kind}`,
        to: d.credit,
        data:
          b.kind === "request"
            ? creditCalldata.openRequest(terms, nowSec)
            : creditCalldata.openOffer(terms, nowSec),
        storageDepositTpot: OPEN_STORAGE_DEPOSIT_TPOT,
      },
    ],
    warnings: [
      "Testnet only. Test assets have no value. The contract is not audited.",
      "There is no price liquidation: after maturity + grace the lender may claim all collateral.",
      `Opening reserves about ${OPEN_STORAGE_DEPOSIT_TPOT} tPOT of storage deposit; about 12 tPOT comes back when the loan closes.`,
    ],
    unsigned: true,
  };
}

/** Returns the response body for a credit route, or undefined when the path is not a credit route. */
export async function creditRoute(
  method: string,
  path: string,
  read: CreditReadOptions | undefined,
  body: () => Promise<unknown>,
  nowSec: () => bigint,
): Promise<unknown | undefined> {
  if (method === "GET" && path === "/v1/credit/deployments")
    return { deployments: CREDIT_DEPLOYMENTS, label: "testnet, not audited" };
  if (method === "POST" && path === "/v1/credit/build")
    return { build: buildCreditOpen(await body(), nowSec()) };
  const refi = path.match(/^\/v1\/credit\/loans\/([1-9][0-9]{0,18})\/refinance$/);
  if (method === "GET" && refi) {
    if (!read?.market || !read.contract)
      throw new HttpError(503, "Credit reads are not configured.", "credit-unconfigured");
    try {
      const v = await read.loan(BigInt(refi[1]!));
      if (v.state === "none") throw new HttpError(404, "Loan not found.", "not-found");
      if (v.state !== "active" || !v.borrower)
        throw new HttpError(
          409,
          `Loan is ${v.state}; only active loans can be refinanced.`,
          "not-active",
        );
      const borrower = v.borrower;
      const offers = (await read.market()).filter((o) => o.kind === "offer");
      let balances: { principal: bigint; collateral: Record<string, bigint> } | undefined;
      if (read.tokenBalance) {
        balances = {
          principal: await read.tokenBalance(v.principalToken, borrower),
          collateral: {},
        };
        for (const t of new Set(offers.map((o) => o.collateralToken.toLowerCase())))
          balances.collateral[t] = await read.tokenBalance(t as `0x${string}`, borrower);
      }
      return {
        chainId: read.chainId,
        comparison: compareCreditRefinancing({
          loan: v,
          borrower,
          offers,
          creditContract: read.contract,
          nowSec: nowSec(),
          ...(balances ? { balances } : {}),
        }),
        label: "testnet, read-only; steps are unsigned and for the borrower's wallet only",
        unsigned: true,
      };
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw new HttpError(
        502,
        "The Portaldot V3 EVM endpoint could not be read.",
        "chain-unavailable",
      );
    }
  }
  const loan = path.match(/^\/v1\/credit\/loans\/([1-9][0-9]{0,18})$/);
  const mine = path.match(/^\/v1\/credit\/accounts\/(0x[0-9a-fA-F]{40})\/loans$/);
  if (method !== "GET" || (!loan && !mine)) return undefined;
  if (!read) throw new HttpError(503, "Credit reads are not configured.", "credit-unconfigured");
  try {
    if (loan) {
      const id = BigInt(loan[1]!);
      const v = await read.loan(id);
      if (v.state === "none") throw new HttpError(404, "Loan not found.", "not-found");
      return { chainId: read.chainId, loan: v, label: "testnet, read-only" };
    }
    return {
      chainId: read.chainId,
      loans: await read.loansOf(mine![1] as `0x${string}`),
      label: "testnet, read-only",
    };
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(
      502,
      "The Portaldot V3 EVM endpoint could not be read.",
      "chain-unavailable",
    );
  }
}
