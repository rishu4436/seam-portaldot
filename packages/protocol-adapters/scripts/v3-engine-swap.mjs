#!/usr/bin/env node
// SEAM 2.0 end-to-end on the Portaldot V3 TESTNET: a seam.intent/v1 intent runs through the
// Financial Engine (validate -> plan -> simulate -> policy -> approve -> revalidate -> spend ledger
// -> sign -> signed dry run -> submit once -> finality -> verified outcome) with the registry-gated
// native DEX adapter. Testnet only; refuses mainnet. Writes sanitized evidence (no keys/signatures).
//
//   SEAM_SIGNER=<keystore> SEAM_SIGNER_PASSWORD=... node scripts/v3-engine-swap.mjs [--submit]
//     [--asset ID] [--amount BASE_UNITS] [--reverse] [--cap-tpot N]
// Without --submit everything runs except the broadcast (the run ends BLOCKED at submit).
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  assembleSignedExtrinsic,
  clientFromSend,
  createJsonRpcTransport,
  dryRunOne,
  readNativeSwapContext,
  verifySignedAgainstRequest,
  V3_RPC_IDENTITY,
  readAccountReadiness,
} from "@seam/chain";
import { blake2AsHex } from "@polkadot/util-crypto";
import { FinancialEngine, SpendLedger, intentDigest } from "@seam/intents";
import {
  AdapterRegistry,
  NATIVE_ASSET,
  PORTALDOT_V3_TESTNET,
  PortaldotNativeDexAdapter,
  assetKeyFor,
} from "../dist/index.js";
import { signBytesOf } from "@seam/chain";
import { assertNotMainnetUrl, loadSigner, makeGuard } from "../../chain/scripts/seam-run.mjs";

const argv = process.argv.slice(2);
const flag = (n) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : undefined);
const SUBMIT = argv.includes("--submit");
const REVERSE = argv.includes("--reverse");
const RPC = "https://test-node-v3.portaldot.dev";
const ASSET = Number(flag("--asset") ?? 8801000); // DUCAT test pool
const AMOUNT = BigInt(flag("--amount") ?? "5000000000000"); // 0.05 tPOT (14 decimals) or asset units when --reverse
const CAP = BigInt(Math.round(Number(flag("--cap-tpot") ?? 1) * 1e6)) * 10n ** 8n; // spend cap in plancks
const FEE_LIMIT = "10000000000000"; // 0.1 tPOT review limit
const OUT = fileURLToPath(new URL("../../../evidence/testnet-v3/seam2", import.meta.url));
assertNotMainnetUrl(RPC);

const signer = await loadSigner();
if (!signer) {
  console.error("SEAM_SIGNER is not set");
  process.exit(2);
}
const guard = makeGuard(signer.secrets);
const account = signer.addressFor(42);
const send = createJsonRpcTransport(RPC, { timeoutMs: 30_000 });
const adapter = new PortaldotNativeDexAdapter(send);
const now = () => Math.floor(Date.now() / 1000);
const log = (...a) => console.log(new Date().toISOString(), ...a);

// Registry: the adapter may only execute with same-network tx evidence (prior wallet-signed swap).
const registry = new AdapterRegistry();
registry.register(
  {
    adapterId: adapter.descriptor.id,
    network: PORTALDOT_V3_TESTNET,
    networkClass: "testnet",
    targets: adapter.descriptor.targets,
    capabilities: {
      getQuote: {
        state: "READ_ONLY_VERIFIED",
        evidence: [
          {
            kind: "test",
            ref: "packages/protocol-adapters/test/native-dex.live.test.ts",
            network: PORTALDOT_V3_TESTNET,
            recordedAt: "2026-12-06",
          },
        ],
      },
      buildTransaction: {
        state: "TESTNET_VERIFIED",
        evidence: [
          {
            kind: "tx",
            ref: "0x0e366e266ec04746002795021fcdf20549d5067b8d8bc0442ff1056eb287078b",
            network: PORTALDOT_V3_TESTNET,
            recordedAt: "2026-11-06",
          },
        ],
      },
    },
    enabled: true,
  },
  "seam2-script",
);

const ctx0 = await readNativeSwapContext(send);
if (ctx0.facts.fingerprint.genesisHash !== V3_RPC_IDENTITY.genesisHash)
  throw new Error("not the V3 testnet");
const before = await readAccountReadiness(send, ctx0.facts, account, [String(ASSET)]);
const bal = (r) => ({
  free: r.native.known ? r.native.value.free : null,
  asset: r.assets[0]?.balance.known ? r.assets[0].balance.value.balance : null,
});
log("account", account, "before", bal(before));
if (before.native.known && BigInt(before.native.value.free) < CAP + 10n ** 14n)
  throw new Error("balance too low for the cap");

