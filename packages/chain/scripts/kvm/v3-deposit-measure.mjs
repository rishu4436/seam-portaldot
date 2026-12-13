#!/usr/bin/env node
// Portaldot V3 TESTNET: measure contract-deployment storage deposits after the 2026-12 deposit cut (spec 3003).
// Deploys two salted Solidity contracts (never-seen code hashes) via Substrate Revive.instantiate_with_code from the
// SEAM wallet, and records the exact deposit split from events and balance deltas. --dry-run signs nothing.
//   SEAM_SIGNER=<keystore> SEAM_SIGNER_PASSWORD=... node packages/chain/scripts/kvm/v3-deposit-measure.mjs [--dry-run]
import { u8aToHex, hexToU8a } from "@polkadot/util";
import { decodeAddress, keccakAsHex } from "@polkadot/util-crypto";
import { encodeAbiParameters } from "viem";
import {
  compileSol,
  connectApi,
  loadWalletPair,
  log,
  saveEvidence,
  solc0824,
  submitFromWallet,
} from "./lib.mjs";

const DRY = process.argv.includes("--dry-run");
// --live-only <name>: deploy only that contract live; the other is measured by dry run (dry run == live is checked on the deployed one)
const LIVE_ONLY = process.argv.includes("--live-only")
  ? process.argv[process.argv.indexOf("--live-only") + 1]
  : null;
const UNIT = 10n ** 14n;
const tpot = (p) =>
  `${p < 0n ? "-" : ""}${(p < 0n ? -p : p) / UNIT}.${((p < 0n ? -p : p) % UNIT).toString().padStart(14, "0")}`;
