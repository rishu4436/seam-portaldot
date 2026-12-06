#!/usr/bin/env node
// SEAM 2.0 Shield + Liquidity on the Portaldot V3 TESTNET. Every transaction is decoded back from
// its SCALE bytes and analyzed by @seam/shield before signing; blocked plans are never signed.
//   1. unlimited approval            -> Shield BLOCKS, nothing signed
//   2. Assets.approve_transfer        -> approval discovered on chain (amount + deposit)
//   3. Assets.cancel_approval         -> approval gone, deposit released
//   4. AssetConversion.add_liquidity  -> LP position read back by the portfolio reader
//   5. AssetConversion.remove_liquidity -> LP position gone, underlying returned
// Each signed call: SEAM signing request -> signer closure -> assemble (verifies signature) ->
// signed dry run -> spend-cap check -> submit -> finality. Testnet only; refuses mainnet.
//   SEAM_SIGNER=<keystore> SEAM_SIGNER_PASSWORD=... node scripts/v3-shield-liquidity.mjs [--submit]
//     [--asset 8801000] [--native 5000000000000] [--cap-tpot 2]
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { mnemonicGenerate, cryptoWaitReady } from "@polkadot/util-crypto";
import { Keyring } from "@polkadot/keyring";
import {
  createJsonRpcTransport,
  discover,
  readNativeSwapContext,
  readAccountReadiness,
  V3_RPC_IDENTITY,
} from "@seam/chain";
import { analyzeTransaction } from "@seam/shield";
import { decodeCallForShield, discoverAssetApprovals, readV3Portfolio } from "../dist/index.js";
import {
  assertNotMainnetUrl,
  loadSigner,
  makeGuard,
  payloadSigner,
  sendThroughSeamSigning,
} from "../../chain/scripts/seam-run.mjs";
import { encodeCall } from "../../chain/scripts/devnode/lib.mjs";
import { httpRpcClient } from "../../chain/scripts/http-rpc-client.mjs";

const argv = process.argv.slice(2);
const flag = (n) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : undefined);
const SUBMIT = argv.includes("--submit");
const HTTP = "https://test-node-v3.portaldot.dev";
const ASSET = Number(flag("--asset") ?? 8801000);
const NATIVE_IN = BigInt(flag("--native") ?? "5000000000000"); // 0.05 tPOT
const CAP = BigInt(Math.round(Number(flag("--cap-tpot") ?? 2) * 1e6)) * 10n ** 8n;
const FEE_LIMIT = 10n ** 13n; // 0.1 tPOT per transaction
const EXPLORER = "https://node-console.portaldot.dev/#/explorer/query/";
const OUT = fileURLToPath(new URL("../../../evidence/testnet-v3/seam2", import.meta.url));
assertNotMainnetUrl(HTTP);

const signer = await loadSigner();
if (!signer) {
  console.error("SEAM_SIGNER is not set");
  process.exit(2);
}
const guard = makeGuard(signer.secrets);
const me = signer.addressFor(42);
const send = createJsonRpcTransport(HTTP, { timeoutMs: 30_000 });
const endpoint = httpRpcClient(HTTP);
const facts = await discover(endpoint);
if (facts.fingerprint.genesisHash !== V3_RPC_IDENTITY.genesisHash)
  throw new Error("not V3 testnet");
const signPayload = payloadSigner(signer, facts);
const log = (...a) => console.log(new Date().toISOString(), ...a);

// A fresh delegate: only its public address is used; the generated phrase is discarded.
await cryptoWaitReady();
const delegate = new Keyring({ type: "sr25519", ss58Format: 42 }).addFromUri(
  mnemonicGenerate(),
).address;

const balances = async () => {
  const ctx = await readNativeSwapContext(send);
  const r = await readAccountReadiness(send, ctx.facts, me, [String(ASSET)]);
  return {
    block: ctx.block.number,
    free: BigInt(r.native.value.free),
    reserved: BigInt(r.native.value.reserved),
    asset: BigInt(r.assets[0].balance.value.balance),
  };
};
const baseline = await balances();
log("account", me, "baseline", baseline);

