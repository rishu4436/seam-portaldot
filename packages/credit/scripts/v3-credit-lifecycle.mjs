#!/usr/bin/env node
// SEAM P2P credit on the Portaldot V3 TESTNET: deploy + full loan lifecycles with two independent parties.
//   borrower = the SEAM test wallet (sr25519), every call through SEAM's engine:
//              compile (revive.call / revive.instantiate_with_code) -> preflight -> policy -> approve -> sign ->
//              submit gate (fresh fingerprint + signed dry run) -> submit -> finalized receipt
//   lender   = a separate, box-local EVM key (secp256k1) using the Ethereum JSON-RPC like MetaMask would
// Settlement assets are Assets-pallet TEST assets (no monetary value) through the Revive ERC-20 precompile.
// Testnet only; refuses mainnet. Evidence holds public data only (addresses, hashes, balances).
//
//   SEAM_SIGNER=<keystore> SEAM_SIGNER_PASSWORD=... node scripts/v3-credit-lifecycle.mjs --phase P [--submit]
//   P: status | simulate | setup | deploy | request | offer | cancel
//   Without --submit nothing is sent (status/cost preview only).
//   --cap-tpot N  stop if this script's total spend (borrower free+reserved drop + lender funding) would pass N (default 200)
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { hexToU8a } from "@polkadot/util";
import { keccakAsHex } from "@polkadot/util-crypto";
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  encodeFunctionData,
  http,
  keccak256,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  discover,
  decodeRuntime,
  storageKey,
  withClient,
  readInclusion,
} from "../../chain/dist/index.js";
import {
  assertNotMainnetUrl,
  assertNotMainnetFacts,
  loadSigner,
  payloadSigner,
  makeGuard,
  makeSaver,
  sendThroughSeamSigning,
} from "../../chain/scripts/seam-run.mjs";
import { runFlow } from "../../chain/scripts/devnode/flow.mjs";
import { encodeCall } from "../../chain/scripts/devnode/lib.mjs";
import { httpRpcClient } from "../../chain/scripts/http-rpc-client.mjs";
import { compile } from "@seam/compiler";
import { evaluatePolicy, portaldotPolicy } from "@seam/policy";
import { createPortaldotAdapter } from "../../chain/dist/index.js";
import {
  CREDIT_BUILD,
  CreditReader,
  assetAbi,
  assetPrecompileAddress,
  creditCalldata,
  creditFailCode,
  decodeCreditEvent,
} from "../dist/index.js";

const argv = process.argv.slice(2);
const flag = (n) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : undefined);
const SUBMIT = argv.includes("--submit");
const PHASE = flag("--phase") ?? "status";
const HTTP_URL = "https://test-node-v3.portaldot.dev";
const EVM_URL = "https://test-evm-rpc-v3.portaldot.dev";
const UNIT = 10n ** 14n;
const CAP = BigInt(Math.round(Number(flag("--cap-tpot") ?? 200) * 1e6)) * (UNIT / 1_000_000n);
const OUT = fileURLToPath(new URL("../../../evidence/testnet-v3/seam2", import.meta.url));
const STATE = `${OUT}/credit-state.json`;
const LENDER_KEY =
  process.env.SEAM_CREDIT_LENDER_KEY_FILE ?? "/home/box/secrets/seam-credit-lender-evm.json";
const PRINCIPAL_ASSET = 806707; // created by this wallet on 2026-10-19 (evidence/testnet-v3/runs/assets-create-*)
const COLLATERAL_ASSET = 806708; // created by phase setup
const EXPLORER = "https://node-console.portaldot.dev";
assertNotMainnetUrl(HTTP_URL);
assertNotMainnetUrl(EVM_URL);

const fmt = (p) => {
  const n = BigInt(p);
  const a = n < 0n ? -n : n;
  return `${n < 0n ? "-" : ""}${a / UNIT}.${(a % UNIT).toString().padStart(14, "0").replace(/0+$/, "") || "0"}`;
};
const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function retry(fn, tries = 6) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      if (e?.code === "RUNTIME_CHANGED") throw e;
      await sleep(2500);
    }
  }
  throw last;
}

const signer = await loadSigner();
if (!signer) {
  console.error("SEAM_SIGNER is not set");
  process.exit(2);
}
const RPC = httpRpcClient(HTTP_URL);
const facts = await retry(() => discover(RPC));
assertNotMainnetFacts(facts);
const ADDRESS = signer.addressFor(facts.fingerprint.ss58Prefix);
const dec = decodeRuntime(facts);
const q = dec.decorated().query;

// ---------------------------------------------------------------- lender key (box-local, never printed or committed)
function lenderKey() {
  if (!existsSync(LENDER_KEY)) {
    if (!SUBMIT) return null;
    writeFileSync(
      LENDER_KEY,
      JSON.stringify({
        purpose: "SEAM credit V3 testnet lender (test only)",
        privateKey: generatePrivateKey(),
      }),
    );
    chmodSync(LENDER_KEY, 0o600);
  }
  return JSON.parse(readFileSync(LENDER_KEY, "utf8")).privateKey;
}
const lenderPk = lenderKey();
const lender = lenderPk ? privateKeyToAccount(lenderPk) : null;
const guard = makeGuard([...signer.secrets, ...(lenderPk ? [lenderPk, lenderPk.slice(2)] : [])]);
const save = makeSaver(OUT, guard);
const fallbackAccount = (h160) => `${h160.toLowerCase()}${"ee".repeat(12)}`;

