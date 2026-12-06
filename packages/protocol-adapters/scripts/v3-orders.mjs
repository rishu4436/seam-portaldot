#!/usr/bin/env node
// SEAM 2.0 advanced orders on the Portaldot V3 TESTNET, run by the worker's OrderKeeper.
//   A. keeper limit buy whose limit is above the live executable price -> fills through the
//      Financial Engine; the bound minimum output is derived from the limit price
//   B. keeper limit buy far below the price -> stays open, nothing signed
//   C. alert-only take-profit that is reached -> notification only, nothing signed
//   D. keeper stop-loss far below the price -> stays open
// Testnet only; refuses mainnet. Sanitized evidence only.
//   SEAM_SIGNER=<keystore> SEAM_SIGNER_PASSWORD=... node scripts/v3-orders.mjs [--submit] [--amount 3000000000000]
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createJsonRpcTransport,
  readNativeSwapContext,
  readAccountReadiness,
  V3_RPC_IDENTITY,
} from "@seam/chain";
import { FinancialEngine, SpendLedger, minOutFor, orderFillIntent } from "@seam/intents";
import { OrderKeeper } from "@seam/worker";
import {
  AdapterRegistry,
  NATIVE_ASSET,
  PORTALDOT_V3_TESTNET,
  PortaldotNativeDexAdapter,
  assetKeyFor,
  nativeDexStages,
} from "../dist/index.js";
import { assertNotMainnetUrl, loadSigner, makeGuard } from "../../chain/scripts/seam-run.mjs";

const argv = process.argv.slice(2);
const flag = (n) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : undefined);
const SUBMIT = argv.includes("--submit");
const RPC = "https://test-node-v3.portaldot.dev";
const ASSET = 8801000;
const ASSET_DEC = 10;
const AMOUNT = BigInt(flag("--amount") ?? "3000000000000"); // 0.03 tPOT
const CAP = 2n * 10n ** 13n + AMOUNT; // amount + 0.2 tPOT
const FEE_LIMIT = 10n ** 13n;
const W = 10n ** 18n;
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
const log = (...a) => console.log(new Date().toISOString(), ...a);
const nowS = () => Math.floor(Date.now() / 1000);

const ctx0 = await readNativeSwapContext(send);
if (ctx0.facts.fingerprint.genesisHash !== V3_RPC_IDENTITY.genesisHash)
  throw new Error("not V3 testnet");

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
            ref: "0x50418d2f9440de7c8f2b6a39ac42db4b14d6b8e3e061339000f667446de69a60",
            network: PORTALDOT_V3_TESTNET,
            recordedAt: "2026-12-06",
          },
        ],
      },
    },
    enabled: true,
  },
  "seam2-orders",
);

// Executable price for an order's size, quote (tPOT) per base (DUCAT), WAD.
async function observe(order) {
  const buy = order.kind === "limit" && order.side === "buy";
  const amountIn = order.amountIn ?? order.totalIn;
  const q = await adapter.getQuote({
    account,
    sell: buy ? NATIVE_ASSET : assetKeyFor(ASSET),
    buy: buy ? assetKeyFor(ASSET) : NATIVE_ASSET,
    amountIn: amountIn.toString(),
    slippageBps: 100,
    feeLimit: FEE_LIMIT.toString(),
  });
  const tpot = buy ? BigInt(q.amountIn) : BigInt(q.quotedOut);
  const ducat = buy ? BigInt(q.quotedOut) : BigInt(q.amountIn);
  return {
    priceWad: (tpot * W * 10n ** BigInt(ASSET_DEC)) / (ducat * 10n ** 14n),
    observedAt: nowS(),
    source: `native DEX executable quote ${q.quoteId}`,
  };
}

const record = {
  kind: "seam2-advanced-orders",
  network: PORTALDOT_V3_TESTNET,
  account,
  asset: ASSET,
  submit: SUBMIT,
  startedAt: new Date().toISOString(),
  orders: [],
  checks: [],
  fills: {},
};
const ledger = new SpendLedger();
const events = [];

