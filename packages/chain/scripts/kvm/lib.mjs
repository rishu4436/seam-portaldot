// Shared helpers for the Portaldot V3 KVM/KASM verification scripts. Testnet only; public data only in evidence.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { ApiPromise, WsProvider } from "@polkadot/api";

export const SUBSTRATE_WS = process.env.SEAM_V3_WS ?? "wss://test-node-v3.portaldot.dev";
export const SUBSTRATE_HTTP = process.env.SEAM_V3_HTTP ?? "https://test-node-v3.portaldot.dev";
export const EVM_RPC = process.env.SEAM_V3_EVM_RPC ?? "https://test-evm-rpc-v3.portaldot.dev";
export const EXPECTED = {
  chainId: 420420777,
  genesis: "0xd4f9acbcf7f52388d8b095abe3c198d19fc510e0343e643e87cfbccb155283bd",
};
export const EXPLORER = "https://node-console.portaldot.dev/#/explorer/query/";
const here = dirname(fileURLToPath(import.meta.url));
export const REPO = resolve(here, "../../../..");
export const EVIDENCE = resolve(REPO, "evidence/testnet-v3/kvm");

for (const u of [SUBSTRATE_WS, SUBSTRATE_HTTP, EVM_RPC])
  if (!/test/i.test(u)) throw new Error(`refusing a non-testnet endpoint: ${u}`);

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const log = (...a) => console.log(new Date().toISOString(), ...a);
export const big = (k, v) => (typeof v === "bigint" ? v.toString() : v);

let rid = 0;
/** Raw JSON-RPC over HTTP. Returns the full response object ({result} | {error}) or {transportError}. */
export async function rawRpc(url, method, params = [], { timeoutMs = 20_000, retries = 3 } = {}) {
  let last;
  for (let i = 0; i < retries; i++) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++rid, method, params }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      try {
        const j = JSON.parse(text);
        if (j.error?.code === 429 || res.status === 429) throw new Error("rate limited");
        return j;
      } catch (e) {
        if (String(e.message).includes("rate limited")) throw e;
        return { httpStatus: res.status, body: text.slice(0, 300) };
      }
    } catch (e) {
      last = e;
      await sleep(1500 * (i + 1));
    }
  }
  return { transportError: String(last?.message ?? last) };
}
export async function evm(method, params = []) {
  const r = await rawRpc(EVM_RPC, method, params);
  if (r.error || r.transportError || r.httpStatus)
    throw Object.assign(new Error(`${method}: ${JSON.stringify(r.error ?? r)}`), { rpc: r });
  return r.result;
}

export async function connectApi() {
  const api = await ApiPromise.create({
    provider: new WsProvider(SUBSTRATE_WS, 2500, {}, 60_000),
    noInitWarn: true,
    throwOnConnect: true,
  });
  const genesis = api.genesisHash.toHex();
  if (genesis !== EXPECTED.genesis)
    throw new Error(`unexpected genesis ${genesis} (expected the Portaldot V3 testnet)`);
  return api;
}

/** solc 0.8.24 (the KVM guide's baseline) loaded from the official soljson build, sha256-pinned. */
const SOLJSON_0824 = {
  file: "soljson-v0.8.24+commit.e11b9ed9.js",
  sha256: "11b054b55273ec55f6ab3f445eb0eb2c83a23fed43d10079d34ac3eabe6ed8b1",
};
export async function solc0824() {
  const dir = process.env.SEAM_SOLC_CACHE ?? resolve(homedir(), ".seam-solc");
  const path = resolve(dir, SOLJSON_0824.file);
  if (!existsSync(path)) {
    mkdirSync(dir, { recursive: true });
    const res = await fetch(`https://binaries.soliditylang.org/bin/${SOLJSON_0824.file}`);
    writeFileSync(path, Buffer.from(await res.arrayBuffer()));
  }
  const buf = readFileSync(path);
  const sha = createHash("sha256").update(buf).digest("hex");
  if (sha !== SOLJSON_0824.sha256) throw new Error(`soljson sha256 mismatch ${sha}`);
  const require = createRequire(import.meta.url);
  const wrapper = require("solc/wrapper");
  const m = { exports: {} };
  new Function("module", "exports", "require", "__filename", "__dirname", buf.toString())(
    m,
    m.exports,
    require,
    path,
    dir,
  );
  const solc = wrapper(m.exports);
  return { solc, version: solc.version(), soljsonSha256: sha };
}
export const COUNTER_SETTINGS = {
  optimizer: { enabled: true, runs: 200 },
  evmVersion: "cancun",
  outputSelection: {
    "*": {
      "*": [
        "abi",
        "evm.bytecode.object",
        "evm.deployedBytecode.object",
        "evm.deployedBytecode.immutableReferences",
      ],
    },
  },
};
export function compileSol(s, files, settings = COUNTER_SETTINGS) {
  const sources = Object.fromEntries(
    files.map((f) => [
      f,
      { content: readFileSync(resolve(REPO, "contracts/kvm-probes", f), "utf8") },
    ]),
  );
  const out = JSON.parse(s.compile(JSON.stringify({ language: "Solidity", sources, settings })));
  const errors = (out.errors ?? []).filter((e) => e.severity === "error");
  if (errors.length) throw new Error(errors.map((e) => e.formattedMessage).join("\n"));
  return out.contracts;
}

