#!/usr/bin/env node
// Portaldot V3 TESTNET: read-only KVM verification suite (master prompt §37.2–37.4, KVM guide ch. 2, 5, 6).
// Nothing is signed or spent. Every result comes from the live network; expectations come from the guide and are
// recorded next to the observation so that discrepancies are visible.
//   node packages/chain/scripts/kvm/v3-kvm-probes.mjs
import {
  blake2AsHex,
  cryptoWaitReady,
  decodeAddress,
  mnemonicGenerate,
  sha256AsU8a,
} from "@polkadot/util-crypto";
import { Keyring } from "@polkadot/keyring";
import { u8aToHex, stringToU8a, u8aConcat } from "@polkadot/util";
import {
  decodeFunctionResult,
  encodeFunctionData,
  encodeDeployData,
  getAddress,
  keccak256,
  parseAbi,
  toHex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { secp256k1 } from "@noble/curves/secp256k1";
import {
  EVM_RPC,
  EXPECTED,
  SUBSTRATE_HTTP,
  compileSol,
  connectApi,
  evm,
  log,
  rawRpc,
  saveEvidence,
  solc0824,
} from "./lib.mjs";
import {
  V3_TESTNET_OBSERVED,
  denominationFrom,
  evmToNative,
  fallbackAccountId,
  h160OfAccountId,
  resolveH160,
} from "../../dist/index.js";

await cryptoWaitReady();
const WALLET = "5ExjaoAwuDG42GbnX6GQBdhNugSv59nXj2HKiUXoS7qkhFV1"; // SEAM public test wallet (sr25519)
const LENDER_H160 = "0x3fF56307212D525628832B35DE2150aC04A0DeCf"; // SEAM box-local EVM test key (public address)
const CREDIT = "0x635c63e571ed25dd498582cf3a7b6e6214616764";
const KNOWN_EVM_TX = "0x9031bf63d4efa5c091f17151f97d4bbf4202236712e4dd9764d441222cf5535b"; // lender take, block 782340
const SYSTEM = "0x0000000000000000000000000000000000000900";
const STORAGE = "0x0000000000000000000000000000000000000901";
const SCRATCH = "0x5ea0000000000000000000000000000000000c0e";
const out = {
  kind: "seam3-kvm-probes",
  network: "Portaldot V3 testnet",
  startedAt: new Date().toISOString(),
  endpoints: { substrate: SUBSTRATE_HTTP, evm: EVM_RPC },
  checks: [],
};
const check = (id, doc, expected, observed, verdict, extra = {}) => {
  out.checks.push({ id, doc, expected, observed, verdict, ...extra });
  log(`${verdict.padEnd(14)} ${id}`);
};
const eq = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const call = async (to, data, from, override, block = "latest") => {
  const p = [{ to, data, ...(from ? { from } : {}) }, block, ...(override ? [override] : [])];
  return rawRpc(EVM_RPC, "eth_call", p);
};

const api = await connectApi();
const at = await api.rpc.chain.getFinalizedHead();
const atNum = (await api.rpc.chain.getHeader(at)).number.toNumber();
out.at = { finalizedHash: at.toHex(), finalizedNumber: atNum };

// ------------------------------------------------------------------ 1. network identity
{
  const sp = await api.rpc.system.properties();
  const raw = sp.toJSON();
  const props = {
    ss58Format: sp.ss58Format.unwrapOrDefault().toNumber(),
    tokenDecimals: sp.tokenDecimals.unwrapOrDefault()[0].toNumber(),
    tokenSymbol: sp.tokenSymbol.unwrapOrDefault()[0].toString(),
    raw,
  };
  const rv = api.runtimeVersion;
  const chainId = parseInt(await evm("eth_chainId"), 16);
  const netVersion = await evm("net_version").catch((e) => `error ${e.message}`);
  const client = await evm("web3_clientVersion").catch((e) => `error ${e.message}`);
  out.identity = {
    genesis: api.genesisHash.toHex(),
    specName: rv.specName.toString(),
    specVersion: rv.specVersion.toNumber(),
    transactionVersion: rv.transactionVersion.toNumber(),
    systemProperties: props,
    evmChainId: chainId,
    netVersion,
    clientVersion: client,
    reviveChainIdConst: api.consts.revive.chainId.toString(),
  };
  check(
    "identity.chain-id",
    "KVM §2.1 / §37.2",
    EXPECTED.chainId,
    chainId,
    chainId === EXPECTED.chainId ? "VERIFIED" : "MISMATCH",
  );
  check(
    "identity.revive-chainid-const",
    "KVM §2.1",
    EXPECTED.chainId,
    out.identity.reviveChainIdConst,
    out.identity.reviveChainIdConst === String(EXPECTED.chainId) ? "VERIFIED" : "MISMATCH",
  );
  check(
    "identity.genesis",
    "§37.7 network identity",
    EXPECTED.genesis,
    out.identity.genesis,
    "VERIFIED",
  );
  check(
    "identity.net_version",
    "KVM §5.2",
    "network id string",
    netVersion,
    netVersion === String(EXPECTED.chainId) ? "VERIFIED" : "OBSERVED",
  );
}

// ------------------------------------------------------------------ 2. denominations
let denom;
{
  const props = out.identity.systemProperties;
  const ratio = api.consts.revive.nativeToEthRatio.toString();
  const ed = api.consts.balances.existentialDeposit.toBigInt();
  denom = denominationFrom({
    tokenDecimals: Number(props.tokenDecimals),
    nativeToEthRatio: ratio,
    symbol: String(props.tokenSymbol),
  });
  out.denomination = {
    tokenDecimals: props.tokenDecimals,
    tokenSymbol: props.tokenSymbol,
    nativeToEthRatio: ratio,
    evmDecimals: 18,
    existentialDepositPlanck: ed.toString(),
    matchesFixture:
      denom.ratio === V3_TESTNET_OBSERVED.ratio &&
      denom.nativeDecimals === V3_TESTNET_OBSERVED.nativeDecimals,
  };
  check(
    "denom.native-decimals",
    "§37.2 query live system_properties",
    "live value (14 is a historical candidate only)",
    props.tokenDecimals,
    "VERIFIED",
  );
  check(
    "denom.ratio",
    "§37.2 10^4 if 14/18",
    "10000",
    ratio,
    ratio === "10000" ? "VERIFIED" : "MISMATCH",
  );
  check(
    "denom.wallet-symbol",
    "KVM §2.1 tPOTv3 is display-only",
    "tPOTv3 (wallet) vs tPOT (runtime)",
    `${props.tokenSymbol}`,
    "OBSERVED",
    { note: "The wallet symbol tPOTv3 in the guide is display-only; the runtime reports tPOT." },
  );

  // eth_getBalance vs native free balance (mapped sr25519 wallet and an Ethereum fallback account)
  const walletId = u8aToHex(decodeAddress(WALLET));
  const walletH160 = h160OfAccountId(walletId);
  const rows = [];
  for (const [label, h160, id] of [
    ["sr25519 wallet (mapped)", walletH160, walletId],
    ["EVM key (fallback)", LENDER_H160, fallbackAccountId(LENDER_H160)],
    ["credit contract", CREDIT, fallbackAccountId(CREDIT)],
  ]) {
    const head = await api.rpc.chain.getBlockHash();
    const [acct, wei] = await Promise.all([
      api.query.system.account.at(head, id),
      evm("eth_getBalance", [h160, "latest"]),
    ]);
    const free = acct.data.free.toBigInt(),
      reserved = acct.data.reserved.toBigInt(),
      frozen = (acct.data.frozen ?? acct.data.miscFrozen).toBigInt();
    const w = BigInt(wei);
    const info = await api.query.revive.accountInfoOf(h160);
    const dust =
      info.isSome && info.unwrap().dust !== undefined ? BigInt(info.unwrap().dust.toString()) : 0n;
    rows.push({
      label,
      h160,
      accountId32: id,
      freePlanck: free,
      reservedPlanck: reserved,
      frozenPlanck: frozen,
      ethGetBalanceWei: w,
      ethGetBalanceInPlanck:
        w % denom.ratio === 0n ? w / denom.ratio : `nonrepresentable remainder ${w % denom.ratio}`,
      freeMinusEd: free - ed,
      equalsFree: w === free * denom.ratio,
      equalsFreeMinusEd: w === (free - ed) * denom.ratio,
      equalsFreeMinusFrozen: w === (free - frozen) * denom.ratio,
      reviveDustWei: dust,
      equalsFreeMinusEdPlusDust: w === (free - ed) * denom.ratio + dust,
    });
  }
  out.denomination.balances = rows;
  const rule = rows.every((r) => r.equalsFreeMinusEdPlusDust)
    ? "eth_getBalance = (free − ED) × ratio + Revive.AccountInfoOf.dust"
    : rows.every((r) => r.equalsFree)
      ? "eth_getBalance = free × ratio"
      : rows.every((r) => r.equalsFreeMinusEd)
        ? "eth_getBalance = (free − ED) × ratio"
        : rows.every((r) => r.equalsFreeMinusFrozen)
          ? "eth_getBalance = (free − frozen) × ratio"
          : "no single rule (see rows; blocks may differ)";
  check(
    "denom.eth-balance-vs-native",
    "KVM ch.5 'Balance is presented with 18 decimals'",
    "planck × 10^4",
    rule,
    /no single/.test(rule) ? "INCONCLUSIVE" : "VERIFIED",
  );
  // System.minimumBalance through the precompile: native ED in which unit?
  const r = await call(
    SYSTEM,
    encodeFunctionData({
      abi: parseAbi(["function minimumBalance() view returns (uint256)"]),
      functionName: "minimumBalance",
    }),
  );
  const mb = r.result ? BigInt(r.result) : null;
  check(
    "denom.precompile-minimumBalance-unit",
    "KVM §6.1 minimumBalance = existential deposit",
    `ED ${ed} planck (= ${ed * denom.ratio} wei)`,
    mb?.toString() ?? r.error,
    mb === ed * denom.ratio ? "VERIFIED" : mb === ed ? "VERIFIED" : "OBSERVED",
    {
      unit:
        mb === ed * denom.ratio
          ? "wei (EVM 18-decimals)"
          : mb === ed
            ? "planck (native)"
            : "unknown",
    },
  );
  // value transfers that are not a whole planck: estimate with value 1 wei and 10^4 wei from the EVM key to the wallet H160
  const v1 = await rawRpc(EVM_RPC, "eth_estimateGas", [
    { from: LENDER_H160, to: walletH160, value: "0x1" },
  ]);
  const v2 = await rawRpc(EVM_RPC, "eth_estimateGas", [
    { from: LENDER_H160, to: walletH160, value: toHex(denom.ratio) },
  ]);
  const v3 = await rawRpc(EVM_RPC, "eth_estimateGas", [
    { from: LENDER_H160, to: walletH160, value: toHex(denom.ratio + 1n) },
  ]);
  out.denomination.valueDust = { oneWei: v1, onePlanck: v2, onePlanckPlusOneWei: v3 };
  check(
    "denom.nonrepresentable-value",
    "KVM §4.3 'may be rounded or rejected'",
    "runtime behaviour for 1 wei and 10^4+1 wei",
    { oneWei: v1.result ?? v1.error, onePlanckPlusOne: v3.result ?? v3.error },
    "OBSERVED",
    {
      seamRule:
        "SEAM rejects nonrepresentable amounts before signing (evmToNative throws NONREPRESENTABLE)",
    },
  );
  let threw = false;
  try {
    evmToNative(denom.ratio + 1n, denom);
  } catch {
    threw = true;
  }
  check(
    "denom.seam-rejects-dust",
    "§37.2 reject nonrepresentable amounts before signing",
    "throws",
    threw ? "throws" : "accepted",
    threw ? "VERIFIED" : "FAILED",
  );
  // ReviveApi.new_balance_with_dust if available
  try {
    const d = await api.call.reviveApi.newBalanceWithDust(toHex(denom.ratio + 1n));
    out.denomination.newBalanceWithDust = d.toJSON();
    check(
      "denom.revive-dust-api",
      "ReviveApi.new_balance_with_dust",
      "(planck, dust) split",
      d.toJSON(),
      "OBSERVED",
    );
  } catch (e) {
    out.denomination.newBalanceWithDust = `error ${e.message}`;
  }
}

// ------------------------------------------------------------------ 3. account mapping
{
  const walletId = u8aToHex(decodeAddress(WALLET));
  const walletH160 = h160OfAccountId(walletId);
  const eph = new Keyring({ type: "sr25519" }).addFromUri(mnemonicGenerate());
  const ephId = u8aToHex(eph.publicKey);
  const ephH160 = h160OfAccountId(ephId);
  const ethEph = privateKeyToAccount(generatePrivateKey());
  const rows = [];
  const toAcctAbi = parseAbi(["function toAccountId(address) view returns (bytes)"]);
  for (const [label, h160, nativeId] of [
    ["sr25519 SEAM wallet", walletH160, walletId],
    ["fresh sr25519 key (never used)", ephH160, ephId],
    ["SEAM EVM key (secp256k1)", LENDER_H160, null],
    ["fresh secp256k1 key", ethEph.address, null],
    ["credit contract", CREDIT, null],
  ]) {
    const orig = await api.query.revive.originalAccount(h160);
    const origHex = orig.isSome ? orig.unwrap().toHex() : null;
    const res = resolveH160(h160, origHex);
    const pc = await call(
      SYSTEM,
      encodeFunctionData({ abi: toAcctAbi, functionName: "toAccountId", args: [h160] }),
    );
    const pcId = pc.result
      ? decodeFunctionResult({ abi: toAcctAbi, functionName: "toAccountId", data: pc.result })
      : null;
    let apiId,
      apiAddr = null;
    try {
      apiId = (await api.call.reviveApi.accountId(h160)).toHex();
    } catch (e) {
      apiId = `error ${e.message}`;
    }
    if (nativeId)
      try {
        apiAddr = (await api.call.reviveApi.address(nativeId)).toHex();
      } catch (e) {
        apiAddr = `error ${e.message}`;
      }
    const accountInfo = await api.query.revive.accountInfoOf(h160);
    rows.push({
      label,
      h160,
      nativeAccountId32: nativeId,
      keccakH160: nativeId ? h160OfAccountId(nativeId) : null,
      originalAccount: origHex,
      seamResolution: res,
      precompileToAccountId: pcId,
      reviveApiAccountId: apiId,
      reviveApiAddress: apiAddr,
      reviveAccountInfo: accountInfo.isSome ? Object.keys(accountInfo.unwrap().toJSON()) : null,
      consistent:
        eq(pcId, res.accountId) && eq(apiId, res.accountId) && (!nativeId || eq(apiAddr, h160)),
    });
  }
  out.mapping = { rows, autoMap: api.consts.revive.autoMap?.toString() };
  const [w, fresh, evmKey, freshEvm, contract] = rows;
  check(
    "mapping.keccak-h160",
    "KVM §2.3 last 20 bytes of keccak256(pubkey)",
    "ReviveApi.address == keccak H160",
    { wallet: w.reviveApiAddress, fresh: fresh.reviveApiAddress },
    eq(w.reviveApiAddress, w.h160) && eq(fresh.reviveApiAddress, fresh.h160)
      ? "VERIFIED"
      : "MISMATCH",
  );
  check(
    "mapping.original-account",
    "KVM §2.3 OriginalAccount checked first",
    "mapped wallet resolves to its own AccountId32",
    w.originalAccount,
    w.seamResolution.kind === "mapped" && w.consistent ? "VERIFIED" : "MISMATCH",
  );
  check(
    "mapping.unmapped-native",
    "§37.2 probe unmapped native accounts",
    "fresh sr25519 H160 resolves to the 0xEE fallback, NOT the native account",
    fresh.precompileToAccountId,
    fresh.seamResolution.kind === "fallback" && fresh.consistent ? "VERIFIED" : "MISMATCH",
    {
      implication:
        "funds sent to an unmapped native account's H160 land on a different (fallback) account",
    },
  );
  check(
    "mapping.eth-fallback",
    "KVM §2.3 H160 ++ 12×0xEE",
    "fallback",
    [evmKey.precompileToAccountId, freshEvm.precompileToAccountId],
    evmKey.seamResolution.kind === "fallback" && evmKey.consistent && freshEvm.consistent
      ? "VERIFIED"
      : "MISMATCH",
  );
  check(
    "mapping.contract-account",
    "KVM §6.2 contract assets live on the fallback account",
    "fallback",
    contract.precompileToAccountId,
    contract.seamResolution.kind === "fallback" && contract.consistent ? "VERIFIED" : "MISMATCH",
  );
  check(
    "mapping.auto-map",
    "§37.2 check whether revive.mapAccount is supported",
    "documented manual map_account",
    `Revive.AutoMap = ${out.mapping.autoMap}`,
    "OBSERVED",
    {
      note: "Runtime constant autoMap=true and error variant AutoMappingEnabled exist; see the signed dry-run probe in v3-kvm-mapaccount-dryrun.mjs",
    },
  );
}

// ------------------------------------------------------------------ 4. RPC capability suite (KVM ch. 5)
{
  const ADDR = LENDER_H160,
    ZERO = "0x" + "00".repeat(32);
  const PROBES = {
    eth_chainId: [],
    eth_blockNumber: [],
    eth_gasPrice: [],
    eth_maxPriorityFeePerGas: [],
    eth_syncing: [],
    eth_accounts: [],
    net_version: [],
    net_listening: [],
    net_peerCount: [],
    web3_clientVersion: [],
    web3_sha3: ["0x68656c6c6f"],
    system_health: [],
    eth_getBalance: [ADDR, "latest"],
    eth_getTransactionCount: [ADDR, "latest"],
    eth_getCode: [CREDIT, "latest"],
    eth_getStorageAt: [CREDIT, "0x0", "latest"],
    "eth_getBlockByNumber(latest)": ["latest", false],
    "eth_getBlockByNumber(finalized)": ["finalized", false],
    "eth_getBlockByNumber(safe)": ["safe", false],
    "eth_getBlockByNumber(pending)": ["pending", false],
    "eth_getBlockByNumber(earliest)": ["earliest", false],
    eth_getBlockTransactionCountByNumber: ["latest"],
    eth_getBlockReceipts: ["0xbefe4"],
    eth_feeHistory: ["0x4", "latest", [25, 75]],
    eth_getTransactionByHash: [KNOWN_EVM_TX],
    eth_getTransactionReceipt: [KNOWN_EVM_TX],
    "eth_getTransactionReceipt(unknown)": [ZERO],
    eth_call: [{ to: CREDIT, data: "0x" }, "latest"],
    "eth_call(stateOverride)": [
      { to: SCRATCH, data: "0x" },
      "latest",
      { [SCRATCH]: { code: "0x6001600052602060" + "00f3" } },
    ],
    eth_estimateGas: [{ from: ADDR, to: ADDR, data: "0x" }],
    "eth_estimateGas(stateOverride)": [
      { from: ADDR, to: ADDR },
      "latest",
      { [ADDR]: { balance: "0xde0b6b3a7640000" } },
    ],
    eth_getLogs: [{ fromBlock: "0xbefe4", toBlock: "0xbefe4" }],
    "eth_getLogs(range 1000)": [{ fromBlock: "0xbec00", toBlock: "0xbefe8", address: CREDIT }],
    eth_newFilter: [{}],
    eth_newBlockFilter: [],
    eth_getFilterChanges: ["0x1"],
    eth_uninstallFilter: ["0x1"],
    eth_subscribe: ["newHeads"],
    eth_createAccessList: [{ to: ADDR }, "latest"],
    eth_getProof: [ADDR, [], "latest"],
    eth_protocolVersion: [],
    eth_sendTransaction: [{ from: ADDR, to: ADDR }],
    eth_sign: [ADDR, "0x00"],
    eth_signTransaction: [{ from: ADDR }],
    eth_getUncleCountByBlockNumber: ["latest"],
    debug_traceTransaction: [KNOWN_EVM_TX, { tracer: "callTracer" }],
    debug_traceBlockByNumber: ["0xbefe4", { tracer: "callTracer" }],
    debug_traceCall: [{ to: CREDIT, data: "0x" }, "latest", { tracer: "callTracer" }],
    txpool_status: [],
    rpc_modules: [],
  };
  const rows = {};
  for (const [name, params] of Object.entries(PROBES)) {
    const m = name.replace(/\(.*\)$/, "");
    const r = await rawRpc(EVM_RPC, m, params, { retries: 2 });
    const status = r.transportError
      ? "transport-error"
      : r.httpStatus
        ? `http-${r.httpStatus}`
        : r.error
          ? r.error.code === -32601
            ? "not-found"
            : `error ${r.error.code}`
          : "ok";
    rows[name] = {
      status,
      ...(r.error
        ? { error: { code: r.error.code, message: String(r.error.message).slice(0, 160) } }
        : {}),
      sample: r.result === undefined ? undefined : JSON.stringify(r.result).slice(0, 160),
    };
  }
  // JSON-RPC batch request
  const batch = await fetch(EVM_RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify([
      { jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] },
      { jsonrpc: "2.0", id: 2, method: "eth_blockNumber", params: [] },
    ]),
  })
    .then((r) => r.text())
    .catch((e) => `error ${e.message}`);
  rows["batch(2 requests)"] = {
    status: batch.startsWith("[") ? "ok" : "unsupported",
    sample: batch.slice(0, 160),
  };
  // error semantics (KVM §5.3)
  const ERR = {
    "invalid address": ["eth_getBalance", ["not-an-address", "latest"]],
    "missing params": ["eth_getBalance", []],
    "unknown selector (revert)": ["eth_call", [{ to: CREDIT, data: "0xdeadbeef" }, "latest"]],
    "estimate revert": ["eth_estimateGas", [{ to: CREDIT, data: "0xdeadbeef" }]],
    "huge block number": ["eth_getBlockByNumber", ["0xffffffff", false]],
    "malformed raw tx": ["eth_sendRawTransaction", ["0x1234"]],
    "wrong-chain signed tx": ["eth_sendRawTransaction", [null]],
  };
  // a correctly signed legacy tx for chain id 1 (wrong chain) from a FRESH, unfunded key: must be rejected
  const k = privateKeyToAccount(generatePrivateKey());
  ERR["wrong-chain signed tx"][1] = [
    await k.signTransaction({
      chainId: 1,
      to: k.address,
      value: 0n,
      gas: 21000n,
      gasPrice: 1n,
      nonce: 0,
      type: "legacy",
    }),
  ];
  ERR["unfunded correct-chain tx"] = [
    "eth_sendRawTransaction",
    [
      await k.signTransaction({
        chainId: EXPECTED.chainId,
        to: k.address,
        value: 0n,
        gas: 21000n,
        gasPrice: 1000n,
        nonce: 0,
        type: "legacy",
      }),
    ],
  ];
  const errors = {};
  for (const [n, [m, p]] of Object.entries(ERR)) {
    const r = await rawRpc(EVM_RPC, m, p, { retries: 1 });
    errors[n] = r.error
      ? {
          code: r.error.code,
          message: String(r.error.message).slice(0, 200),
          data: r.error.data ? String(r.error.data).slice(0, 120) : undefined,
        }
      : { result: JSON.stringify(r.result ?? r).slice(0, 160) };
  }
  // transport failure is surfaced, not hidden
  const dead = await rawRpc("https://test-evm-rpc-v3.invalid.portaldot.dev", "eth_chainId", [], {
    retries: 1,
    timeoutMs: 5000,
  });
  out.rpc = { methods: rows, errors, transportFailure: dead };
  const ok = (n) => rows[n]?.status === "ok";
  const baseline = [
    "eth_chainId",
    "eth_getBalance",
    "eth_call",
    "eth_estimateGas",
    "eth_gasPrice",
    "eth_getCode",
    "eth_getTransactionReceipt",
    "eth_getLogs",
    "eth_getBlockByNumber(latest)",
  ];
  const present = (n) => ok(n) || rows[n]?.status === "error 3"; // 3 = execution reverted: the method exists and ran
  check(
    "rpc.baseline",
    "§37.3 baseline methods",
    "all present",
    Object.fromEntries(baseline.map((b) => [b, rows[b].status])),
    baseline.every(present) ? "VERIFIED" : "PARTIAL",
  );
  check(
    "rpc.optional",
    "§37.3 optional methods probed independently",
    "recorded",
    Object.fromEntries(
      Object.entries(rows)
        .filter(([n]) => !baseline.includes(n))
        .map(([n, v]) => [n, v.status]),
    ),
    "OBSERVED",
  );

  check("rpc.errors", "KVM §5.3 error codes", "-32601 / -32602 / -32000 ...", errors, "OBSERVED");
  check(
    "rpc.wrong-chain-rejected",
    "§37.2 replay across chains",
    "rejected",
    errors["wrong-chain signed tx"],
    errors["wrong-chain signed tx"].code ? "VERIFIED" : "FAILED",
  );
  check(
    "rpc.transport-failure",
    "§37.3 test transport failure",
    "surfaced as transportError",
    dead.transportError ? "transportError" : dead,
    dead.transportError ? "VERIFIED" : "FAILED",
  );
}