const api = await connectApi();
const spec = api.runtimeVersion.specVersion.toNumber();
const consts = Object.fromEntries(
  [
    "depositPerByte",
    "depositPerItem",
    "depositPerChildTrieItem",
    "codeHashLockupDepositPercent",
  ].map((k) => [k, api.consts.revive[k].toString()]),
);
const { solc: s, version: solcVersion } = await solc0824();
const out = { spec, consts, solcVersion, settings: "optimizer runs 200, cancun", contracts: [] };
const pair = DRY ? null : await loadWalletPair();
const origin = pair ? pair.address : "5ExjaoAwuDG42GbnX6GQBdhNugSv59nXj2HKiUXoS7qkhFV1";
const originId = u8aToHex(decodeAddress(origin));
for (const [file, name] of [
  ["DepositProbeSmall.sol", "DepositProbeSmall"],
  ["DepositProbeLarge.sol", "DepositProbeLarge"],
]) {
  const c = compileSol(s, [file])[file][name];
  const init = `0x${c.evm.bytecode.object}`;
  const runtimeBytes = c.evm.deployedBytecode.object.length / 2;
  const code = init + encodeAbiParameters([{ type: "uint256" }], [7n]).slice(2);
  const codeHash = keccakAsHex(hexToU8a(code));
  const seen =
    (await api.query.revive.codeInfoOf(codeHash)).isSome ||
    (await api.query.revive.pristineCode(codeHash)).isSome;
  const up = await api.call.reviveApi.uploadCode(originId, code, null);
  const dr = await api.call.reviveApi.instantiate(
    originId,
    0,
    null,
    null,
    { Upload: code },
    "0x",
    null,
  );
  const r = {
    name,
    file,
    initCodeBytes: (code.length - 2) / 2,
    runtimeBytes,
    codeHash,
    codeHashAlreadyOnChain: seen,
    dryRun: {
      upload: up.toJSON(),
      instantiate: {
        storageDeposit: dr.storageDeposit.toJSON(),
        weightRequired: dr.weightRequired.toJSON(),
        result: dr.result.isOk ? "ok" : dr.result.toJSON(),
      },
    },
  };
  log(
    name,
    "init",
    r.initCodeBytes,
    "runtime",
    runtimeBytes,
    "seen",
    seen,
    "dry deposit",
    JSON.stringify(r.dryRun.instantiate.storageDeposit),
    "upload",
    JSON.stringify(r.dryRun.upload),
  );
  if (seen) throw new Error(`${name} code hash already on chain; change the salt`);
  if (!DRY && (!LIVE_ONLY || LIVE_ONLY === name)) {
    const w = dr.weightRequired;
    const weight = {
      refTime: (w.refTime.toBigInt() * 12n) / 10n,
      proofSize: (w.proofSize.toBigInt() * 12n) / 10n,
    };
    const charge = dr.storageDeposit.asCharge.toBigInt();
    const st = await submitFromWallet(
      api,
      pair,
      api.tx.revive.instantiateWithCode(0, weight, charge, code, "0x", null),
      `instantiate_with_code(${name})`,
    );
    const held = st.events.filter(
      (e) => e.section === "balances" && (e.method === "Held" || e.method === "TransferAndHold"),
    );
    // Revive holds deposits with TransferAndHold; split by reason. Balances.Held is kept for runtimes that use it.
    const reason = (e) =>
      e.data?.[0] && typeof e.data[0] === "object" ? String(Object.values(e.data[0])[0] ?? "") : "";
    const amount = (e) => BigInt(Array.isArray(e.data) ? e.data[e.data.length - 1] : 0);
    const sum = (f) => held.filter(f).reduce((a, e) => a + amount(e), 0n);
    const codeDeposit = sum(
      (e) =>
        e.method === "Held" ||
        (e.method === "TransferAndHold" && /CodeUploadDepositReserve/i.test(reason(e))),
    );
    const contractDeposit = sum(
      (e) => e.method === "TransferAndHold" && !/CodeUploadDepositReserve/i.test(reason(e)),
    );
    const mintedEd = st.events
      .filter((e) => e.section === "balances" && e.method === "Minted")
      .reduce((a, e) => a + amount(e), 0n);
    const fee = st.events
      .filter((e) => e.section === "transactionPayment")
      .reduce((a, e) => a + BigInt(e.data[1]), 0n);
    r.live = {
      ...st,
      codeDeposit: codeDeposit.toString(),
      contractDeposit: contractDeposit.toString(),
      totalDeposit: (codeDeposit + contractDeposit).toString(),
      mintedExistentialDeposit: mintedEd.toString(),
      depositSplitByReason: held.map((e) => ({
        method: e.method,
        reason: reason(e),
        amount: amount(e).toString(),
      })),
      fee: fee.toString(),
      contract: st.events.find((e) => e.method === "Instantiated")?.data,
    };
    r.live.matchesDryRun = codeDeposit + contractDeposit === charge;
    log(
      name,
      "code deposit",
      tpot(codeDeposit),
      "contract deposit",
      tpot(contractDeposit),
      "fee",
      tpot(fee),
      "matches dry run",
      r.live.matchesDryRun,
    );
  }
  out.contracts.push(r);
}
const [a, b] = out.contracts;
const dep = (r) => BigInt(r.live?.totalDeposit ?? r.dryRun.instantiate.storageDeposit.charge ?? 0);
const slope = (dep(b) - dep(a)) / BigInt(b.initCodeBytes - a.initCodeBytes);
out.fit = {
  perCodeBytePlanck: slope.toString(),
  perCodeByteTpot: tpot(slope),
  fixedPlanck: (dep(a) - slope * BigInt(a.initCodeBytes)).toString(),
  fixedTpot: tpot(dep(a) - slope * BigInt(a.initCodeBytes)),
  basis: DRY ? "dry run" : LIVE_ONLY ? `live ${LIVE_ONLY}, dry run for the other` : "live",
};
out.old = {
  note: "spec 3002 measurements (SeamP2PCredit / Counter): ~13.5 tPOT fixed + ~0.078 tPOT per runtime byte; depositPerByte 0.06, depositPerItem 0.15 tPOT",
};
log("fit", JSON.stringify(out.fit));
saveEvidence(
  DRY ? "deposit-measure-dryrun" : "deposit-measure",
  { kind: "seam3-deposit-measure", network: "Portaldot V3 testnet", origin, ...out },
  "seam2",
);
await api.disconnect();