const sell = REVERSE ? assetKeyFor(ASSET) : NATIVE_ASSET;
const buy = REVERSE ? NATIVE_ASSET : assetKeyFor(ASSET);
const created = now();
const intent = {
  version: "seam.intent/v1",
  owner: { account, network: "portaldot-v3-testnet" },
  strategyId: `seam2-v3-${REVERSE ? "reverse" : "forward"}-${created}`,
  network: PORTALDOT_V3_TESTNET,
  allowedAssets: [NATIVE_ASSET, assetKeyFor(ASSET)],
  allowedProtocols: [adapter.descriptor.id],
  objective: {
    kind: "accumulate",
    buyAsset: buy,
    payAsset: sell,
    amountPerExecution: AMOUNT.toString(),
  },
  initialCapital: (AMOUNT * 4n).toString(),
  capitalAsset: sell,
  limits: {
    maxSpendTotal: (AMOUNT * 2n).toString(),
    maxSpendPerExecution: AMOUNT.toString(),
    maxExecutionsPerDay: 2,
    maxSlippageBps: 100,
    maxFeeBps: 300,
    cooldownSeconds: 3600,
  },
  conditions: [],
  schedule: { everySeconds: 86_400 },
  authorization: "explicit-approval",
  createdAt: created - 5,
  expiresAt: created + 86_400,
  revoked: false,
  dependsOn: [],
  expectedOutcome: `Swap ${AMOUNT} base units ${REVERSE ? "of asset " + ASSET + " to tPOT" : "of tPOT to asset " + ASSET} on the V3 testnet native DEX`,
};

let quote;
const evidence = {
  kind: "seam2-engine-swap",
  network: PORTALDOT_V3_TESTNET,
  rpc: RPC,
  account,
  asset: ASSET,
  direction: REVERSE ? "asset->tPOT" : "tPOT->asset",
  startedAt: new Date().toISOString(),
  submit: SUBMIT,
  checks: {},
};