const v3 = defineChain({
  id: 420420777,
  name: "Portaldot V3 testnet",
  nativeCurrency: { name: "tPOT", symbol: "tPOT", decimals: 18 },
  rpcUrls: { default: { http: [EVM_URL] } },
});
const evm = createPublicClient({ chain: v3, transport: http(EVM_URL, { timeout: 60_000 }) });
if ((await evm.getChainId()) !== 420420777) throw new Error("EVM RPC is not V3 testnet");

// ---------------------------------------------------------------- state + chain reads
const state = existsSync(STATE)
  ? JSON.parse(readFileSync(STATE, "utf8"))
  : { kind: "seam2-credit-state", runs: [] };
const saveState = () => {
  mkdirSync(OUT, { recursive: true });
  writeFileSync(STATE, guard(state));
};
async function readStorage(entry, ...keys) {
  return retry(() =>
    withClient(RPC, async (c) => {
      const v = await c.send("state_getStorage", [storageKey(entry, ...keys)]);
      if (!v) return null;
      const t = dec.registry.lookup.getTypeDef(
        entry.meta.type.isMap ? entry.meta.type.asMap.value : entry.meta.type.asPlain,
      ).type;
      return dec.registry.createType(t, hexToU8a(v)).toJSON();
    }),
  );
}
async function native(addr) {
  const a = await readStorage(q.system.account, addr);
  return { free: BigInt(a?.data?.free ?? 0), reserved: BigInt(a?.data?.reserved ?? 0) };
}
const assetExists = async (id) => (await readStorage(q.assets.asset, id)) !== null;
async function assetBal(id, who) {
  const a = await readStorage(q.assets.account, id, who);
  return BigInt(a?.balance ?? 0);
}
async function finalizedNumber() {
  return retry(() =>
    withClient(RPC, async (c) => {
      const f = await c.send("chain_getFinalizedHead", []);
      return parseInt((await c.send("chain_getHeader", [f])).number, 16);
    }),
  );
}
const signerH160 =
  keccakAsHex(signer.publicKey).slice(0, 2) + keccakAsHex(signer.publicKey).slice(26);

async function snapshot() {
  const me = await native(ADDRESS);
  const out = {
    finalizedBlock: await finalizedNumber(),
    borrower: { address: ADDRESS, h160: signerH160, free: me.free, reserved: me.reserved },
    assets: {},
  };
  const who = { borrower: ADDRESS };
  if (lender) {
    const ln = await native(fallbackAccount(lender.address));
    out.lender = {
      h160: lender.address,
      accountId32: fallbackAccount(lender.address),
      free: ln.free,
      reserved: ln.reserved,
    };
    who.lender = fallbackAccount(lender.address);
  }
  if (state.credit) who.credit = fallbackAccount(state.credit);
  for (const id of [PRINCIPAL_ASSET, COLLATERAL_ASSET])
    for (const [k, a] of Object.entries(who)) out.assets[`${id}:${k}`] = await assetBal(id, a);
  return out;
}

// Spend = borrower (free+reserved) drop since baseline + native sent to the lender, minus what the lender sends back.
async function budget() {
  const me = await native(ADDRESS);
  if (!state.baseline) {
    state.baseline = { total: (me.free + me.reserved).toString(), at: new Date().toISOString() };
    saveState();
  }
  const spent = BigInt(state.baseline.total) - (me.free + me.reserved);
  return { spent, left: CAP - spent };
}
async function requireBudget(need, what) {
  const b = await budget();
  log(`budget: spent ${fmt(b.spent)} tPOT of cap ${fmt(CAP)}; ${what} needs up to ${fmt(need)}`);
  if (b.spent + need > CAP) throw new Error(`STOP: ${what} would exceed the ${fmt(CAP)} tPOT cap`);
}

// ---------------------------------------------------------------- borrower path: SEAM engine
const env = {
  endpoint: RPC,
  blockTimeMs: 6000,
  declaredToken: {
    tokenSymbol: facts.fingerprint.tokenSymbol,
    tokenDecimals: facts.fingerprint.tokenDecimals,
  },
};