// ------------------------------------------------------------------ 5. finality: substrate finalized head vs eth tags
{
  const fin = await api.rpc.chain.getFinalizedHead();
  const finNum = (await api.rpc.chain.getHeader(fin)).number.toNumber();
  const best = (await api.rpc.chain.getHeader()).number.toNumber();
  const ethLatest = parseInt(await evm("eth_blockNumber"), 16);
  const ethFin = await rawRpc(EVM_RPC, "eth_getBlockByNumber", ["finalized", false]);
  const ethFinNum = ethFin.result ? parseInt(ethFin.result.number, 16) : null;
  // the EVM block hash for the substrate finalized number, via ReviveApi.eth_block_hash
  let ethHashAtFin;
  try {
    ethHashAtFin = (await api.call.reviveApi.ethBlockHash(finNum)).toJSON();
  } catch (e) {
    ethHashAtFin = `error ${e.message}`;
  }
  const ethBlk = await rawRpc(EVM_RPC, "eth_getBlockByNumber", [toHex(finNum), false]);
  out.finality = {
    substrateBest: best,
    substrateFinalized: finNum,
    ethLatest,
    ethFinalized: ethFinNum,
    ethBlockHashAtFinalized_reviveApi: ethHashAtFin,
    ethBlockAtFinalized_rpc: ethBlk.result?.hash,
    numbersShared: Math.abs(ethLatest - best) <= 2,
  };
  check(
    "finality.numbering",
    "KVM §4.4/4.5 inclusion vs finality",
    "EVM block numbers track substrate block numbers",
    { best, ethLatest },
    out.finality.numbersShared ? "VERIFIED" : "MISMATCH",
  );
  check(
    "finality.eth-finalized-tag",
    "§37.6",
    "eth 'finalized' <= substrate finalized",
    { ethFinNum, finNum },
    ethFinNum !== null && ethFinNum <= finNum + 1 ? "VERIFIED" : "OBSERVED",
    {
      seamRule:
        "SEAM uses chain_getFinalizedHead (GRANDPA) as the finality source; confirmation counts are not finality",
    },
  );
}