const stages = {
  async plan(_intent, digest) {
    quote = await adapter.getQuote({
      account,
      sell,
      buy,
      amountIn: AMOUNT.toString(),
      slippageBps: 100,
      feeLimit: FEE_LIMIT,
    });
    const tx = await adapter.buildTransaction(quote);
    return {
      intentDigest: digest,
      steps: [
        {
          index: 0,
          action: "swap",
          protocol: adapter.descriptor.id,
          target: adapter.descriptor.targets[0],
          spendAsset: sell,
          spendAmount: quote.amountIn,
          receiveAsset: buy,
          minReceive: quote.minOut,
          feeEstimate: quote.estimatedFee,
          callData: tx.signingPayload.payload.method,
        },
      ],
      material: {
        network: PORTALDOT_V3_TESTNET,
        runtimeSpecVersion: ctx0.facts.fingerprint.specVersion,
        totalSpend: quote.amountIn,
        quoteObservedAt: Math.floor(quote.createdAt / 1000),
        maxFeeTotal: FEE_LIMIT,
      },
    };
  },
  async simulate() {
    const s = await adapter.simulateTransaction(quote);
    return { ok: s.ok, feeTotal: BigInt(quote.estimatedFee), notes: s.notes };
  },
  async policy(_i, plan) {
    const reasons = [];
    const use = registry.canUse(
      adapter.descriptor.id,
      PORTALDOT_V3_TESTNET,
      "buildTransaction",
      "testnet",
    );
    if (!use.allowed) reasons.push(use.reason);
    for (const s of plan.steps)
      if (!registry.isTargetAllowed(adapter.descriptor.id, PORTALDOT_V3_TESTNET, s.target))
        reasons.push(`target ${s.target} not on registry`);
    if (!REVERSE && BigInt(plan.material.totalSpend) + BigInt(FEE_LIMIT) > CAP)
      reasons.push("spend cap");
    return { allowed: reasons.length === 0, reasons };
  },
  async live() {
    const c = await readNativeSwapContext(send);
    return {
      network: PORTALDOT_V3_TESTNET,
      runtimeSpecVersion: c.facts.fingerprint.specVersion,
      feeTotal: BigInt(await adapter.estimateFees(quote)),
    };
  },
  async submit() {
    const tx = await adapter.buildTransaction(quote); // full recheck again right before signing
    const ctx = await readNativeSwapContext(send);
    const request = tx.signingPayload;
    const { signature } = { signature: signer.sign(signBytesOf(request.payload, ctx.facts)) };
    const signed = assembleSignedExtrinsic(request.payload, signature, ctx.facts);
    if (!verifySignedAgainstRequest(signed, request, { facts: ctx.facts }).ok)
      throw new Error("signed bytes do not match the approved swap");
    const sim = await adapter.simulateTransaction(quote, signed);
    if (!sim.ok) throw new Error(`signed recheck failed: ${sim.notes.join(", ")}`);
    const dry = await dryRunOne(clientFromSend(send), ctx.facts, signed, 0);
    evidence.checks.signedDryRun = dry.outcome;
    if (dry.outcome !== "ok") throw new Error(`signed dry run: ${dry.detail}`);
    const hash = blake2AsHex(signed, 256);
    if (!SUBMIT) throw new Error("dry mode: not broadcasting (pass --submit)");
    evidence.txHash = hash;
    const res = await send("author_submitExtrinsic", [signed]);
    if (res !== hash) throw new Error("node returned an unexpected hash");
    log("submitted", hash);
    return { txHashes: [hash] };
  },
  async finality(sub) {
    const deadline = Date.now() + 6 * 60_000;
    while (Date.now() < deadline) {
      const v = await adapter.verifyOutcome(quote, sub.txHashes[0]);
      evidence.lastVerification = v;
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
    const v = evidence.lastVerification;
    return {
      verdict:
        v?.status === "verified" ? "verified" : v?.status === "reverted" ? "failed" : "unknown",
      details: [v?.message ?? "no verification"],
    };
  },
};

const engine = new FinancialEngine({
  stages,
  ledger: new SpendLedger(),
  now,
  approvalTtlSeconds: 300,
  maxQuoteAgeSeconds: 110,
});
const run = await engine.run(`run-${created}`, intent, async (plan) =>
  engine.approvalFor(plan, account),
);
log("final state", run.state, run.problems);

// Free negative checks on the same live quote (nothing is signed): stale quote and tampered quote.
if (quote) {
  for (const [name, fn] of [
    ["staleQuoteRejected", () => adapter.buildTransaction(quote, quote.expiresAt + 1)],
    ["tamperedQuoteRejected", () => adapter.buildTransaction({ ...quote, minOut: "0" })],
  ]) {
    try {
      await fn();
      evidence.checks[name] = false;
    } catch (e) {
      evidence.checks[name] = e.errorClass ?? e.message;
    }
  }
}
// Policy block: the same intent with a per-execution cap below the amount never reaches signing.
const blocked = await new FinancialEngine({ stages, ledger: new SpendLedger(), now }).run(
  `blocked-${created}`,
  {
    ...intent,
    objective: { ...intent.objective, amountPerExecution: "1" },
    limits: { ...intent.limits, maxSpendPerExecution: "1", maxSpendTotal: "1" },
  },
  async (p) => engine.approvalFor(p, account),
);
evidence.checks.overCapPlanBlocked = { state: blocked.state, problems: blocked.problems };

const after = await readAccountReadiness(send, (await readNativeSwapContext(send)).facts, account, [
  String(ASSET),
]);
Object.assign(evidence, {
  finishedAt: new Date().toISOString(),
  intentDigest: intentDigest(
    run.intentDigest ? (await import("@seam/intents")).validateIntent(intent).intent : intent,
  ),
  planDigest: run.planDigest,
  state: run.state,
  problems: run.problems,
  events: run.events,
  quote: quote && {
    quoteId: quote.quoteId,
    amountIn: quote.amountIn,
    quotedOut: quote.quotedOut,
    minOut: quote.minOut,
    estimatedFee: quote.estimatedFee,
    createdAt: quote.createdAt,
    expiresAt: quote.expiresAt,
  },
  balances: { before: bal(before), after: bal(after) },
  explorer: evidence.txHash
    ? `https://node-console.portaldot.dev/#/explorer/query/${evidence.lastVerification?.block?.hash ?? ""}`
    : undefined,
  registryAudit: registry
    .history()
    .map(({ seq, action, adapterId, detail, hash }) => ({ seq, action, adapterId, detail, hash })),
});
mkdirSync(OUT, { recursive: true });
const file = `${OUT}/engine-swap-${REVERSE ? "reverse" : "forward"}-${created}.json`;
writeFileSync(file, guard(evidence));
log("evidence", file);
process.exit(
  run.state === "SUCCEEDED" || (!SUBMIT && run.problems.some((p) => p.includes("dry mode")))
    ? 0
    : 1,
);