async function seamRevive({ label, contract, data, storageDepositLimit, policyOverrides = {} }) {
  const f = await retry(() => discover(RPC));
  const manifest = {
    version: 1,
    chain: { genesisHash: f.fingerprint.genesisHash, specVersion: f.fingerprint.specVersion },
    signer: { type: "ss58", value: ADDRESS },
    actions: [
      {
        id: label,
        kind: "revive.call",
        args: {
          contract,
          value: "0",
          data,
          gasLimit: "60000000000",
          proofSize: "1500000",
          storageDepositLimit: storageDepositLimit.toString(),
        },
      },
    ],
  };
  const policy = portaldotPolicy({
    allowedAssets: [],
    allowedContracts: [contract],
    allowedSelectors: { [contract]: [data.slice(0, 10)] },
    allowedRecipients: [ADDRESS],
    maxNativeValue: "0",
    maxGasLimit: "100000000000",
    maxProofSize: "3000000",
    allowedModes: ["sequential"],
    ...policyOverrides,
  });
  if (!SUBMIT) {
    const plan = compile(manifest, f, {});
    const adapter = createPortaldotAdapter(RPC, { facts: f, blockTimeMs: 6000 });
    const { preflight } = await retry(() => adapter.preflight(plan));
    const pr = evaluatePolicy({ policy, plan, facts: f, preflight, manifest });
    return {
      dryOnly: true,
      allowed: pr.allowed,
      blocks: pr.rules.filter((r) => r.outcome !== "pass"),
    };
  }
  const before = await snapshot();
  const r = await runFlow({
    facts: f,
    manifest,
    policy,
    signPayload: payloadSigner(signer, f),
    env,
    atomic: false,
  });
  const st = r.run?.receipt?.steps?.[0];
  let inc;
  if (st?.txHash && st.block?.hash)
    inc = await retry(() => readInclusion(RPC, st.block.hash, st.txHash, f)).catch((e) => ({
      error: String(e.message),
    }));
  const emitted = (inc?.events ?? []).filter(
    (e) => e.pallet === "Revive" && e.name === "ContractEmitted",
  );
  const decoded = emitted
    .map((e) => {
      let topics = e.args[2];
      try {
        topics = typeof topics === "string" ? JSON.parse(topics) : topics;
      } catch {
        topics = [];
      }
      return e.args[0]?.toLowerCase() === state.credit?.toLowerCase()
        ? decodeCreditEvent(topics, e.args[1])
        : null;
    })
    .filter(Boolean);
  const rec = {
    label,
    path: "SEAM engine (sr25519 signer, Substrate Revive.call)",
    stage: r.stage ?? r.run?.stage,
    policyAllowed: r.policyResult?.allowed,
    policyBlocks: r.policyResult?.rules?.filter((x) => x.outcome === "block"),
    result: r.run?.receipt?.result,
    reason: r.run?.reason,
    txHash: st?.txHash,
    block: st?.block,
    stepStatus: st?.status,
    verification: st?.verification,
    events: (inc?.events ?? []).map((e) => `${e.pallet}.${e.name}(${e.args.join(", ")})`),
    creditEvents: decoded,
    success: inc?.success === true,
    before,
  };
  log(
    `${label}: ${rec.result ?? rec.stage} tx ${rec.txHash} #${rec.block?.number} success=${rec.success}`,
  );
  if (!rec.success)
    throw Object.assign(
      new Error(
        `${label} did not succeed: ${JSON.stringify({ stage: rec.stage, reason: rec.reason, blocks: rec.policyBlocks, dispatch: inc?.dispatchError })}`,
      ),
      { rec },
    );
  return rec;
}

// ---------------------------------------------------------------- lender path: Ethereum JSON-RPC
const lenderWallet = lender
  ? createWalletClient({
      account: lender,
      chain: v3,
      transport: http(EVM_URL, { timeout: 120_000 }),
    })
  : null;
async function evmSend({ label, to, data }) {
  if (!SUBMIT) throw new Error("evmSend needs --submit");
  const before = await snapshot();
  const gasPrice = await evm.getGasPrice();
  const gas = await evm.estimateGas({ account: lender.address, to, data });
  const bal = await evm.getBalance({ address: lender.address });
  const ceiling = gas * gasPrice;
  log(`${label}: EVM gas ${gas} x ${gasPrice} = ceiling ${ceiling} wei (lender has ${bal})`);
  if (ceiling > bal)
    throw new Error(`${label}: lender balance ${bal} below fee ceiling ${ceiling}`);
  const hash = await lenderWallet.sendTransaction({ to, data, gas, gasPrice, type: "legacy" });
  const receipt = await evm.waitForTransactionReceipt({
    hash,
    timeout: 180_000,
    pollingInterval: 3000,
  });
  for (let i = 0; i < 60 && (await finalizedNumber()) < Number(receipt.blockNumber); i++)
    await sleep(3000);
  const fin = await finalizedNumber();
  const creditEvents = receipt.logs
    .filter((l) => l.address.toLowerCase() === state.credit?.toLowerCase())
    .map((l) => decodeCreditEvent(l.topics, l.data))
    .filter(Boolean);
  const rec = {
    label,
    path: "Ethereum JSON-RPC (secp256k1 lender key, eth_sendRawTransaction)",
    txHash: hash,
    block: { number: Number(receipt.blockNumber), hash: receipt.blockHash },
    status: receipt.status,
    finalized: fin >= Number(receipt.blockNumber),
    gasUsed: receipt.gasUsed,
    effectiveGasPrice: receipt.effectiveGasPrice,
    feeWei: receipt.gasUsed * receipt.effectiveGasPrice,
    logs: receipt.logs.map((l) => ({ address: l.address, topics: l.topics, data: l.data })),
    creditEvents,
    success: receipt.status === "success",
    before,
  };
  log(`${label}: ${receipt.status} tx ${hash} #${receipt.blockNumber} finalized=${rec.finalized}`);
  if (!rec.success) throw Object.assign(new Error(`${label} reverted`), { rec });
  return rec;
}