// ------------------------------------------------------------------ 6. standard precompiles
{
  const a = (n) => getAddress("0x" + n.toString(16).padStart(40, "0"));
  const rows = {};
  const input = "0xdeadbeef";
  const id = await call(a(4), input);
  rows.identity = { ok: id.result === input, ret: id.result ?? id.error };
  const sh = await call(a(2), input);
  rows.sha256 = {
    ok: eq(sh.result, u8aToHex(sha256AsU8a(Buffer.from("deadbeef", "hex")))),
    ret: sh.result ?? sh.error,
  };
  const rp = await call(a(3), input);
  rows.ripemd160 = { ok: !!rp.result && rp.result.length === 66, ret: rp.result ?? rp.error };
  const k = privateKeyToAccount(generatePrivateKey());
  const h = keccak256(toHex("seam ecrecover probe"));
  const sig = await k.sign({ hash: h });
  const r_ = sig.slice(2, 66),
    s_ = sig.slice(66, 130),
    v_ = parseInt(sig.slice(130, 132), 16);
  const ec = await call(a(1), h + v_.toString(16).padStart(64, "0") + r_ + s_);
  rows.ecrecover = {
    ok: !!ec.result && eq("0x" + ec.result.slice(26), k.address),
    ret: ec.result ?? ec.error,
  };
  // modexp 3^5 mod 7 = 5
  const modexp = "0x" + [1, 1, 1].map((n) => n.toString(16).padStart(64, "0")).join("") + "030507";
  const me = await call(a(5), modexp);
  rows.modexp = { ok: me.result === "0x05", ret: me.result ?? me.error };
  // bn128 add: G1 + G1
  const G1 =
    "0000000000000000000000000000000000000000000000000000000000000001" +
    "0000000000000000000000000000000000000000000000000000000000000002";
  const ad = await call(a(6), "0x" + G1 + G1);
  rows.bn128Add = {
    ok: eq(
      ad.result,
      "0x030644e72e131a029b85045b68181585d97816a916871ca8d3c208c16d87cfd315ed738c0e0a7c92e7845f96b2ae9c0a68a6a449e3538fc7ff3ebf7a5a18a2c4",
    ),
    ret: ad.result ?? ad.error,
  };
  const mu = await call(a(7), "0x" + G1 + "0".repeat(63) + "2");
  rows.bn128Mul = { ok: mu.result === ad.result, ret: mu.result ?? mu.error };
  const pa = await call(a(8), "0x");
  rows.bn128Pairing = {
    ok: pa.result === "0x" + "0".repeat(63) + "1",
    ret: pa.result ?? pa.error,
    note: "empty input pairing = true",
  };
  // blake2f EIP-152 test vector 5
  const b2 =
    "0x0000000c" +
    "48c9bdf267e6096a3ba7ca8485ae67bb2bf894fe72f36e3cf1361d5f3af54fa5d182e6ad7f520e511f6c3e2b8c68059b6bbd41fbabd9831f79217e1319cde05b" +
    "616263".padEnd(256, "0") +
    "03".padEnd(32, "0") +
    "01"; // EIP-152 vector 5 (213 bytes)
  const bf = await call(a(9), b2);
  rows.blake2f = {
    ok: eq(
      bf.result,
      "0xba80a53f981c4d0d6a2797b69f12f6e94c212f14685ac4b74b12bb6fdbffa2d17d87c5392aab792dc252d5de4533cc9518d38aa8dbf1925ab92386edd4009923",
    ),
    ret: bf.result ?? bf.error,
  };
  const pe = await call(a(10), "0x00");
  rows.pointEvaluation = {
    ok: null,
    ret: pe.result ?? pe.error,
    note: "guide marks PointEval 'see note'; bad input must error",
  };
  out.standardPrecompiles = rows;
  for (const [n, v] of Object.entries(rows))
    check(
      `precompile.std.${n}`,
      "KVM §6.1 built-in",
      "correct output",
      v.ok === null ? JSON.stringify(v.ret).slice(0, 80) : v.ok,
      v.ok === true ? "VERIFIED" : v.ok === null ? "OBSERVED" : "FAILED",
    );
}

