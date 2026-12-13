/**
 * Portaldot V3 native DEX (AssetConversion pallet) adapter. Wraps the reviewed @seam/chain native
 * swap path unchanged: runtime/layout pinning, exact-input quotes with minimum output, nonce and
 * mortality binding, signed dry run, fee limit and event-based outcome verification.
 *
 * Execution is limited to the reviewed V3 testnet runtimes (spec 3002/3003) by @seam/chain itself.
 */
import {
  V3_RPC_IDENTITY,
  discoverNativePools,
  estimateNativeSwapFee,
  nativeSwapSigningRequest,
  quoteNativeSwap,
  readAccountReadiness,
  readNativeSwapContext,
  recheckNativeSwap,
  verifyNativeSwap,
  type NativeSwapPlan,
  type RpcSend,
} from "@seam/chain";
import {
  AdapterError,
  unsupported,
  type AdapterAsset,
  type AdapterDescriptor,
  type AdapterHealth,
  type Balance,
  type Capability,
  type CapabilityState,
  type LiquidityPool,
  type OutcomeVerification,
  type ProtocolAdapter,
  type Quote,
  type QuoteRequest,
  type SimulationOutcome,
  type UnsignedTransaction,
} from "./types.js";

/** CAIP-2 id for Portaldot V3 testnet: polkadot namespace + first 32 hex chars of genesis. */
export const PORTALDOT_V3_TESTNET = `polkadot:${V3_RPC_IDENTITY.genesisHash.slice(2, 34)}`;
export const NATIVE_ASSET = `${PORTALDOT_V3_TESTNET}/native:0`;
export const assetKeyFor = (assetId: number) => `${PORTALDOT_V3_TESTNET}/asset:${assetId}`;

function parseAsset(key: string): number | "native" {
  if (key === NATIVE_ASSET) return "native";
  const prefix = `${PORTALDOT_V3_TESTNET}/asset:`;
  if (key.startsWith(prefix) && /^(0|[1-9]\d*)$/.test(key.slice(prefix.length))) {
    const id = Number(key.slice(prefix.length));
    if (id <= 0xffffffff) return id;
  }
  throw new AdapterError(
    `${key} is not a Portaldot V3 testnet asset`,
    "portaldot-native-dex",
    "invalid-input",
  );
}

export const NATIVE_DEX_DESCRIPTOR: AdapterDescriptor = {
  id: "portaldot-native-dex",
  name: "Portaldot V3 native DEX (AssetConversion)",
  network: PORTALDOT_V3_TESTNET,
  version: "spec-3002+3003",
  targets: ["pallet:AssetConversion(65).swap_exact_tokens_for_tokens(3)"],
  securityAssumptions: [
    "Runtime pallet logic is trusted; no SEAM contract holds funds",
    "Quotes come from the runtime API quote_price_exact_tokens_for_tokens at a pinned block",
    "Pool reserves can move between quote and inclusion; min output protects the user",
    "Asset symbols are unverified on-chain metadata",
  ],
  risk: {
    upgradeAuthority: "Portaldot runtime governance (runtime upgrade)",
    audited: false,
    notes: ["testnet only", "pools are thin and test-only"],
  },
};

export class PortaldotNativeDexAdapter implements ProtocolAdapter {
  readonly descriptor = NATIVE_DEX_DESCRIPTOR;

  constructor(
    private readonly send: RpcSend,
    private readonly now: () => number = Date.now,
  ) {}

  getCapabilities(): Partial<Record<Capability, CapabilityState>> {
    // States here are claims; the registry only accepts them with evidence.
    return {
      discoverAssets: "READ_ONLY_VERIFIED",
      getBalances: "READ_ONLY_VERIFIED",
      getLiquidity: "READ_ONLY_VERIFIED",
      getQuote: "READ_ONLY_VERIFIED",
      buildTransaction: "TESTNET_VERIFIED",
      simulateTransaction: "TESTNET_VERIFIED",
      estimateFees: "READ_ONLY_VERIFIED",
      verifyOutcome: "TESTNET_VERIFIED",
      getReceipt: "TESTNET_VERIFIED",
      getPositions: "UNKNOWN",
    };
  }

  async getHealth(): Promise<AdapterHealth> {
    const started = this.now();
    const issues: string[] = [];
    try {
      const ctx = await readNativeSwapContext(this.send);
      return {
        ok: true,
        network: PORTALDOT_V3_TESTNET,
        runtime: {
          specName: ctx.facts.fingerprint.specName,
          specVersion: ctx.facts.fingerprint.specVersion,
        },
        block: ctx.block.number,
        latencyMs: this.now() - started,
        issues,
      };
    } catch (e) {
      issues.push((e as Error).message);
      return { ok: false, network: PORTALDOT_V3_TESTNET, latencyMs: this.now() - started, issues };
    }
  }

  async getLiquidity(): Promise<LiquidityPool[]> {
    const ctx = await readNativeSwapContext(this.send);
    const pools = await discoverNativePools(this.send, ctx);
    return pools.map((p) => ({
      poolId: `native/${p.assetId}`,
      assets: [NATIVE_ASSET, assetKeyFor(p.assetId)],
      reserves: [p.nativeReserve, p.assetReserve],
      feePpm: p.feePpm,
      observedAtBlock: ctx.block.number,
    }));
  }