/** Raw eth_call as `from` (optionally with a state override); returns "ok", the credit Fail code name, or the error. */
async function probe(from, to, data, override) {
  const params = [{ from, to, data }, "latest", ...(override ? [override] : [])];
  const r = await retry(async () => {
    const res = await fetch(EVM_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params }),
    });
    return res.json();
  });
  if (!r.error) return "ok";
  return (
    creditFailCode(String(r.error.data ?? "")) ??
    `${r.error.message} ${r.error.data ?? ""}`.slice(0, 200)
  );
}
const nowSec = async () => BigInt((await evm.getBlock()).timestamp);
const reader = () => new CreditReader(evm, state.credit);
const P = assetPrecompileAddress(PRINCIPAL_ASSET);
const C = assetPrecompileAddress(COLLATERAL_ASSET);
const tsName = () => Math.floor(Date.now() / 1000);

function writeRun(name, record) {
  const rel = `credit-${name}-${tsName()}.json`;
  save(rel, {
    kind: `seam2-credit-${name}`,
    network: "Portaldot V3 testnet",
    genesisHash: facts.fingerprint.genesisHash,
    specVersion: facts.fingerprint.specVersion,
    evmChainId: 420420777,
    explorer: EXPLORER,
    contract: state.credit,
    runtimeCodeKeccak: keccak256(CREDIT_BUILD.SeamP2PCredit.runtime),
    assets: {
      principal: { assetId: PRINCIPAL_ASSET, precompile: P },
      collateral: { assetId: COLLATERAL_ASSET, precompile: C },
    },
    recordedAt: new Date().toISOString(),
    ...record,
  });
  state.runs.push(rel);
  saveState();
  log(`evidence: evidence/testnet-v3/seam2/${rel}`);
}
const loanJson = async (id) => {
  const v = await reader().loan(id, await nowSec());
  return { ...v, riskNotes: undefined };
};

// ---------------------------------------------------------------- phases
if (PHASE === "simulate") {
  // Read-only: the exact runtime at a scratch address via eth_call state override on the live V3 VM. Spends nothing.
  const X = "0x5ea0000000000000000000000000000000000c0d";
  const ov = { [X]: { code: CREDIT_BUILD.SeamP2PCredit.runtime } };
  const now = await nowSec();
  const t = {
    principalToken: P,
    collateralToken: C,
    principal: 10n,
    interest: 1n,
    collateral: 10n,
    duration: 600n,
    gracePeriod: 0n,
    openUntil: now + 3600n,
  };
  const res = {
    creationReturnsBuildRuntime:
      (
        await evm.call({ account: signerH160, data: CREDIT_BUILD.SeamP2PCredit.bytecode })
      ).data?.toLowerCase() === CREDIT_BUILD.SeamP2PCredit.runtime.toLowerCase(),
    badTerms: await probe(
      signerH160,
      X,
      creditCalldata.openUnchecked("request", { ...t, principal: 0n }),
      ov,
    ),
    nonAssetToken: await probe(
      signerH160,
      X,
      creditCalldata.openUnchecked("request", { ...t, principalToken: signerH160 }),
      ov,
    ),
    openWithoutAllowance: await probe(signerH160, X, creditCalldata.openRequest(t, now), ov),
    takeMissingLoan: await probe(signerH160, X, creditCalldata.take(1n), ov),
    repayMissingLoan: await probe(signerH160, X, creditCalldata.repay(1n, 1n), ov),
  };
  console.log(JSON.stringify(res, null, 1));
  process.exit(0);
}

if (PHASE === "status") {
  console.log(
    JSON.stringify(
      { state, snapshot: await snapshot(), budget: await budget() },
      (k, v) => (typeof v === "bigint" ? v.toString() : v),
      1,
    ),
  );
  if (!SUBMIT) {
    const g = await evm.estimateGas({
      account: signerH160,
      data: CREDIT_BUILD.SeamP2PCredit.bytecode,
    });
    console.log(
      `deploy cost estimate (eth_estimateGas x gasPrice): ${Number(g * (await evm.getGasPrice())) / 1e18} tPOT`,
    );
  }
  process.exit(0);
}

