import {
  decodeEventLog,
  decodeFunctionData,
  encodeFunctionData,
  type Abi,
  type Hex,
  type PublicClient,
} from "viem";
import { CREDIT_BUILD } from "./artifacts.js";
import {
  assetIdOfPrecompile,
  decodeLoanWords,
  loanView,
  validateTerms,
  type LoanKind,
  type LoanTerms,
  type LoanView,
  type RawLoan,
} from "./terms.js";

export const creditAbi = CREDIT_BUILD.SeamP2PCredit.abi as unknown as Abi;
/** Minimal ERC-20 surface of the Revive Assets precompile used by credit flows. */
export const assetAbi = [
  {
    type: "function",
    name: "approve",
    stateMutability: "nonpayable",
    inputs: [
      { name: "spender", type: "address" },
      { name: "value", type: "uint256" },
    ],
    outputs: [{ type: "bool" }],
  },
  {
    type: "function",
    name: "allowance",
    stateMutability: "view",
    inputs: [
      { name: "owner", type: "address" },
      { name: "spender", type: "address" },
    ],
    outputs: [{ type: "uint256" }],
  },
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ name: "a", type: "address" }],
    outputs: [{ type: "uint256" }],
  },
  {
    type: "function",
    name: "transfer",
    stateMutability: "nonpayable",
    inputs: [
      { name: "to", type: "address" },
      { name: "value", type: "uint256" },
    ],
    outputs: [{ type: "bool" }],
  },
  {
    type: "function",
    name: "totalSupply",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "uint256" }],
  },
] as const satisfies Abi;

/** Chain ids the contract itself accepts (local Anvil and Portaldot V3 testnet). */
export const CREDIT_TEST_CHAIN_IDS = [31337, 420420777] as const;
export const creditDeployData = (): Hex => CREDIT_BUILD.SeamP2PCredit.bytecode as Hex;

/** Contract failure codes (`error Fail(uint256)`). */
export const CREDIT_FAIL_CODES: Record<number, string> = {
  1: "BAD_TERMS",
  2: "WRONG_STATE",
  3: "NOT_PARTY",
  4: "OFFER_EXPIRED",
  5: "NOT_YET_CLAIMABLE",
  6: "SELF_LOAN",
  7: "TOKEN_CALL_FAILED",
  8: "REENTRANCY",
  9: "NOT_TEST_NETWORK",
};
/** Extract the Fail(code) name from revert data (0x123de414 ++ uint256), or null. */
export function creditFailCode(revertData: string): string | null {
  const m = /0x123de414([0-9a-f]{64})/i.exec(revertData);
  if (!m) return null;
  const code = Number(BigInt(`0x${m[1]}`));
  return CREDIT_FAIL_CODES[code] ?? `FAIL_${code}`;
}

function checked(t: LoanTerms, nowSec: bigint): LoanTerms {
  const issues = validateTerms(t, nowSec);
  if (issues.length) throw new Error(`invalid loan terms: ${issues.map((i) => i.code).join(", ")}`);
  return t;
}
const openArgs = (kind: LoanKind, t: LoanTerms) =>
  [
    kind === "request" ? 0n : 1n,
    t.principalToken,
    t.principal,
    t.interest,
    t.collateralToken,
    t.collateral,
    t.duration,
    t.gracePeriod,
    t.openUntil,
  ] as const;

/** Calldata for every action. The same bytes go to an EVM wallet or into a SEAM `revive.call` step. */
export const creditCalldata = {
  /** Unvalidated encoding, for tests that exercise the contract's own checks. */
  openUnchecked: (kind: LoanKind, t: LoanTerms): Hex =>
    encodeFunctionData({ abi: creditAbi, functionName: "open", args: openArgs(kind, t) }),
  openRequest: (t: LoanTerms, nowSec: bigint): Hex =>
    creditCalldata.openUnchecked("request", checked(t, nowSec)),
  openOffer: (t: LoanTerms, nowSec: bigint): Hex =>
    creditCalldata.openUnchecked("offer", checked(t, nowSec)),
  take: (id: bigint): Hex =>
    encodeFunctionData({ abi: creditAbi, functionName: "take", args: [id] }),
  cancel: (id: bigint): Hex =>
    encodeFunctionData({ abi: creditAbi, functionName: "cancel", args: [id] }),
  repay: (id: bigint, amount: bigint): Hex =>
    encodeFunctionData({ abi: creditAbi, functionName: "repay", args: [id, amount] }),
  claim: (id: bigint): Hex =>
    encodeFunctionData({ abi: creditAbi, functionName: "claim", args: [id] }),
  /** Exact-amount approval only; SEAM never builds unlimited approvals for credit. */
  approve: (spender: `0x${string}`, amount: bigint): Hex => {
    if (amount <= 0n || amount >= 2n ** 128n)
      throw new Error("approval must be a bounded, positive amount");
    return encodeFunctionData({ abi: assetAbi, functionName: "approve", args: [spender, amount] });
  },
};