  async discoverAssets(): Promise<AdapterAsset[]> {
    const ctx = await readNativeSwapContext(this.send);
    const pools = await discoverNativePools(this.send, ctx);
    return [
      {
        assetKey: NATIVE_ASSET,
        symbol: ctx.facts.fingerprint.tokenSymbol ?? "tPOT",
        decimals: ctx.facts.fingerprint.tokenDecimals ?? 14,
        symbolTrusted: false,
      },
      ...pools.map((p) => ({
        assetKey: assetKeyFor(p.assetId),
        symbol: p.symbol,
        decimals: p.decimals,
        symbolTrusted: false as const,
      })),
    ];
  }

  async getBalances(account: string, assetIds: number[] = []): Promise<Balance[]> {
    const ctx = await readNativeSwapContext(this.send);
    const r = await readAccountReadiness(this.send, ctx.facts, account, assetIds.map(String));
    const out: Balance[] = [];
    if (r.native.known)
      out.push({
        assetKey: NATIVE_ASSET,
        amount: r.native.value.free,
        decimals: ctx.facts.fingerprint.tokenDecimals ?? 14,
        observedAtBlock: r.block.number,
      });
    const decimals = new Map(
      (await discoverNativePools(this.send, ctx)).map((p) => [p.assetId, p.decimals]),
    );
    for (const a of r.assets) {
      if (!a.balance.known || !a.balance.value.exists) continue; // unknown is omitted, never zero
      const d = decimals.get(Number(a.assetId));
      if (d === undefined) continue;
      out.push({
        assetKey: assetKeyFor(Number(a.assetId)),
        amount: a.balance.value.balance,
        decimals: d,
        observedAtBlock: r.block.number,
      });
    }
    return out;
  }

  async getPositions(): Promise<unknown[]> {
    return unsupported(this.descriptor.id, "getPositions");
  }

  async getQuote(req: QuoteRequest): Promise<Quote> {
    const sell = parseAsset(req.sell);
    const buy = parseAsset(req.buy);
    if ((sell === "native") === (buy === "native")) {
      throw new AdapterError(
        "native DEX routes are tPOT <-> asset only",
        this.descriptor.id,
        "unsupported",
      );
    }
    const assetId = (sell === "native" ? buy : sell) as number;
    const q = await quoteNativeSwap(
      this.send,
      {
        signer: req.account,
        assetId,
        reverse: sell !== "native",
        amountIn: req.amountIn,
        slippageBps: req.slippageBps,
        feeLimit: req.feeLimit,
      },
      this.now(),
    );
    return {
      adapter: this.descriptor.id,
      quoteId: q.plan.id,
      sell: req.sell,
      buy: req.buy,
      amountIn: q.plan.amountIn,
      quotedOut: q.plan.quotedOut,
      minOut: q.plan.minOut,
      slippageBps: q.plan.slippageBps,
      estimatedFee: q.plan.estimatedFee,
      createdAt: q.plan.createdAt,
      expiresAt: q.plan.expiresAt,
      plan: q.plan,
    };
  }

  private plan(quote: Quote): NativeSwapPlan {
    if (quote.adapter !== this.descriptor.id)
      throw new AdapterError(
        "quote belongs to another adapter",
        this.descriptor.id,
        "invalid-input",
      );
    const p = quote.plan as NativeSwapPlan;
    if (
      !p ||
      p.id !== quote.quoteId ||
      p.minOut !== quote.minOut ||
      p.amountIn !== quote.amountIn
    ) {
      throw new AdapterError(
        "quote fields do not match the bound plan",
        this.descriptor.id,
        "invalid-input",
      );
    }
    return p;
  }

  async buildTransaction(quote: Quote, now = this.now()): Promise<UnsignedTransaction> {
    const p = this.plan(quote);
    if (now >= p.expiresAt) throw new AdapterError("quote expired", this.descriptor.id, "stale");
    // Full recheck: runtime layout, nonce, signing window, pool movement vs minOut, fee limit, balances.
    const ctx = await recheckNativeSwap(this.send, p, now);
    return {
      adapter: this.descriptor.id,
      quoteId: quote.quoteId,
      network: PORTALDOT_V3_TESTNET,
      signingPayload: nativeSwapSigningRequest(ctx, p),
    };
  }

  async simulateTransaction(quote: Quote, signedHex?: string): Promise<SimulationOutcome> {
    const p = this.plan(quote);
    try {
      await recheckNativeSwap(this.send, p, this.now(), signedHex as `0x${string}` | undefined);
      return {
        ok: true,
        notes: [
          signedHex
            ? "signed dry run and fee recheck passed"
            : "unsigned recheck passed; signed dry run runs at the submit gate",
        ],
      };
    } catch (e) {
      return { ok: false, notes: [(e as Error).message] };
    }
  }

  async estimateFees(quote: Quote): Promise<string> {
    const p = this.plan(quote);
    const ctx = await readNativeSwapContext(this.send);
    return estimateNativeSwapFee(this.send, ctx, p);
  }

  async verifyOutcome(
    quote: Quote,
    txHash: string,
    knownBlock?: number,
  ): Promise<OutcomeVerification> {
    const v = await verifyNativeSwap(
      this.send,
      this.plan(quote),
      txHash as `0x${string}`,
      knownBlock,
    );
    return { ...v };
  }

  async getReceipt(quote: Quote, txHash: string): Promise<OutcomeVerification> {
    return this.verifyOutcome(quote, txHash);
  }
}
