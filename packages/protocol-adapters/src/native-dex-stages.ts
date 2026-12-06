/**
 * Financial Engine stages backed by the Portaldot V3 native DEX adapter. The signer is a closure
 * over the user's key (wallet or testnet keystore); this module never sees key material.
 * `minOutFloor` lets a caller (e.g. a limit order) require a minimum output: the slippage passed
 * to the adapter is tightened so the bound minimum is at least the floor, or planning fails.
 */
import {
  assembleSignedExtrinsic,
  clientFromSend,
  dryRunOne,
  readNativeSwapContext,
  signBytesOf,
  verifySignedAgainstRequest,
  type RpcSend,
} from "@seam/chain";
import { blake2AsHex } from "@polkadot/util-crypto";
import type { ExecutionPlan, FinancialIntent, PipelineStages } from "@seam/intents";
import type { AdapterRegistry } from "./registry.js";
import type { PortaldotNativeDexAdapter } from "./portaldot-native-dex.js";
import type { OutcomeVerification, Quote } from "./types.js";

export interface NativeDexStageOptions {
  adapter: PortaldotNativeDexAdapter;
  registry: AdapterRegistry;
  network: string;
  send: RpcSend;
  account: string;
  /** Signs the exact signing bytes; returns a hex signature. */
  sign: (bytesHex: string) => string;
  broadcast: boolean;
  feeLimit: bigint;
  /** Max native spend (amount + fee) per run when selling native. */
  capPlancks: bigint;
  slippageBps: number;
  minOutFloor?: bigint;
  log?: (...a: unknown[]) => void;
}

export interface NativeDexRunState {
  quote?: Quote;
  txHash?: string;
  signedDryRun?: string;
  lastVerification?: OutcomeVerification;
}

export function nativeDexStages(o: NativeDexStageOptions): {
  stages: PipelineStages;
  state: NativeDexRunState;
} {
  const state: NativeDexRunState = {};
  const q = () => {
    if (!state.quote) throw new Error("no quote");
    return state.quote;
  };
  const stages: PipelineStages = {
    async plan(intent: FinancialIntent, digest: string): Promise<ExecutionPlan> {
      if (intent.objective.kind !== "accumulate")
        throw new Error("only swap objectives are supported");
      const { payAsset, buyAsset, amountPerExecution } = intent.objective;
      const req = {
        account: o.account,
        sell: payAsset,
        buy: buyAsset,
        amountIn: amountPerExecution,
        feeLimit: o.feeLimit.toString(),
      };
      let quote = await o.adapter.getQuote({ ...req, slippageBps: o.slippageBps });
      if (o.minOutFloor !== undefined) {
        const out = BigInt(quote.quotedOut);
        if (out < o.minOutFloor)
          throw new Error(`executable output ${out} is below the order floor ${o.minOutFloor}`);
        const room = Number(((out - o.minOutFloor) * 10_000n) / out);
        if (room < o.slippageBps) quote = await o.adapter.getQuote({ ...req, slippageBps: room });
        if (BigInt(quote.minOut) < o.minOutFloor)
          throw new Error("bound minimum output is below the order floor");
      }
      state.quote = quote;
      const tx = await o.adapter.buildTransaction(quote);
      const ctx = await readNativeSwapContext(o.send);
      return {
        intentDigest: digest,
        steps: [
          {
            index: 0,
            action: "swap",
            protocol: o.adapter.descriptor.id,
            target: o.adapter.descriptor.targets[0],
            spendAsset: payAsset,
            spendAmount: quote.amountIn,
            receiveAsset: buyAsset,
            minReceive: quote.minOut,
            feeEstimate: quote.estimatedFee,
            callData: (tx.signingPayload as { payload: { method: string } }).payload.method,
          },
        ],
        material: {
          network: o.network,
          runtimeSpecVersion: ctx.facts.fingerprint.specVersion,
          totalSpend: quote.amountIn,
          quoteObservedAt: Math.floor(quote.createdAt / 1000),
          maxFeeTotal: o.feeLimit.toString(),
        },
      };
    },
    async simulate() {
      const s = await o.adapter.simulateTransaction(q());
      return { ok: s.ok, feeTotal: BigInt(q().estimatedFee), notes: s.notes };
    },
    async policy(_i, plan) {
      const reasons: string[] = [];
      const use = o.registry.canUse(
        o.adapter.descriptor.id,
        o.network,
        "buildTransaction",
        "testnet",
      );
      if (!use.allowed) reasons.push(use.reason ?? "registry refused");
      for (const s of plan.steps)
        if (!o.registry.isTargetAllowed(o.adapter.descriptor.id, o.network, s.target))
          reasons.push(`target ${s.target} not on registry`);
      const native = plan.steps[0]?.spendAsset?.endsWith("/native:0") ?? false;
      if (native && BigInt(plan.material.totalSpend) + o.feeLimit > o.capPlancks)
        reasons.push("spend cap");
      return { allowed: reasons.length === 0, reasons };
    },
    async live() {
      const c = await readNativeSwapContext(o.send);
      return {
        network: o.network,
        runtimeSpecVersion: c.facts.fingerprint.specVersion,
        feeTotal: BigInt(await o.adapter.estimateFees(q())),
      };
    },
    async submit() {
      const tx = await o.adapter.buildTransaction(q());
      const ctx = await readNativeSwapContext(o.send);
      const request = tx.signingPayload as Parameters<typeof verifySignedAgainstRequest>[1];
      const payload = (request as unknown as { payload: Parameters<typeof signBytesOf>[0] })
        .payload;
      const signature = o.sign(signBytesOf(payload, ctx.facts));
      const signed = assembleSignedExtrinsic(payload, signature as `0x${string}`, ctx.facts);
      if (!verifySignedAgainstRequest(signed, request, { facts: ctx.facts }).ok)
        throw new Error("signed bytes do not match the approved swap");
      const sim = await o.adapter.simulateTransaction(q(), signed);
      if (!sim.ok) throw new Error(`signed recheck failed: ${sim.notes.join(", ")}`);
      const dry = await dryRunOne(clientFromSend(o.send), ctx.facts, signed, 0);
      state.signedDryRun = dry.outcome;
      if (dry.outcome !== "ok") throw new Error(`signed dry run: ${dry.detail}`);
      if (!o.broadcast) throw new Error("dry mode: not broadcasting");
      const hash = blake2AsHex(signed, 256);
      const res = await o.send("author_submitExtrinsic", [signed]);
      if (res !== hash) throw new Error("node returned an unexpected hash");
      state.txHash = hash;
      o.log?.("submitted", hash);
      return { txHashes: [hash] };
    },
    async finality(sub) {
      const deadline = Date.now() + 6 * 60_000;
      while (Date.now() < deadline) {
        const v = await o.adapter.verifyOutcome(q(), sub.txHashes[0]);
        state.lastVerification = v;
        if (v.status !== "pending")
          return {
            finalized: v.status === "verified" || v.status === "reverted",
            blockHashes: v.block ? [v.block.hash] : [],
          };
        await new Promise((r) => setTimeout(r, 12_000));
      }
      return { finalized: false, blockHashes: [] };
    },
    async verify() {
      const v = state.lastVerification;
      return {
        verdict:
          v?.status === "verified" ? "verified" : v?.status === "reverted" ? "failed" : "unknown",
        details: [v?.message ?? "no verification"],
      };
    },
  };
  return { stages, state };
}