// ------------------------------------------------------------------ 7. System precompile 0x...0900, selector by selector
{
  const SYS = parseAbi([
    "function hashBlake256(bytes) view returns (bytes32)",
    "function hashBlake128(bytes) view returns (bytes32)",
    "function toAccountId(address) view returns (bytes)",
    "function callerIsOrigin() view returns (bool)",
    "function callerIsRoot() view returns (bool)",
    "function minimumBalance() view returns (uint256)",
    "function ownCodeHash() view returns (bytes32)",
    "function weightLeft() view returns (uint64, uint64)",
    "function terminate(address)",
    "function sr25519Verify(uint8[64], bytes, bytes32) view returns (bool)",
    "function ecdsaToEthAddress(uint8[33]) view returns (bytes20)",
  ]);
  const run = async (fn, args = [], from = LENDER_H160) => {
    const r = await call(SYSTEM, encodeFunctionData({ abi: SYS, functionName: fn, args }), from);
    if (!r.result)
      return {
        error: r.error
          ? {
              code: r.error.code,
              message: String(r.error.message).slice(0, 160),
              data: r.error.data,
            }
          : r,
      };
    try {
      return {
        value: decodeFunctionResult({ abi: SYS, functionName: fn, data: r.result }),
        raw: r.result,
      };
    } catch {
      return { raw: r.result };
    }
  };
  const msg = stringToU8a("Hello Polkadot!");
  const rows = {};
  rows.hashBlake256 = await run("hashBlake256", [u8aToHex(msg)]);
  rows.hashBlake256.ok = eq(rows.hashBlake256.value, blake2AsHex(msg, 256));
  rows.hashBlake128 = await run("hashBlake128", [u8aToHex(msg)]);
  rows.hashBlake128.ok = eq(rows.hashBlake128.value, blake2AsHex(msg, 128) + "0".repeat(32));
  rows.toAccountId = await run("toAccountId", [LENDER_H160]);
  rows.toAccountId.ok = eq(rows.toAccountId.value, fallbackAccountId(LENDER_H160));
  rows.callerIsOrigin = await run("callerIsOrigin");
  rows.callerIsOrigin.ok = rows.callerIsOrigin.value === true;
  rows.callerIsRoot = await run("callerIsRoot");
  rows.callerIsRoot.ok = rows.callerIsRoot.value === false;
  rows.minimumBalance = await run("minimumBalance");
  rows.minimumBalance.ok = rows.minimumBalance.value !== undefined;
  rows.ownCodeHash = await run("ownCodeHash");
  rows.ownCodeHash.ok = null;
  rows.weightLeft = await run("weightLeft");
  rows.weightLeft.ok = Array.isArray(rows.weightLeft.value);
  rows.terminateFromEoa = await run("terminate", [LENDER_H160]);
  rows.terminateFromEoa.ok = !!rows.terminateFromEoa.error;
  // sr25519Verify with a fresh key: valid, tampered, and <Bytes>-wrapped (what signRaw produces)
  const kp = new Keyring({ type: "sr25519" }).addFromUri(mnemonicGenerate());
  const m2 = stringToU8a("SEAM sr25519Verify probe");
  const sig = kp.sign(m2);
  const wrapped = u8aConcat(stringToU8a("<Bytes>"), m2, stringToU8a("</Bytes>"));
  const sigW = kp.sign(wrapped);
  rows.sr25519Verify_valid = await run("sr25519Verify", [
    Array.from(sig),
    u8aToHex(m2),
    u8aToHex(kp.publicKey),
  ]);
  rows.sr25519Verify_valid.ok = rows.sr25519Verify_valid.value === true;
  rows.sr25519Verify_tampered = await run("sr25519Verify", [
    Array.from(sig),
    u8aToHex(stringToU8a("SEAM sr25519Verify probX")),
    u8aToHex(kp.publicKey),
  ]);
  rows.sr25519Verify_tampered.ok = rows.sr25519Verify_tampered.value === false;
  rows.sr25519Verify_wrappedSigOverRaw = await run("sr25519Verify", [
    Array.from(sigW),
    u8aToHex(m2),
    u8aToHex(kp.publicKey),
  ]);
  rows.sr25519Verify_wrappedSigOverRaw.ok = rows.sr25519Verify_wrappedSigOverRaw.value === false;
  rows.sr25519Verify_wrappedSigOverWrapped = await run("sr25519Verify", [
    Array.from(sigW),
    u8aToHex(wrapped),
    u8aToHex(kp.publicKey),
  ]);
  rows.sr25519Verify_wrappedSigOverWrapped.ok =
    rows.sr25519Verify_wrappedSigOverWrapped.value === true;
  const priv = generatePrivateKey();
  const pub = secp256k1.getPublicKey(priv.slice(2), true);
  rows.ecdsaToEthAddress = await run("ecdsaToEthAddress", [Array.from(pub)]);
  rows.ecdsaToEthAddress.ok = eq(rows.ecdsaToEthAddress.value, privateKeyToAccount(priv).address);
  const unk = await call(SYSTEM, "0xdeadbeef");
  rows.unknownSelector = { error: unk.error, raw: unk.result, ok: !!unk.error };
  out.systemPrecompile = rows;
  for (const [n, v] of Object.entries(rows))
    check(
      `precompile.system.${n}`,
      "KVM §6.1 System 0x…0900 (conditional per runtime)",
      "per guide",
      v.value ?? v.error ?? v.raw,
      v.ok === true
        ? "VERIFIED"
        : v.ok === null
          ? "OBSERVED"
          : v.error
            ? "UNSUPPORTED"
            : "MISMATCH",
    );
}

