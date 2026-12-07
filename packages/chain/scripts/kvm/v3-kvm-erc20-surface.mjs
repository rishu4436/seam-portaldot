#!/usr/bin/env node
// Portaldot V3 TESTNET: native-asset ERC-20 precompile WRITE surface (§37.4): approve, allowance, transferFrom,
// transfer, failure behaviour, event semantics, exact pallet reconciliation, and an EIP-1559 (type-2) transaction.
// Asset 806707 is a SEAM-created test asset (0 decimals, no value). Two parties:
//   W = SEAM wallet (sr25519, mapped) via Substrate revive.call;  L = SEAM EVM test key via eth_sendRawTransaction.
//   SEAM_SIGNER=<keystore> SEAM_SIGNER_PASSWORD=... node packages/chain/scripts/kvm/v3-kvm-erc20-surface.mjs
import { readFileSync } from "node:fs";
import { u8aToHex } from "@polkadot/util";
import {
  createPublicClient,
  createWalletClient,
  decodeEventLog,
  defineChain,
  encodeFunctionData,
  http,
  parseAbi,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { mnemonicGenerate } from "@polkadot/util-crypto";
import { Keyring } from "@polkadot/keyring";
import {
  EVM_RPC,
  EXPLORER,
  connectApi,
  loadWalletPair,
  log,
  rawRpc,
  reviveCallFromWallet,
  saveEvidence,
} from "./lib.mjs";
import { fallbackAccountId, h160OfAccountId } from "../../dist/index.js";

const ASSET = 806707;
const PRECOMPILE = `0x${ASSET.toString(16).padStart(8, "0")}${"0".repeat(24)}00010000`;
const ABI = parseAbi([
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function transfer(address,uint256) returns (bool)",
  "function transferFrom(address,address,uint256) returns (bool)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
  "event Approval(address indexed owner, address indexed spender, uint256 value)",
]);
const api = await connectApi();
const pair = await loadWalletPair();
const W = h160OfAccountId(u8aToHex(pair.publicKey));
const lpk = JSON.parse(
  readFileSync(
    process.env.SEAM_CREDIT_LENDER_KEY_FILE ?? "/home/box/secrets/seam-credit-lender-evm.json",
    "utf8",
  ),
).privateKey;
const L = privateKeyToAccount(lpk);
const chain = defineChain({
  id: 420420777,
  name: "Portaldot V3 testnet",
  nativeCurrency: { name: "tPOT", symbol: "tPOT", decimals: 18 },
  rpcUrls: { default: { http: [EVM_RPC] } },
});
const pub = createPublicClient({ chain, transport: http(EVM_RPC, { timeout: 60_000 }) });
const wal = createWalletClient({
  account: L,
  chain,
  transport: http(EVM_RPC, { timeout: 120_000 }),
});
const LID = fallbackAccountId(L.address);
const WID = u8aToHex(pair.publicKey);

const state = async () => {
  const head = await api.rpc.chain.getFinalizedHead();
  const q = (fn, ...a) => fn.at(head, ...a);
  const [wb, lb, ap, as] = await Promise.all([
    q(api.query.assets.account, ASSET, WID),
    q(api.query.assets.account, ASSET, LID),
    q(api.query.assets.approvals, ASSET, WID, LID),
    q(api.query.assets.asset, ASSET),
  ]);
  const rd = async (fn, args) =>
    BigInt(
      await pub
        .readContract({
          address: PRECOMPILE,
          abi: ABI,
          functionName: fn,
          args,
          blockTag: "finalized",
        })
        .catch(() => -1n),
    );
  return {
    pallet: {
      wallet: wb.isSome ? wb.unwrap().balance.toString() : "0",
      evmKey: lb.isSome ? lb.unwrap().balance.toString() : "0",
      approval: ap.isSome ? ap.unwrap().amount.toString() : "0",
      approvalDeposit: ap.isSome ? ap.unwrap().deposit.toString() : "0",
      supply: as.unwrap().supply.toString(),
    },
    precompile: {
      wallet: (await rd("balanceOf", [W])).toString(),
      evmKey: (await rd("balanceOf", [L.address])).toString(),
      allowance: (await rd("allowance", [W, L.address])).toString(),
      supply: (await rd("totalSupply", [])).toString(),
    },
  };
};
const decodeLogs = (logs) =>
  logs.map((l) => {
    try {
      const e = decodeEventLog({ abi: ABI, data: l.data, topics: l.topics });
      return {
        address: l.address,
        event: e.eventName,
        args: Object.fromEntries(Object.entries(e.args).map(([k, v]) => [k, String(v)])),
      };
    } catch {
      return { address: l.address, topics: l.topics, data: l.data };
    }
  });
async function evmTx(label, data, type = "legacy") {
  const gasPrice = await pub.getGasPrice();
  const gas = await pub.estimateGas({ account: L.address, to: PRECOMPILE, data });
  const fee =
    type === "legacy"
      ? { type, gasPrice }
      : { type: "eip1559", maxFeePerGas: gasPrice, maxPriorityFeePerGas: 0n };
  const hash = await wal.sendTransaction({ to: PRECOMPILE, data, gas, ...fee });
  const rc = await pub.waitForTransactionReceipt({ hash, timeout: 180_000, pollingInterval: 3000 });
  for (let i = 0; i < 40; i++) {
    const f = await pub.getBlock({ blockTag: "finalized" });
    if (f.number >= rc.blockNumber) break;
    await new Promise((r) => setTimeout(r, 3000));
  }
  const tx = await pub.getTransaction({ hash });
  log(`${label}: ${rc.status} ${hash} #${rc.blockNumber} type=${tx.type}`);
  return {
    label,
    txHash: hash,
    type: tx.type,
    block: { number: Number(rc.blockNumber), hash: rc.blockHash },
    status: rc.status,
    gasEstimate: gas.toString(),
    gasUsed: rc.gasUsed.toString(),
    effectiveGasPrice: rc.effectiveGasPrice.toString(),
    feeWei: (rc.gasUsed * rc.effectiveGasPrice).toString(),
    logs: decodeLogs(rc.logs),
  };
}
const callProbe = async (from, data) => {
  const r = await rawRpc(EVM_RPC, "eth_call", [{ from, to: PRECOMPILE, data }, "latest"]);
  return r.error
    ? {
        reverted: true,
        code: r.error.code,
        message: String(r.error.message).slice(0, 160),
        data: r.error.data,
      }
    : { reverted: false, result: r.result };
};
const steps = [];
const s0 = await state();
log("start", JSON.stringify(s0));

// 1. W approve(L, 7): Substrate revive.call into the precompile
const a1 = await reviveCallFromWallet(api, pair, {
  label: "W approve(L, 7)",
  dest: PRECOMPILE,
  data: encodeFunctionData({ abi: ABI, functionName: "approve", args: [L.address, 7n] }),
});
a1.after = await state();
steps.push(a1);
log(a1.label, a1.success, a1.txHash);
// 2. L transferFrom(W, L, 5)
const t2 = await evmTx(
  "L transferFrom(W, L, 5)",
  encodeFunctionData({ abi: ABI, functionName: "transferFrom", args: [W, L.address, 5n] }),
);
t2.after = await state();
steps.push(t2);
// 3. failure probes (eth_call, nothing signed)
const probes = {
  transferFromAboveAllowance: await callProbe(
    L.address,
    encodeFunctionData({ abi: ABI, functionName: "transferFrom", args: [W, L.address, 3n] }),
  ),
  transferAboveBalance: await callProbe(
    L.address,
    encodeFunctionData({ abi: ABI, functionName: "transfer", args: [W, 10n ** 12n] }),
  ),
  transferToFreshUnmappedNativeH160: await callProbe(
    L.address,
    encodeFunctionData({
      abi: ABI,
      functionName: "transfer",
      args: [
        h160OfAccountId(
          u8aToHex(new Keyring({ type: "sr25519" }).addFromUri(mnemonicGenerate()).publicKey),
        ),
        1n,
      ],
    }),
  ),
  transferFromWithoutApprovalByWallet: await callProbe(
    W,
    encodeFunctionData({ abi: ABI, functionName: "transferFrom", args: [L.address, W, 1n] }),
  ),
};
// 4. L transfer(W, 5) as an EIP-1559 (type-2) transaction: returns the tokens
const t4 = await evmTx(
  "L transfer(W, 5) [type-2]",
  encodeFunctionData({ abi: ABI, functionName: "transfer", args: [W, 5n] }),
  "eip1559",
);
t4.after = await state();
steps.push(t4);
// 5. W approve(L, 0): clears the approval and its deposit
const a5 = await reviveCallFromWallet(api, pair, {
  label: "W approve(L, 0)",
  dest: PRECOMPILE,
  data: encodeFunctionData({ abi: ABI, functionName: "approve", args: [L.address, 0n] }),
});
a5.after = await state();
steps.push(a5);
log(a5.label, a5.success, a5.txHash);

const d = (a, b, k) => BigInt(b.pallet[k]) - BigInt(a.pallet[k]);
const checks = {
  approveSetsPalletApproval:
    a1.after.pallet.approval === "7" && a1.after.precompile.allowance === "7",
  approvalDepositHeld: a1.after.pallet.approvalDeposit,
  transferFromMovesAndDecrements:
    d(a1.after, t2.after, "wallet") === -5n &&
    d(a1.after, t2.after, "evmKey") === 5n &&
    t2.after.pallet.approval === "2" &&
    t2.after.precompile.allowance === "2",
  transferFromEmitsTransfer: t2.logs.some((l) => l.event === "Transfer" && l.args.value === "5"),
  transferReturns:
    d(t2.after, t4.after, "wallet") === 5n && d(t2.after, t4.after, "evmKey") === -5n,
  type2Accepted: t4.status === "success" && t4.type === "eip1559",
  approveZeroClears: a5.after.pallet.approval === "0" && a5.after.precompile.allowance === "0",
  supplyUnchanged:
    s0.pallet.supply === a5.after.pallet.supply && a5.after.precompile.supply === s0.pallet.supply,
  precompileEqualsPalletEveryStep: steps.every(
    (s) =>
      s.after.pallet.wallet === s.after.precompile.wallet &&
      s.after.pallet.evmKey === s.after.precompile.evmKey &&
      s.after.pallet.approval === s.after.precompile.allowance,
  ),
  failuresRevert: Object.entries(probes)
    .filter(([k]) => k !== "transferToFreshUnmappedNativeH160")
    .every(([, v]) => v.reverted),
  approveEvents: {
    set: a1.events
      ?.filter((e) => e.section === "revive" || e.section === "assets")
      .map((e) => `${e.section}.${e.method}`),
    clear: a5.events
      ?.filter((e) => e.section === "revive" || e.section === "assets")
      .map((e) => `${e.section}.${e.method}`),
  },
};
log("checks", JSON.stringify(checks));
saveEvidence("erc20-surface", {
  kind: "seam3-erc20-precompile-surface",
  network: "Portaldot V3 testnet",
  specVersion: api.runtimeVersion.specVersion.toNumber(),
  explorer: EXPLORER,
  asset: { id: ASSET, precompile: PRECOMPILE, decimals: 0, note: "SEAM test asset, no value" },
  parties: {
    wallet: { ss58: pair.address, h160: W, accountId32: WID, path: "Substrate revive.call" },
    evmKey: { h160: L.address, accountId32: LID, path: "eth_sendRawTransaction" },
  },
  start: s0,
  steps,
  probes,
  checks,
});
await api.disconnect();
process.exit(Object.entries(checks).every(([_k, v]) => typeof v !== "boolean" || v) ? 0 : 1);