export function saveEvidence(name, record, sub = "kvm") {
  const dir = resolve(EVIDENCE, "..", sub);
  mkdirSync(dir, { recursive: true });
  const file = `${name}-${Math.floor(Date.now() / 1000)}.json`;
  const text = JSON.stringify(record, big, 1);
  if (/"(privateKey|mnemonic|seed|password)"\s*:/i.test(text))
    throw new Error("refusing to write evidence containing secret-looking keys");
  writeFileSync(resolve(dir, file), text + "\n");
  log(`evidence: evidence/testnet-v3/${sub}/${file}`);
  return file;
}

/** The SEAM test wallet keypair from SEAM_SIGNER (keystore path) + SEAM_SIGNER_PASSWORD. Never logged. */
export async function loadWalletPair() {
  const { Keyring } = await import("@polkadot/keyring");
  const { cryptoWaitReady } = await import("@polkadot/util-crypto");
  await cryptoWaitReady();
  const path = process.env.SEAM_SIGNER;
  if (!path || !existsSync(path)) throw new Error("SEAM_SIGNER (keystore path) is not set");
  const pair = new Keyring({ type: "sr25519", ss58Format: 42 }).createFromJson(
    JSON.parse(readFileSync(path, "utf8")),
  );
  pair.unlock(process.env.SEAM_SIGNER_PASSWORD ?? "");
  return pair;
}

/** Signs `tx` and runs system_dryRun on it at the best block. Nothing is broadcast. */
export async function signedDryRun(api, tx, pair) {
  const signed = await tx.signAsync(pair, { nonce: -1, era: 64 });
  const hex = signed.toHex();
  const r = await api.rpc.system.dryRun(hex);
  const out = {
    callHex: tx.method.toHex(),
    call: `${tx.method.section}.${tx.method.method}`,
    signedBytes: (hex.length - 2) / 2,
    raw: r.toJSON(),
  };
  if (r.isOk) {
    const inner = r.asOk;
    if (inner.isOk) out.outcome = "ok";
    else {
      const e = inner.asErr;
      if (e.isModule) {
        const d = api.registry.findMetaError(e.asModule);
        out.outcome = `${d.section}.${d.name}`;
        out.docs = d.docs.join(" ");
      } else out.outcome = e.toString();
    }
  } else out.outcome = `invalid: ${r.asErr.toString()}`;
  try {
    const info = await api.call.transactionPaymentApi.queryInfo(hex, (hex.length - 2) / 2);
    out.partialFee = info.partialFee.toString();
    out.weight = info.weight.toJSON();
  } catch (e) {
    out.paymentInfoError = e.message;
  }
  return out;
}