if (PHASE === "setup") {
  if (!SUBMIT) throw new Error("setup needs --submit");
  await requireBudget(10n * UNIT, "setup");
  const steps = [];
  const send = async (what, pallet, method, args) => {
    const r = await sendThroughSeamSigning({
      endpoint: RPC,
      facts,
      signPayload: payloadSigner(signer, facts),
      address: ADDRESS,
      callHex: encodeCall(facts, pallet, method, args),
    });
    steps.push({
      what,
      txHash: r.txHash ?? r.txHashLocal,
      block: r.block,
      success: r.success,
      events: r.events,
      refused: r.refused,
    });
    log(`${what}: success=${r.success} tx ${r.txHash ?? r.txHashLocal}`);
    if (!r.success)
      throw new Error(`${what} failed: ${JSON.stringify(r.refused ?? r.dispatchError ?? r.error)}`);
  };
  const before = await snapshot();
  const lenderAcct = fallbackAccount(lender.address);
  if (!(await assetExists(COLLATERAL_ASSET)))
    await send(`Assets.create(${COLLATERAL_ASSET})`, "Assets", "create", [
      COLLATERAL_ASSET,
      { Id: ADDRESS },
      1,
    ]);
  if ((await native(lenderAcct)).free < 3n * UNIT)
    await send(`fund lender 3 tPOT`, "Balances", "transfer_keep_alive", [
      { Id: lenderAcct },
      (3n * UNIT).toString(),
    ]);
  if ((await assetBal(PRINCIPAL_ASSET, lenderAcct)) < 10_000n)
    await send(`mint 20000 of ${PRINCIPAL_ASSET} to lender`, "Assets", "mint", [
      PRINCIPAL_ASSET,
      { Id: lenderAcct },
      "20000",
    ]);
  if ((await assetBal(COLLATERAL_ASSET, ADDRESS)) < 10_000n)
    await send(`mint 20000 of ${COLLATERAL_ASSET} to borrower`, "Assets", "mint", [
      COLLATERAL_ASSET,
      { Id: ADDRESS },
      "20000",
    ]);
  // The EVM key is the borrower in lifecycle B, so it needs collateral of its own.
  if ((await assetBal(COLLATERAL_ASSET, lenderAcct)) < 1000n)
    await send(`mint 2000 of ${COLLATERAL_ASSET} to EVM key`, "Assets", "mint", [
      COLLATERAL_ASSET,
      { Id: lenderAcct },
      "2000",
    ]);
  state.lender = { h160: lender.address, accountId32: lenderAcct };
  saveState();
  writeRun("setup", { steps, before, after: await snapshot() });
  process.exit(0);
}

if (PHASE === "deploy") {
  if (state.credit) throw new Error(`already deployed at ${state.credit}`);
  const code = CREDIT_BUILD.SeamP2PCredit.bytecode;
  const codeHash = keccakAsHex(hexToU8a(code));
  const gas = await evm.estimateGas({ account: signerH160, data: code });
  const estimate = (gas * (await evm.getGasPrice())) / 10n ** 4n; // 18-dec EVM wei -> 14-dec planck
  const limit = (estimate * 110n) / 100n;
  log(
    `deploy: code ${(code.length - 2) / 2} B init, runtime ${(CREDIT_BUILD.SeamP2PCredit.runtime.length - 2) / 2} B; estimate ${fmt(estimate)} tPOT; deposit limit ${fmt(limit)}`,
  );
  await requireBudget(limit + UNIT, "deploy");
  const f = await retry(() => discover(RPC));
  const manifest = {
    version: 1,
    chain: { genesisHash: f.fingerprint.genesisHash, specVersion: f.fingerprint.specVersion },
    signer: { type: "ss58", value: ADDRESS },
    actions: [
      {
        id: "deploy-credit",
        kind: "revive.instantiate_with_code",
        args: {
          value: "0",
          gasLimit: "60000000000",
          proofSize: "1500000",
          storageDepositLimit: limit.toString(),
          code,
          data: "0x",
        },
      },
    ],
  };
  const policy = portaldotPolicy({
    allowedContracts: [],
    allowedRecipients: [ADDRESS],
    allowedModes: ["sequential"],
    maxNativeValue: "0",
    deploy: {
      allowedCodeHashes: [codeHash],
      maxStorageDepositLimit: limit.toString(),
      maxGasLimit: "100000000000",
      maxProofSize: "3000000",
    },
  });
  if (!SUBMIT) {
    const plan = compile(manifest, f, {});
    const adapter = createPortaldotAdapter(RPC, { facts: f, blockTimeMs: 6000 });
    const { preflight } = await retry(() => adapter.preflight(plan));
    const pr = evaluatePolicy({ policy, plan, facts: f, preflight, manifest });
    console.log(
      "policy allowed:",
      pr.allowed,
      JSON.stringify(pr.rules.filter((r) => r.outcome !== "pass")),
      JSON.stringify(adapter.lastPreflight?.contractDryRuns ?? preflight.steps).slice(0, 1500),
    );
    process.exit(0);
  }
  const before = await snapshot();
  const r = await runFlow({
    facts: f,
    manifest,
    policy,
    signPayload: payloadSigner(signer, f),
    env,
    atomic: false,
  });
  const st = r.run?.receipt?.steps?.[0];
  const inc =
    st?.txHash && st.block?.hash
      ? await retry(() => readInclusion(RPC, st.block.hash, st.txHash, f))
      : undefined;
  const inst = (inc?.events ?? []).find((e) => e.pallet === "Revive" && e.name === "Instantiated");
  const contract = inst?.args?.[1];
  log(
    `deploy: ${r.run?.receipt?.result ?? r.stage} tx ${st?.txHash} #${st?.block?.number} contract ${contract}`,
  );
  const onchain = contract ? await evm.getCode({ address: contract }) : undefined;
  const codeMatches = onchain?.toLowerCase() === CREDIT_BUILD.SeamP2PCredit.runtime.toLowerCase();
  const rec = {
    policyAllowed: r.policyResult?.allowed,
    policyBlocks: r.policyResult?.rules?.filter((x) => x.outcome === "block"),
    stage: r.stage ?? r.run?.stage,
    txHash: st?.txHash,
    block: st?.block,
    codeHash,
    storageDepositLimit: limit,
    contract,
    runtimeOnChainMatchesBuild: codeMatches,
    events: (inc?.events ?? []).map((e) => `${e.pallet}.${e.name}(${e.args.join(", ")})`),
    before,
    after: await snapshot(),
  };
  if (contract && codeMatches && inc?.success) {
    state.credit = contract;
    state.deployTx = st.txHash;
    state.deployBlock = st.block?.number;
    saveState();
  }
  writeRun("deploy", rec);
  if (!codeMatches) process.exit(1);
  process.exit(0);
}