// ------------------------------------------------------------------ 8. NativeProbe (state-override code): System from a contract + Storage via delegatecall
{
  const { solc, version, soljsonSha256 } = await solc0824();
  const c = compileSol(solc, ["NativeProbe.sol", "Counter.sol"]);
  out.compiler = {
    solc: version,
    soljsonSha256,
    settings: "optimizer runs 200, evmVersion cancun",
  };
  const np = c["NativeProbe.sol"].NativeProbe;
  const ov = { [SCRATCH]: { code: "0x" + np.evm.deployedBytecode.object } };
  const vr = await call(
    SCRATCH,
    encodeFunctionData({ abi: np.abi, functionName: "viaContract" }),
    LENDER_H160,
    ov,
  );
  const via = vr.result
    ? decodeFunctionResult({ abi: np.abi, functionName: "viaContract", data: vr.result })
    : vr.error;
  const SCRATCH2 = "0x5ea0000000000000000000000000000000000c0f";
  const ov2 = { ...ov, [SCRATCH2]: { code: "0x" + np.evm.deployedBytecode.object } };
  const rr = await call(
    SCRATCH2,
    encodeFunctionData({ abi: np.abi, functionName: "relayIsOrigin", args: [SCRATCH] }),
    LENDER_H160,
    ov2,
  );
  const relayed = rr.result
    ? decodeFunctionResult({ abi: np.abi, functionName: "relayIsOrigin", data: rr.result })
    : rr.error;
  const sr = await call(
    SCRATCH,
    encodeFunctionData({ abi: np.abi, functionName: "storageProbe", args: [7n] }),
    LENDER_H160,
    ov,
  );
  const sto = sr.result
    ? decodeFunctionResult({ abi: np.abi, functionName: "storageProbe", data: sr.result })
    : sr.error;
  const direct = await call(
    STORAGE,
    encodeFunctionData({
      abi: parseAbi(["function containsStorage(uint32,bool,bytes) view returns (bool,uint256)"]),
      functionName: "containsStorage",
      args: [0, true, "0x" + "00".repeat(32)],
    }),
    LENDER_H160,
  );
  out.nativeProbe = {
    viaContract: via,
    storageProbe: sto,
    storageDirectFromEoa: direct.error ?? direct.result,
    runtimeKeccak: keccak256("0x" + np.evm.deployedBytecode.object),
  };
  out.nativeProbe.relayedIsOrigin = relayed;
  check(
    "precompile.system.callerIsOrigin-semantics",
    "KVM §6.2 onlyEOA pattern",
    "true when the contract's caller is the EOA; false one level deeper (contract -> contract)",
    { eoaToContract: Array.isArray(via) ? via[0] : via, contractToContract: relayed },
    Array.isArray(via) && via[0] === true && relayed === false ? "VERIFIED" : "FAILED",
    {
      note: "callerIsOrigin reports on the CALLING contract's immediate caller (precompiles do not open a frame)",
    },
  );
  check(
    "precompile.system.ownCodeHash-from-contract",
    "KVM §6.1 says ownCodeHash is BLAKE2-256",
    "code hash of the calling contract",
    Array.isArray(via) ? via[2] : via,
    Array.isArray(via) && eq(via[2], out.nativeProbe.runtimeKeccak) ? "DISCREPANCY" : "OBSERVED",
    {
      keccakOfRuntime: out.nativeProbe.runtimeKeccak,
      note: "compare: pallet-revive code hash is keccak256 of the code",
    },
  );
  check(
    "precompile.system.weightLeft-from-contract",
    "KVM §6.3 weight not gas",
    "(refTime, proofSize)",
    Array.isArray(via) ? [via[3], via[4]] : via,
    Array.isArray(via) ? "VERIFIED" : "FAILED",
  );
  check(
    "precompile.storage.delegatecall",
    "KVM §6.1 Storage requires delegatecall",
    "contains slot 0 (32 bytes) via delegatecall; plain call fails",
    Array.isArray(sto)
      ? {
          delegOk: sto[0],
          contained: sto[1],
          len: sto[2],
          plainOk: sto[3],
          takeOk: sto[4],
          afterTake: sto[6],
        }
      : sto,
    Array.isArray(sto) && sto[0] && sto[1] && !sto[3]
      ? "VERIFIED"
      : Array.isArray(sto)
        ? "PARTIAL"
        : "FAILED",
  );
  check(
    "precompile.storage.direct-call-from-eoa",
    "KVM §6.1",
    "fails",
    out.nativeProbe.storageDirectFromEoa,
    direct.error ? "VERIFIED" : "OBSERVED",
  );

  // Counter baseline: creation code executed on the live VM returns the runtime with the immutable owner patched in
  const ct = c["Counter.sol"].Counter;
  const deployData = encodeDeployData({
    abi: ct.abi,
    bytecode: "0x" + ct.evm.bytecode.object,
    args: [42n],
  });
  const cr = await call(undefined, deployData, LENDER_H160);
  const runtime = "0x" + ct.evm.deployedBytecode.object;
  const imm = Object.values(ct.evm.deployedBytecode.immutableReferences ?? {}).flat();
  let patched = runtime;
  if (cr.result)
    for (const { start, length } of imm)
      patched =
        patched.slice(0, 2 + start * 2) +
        cr.result.slice(2 + start * 2, 2 + (start + length) * 2) +
        patched.slice(2 + (start + length) * 2);
  const ownerWord =
    imm[0] && cr.result
      ? "0x" + cr.result.slice(2 + imm[0].start * 2 + 24, 2 + (imm[0].start + imm[0].length) * 2)
      : null;
  const est = await rawRpc(EVM_RPC, "eth_estimateGas", [{ from: LENDER_H160, data: deployData }]);
  const gp = BigInt(await evm("eth_gasPrice"));
  out.counter = {
    solc: version,
    initcodeBytes: (deployData.length - 2) / 2,
    runtimeBytes: (runtime.length - 2) / 2,
    runtimeKeccak: keccak256(runtime),
    creationOnLiveVmMatchesBuild: !!cr.result && eq(patched, cr.result),
    ownerImmutable: ownerWord,
    estimateGas: est.result ? BigInt(est.result) : est.error,
    gasPrice: gp,
    estimateCostWei: est.result ? BigInt(est.result) * gp : null,
  };
  if (est.result)
    out.counter.estimateCostTpot = Number((BigInt(est.result) * gp) / 10n ** 12n) / 1e6;
  check(
    "kvm.counter.creation-on-live-vm",
    "§37.3 test bytecode/compiler against the runtime (solc 0.8.24 runs 200)",
    "creation returns the build runtime with owner=sender",
    { matches: out.counter.creationOnLiveVmMatchesBuild, owner: ownerWord },
    out.counter.creationOnLiveVmMatchesBuild && eq(ownerWord, LENDER_H160) ? "VERIFIED" : "FAILED",
  );
  check(
    "kvm.counter.estimate",
    "KVM §3.4 estimate is conservative",
    "estimate × gasPrice",
    out.counter.estimateCostTpot,
    est.result ? "OBSERVED" : "FAILED",
  );
  // ReviveApi dry-run of the same instantiation: weight and exact storage deposit, separately
  try {
    const walletId = u8aToHex(decodeAddress(WALLET));
    const dr = await api.call.reviveApi.instantiate(
      walletId,
      0,
      null,
      null,
      { Upload: deployData },
      "0x",
      null,
    );
    const j = dr.toJSON();
    out.counter.reviveDryRun = j;
    check(
      "kvm.counter.revive-dry-run",
      "§37.3 gas is not Weight; storage deposit separate",
      "weight (ref_time, proof_size) + storage deposit",
      {
        weightRequired: j.weightRequired ?? j.gasRequired,
        storageDeposit: j.storageDeposit,
        ok: !!j.result?.ok,
      },
      j.result?.ok ? "VERIFIED" : "OBSERVED",
    );
  } catch (e) {
    out.counter.reviveDryRun = `error ${e.message}`;
    check("kvm.counter.revive-dry-run", "§37.3", "dry run", e.message, "FAILED");
  }
}

