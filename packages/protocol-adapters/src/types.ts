/**
 * Standard protocol adapter contract. Adapters expose what a protocol can verifiably do; missing
 * features are reported as unsupported rather than emulated.
 */

export const CAPABILITY_STATES = [
  "UNKNOWN",
  "RESEARCHING",
  "DOCUMENTED",
  "READ_ONLY_VERIFIED",
  "TESTNET_VERIFIED",
  "MAINNET_READ_VERIFIED",
  "MAINNET_EXECUTION_VERIFIED",
  "DISABLED",
  "BLOCKED",
] as const;
export type CapabilityState = (typeof CAPABILITY_STATES)[number];

export const CAPABILITIES = [
  "discoverAssets",
  "getBalances",
  "getPositions",
  "getLiquidity",
  "getQuote",
  "buildTransaction",
  "simulateTransaction",
  "estimateFees",
  "verifyOutcome",
  "getReceipt",
] as const;
export type Capability = (typeof CAPABILITIES)[number];

export type ErrorClass =
  | "unsupported"
  | "invalid-input"
  | "stale"
  | "network"
  | "runtime-mismatch"
  | "insufficient-liquidity"
  | "policy"
  | "internal";

export class AdapterError extends Error {
  constructor(
    message: string,
    readonly adapter: string,
    readonly errorClass: ErrorClass,
  ) {
    super(message);
    this.name = "AdapterError";
  }
}

export interface AdapterAsset {
  /** Chain-qualified asset key. */
  assetKey: string;
  symbol: string;
  decimals: number;
  /** Symbols are untrusted on-chain metadata; never use them for identity. */
  symbolTrusted: false;
}

export interface Balance {
  assetKey: string;
  amount: string;
  decimals: number;
  observedAtBlock: number;
}

export interface LiquidityPool {
  poolId: string;
  assets: [string, string];
  reserves: [string, string];
  feePpm: number;
  observedAtBlock: number;
}

export interface Quote {
  adapter: string;
  quoteId: string;
  sell: string;
  buy: string;
  amountIn: string;
  quotedOut: string;
  minOut: string;
  slippageBps: number;
  estimatedFee: string;
  createdAt: number;
  expiresAt: number;
  /** Adapter-specific exact plan that buildTransaction binds to. */
  plan: unknown;
}

export interface UnsignedTransaction {
  adapter: string;
  quoteId: string;
  network: string;
  /** Exact payload handed to the user's wallet. */
  signingPayload: unknown;
}

export interface SimulationOutcome {
  ok: boolean;
  feeEstimate?: string;
  notes: string[];
}

export interface OutcomeVerification {
  status: "verified" | "reverted" | "pending" | "failed" | "expired" | "unknown";
  message: string;
  block?: { number: number; hash: string };
  actualOut?: string;
  actualFee?: string;
}

export interface AdapterHealth {
  ok: boolean;
  network: string;
  runtime?: { specName: string; specVersion: number };
  block?: number;
  latencyMs: number;
  issues: string[];
}

export interface AdapterDescriptor {
  id: string;
  name: string;
  network: string;
  version: string;
  /** Contract addresses / pallet indices this adapter may target. */
  targets: string[];
  securityAssumptions: string[];
  risk: { upgradeAuthority: string; audited: boolean; notes: string[] };
}

export interface QuoteRequest {
  account: string;
  sell: string;
  buy: string;
  amountIn: string;
  slippageBps: number;
  feeLimit: string;
}

export interface ProtocolAdapter {
  readonly descriptor: AdapterDescriptor;
  getCapabilities(): Partial<Record<Capability, CapabilityState>>;
  getHealth(): Promise<AdapterHealth>;
  discoverAssets(): Promise<AdapterAsset[]>;
  getBalances(account: string): Promise<Balance[]>;
  getPositions(account: string): Promise<unknown[]>;
  getLiquidity(): Promise<LiquidityPool[]>;
  getQuote(req: QuoteRequest): Promise<Quote>;
  buildTransaction(quote: Quote, now?: number): Promise<UnsignedTransaction>;
  simulateTransaction(quote: Quote, signedHex?: string): Promise<SimulationOutcome>;
  estimateFees(quote: Quote): Promise<string>;
  verifyOutcome(quote: Quote, txHash: string, knownBlock?: number): Promise<OutcomeVerification>;
  getReceipt(quote: Quote, txHash: string): Promise<OutcomeVerification>;
}

export function unsupported(adapter: string, capability: Capability): never {
  throw new AdapterError(`${adapter} does not support ${capability}`, adapter, "unsupported");
}