const record = {
  kind: "seam2-shield-liquidity",
  network: {
    chain: "Portaldot V3 testnet",
    genesis: facts.fingerprint.genesisHash,
    specName: facts.fingerprint.specName,
    specVersion: facts.fingerprint.specVersion,
  },
  account: me,
  delegate,
  asset: ASSET,
  startedAt: new Date().toISOString(),
  submit: SUBMIT,
  capPlancks: CAP,
  baseline,
  steps: [],
};

const shieldCtx = (fee, over = {}) => ({
  signer: me,
  chain: {
    genesisHash: facts.fingerprint.genesisHash,
    specName: facts.fingerprint.specName,
    specVersion: facts.fingerprint.specVersion,
  },
  expected: {
    genesisHash: V3_RPC_IDENTITY.genesisHash,
    specName: "portaldot-v3",
    specVersion: 3002,
  },
  balances: over.balances,
  fee: { estimate: fee, limit: FEE_LIMIT },
  nowSeconds: Math.floor(Date.now() / 1000),
  allow: { delegates: over.delegates ?? [] },
});

async function step(name, callHex, { expectBlock = false, acknowledge = [] } = {}) {
  const now = await balances();
  const decoded = decodeCallForShield(facts, callHex);
  const analysis = analyzeTransaction(
    [decoded],
    shieldCtx(FEE_LIMIT / 10n, { balances: { native: now.free, [`asset:${ASSET}`]: now.asset } }),
  );
  const unacked = analysis.findings.filter(
    (f) => f.severity === "warning" && !acknowledge.includes(f.code),
  );
  const entry = {
    name,
    call: decoded,
    shield: {
      decision: analysis.decision,
      findings: analysis.findings,
      purpose: analysis.effects.map((e) => e.purpose),
    },
    before: now,
  };
  record.steps.push(entry);
  log(name, "shield:", analysis.decision, analysis.findings.map((f) => f.code).join(",") || "-");
  if (analysis.decision === "block" || unacked.length) {
    entry.result = {
      signed: false,
      reason: analysis.decision === "block" ? "blocked by Shield" : "unacknowledged warnings",
    };
    if (!expectBlock) throw new Error(`${name}: ${entry.result.reason}`);
    return entry;
  }
  if (expectBlock) throw new Error(`${name}: expected Shield to block`);
  const spent = baseline.free - now.free;
  if (spent + FEE_LIMIT + (analysis.totals.spends.native ?? 0n) > CAP)
    throw new Error(`${name}: spend cap would be exceeded`);
  if (!SUBMIT) {
    entry.result = { signed: false, reason: "dry mode (pass --submit)" };
    return entry;
  }
  const res = await sendThroughSeamSigning({ endpoint, facts, signPayload, address: me, callHex });
  entry.result = { ...res, explorer: res.block?.hash ? EXPLORER + res.block.hash : undefined };
  if (!res.success)
    throw new Error(
      `${name} failed: ${JSON.stringify(res.refused ?? res.dispatchError ?? res.error)}`,
    );
  log(name, "tx", res.txHash, "block", res.block?.number);
  entry.after = await balances();
  return entry;
}

const save = () => {
  mkdirSync(OUT, { recursive: true });
  const file = `${OUT}/shield-liquidity-${SUBMIT ? "" : "dry-"}${Math.floor(Date.now() / 1000)}.json`;
  writeFileSync(file, guard(record));
  log("evidence", file);
};