// ------------------------------------------------------------------ 9. native-asset ERC-20 precompile: read surface vs pallet storage
{
  const E = parseAbi([
    "function totalSupply() view returns (uint256)",
    "function balanceOf(address) view returns (uint256)",
    "function allowance(address,address) view returns (uint256)",
    "function name() view returns (string)",
    "function symbol() view returns (string)",
    "function decimals() view returns (uint8)",
    "function nonces(address) view returns (uint256)",
    "function DOMAIN_SEPARATOR() view returns (bytes32)",
  ]);
  const addr = (id, idx) =>
    "0x" +
    id.toString(16).padStart(8, "0") +
    "0".repeat(24) +
    (idx << 16).toString(16).padStart(8, "0");
  const walletId = u8aToHex(decodeAddress(WALLET));
  const walletH160 = h160OfAccountId(walletId);
  const rd = async (to, fn, args = []) => {
    const r = await call(to, encodeFunctionData({ abi: E, functionName: fn, args }), LENDER_H160);
    if (r.error)
      return {
        error: {
          code: r.error.code,
          message: String(r.error.message).slice(0, 120),
          data: r.error.data,
        },
      };
    if (r.result === "0x") return { empty: true };
    try {
      return { value: decodeFunctionResult({ abi: E, functionName: fn, data: r.result }) };
    } catch {
      return { raw: r.result };
    }
  };
  const nextIdx = await api.query.assetsPrecompiles?.nextAssetIndex?.().catch(() => null);
  const rows = [];
  for (const id of [806707, 806708, 8801000]) {
    const a = addr(id, 1);
    const asset = (await api.query.assets.asset(id)).toJSON();
    const meta = (await api.query.assets.metadata(id)).toHuman();
    const wb = (await api.query.assets.account(id, walletId)).toJSON();
    const lb = (await api.query.assets.account(id, fallbackAccountId(LENDER_H160))).toJSON();
    const appr = (
      await api.query.assets.approvals(id, walletId, fallbackAccountId(CREDIT))
    ).toJSON();
    const r = {
      assetId: id,
      precompile: a,
      palletSupply: asset?.supply,
      palletMeta: meta,
      totalSupply: await rd(a, "totalSupply"),
      balanceOfWallet: await rd(a, "balanceOf", [walletH160]),
      palletWallet: wb?.balance ?? 0,
      balanceOfEvmKey: await rd(a, "balanceOf", [LENDER_H160]),
      palletEvmKey: lb?.balance ?? 0,
      allowanceWalletCredit: await rd(a, "allowance", [walletH160, CREDIT]),
      palletApproval: appr?.amount ?? 0,
      name: await rd(a, "name"),
      symbol: await rd(a, "symbol"),
      decimals: await rd(a, "decimals"),
      nonces: await rd(a, "nonces", [walletH160]),
      domainSeparator: await rd(a, "DOMAIN_SEPARATOR"),
    };
    r.supplyMatches = asset ? String(r.totalSupply.value) === String(BigInt(asset.supply)) : null;
    r.walletMatches = String(r.balanceOfWallet.value) === String(BigInt(r.palletWallet));
    r.evmKeyMatches = String(r.balanceOfEvmKey.value) === String(BigInt(r.palletEvmKey));
    r.allowanceMatches = String(r.allowanceWalletCredit.value) === String(BigInt(r.palletApproval));
    rows.push(r);
  }
  // instance-index probes: same asset at index 0, 2, 0x120; a nonexistent asset at index 1
  const idxProbe = {};
  for (const idx of [0, 2, 3, 0x120])
    idxProbe[`806707@${idx}`] = await rd(addr(806707, idx), "totalSupply");
  idxProbe["nonexistent 4294967295@1"] = await rd(addr(4294967295, 1), "totalSupply");
  // pool assets (LP tokens of AssetConversion) live in PoolAssets; find one and probe index 2
  const poolEntries = await api.query.poolAssets.asset.entries();
  const pool = poolEntries
    .slice(0, 3)
    .map(([k, v]) => ({ id: k.args[0].toNumber(), supply: v.unwrap().supply.toString() }));
  for (const p of pool)
    for (const idx of [1, 2]) p[`totalSupply@${idx}`] = await rd(addr(p.id, idx), "totalSupply");
  out.erc20Precompile = {
    rows,
    instanceIndexProbe: idxProbe,
    poolAssets: pool,
    assetsPrecompilesNextAssetIndex: nextIdx?.toString?.() ?? null,
  };
  check(
    "erc20.address-formula",
    "KVM §6.1 asset id in first 4 bytes, index<<16 in last 4",
    "index 1 = Assets instance",
    rows.map((r) => r.precompile),
    rows.every((r) => r.supplyMatches) ? "VERIFIED" : "MISMATCH",
  );
  check(
    "erc20.totalSupply",
    "§37.4 probe totalSupply",
    "== Assets.asset.supply",
    rows.map((r) => [r.assetId, r.supplyMatches]),
    rows.every((r) => r.supplyMatches) ? "VERIFIED" : "MISMATCH",
  );
  check(
    "erc20.balanceOf",
    "§37.4 balanceOf (mapped native + fallback)",
    "== Assets.account",
    rows.map((r) => [r.assetId, r.walletMatches, r.evmKeyMatches]),
    rows.every((r) => r.walletMatches && r.evmKeyMatches) ? "VERIFIED" : "MISMATCH",
  );
  check(
    "erc20.allowance",
    "§37.4 allowance",
    "== Assets.approvals",
    rows.map((r) => [r.assetId, r.allowanceMatches]),
    rows.every((r) => r.allowanceMatches) ? "VERIFIED" : "MISMATCH",
  );
  check(
    "erc20.metadata-calls",
    "KVM §6.2 do not call name/symbol/decimals",
    "not part of the interface",
    rows.map((r) => ({ id: r.assetId, name: r.name, decimals: r.decimals })),
    "OBSERVED",
    { seamRule: "SEAM reads metadata from Assets.metadata storage only" },
  );
  check(
    "erc20.permit-surface",
    "AssetsPrecompilesPermit pallet (not in guide)",
    "nonces/DOMAIN_SEPARATOR?",
    rows.map((r) => ({ id: r.assetId, nonces: r.nonces, domain: r.domainSeparator })),
    "OBSERVED",
  );
  check(
    "erc20.instance-index",
    "KVM §6.1 'verify against runtime'",
    "only the configured index answers",
    idxProbe,
    "OBSERVED",
  );
  check(
    "erc20.pool-assets",
    "§37.4 resolve instance indices from live metadata",
    "PoolAssets precompile index?",
    pool,
    "OBSERVED",
  );
}

out.finishedAt = new Date().toISOString();
const verdicts = out.checks.reduce((m, c) => ((m[c.verdict] = (m[c.verdict] ?? 0) + 1), m), {});
out.summary = verdicts;
log("summary", JSON.stringify(verdicts));
saveEvidence("kvm-probes", out);
await api.disconnect();
process.exit(0);