if (PHASE === "presim") {
  // Before paying the deploy deposit: one real exact approval to a scratch address, then a full `open` simulated on
  // the live V3 VM with the exact runtime at that address (eth_call state override). Proves the precompile pull path.
  if (!SUBMIT) throw new Error("--submit required");
  const X = "0x5ea0000000000000000000000000000000000c0d";
  const ov = { [X]: { code: CREDIT_BUILD.SeamP2PCredit.runtime, balance: "0xde0b6b3a7640000" } };
  const now = await nowSec();
  const t = {
    principalToken: P,
    collateralToken: C,
    principal: 10n,
    interest: 1n,
    collateral: 10n,
    duration: 600n,
    gracePeriod: 0n,
    openUntil: now + 3600n,
  };
  const before = await probe(signerH160, X, creditCalldata.openRequest(t, now), ov);
  const ap = await seamRevive({
    label: "borrower approve scratch address (presim)",
    contract: C,
    data: creditCalldata.approve(X, 10n),
    storageDepositLimit: 5n * UNIT,
  });
  const after = await probe(signerH160, X, creditCalldata.openRequest(t, await nowSec()), ov);
  const revoke = await seamRevive({
    label: "borrower revoke scratch approval",
    contract: C,
    data: encodeFunctionData({ abi: assetAbi, functionName: "approve", args: [X, 0n] }),
    storageDepositLimit: 5n * UNIT,
  });
  log(`presim: open before approval=${before}, after approval=${after}`);
  writeRun("presim", {
    scratch: X,
    openBeforeApproval: before,
    openAfterApproval: after,
    steps: [ap, revoke],
  });
  process.exit(after === "ok" ? 0 : 1);
}

if (!state.credit || !state.lender) throw new Error("run --phase setup and --phase deploy first");
const B = signerH160;
const L = lender.address;
const credit = state.credit;