/** Dry-runs then submits a revive.call from the sr25519 wallet; waits for finality; returns events and costs. */
export async function reviveCallFromWallet(api, pair, { dest, data, value = 0n, label }) {
  const origin = pair.address;
  const dry = await api.call.reviveApi.call(origin, dest, value, null, null, data);
  const j = dry.toJSON();
  const res = dry.result;
  if (res.isErr) return { label, dryRun: j, submitted: false, outcome: "dry-run error" };
  const ok = res.asOk;
  const fj = ok.flags.toJSON();
  const bits = typeof fj === "object" && fj !== null ? Number(fj.bits ?? 0) : Number(fj);
  if (bits & 1)
    return {
      label,
      dryRun: j,
      submitted: false,
      outcome: "dry-run reverted",
      returnData: ok.data.toHex(),
    };
  const w = dry.weightRequired;
  const weight = {
    refTime: (w.refTime.toBigInt() * 12n) / 10n,
    proofSize: (w.proofSize.toBigInt() * 12n) / 10n,
  };
  const charge = dry.storageDeposit.isCharge ? dry.storageDeposit.asCharge.toBigInt() : 0n;
  const limit = charge + 10n ** 13n;
  const before = await api.query.system.account(origin);
  const tx = api.tx.revive.call(dest, value, weight, limit, data);
  const result = await new Promise((resolve, reject) => {
    let inBlock;
    tx.signAndSend(pair, { nonce: -1, era: 64 }, (r) => {
      if (r.status.isInBlock) inBlock = r.status.asInBlock.toHex();
      if (r.status.isFinalized) resolve({ r, blockHash: r.status.asFinalized.toHex(), inBlock });
      if (r.isError || r.status.isInvalid || r.status.isDropped || r.status.isUsurped)
        reject(new Error(`tx ${r.status.type}`));
    }).catch(reject);
  });
  const { r, blockHash } = result;
  const header = await api.rpc.chain.getHeader(blockHash);
  const after = await api.query.system.account.at(blockHash, origin);
  const events = r.events.map(({ event }) => ({
    section: event.section,
    method: event.method,
    data: event.data.toJSON(),
  }));
  const failed = r.events.find(({ event }) => api.events.system.ExtrinsicFailed.is(event));
  let dispatchError;
  if (failed) {
    const de = failed.event.data[0];
    dispatchError = de.isModule
      ? (({ section, name }) => `${section}.${name}`)(api.registry.findMetaError(de.asModule))
      : de.toString();
  }
  return {
    label,
    submitted: true,
    txHash: tx.hash.toHex(),
    block: { number: header.number.toNumber(), hash: blockHash },
    finalized: true,
    success: !failed,
    dispatchError,
    dryRun: {
      weightRequired: w.toJSON(),
      storageDeposit: dry.storageDeposit.toJSON(),
      returnData: ok.data.toHex(),
    },
    weightLimit: weight,
    storageDepositLimit: limit,
    events,
    nativeDelta: {
      free: (after.data.free.toBigInt() - before.data.free.toBigInt()).toString(),
      reserved: (after.data.reserved.toBigInt() - before.data.reserved.toBigInt()).toString(),
    },
  };
}

/**
 * Signed system_dryRun, then (only if it passes, unless expectFailure) submit from the wallet and wait for finality.
 * Returns only this extrinsic's events (by phase), the decoded dispatch error and the wallet's free/reserved deltas.
 */
export async function submitFromWallet(api, pair, tx, label, { expectFailure = false } = {}) {
  const dry = await signedDryRun(api, tx, pair);
  if (dry.outcome !== "ok" && !expectFailure) return { label, submitted: false, dryRun: dry };
  const before = await api.query.system.account(pair.address);
  const { r, blockHash } = await new Promise((resolve, reject) => {
    tx.signAndSend(pair, { nonce: -1, era: 64 }, (res) => {
      if (res.status.isFinalized) resolve({ r: res, blockHash: res.status.asFinalized.toHex() });
      if (res.isError || res.status.isInvalid || res.status.isDropped || res.status.isUsurped)
        reject(new Error(`${label}: tx ${res.status.type}`));
    }).catch(reject);
  });
  const header = await api.rpc.chain.getHeader(blockHash);
  const after = await api.query.system.account.at(blockHash, pair.address);
  const idx = r.txIndex;
  const evs = r.events.filter(
    ({ phase }) => phase.isApplyExtrinsic && phase.asApplyExtrinsic.toNumber() === idx,
  );
  const failed = evs.find(({ event }) => api.events.system.ExtrinsicFailed.is(event));
  let dispatchError;
  if (failed) {
    const de = failed.event.data[0];
    dispatchError = de.isModule
      ? (({ section, name }) => `${section}.${name}`)(api.registry.findMetaError(de.asModule))
      : de.toString();
  }
  const out = {
    label,
    submitted: true,
    call: `${tx.method.section}.${tx.method.method}`,
    txHash: tx.hash.toHex(),
    extrinsicIndex: idx,
    block: { number: header.number.toNumber(), hash: blockHash },
    finalized: true,
    success: !failed,
    dispatchError,
    dryRunOutcome: dry.outcome,
    events: evs.map(({ event }) => ({
      section: event.section,
      method: event.method,
      data: event.data.toJSON(),
      topics: [],
    })),
    nativeDelta: {
      free: (after.data.free.toBigInt() - before.data.free.toBigInt()).toString(),
      reserved: (after.data.reserved.toBigInt() - before.data.reserved.toBigInt()).toString(),
    },
  };
  const all = await api.query.system.events.at(blockHash);
  all.forEach((rec, i) => {
    if (rec.phase.isApplyExtrinsic && rec.phase.asApplyExtrinsic.toNumber() === idx) {
      const o = out.events.find(
        (e) =>
          e.section === rec.event.section &&
          e.method === rec.event.method &&
          e.topics.length === 0 &&
          JSON.stringify(e.data) === JSON.stringify(rec.event.data.toJSON()),
      );
      if (o) {
        o.topics = rec.topics.map((t) => t.toHex());
        o.eventIndex = i;
      }
    }
  });
  log(
    `${label}: ${out.success ? "success" : `FAILED ${dispatchError}`} ${out.txHash} #${out.block.number}`,
  );
  return out;
}