export interface DecodedCreditCall {
  functionName: string;
  args: readonly unknown[];
}

/** Decode credit or asset-precompile calldata for review screens and Shield. Returns null otherwise. */
export function decodeCreditCall(data: Hex): DecodedCreditCall | null {
  for (const abi of [creditAbi, assetAbi as unknown as Abi])
    try {
      const d = decodeFunctionData({ abi, data });
      return { functionName: d.functionName, args: (d.args ?? []) as readonly unknown[] };
    } catch {
      /* try next */
    }
  return null;
}

export const LOAN_ACTIONS = { 1: "opened", 2: "activated", 3: "repayment", 4: "closed" } as const;
export interface CreditEvent {
  id: bigint;
  actor: `0x${string}`;
  action: (typeof LOAN_ACTIONS)[keyof typeof LOAN_ACTIONS];
  value: bigint;
  total: bigint;
}

/** Decode a LoanEvent from raw log topics/data (EVM receipts or Revive ContractEmitted). */
export function decodeCreditEvent(topics: readonly Hex[], data: Hex): CreditEvent | null {
  try {
    const e = decodeEventLog({ abi: creditAbi, topics: topics as [Hex, ...Hex[]], data });
    const a = e.args as unknown as {
      id: bigint;
      actor: `0x${string}`;
      action: bigint;
      value: bigint;
      total: bigint;
    };
    const action = LOAN_ACTIONS[Number(a.action) as keyof typeof LOAN_ACTIONS];
    if (!action) return null;
    return { id: a.id, actor: a.actor, action, value: a.value, total: a.total };
  } catch {
    return null;
  }
}

/** Read-only access to a deployed credit contract through any EVM JSON-RPC (eth_call). */
export class CreditReader {
  constructor(
    private readonly client: Pick<PublicClient, "readContract">,
    readonly address: `0x${string}`,
  ) {}
  async loanCount(): Promise<bigint> {
    return (await this.client.readContract({
      address: this.address,
      abi: creditAbi,
      functionName: "loanCount",
    })) as bigint;
  }
  async raw(id: bigint): Promise<RawLoan> {
    const words = (await this.client.readContract({
      address: this.address,
      abi: creditAbi,
      functionName: "loan",
      args: [id],
    })) as readonly `0x${string}`[];
    return decodeLoanWords(words);
  }
  async loan(id: bigint, nowSec: bigint): Promise<LoanView> {
    return loanView(id, await this.raw(id), nowSec);
  }
  /** Loans where `account` is borrower or lender, newest first (scans at most `max` ids). */
  async loansOf(account: `0x${string}`, nowSec: bigint, max = 500n): Promise<LoanView[]> {
    const n = await this.loanCount();
    const out: LoanView[] = [];
    const a = account.toLowerCase();
    for (let id = n; id >= 1n && n - id < max; id--) {
      const v = await this.loan(id, nowSec);
      if (v.borrower?.toLowerCase() === a || v.lender?.toLowerCase() === a) out.push(v);
    }
    return out;
  }
  /** Open offers and requests, newest first (scans at most `max` ids). */
  async openLoans(nowSec: bigint, max = 100n): Promise<LoanView[]> {
    const n = await this.loanCount();
    const out: LoanView[] = [];
    for (let id = n; id >= 1n && n - id < max; id--) {
      const v = await this.loan(id, nowSec);
      if (v.state === "open") out.push(v);
    }
    return out;
  }
  /** ERC-20 balance through the assets precompile (or any ERC-20). */
  async tokenBalance(token: `0x${string}`, who: `0x${string}`): Promise<bigint> {
    return (await this.client.readContract({
      address: token,
      abi: assetAbi,
      functionName: "balanceOf",
      args: [who],
    })) as bigint;
  }
}

export interface CreditNetworkGate {
  chainId: number;
  network: "testnet" | "mainnet" | "local";
  principalToken: `0x${string}`;
  collateralToken: `0x${string}`;
  /** Asset ids on the deployment's verified test-asset list. */
  allowedAssetIds: readonly number[];
}

/**
 * Fail-closed gate before SEAM builds any credit transaction. Mainnet is refused outright (no audit, no oracle, no
 * verified valuable settlement asset), as is any asset not on the deployment's verified list.
 */
export function assertCreditExecutionAllowed(g: CreditNetworkGate): void {
  if (g.network === "mainnet") throw new Error("CREDIT_MAINNET_DISABLED");
  if (!(CREDIT_TEST_CHAIN_IDS as readonly number[]).includes(g.chainId))
    throw new Error("CREDIT_UNSUPPORTED_CHAIN");
  let p: number, c: number;
  try {
    p = assetIdOfPrecompile(g.principalToken);
    c = assetIdOfPrecompile(g.collateralToken);
  } catch {
    throw new Error("CREDIT_TOKEN_NOT_ALLOWLISTED");
  }
  if (!g.allowedAssetIds.includes(p) || !g.allowedAssetIds.includes(c))
    throw new Error("CREDIT_TOKEN_NOT_ALLOWLISTED");
}