const keeper = new OrderKeeper({
  path: join(mkdtempSync(join(tmpdir(), "seam-orders-")), "orders.json"),
  observe,
  notify: (e) => events.push(e),
  execute: async (order, decision, runId) => {
    const floor = minOutFor(
      decision.side,
      decision.amountIn,
      decision.worstPriceWad,
      ASSET_DEC,
      14,
    );
    const { stages, state } = nativeDexStages({
      adapter,
      registry,
      network: PORTALDOT_V3_TESTNET,
      send,
      account,
      sign: (bytes) => signer.sign(bytes),
      broadcast: SUBMIT,
      feeLimit: FEE_LIMIT,
      capPlancks: CAP,
      slippageBps: order.maxSlippageBps,
      minOutFloor: floor,
      log,
    });
    const engine = new FinancialEngine({
      stages,
      ledger,
      now: nowS,
      approvalTtlSeconds: 300,
      maxQuoteAgeSeconds: 110,
    });
    const intent = orderFillIntent(order, decision, {
      account,
      ownerNetwork: "portaldot-v3-testnet",
      network: PORTALDOT_V3_TESTNET,
      protocol: adapter.descriptor.id,
      baseAssetKey: assetKeyFor(ASSET),
      quoteAssetKey: NATIVE_ASSET,
      nowSeconds: nowS(),
    });
    const run = await engine.run(runId, intent, async (plan) => engine.approvalFor(plan, account));
    record.fills[order.id] = {
      runId,
      state: run.state,
      problems: run.problems,
      events: run.events,
      minOutFloor: floor,
      quote: state.quote && {
        quoteId: state.quote.quoteId,
        amountIn: state.quote.amountIn,
        quotedOut: state.quote.quotedOut,
        minOut: state.quote.minOut,
        slippageBps: state.quote.slippageBps,
      },
      signedDryRun: state.signedDryRun,
      txHash: state.txHash,
      verification: state.lastVerification,
    };
    return run;
  },
});

const bal = async () => {
  const c = await readNativeSwapContext(send);
  const r = await readAccountReadiness(send, c.facts, account, [String(ASSET)]);
  return {
    block: c.block.number,
    free: r.native.value.free,
    asset: r.assets[0].balance.value.balance,
  };
};
try {
  record.before = await bal();
  const p = (await observe({ kind: "limit", side: "buy", amountIn: AMOUNT })).priceWad;
  const sp = (await observe({ kind: "stop-loss", amountIn: 10n ** 11n })).priceWad;
  record.pricesAtStart = { buyPriceWad: p, sellPriceWad: sp };
  const t = nowS();
  const common = {
    owner: account,
    base: assetKeyFor(ASSET),
    quote: NATIVE_ASSET,
    createdAt: t - 5,
    expiresAt: t + 3600,
    maxSlippageBps: 100,
  };
  const orders = [
    {
      ...common,
      id: `A-limit-buy-${t}`,
      execution: "keeper",
      kind: "limit",
      side: "buy",
      limitPriceWad: (p * 102n) / 100n,
      amountIn: AMOUNT,
    },
    {
      ...common,
      id: `B-limit-buy-low-${t}`,
      execution: "keeper",
      kind: "limit",
      side: "buy",
      limitPriceWad: p / 2n,
      amountIn: AMOUNT,
    },
    {
      ...common,
      id: `C-alert-tp-${t}`,
      execution: "alert",
      kind: "take-profit",
      targetPriceWad: (sp * 90n) / 100n,
      amountIn: 10n ** 11n,
    },
    {
      ...common,
      id: `D-stop-loss-${t}`,
      execution: "keeper",
      kind: "stop-loss",
      stopPriceWad: sp / 2n,
      amountIn: 10n ** 11n,
    },
  ];
  for (const o of orders) keeper.place(o);
  record.orders = orders;
  for (let i = 0; i < 2; i += 1) {
    const results = await keeper.checkAll();
    record.checks.push({ round: i + 1, at: new Date().toISOString(), results });
    log(
      "round",
      i + 1,
      results
        .map((r) => `${r.orderId}:${r.decision}${r.runState ? "/" + r.runState : ""}`)
        .join(" "),
    );
  }
  record.finalStates = Object.fromEntries(orders.map((o) => [o.id, keeper.get(o.id).state]));
  record.notifications = events.map(({ title, detail, severity, subject }) => ({
    title,
    detail,
    severity,
    subject,
  }));
  record.after = await bal();
  record.ok = true;
} catch (e) {
  record.ok = false;
  record.error = e.message;
  log("ERROR", e.message);
} finally {
  mkdirSync(OUT, { recursive: true });
  const file = `${OUT}/orders-${SUBMIT ? "" : "dry-"}${nowS()}.json`;
  writeFileSync(file, guard(record));
  log("evidence", file);
}