if (PHASE === "request") {
  // A: borrower request -> lender take -> partial repay -> full repay -> collateral released; plus negative probes
  if (!SUBMIT) throw new Error("--submit required");
  await requireBudget(30n * UNIT, "lifecycle A");
  const steps = [];
  const probes = {};
  const terms = {
    principalToken: P,
    collateralToken: C,
    principal: 1000n,
    interest: 25n,
    collateral: 1500n,
    duration: 3600n,
    gracePeriod: 600n,
    openUntil: (await nowSec()) + 3600n,
  };
  const start = await snapshot();
  steps.push(
    await seamRevive({
      label: "borrower approve collateral (exact)",
      contract: C,
      data: creditCalldata.approve(credit, terms.collateral),
      storageDepositLimit: 5n * UNIT,
    }),
  );
  steps.push(
    await seamRevive({
      label: "borrower open request",
      contract: credit,
      data: creditCalldata.openRequest(terms, await nowSec()),
      storageDepositLimit: 30n * UNIT, // measured: ~23.05 tPOT (5 new slots ~4.4 each + 1 tPOT asset account)
    }),
  );
  const id = await reader().loanCount();
  steps.at(-1).loanAfter = await loanJson(id);
  probes.selfTake = await probe(B, credit, creditCalldata.take(id));
  probes.claimBeforeActive = await probe(L, credit, creditCalldata.claim(id));
  // SEAM policy refuses a credit call whose selector is not on the allowlist (no signature requested)
  const blocked = await (async () => {
    const save = SUBMIT;
    try {
      const f = await retry(() => discover(RPC));
      const manifest = {
        version: 1,
        chain: { genesisHash: f.fingerprint.genesisHash, specVersion: f.fingerprint.specVersion },
        signer: { type: "ss58", value: ADDRESS },
        actions: [
          {
            id: "unlisted",
            kind: "revive.call",
            args: {
              contract: credit,
              value: "0",
              data: creditCalldata.cancel(id),
              gasLimit: "60000000000",
              proofSize: "1500000",
              storageDepositLimit: "100000000000000",
            },
          },
        ],
      };
      const plan = compile(manifest, f, {});
      const adapter = createPortaldotAdapter(RPC, { facts: f, blockTimeMs: 6000 });
      const { preflight } = await retry(() => adapter.preflight(plan));
      const pr = evaluatePolicy({
        policy: portaldotPolicy({
          allowedContracts: [credit],
          allowedSelectors: { [credit]: [creditCalldata.repay(0n, 0n).slice(0, 10)] },
          allowedRecipients: [ADDRESS],
          maxNativeValue: "0",
          maxGasLimit: "100000000000",
          maxProofSize: "3000000",
          allowedModes: ["sequential"],
        }),
        plan,
        facts: f,
        preflight,
        manifest,
      });
      return {
        allowed: pr.allowed,
        blocks: pr.rules.filter((r) => r.outcome === "block").map((r) => r.code ?? r.rule),
      };
    } finally {
      void save;
    }
  })();
  probes.policyBlocksUnlistedSelector = blocked;
  steps.push(
    await evmSend({
      label: "lender approve principal (exact)",
      to: P,
      data: creditCalldata.approve(credit, terms.principal),
    }),
  );
  steps.push(
    await evmSend({
      label: "lender take (fund request)",
      to: credit,
      data: creditCalldata.take(id),
    }),
  );
  steps.at(-1).loanAfter = await loanJson(id);
  const due = terms.principal + terms.interest;
  steps.push(
    await seamRevive({
      label: "borrower approve repayment (exact)",
      contract: P,
      data: creditCalldata.approve(credit, due),
      storageDepositLimit: 5n * UNIT,
    }),
  );
  steps.push(
    await seamRevive({
      label: "borrower partial repay 400",
      contract: credit,
      data: creditCalldata.repay(id, 400n),
      storageDepositLimit: 5n * UNIT,
    }),
  );
  steps.at(-1).loanAfter = await loanJson(id);
  probes.claimBeforeMaturity = await probe(L, credit, creditCalldata.claim(id));
  steps.push(
    await seamRevive({
      label: "borrower repay remainder (overpay capped)",
      contract: credit,
      data: creditCalldata.repay(id, due),
      storageDepositLimit: 5n * UNIT,
    }),
  );
  steps.at(-1).loanAfter = await loanJson(id);
  const end = await snapshot();
  const d = (k) => BigInt(end.assets[k]) - BigInt(start.assets[k]);
  const expected = {
    [`${PRINCIPAL_ASSET}:borrower`]: -terms.interest,
    [`${PRINCIPAL_ASSET}:lender`]: terms.interest,
    [`${COLLATERAL_ASSET}:borrower`]: 0n,
    [`${PRINCIPAL_ASSET}:credit`]: 0n,
    [`${COLLATERAL_ASSET}:credit`]: 0n,
  };
  const observed = Object.fromEntries(Object.keys(expected).map((k) => [k, d(k)]));
  const reconciled = Object.entries(expected).every(([k, v]) => observed[k] === v);
  log(
    `lifecycle A reconciled=${reconciled}`,
    JSON.stringify(observed, (k, v) => (typeof v === "bigint" ? v.toString() : v)),
  );
  writeRun("request-lifecycle", {
    loanId: id,
    terms,
    steps,
    probes,
    start,
    end,
    expectedAssetDeltas: expected,
    observedAssetDeltas: observed,
    reconciled,
  });
  process.exit(reconciled ? 0 : 1);
}