try {
  const U128_MAX = (2n ** 128n - 1n).toString();
  // 1. Unlimited approval: must be blocked before signing.
  await step(
    "unlimited-approval",
    encodeCall(facts, "Assets", "approve_transfer", [ASSET, { Id: delegate }, U128_MAX]),
    { expectBlock: true },
  );

  // 2. Bounded approval (1 DUCAT-unit-scale amount) to the fresh delegate; Shield warns (unknown spender).
  const allowance = 10n ** 10n;
  await step(
    "approve-transfer",
    encodeCall(facts, "Assets", "approve_transfer", [ASSET, { Id: delegate }, allowance]),
    { acknowledge: ["UNKNOWN_DELEGATE"] },
  );
  if (SUBMIT) {
    const found = await discoverAssetApprovals(send, me, [ASSET]);
    const mine = found.approvals.filter((a) => a.delegate === delegate);
    record.steps.at(-1).verification = {
      block: found.block.number,
      approvals: mine,
      ok: mine.length === 1 && mine[0].amount === allowance,
    };
    if (!record.steps.at(-1).verification.ok) throw new Error("approval not found on chain");
  }

  // 3. Revoke it.
  await step(
    "cancel-approval",
    encodeCall(facts, "Assets", "cancel_approval", [ASSET, { Id: delegate }]),
  );
  if (SUBMIT) {
    const found = await discoverAssetApprovals(send, me, [ASSET]);
    const left = found.approvals.filter((a) => a.delegate === delegate);
    record.steps.at(-1).verification = {
      block: found.block.number,
      remaining: left,
      ok: left.length === 0,
    };
    if (left.length) throw new Error("approval still present");
  }

  // 4. Add liquidity at the current pool ratio (+1% asset headroom, 1% minimums).
  const pf0 = await readV3Portfolio(send, me);
  const ctx = await readNativeSwapContext(send);
  const { discoverNativePools } = await import("@seam/chain");
  const pool = (await discoverNativePools(send, ctx)).find((p) => p.assetId === ASSET);
  const assetIn =
    (NATIVE_IN * BigInt(pool.assetReserve) * 101n) / (BigInt(pool.nativeReserve) * 100n);
  const assetExact = (NATIVE_IN * BigInt(pool.assetReserve)) / BigInt(pool.nativeReserve);
  record.pool = pool;
  record.lpBefore = pf0.lpPositions;
  await step(
    "add-liquidity",
    encodeCall(facts, "AssetConversion", "add_liquidity", [
      { Native: null },
      { WithId: ASSET },
      NATIVE_IN,
      assetIn,
      (NATIVE_IN * 99n) / 100n,
      (assetExact * 99n) / 100n,
      me,
    ]),
  );
  let lp;
  if (SUBMIT) {
    const pf1 = await readV3Portfolio(send, me);
    lp = pf1.lpPositions.find((l) => l.assetId === ASSET);
    record.steps.at(-1).verification = {
      block: pf1.block.number,
      lpPosition: lp,
      valuationTpotWad: pf1.valuation.grossAssetsWad,
      incomplete: pf1.incomplete,
      ok: !!lp && lp.balance > 0n,
    };
    if (!lp) throw new Error("LP position not found");
  }

  // 5. Remove all of it with 2% minimums on the expected underlying.
  if (SUBMIT) {
    await step(
      "remove-liquidity",
      encodeCall(facts, "AssetConversion", "remove_liquidity", [
        { Native: null },
        { WithId: ASSET },
        lp.balance,
        (lp.nativeAmount * 98n) / 100n,
        (lp.assetAmount * 98n) / 100n,
        me,
      ]),
    );
    const pf2 = await readV3Portfolio(send, me);
    const left = pf2.lpPositions.find((l) => l.assetId === ASSET);
    record.steps.at(-1).verification = {
      block: pf2.block.number,
      lpPosition: left ?? null,
      ok: !left,
    };
  }
  record.final = await balances();
  record.netChange = {
    free: record.final.free - baseline.free,
    reserved: record.final.reserved - baseline.reserved,
    asset: record.final.asset - baseline.asset,
  };
  record.finishedAt = new Date().toISOString();
  record.ok = true;
} catch (e) {
  record.error = e.message;
  record.ok = false;
  log("ERROR", e.message);
} finally {
  save();
}