if (PHASE === "offer") {
  // B: offer -> accept -> no repayment -> maturity -> lender claims collateral (default).
  // Roles are swapped against lifecycle A so each signing path plays both sides: the sr25519 account (SEAM
  // engine) is the LENDER and pays the ~22 tPOT storage deposit of `open`; the EVM key is the BORROWER and
  // only needs fees (its take writes no new storage slots).
  if (!SUBMIT) throw new Error("--submit required");
  await requireBudget(30n * UNIT, "lifecycle B");
  const steps = [];
  const probes = {};
  const terms = {
    principalToken: P,
    collateralToken: C,
    principal: 500n,
    interest: 10n,
    collateral: 800n,
    duration: 60n,
    gracePeriod: 0n,
    openUntil: (await nowSec()) + 3600n,
  };
  const start = await snapshot();
  steps.push(
    await seamRevive({
      label: "lender (sr25519) approve principal (exact)",
      contract: P,
      data: creditCalldata.approve(credit, terms.principal),
      storageDepositLimit: 5n * UNIT,
    }),
  );
  steps.push(
    await seamRevive({
      label: "lender (sr25519) open offer",
      contract: credit,
      data: creditCalldata.openOffer(terms, await nowSec()),
      storageDepositLimit: 30n * UNIT,
    }),
  );
  const id = await reader().loanCount();
  steps.at(-1).loanAfter = await loanJson(id);
  probes.selfAccept = await probe(B, credit, creditCalldata.take(id));
  probes.acceptWithoutCollateralApproval = await probe(L, credit, creditCalldata.take(id));
  steps.push(
    await evmSend({
      label: "borrower (EVM) approve collateral (exact)",
      to: C,
      data: creditCalldata.approve(credit, terms.collateral),
    }),
  );
  steps.push(
    await evmSend({
      label: "borrower (EVM) accept offer",
      to: credit,
      data: creditCalldata.take(id),
    }),
  );
  steps.at(-1).loanAfter = await loanJson(id);
  probes.claimBeforeMaturity = await probe(B, credit, creditCalldata.claim(id));
  probes.borrowerCannotClaim = await probe(L, credit, creditCalldata.claim(id));
  const v = await reader().loan(id, await nowSec());
  while ((await nowSec()) < v.claimableAt) await sleep(6000);
  await sleep(12000);
  probes.claimAfterMaturityByBorrower = await probe(L, credit, creditCalldata.claim(id));
  steps.push(
    await seamRevive({
      label: "lender (sr25519) claim collateral (default)",
      contract: credit,
      data: creditCalldata.claim(id),
      storageDepositLimit: 5n * UNIT,
    }),
  );
  steps.at(-1).loanAfter = await loanJson(id);
  probes.repayAfterDefault = await probe(L, credit, creditCalldata.repay(id, 1n));
  const end = await snapshot();
  const d = (k) => BigInt(end.assets[k]) - BigInt(start.assets[k]);
  // snapshot keys: "borrower" = sr25519 account (lender here), "lender" = EVM key (borrower here)
  const expected = {
    [`${PRINCIPAL_ASSET}:borrower`]: -terms.principal,
    [`${PRINCIPAL_ASSET}:lender`]: terms.principal,
    [`${COLLATERAL_ASSET}:lender`]: -terms.collateral,
    [`${COLLATERAL_ASSET}:borrower`]: terms.collateral,
    [`${PRINCIPAL_ASSET}:credit`]: 0n,
    [`${COLLATERAL_ASSET}:credit`]: 0n,
  };
  const observed = Object.fromEntries(Object.keys(expected).map((k) => [k, d(k)]));
  const reconciled = Object.entries(expected).every(([k, v2]) => observed[k] === v2);
  log(
    `lifecycle B reconciled=${reconciled}`,
    JSON.stringify(observed, (k, x) => (typeof x === "bigint" ? x.toString() : x)),
  );
  writeRun("offer-default-lifecycle", {
    loanId: id,
    roles: {
      lender: "sr25519 account via SEAM engine",
      borrower: "EVM key via eth_sendRawTransaction",
    },
    terms,
    steps,
    probes,
    start,
    end,
    expectedAssetDeltas: expected,
    observedAssetDeltas: observed,
    reconciled,
  });
  process.exit(reconciled ? 0 : 1);
}

if (PHASE === "cancel") {
  // C: borrower opens a request and cancels it before anyone takes it; collateral comes back
  if (!SUBMIT) throw new Error("--submit required");
  await requireBudget(25n * UNIT, "lifecycle C");
  const steps = [];
  const terms = {
    principalToken: P,
    collateralToken: C,
    principal: 100n,
    interest: 1n,
    collateral: 200n,
    duration: 600n,
    gracePeriod: 0n,
    openUntil: (await nowSec()) + 3600n,
  };
  const start = await snapshot();
  steps.push(
    await seamRevive({
      label: "borrower approve collateral (exact)",
      contract: C,
      data: creditCalldata.approve(credit, terms.collateral),
      storageDepositLimit: 5n * UNIT,
    }),
  );
  steps.push(
    await seamRevive({
      label: "borrower open request",
      contract: credit,
      data: creditCalldata.openRequest(terms, await nowSec()),
      storageDepositLimit: 30n * UNIT, // measured: ~23.05 tPOT (5 new slots ~4.4 each + 1 tPOT asset account)
    }),
  );
  const id = await reader().loanCount();
  const probes = { lenderCannotCancel: await probe(L, credit, creditCalldata.cancel(id)) };
  steps.push(
    await seamRevive({
      label: "borrower cancel",
      contract: credit,
      data: creditCalldata.cancel(id),
      storageDepositLimit: 5n * UNIT,
    }),
  );
  steps.at(-1).loanAfter = await loanJson(id);
  probes.takeAfterCancel = await probe(L, credit, creditCalldata.take(id));
  const end = await snapshot();
  const delta =
    BigInt(end.assets[`${COLLATERAL_ASSET}:borrower`]) -
    BigInt(start.assets[`${COLLATERAL_ASSET}:borrower`]);
  writeRun("cancel-lifecycle", {
    loanId: id,
    terms,
    steps,
    probes,
    start,
    end,
    collateralDeltaBorrower: delta,
    reconciled: delta === 0n,
  });
  process.exit(delta === 0n ? 0 : 1);
}
throw new Error(`unknown --phase ${PHASE}`);
