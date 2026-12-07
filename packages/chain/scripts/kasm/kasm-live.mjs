#!/usr/bin/env node
// Portaldot V3 TESTNET: KASM (pallet-contracts, ink! 5.1.1 / cargo-contract 5.0.3) live verification.
//  --phase upload-cycle : upload guide_flipper code, verify CodeStored + code hash + deposit, then remove_code and
//                         verify the deposit refund (peak lock = upload deposit; net = fees).
//  --phase lifecycle    : instantiate seam_flipper (upload+instantiate), query/flip/event, Err rollback, trap rollback,
//                         unauthorized owner_set, insufficient Weight, unknown selector, then terminate + remove_code
//                         (all deposits returned). Refuses to start unless free balance covers the dry-run deposit
//                         + fee margin AND the measured net-spend cap allows it.
//   SEAM_SIGNER=<keystore> SEAM_SIGNER_PASSWORD=... node packages/chain/scripts/kasm/kasm-live.mjs --phase upload-cycle --cap 2
import { readFileSync } from "node:fs";
import { u8aToHex } from "@polkadot/util";
import { connectApi, loadWalletPair, log, saveEvidence, submitFromWallet } from "../kvm/lib.mjs";
import {
  polkadotKasmRuntime,
  KasmAdapter,
  inkInput,
  inkSelector,
  scaleBool,
  decodeInkResult,
  judgeKasmReceipt,
} from "../../dist/index.js";

const arg = (k, d) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? process.argv[i + 1] : d;
};
const PHASE = arg("phase", "upload-cycle");
const UNIT = 10n ** 14n;
const CAP = BigInt(Math.round(Number(arg("cap", "2")) * 1e6)) * (UNIT / 1_000_000n); // max NET spend (tPOT)
const api = await connectApi();
const pair = await loadWalletPair();
const O = pair.address;
const k = new KasmAdapter(polkadotKasmRuntime(api));
const total = async () => {
  const a = await api.query.system.account(O);
  return a.data.free.toBigInt() + a.data.reserved.toBigInt();
};
const freeOf = async () => (await api.query.system.account(O)).data.free.toBigInt();
const art = (n) => ({
  wasm: u8aToHex(readFileSync(`contracts/kasm-flipper/artifacts/${n}.wasm`)),
  meta: JSON.parse(readFileSync(`contracts/kasm-flipper/artifacts/${n}.json`, "utf8")),
});
const t0 = await total();
const steps = [];
const spent = async () => t0 - (await total());
const guard = async (label) => {
  const s = await spent();
  if (s > CAP) throw new Error(`net spend ${s} > cap ${CAP} before ${label}; stopping`);
};
const tpot = (p) => `${p / UNIT}.${(p % UNIT).toString().padStart(14, "0")}`;
const record = {};

if (PHASE === "upload-cycle") {
  const { wasm, meta } = art("guide_flipper");
  const up = await k.preflightUpload(O, wasm);
  const lowLimit = await polkadotKasmRuntime(api).uploadCode(O, wasm, up.deposit - 1n);
  record.dryRun = {
    codeHash: up.codeHash,
    deposit: up.deposit?.toString(),
    depositLimitMinus1: lowLimit,
  };
  const free = await freeOf();
  if (!up.ok || free < up.deposit + UNIT)
    throw new Error(`cannot upload: ${JSON.stringify(record.dryRun)} free ${free}`);
  await guard("upload");
  const s1 = await submitFromWallet(
    api,
    pair,
    api.tx.contracts.uploadCode(wasm, up.deposit, "Enforced"),
    "upload_code(guide_flipper)",
  );
  s1.receipt = judgeKasmReceipt(s1.events, s1.dispatchError);
  const info = await api.query.contracts.codeInfoOf(up.codeHash);
  s1.codeInfo = info.isSome ? info.unwrap().toJSON() : null;
  s1.pristine = (await api.query.contracts.pristineCode(up.codeHash)).isSome;
  steps.push(s1);
  // unauthorized removal is impossible to probe without a second funded sr25519 key; owner removal:
  const s2 = await submitFromWallet(
    api,
    pair,
    api.tx.contracts.removeCode(up.codeHash),
    "remove_code(guide_flipper)",
  );
  s2.receipt = judgeKasmReceipt(s2.events, s2.dispatchError);
  s2.codeInfoAfter = (await api.query.contracts.codeInfoOf(up.codeHash)).isSome;
  steps.push(s2);
  record.checks = {
    codeStored: s1.success && s1.receipt.codeStored.includes(up.codeHash),
    codeHashEqualsMetadataSourceHash: up.codeHash === meta.source.hash,
    reservedEqualsDryRunDeposit: BigInt(s1.nativeDelta.reserved) === up.deposit,
    codeInfoOwnerIsUploader: s1.codeInfo?.owner === O,
    removeRefundsExactDeposit: s2.success && BigInt(s2.nativeDelta.reserved) === -up.deposit,
    codeGone: s2.codeInfoAfter === false,
    depositLimitBelowRequiredRejected: !!lowLimit.dispatchError,
  };
}

if (PHASE === "lifecycle") {
  const { wasm, meta } = art("seam_flipper");
  const salt = u8aToHex(new TextEncoder().encode(`seam3-${Date.now()}`));
  const ctor = inkInput(inkSelector("new"), scaleBool(false));
  const pre = await k.preflightInstantiate(O, { upload: wasm }, ctor, salt);
  const need = pre.dryRun.storageDeposit + 2n * UNIT; // deposit + generous fee margin for ~12 extrinsics
  const free = await freeOf();
  record.dryRun = {
    ok: pre.ok,
    reasons: pre.reasons,
    storageDeposit: pre.dryRun.storageDeposit.toString(),
    gasRequired: pre.dryRun.gasRequired,
    account: pre.dryRun.account,
    needWithMargin: need.toString(),
    free: free.toString(),
  };
  if (!pre.ok || free < need) {
    record.blocked = `need ${tpot(need)} tPOT free on ${O}, have ${tpot(free)}`;
    log(record.blocked);
  } else {
    await guard("instantiate");
    const s1 = await submitFromWallet(
      api,
      pair,
      api.tx.contracts.instantiateWithCode(
        0,
        pre.limits.gasLimit,
        pre.dryRun.storageDeposit,
        wasm,
        ctor,
        salt,
      ),
      "instantiate_with_code(seam_flipper,new(false))",
    );
    s1.receipt = judgeKasmReceipt(s1.events, s1.dispatchError);
    steps.push(s1);
    const C = s1.receipt.instantiated[0]?.contract;
    if (!C) throw new Error("no Instantiated event");
    const get = async () => {
      const r = await k.query(O, C, inkSelector("get"));
      return decodeInkResult(r.data).payload === "0x01";
    };
    const call = async (label, input, opts = {}) => {
      const p = await k.preflightCall(O, C, input);
      const gas = opts.gas ??
        p.limits?.gasLimit ?? {
          refTime: p.dryRun.gasRequired.refTime * 2n,
          proofSize: p.dryRun.gasRequired.proofSize * 2n,
        };
      const s = await submitFromWallet(
        api,
        pair,
        api.tx.contracts.call(C, 0, gas, opts.depositLimit ?? null, input),
        label,
        { expectFailure: !!opts.expectFailure },
      );
      s.preflight = {
        ok: p.ok,
        reasons: p.reasons,
        reverted: p.dryRun.reverted,
        data: p.dryRun.data,
        gasRequired: p.dryRun.gasRequired,
        storageDeposit: p.dryRun.storageDeposit.toString(),
      };
      s.receipt = judgeKasmReceipt(s.events, s.dispatchError);
      s.valueAfter = await get();
      steps.push(s);
      return s;
    };
    record.initial = await get();
    await guard("flip");
    const flip = await call("flip()", inkSelector("flip"));
    const errSel = await call(
      "set_then_err(false) [Err -> revert flag]",
      inkInput(inkSelector("set_then_err"), scaleBool(false)),
      { expectFailure: true },
    );
    const trap = await call(
      "set_then_trap(false) [trap]",
      inkInput(inkSelector("set_then_trap"), scaleBool(false)),
      { expectFailure: true },
    );
    const unknown = await call("unknown selector 0xdeadbeef", "0xdeadbeef", {
      expectFailure: true,
    });
    const lowGas = await call("flip() with ref_time below required", inkSelector("flip"), {
      expectFailure: true,
      gas: {
        refTime: flip.preflight.gasRequired.refTime / 4n,
        proofSize: flip.preflight.gasRequired.proofSize,
      },
    });
    const owner = await call(
      "owner_set(false) by owner",
      inkInput(inkSelector("owner_set"), scaleBool(false)),
    );
    // Unauthorized owner_set from a different origin: dry-run with another account (public read-only simulation).
    const other = "5DLidqGMmT1jz3EUe12TU3tAfooTQPgbh3nRCNFMSFombcVs";
    const unauth = await k.query(other, C, inkInput(inkSelector("owner_set"), scaleBool(true)));
    const unauthTerm = await k.query(other, C, inkSelector("terminate"));
    record.unauthorized = {
      ownerSet: {
        reverted: unauth.reverted,
        data: unauth.data,
        decoded: decodeInkResult(unauth.data, { fallible: true }),
      },
      terminate: { reverted: unauthTerm.reverted, data: unauthTerm.data },
    };
    const term = await call("terminate() by owner", inkSelector("terminate"));
    const codeHash = meta.source.hash;
    const rc = await submitFromWallet(
      api,
      pair,
      api.tx.contracts.removeCode(codeHash),
      "remove_code(seam_flipper)",
    );
    steps.push(rc);
    const flipped = flip.receipt.emitted[0];
    record.checks = {
      instantiated: s1.success && !!C,
      initialFalse: record.initial === false,
      flipFlipsAndEmits: flip.success && flip.valueAfter === true && !!flipped,
      eventSignatureTopicMatchesMetadata:
        flipped?.topics?.[0] === meta.spec.events[0].signature_topic,
      errRolledBack: errSel.valueAfter === true && errSel.preflight.reverted === true,
      trapRolledBack: trap.valueAfter === true && trap.success === false,
      unknownSelectorFails: unknown.success === false,
      insufficientWeightFails: lowGas.success === false && lowGas.valueAfter === true,
      ownerSetWorks: owner.success && owner.valueAfter === false,
      unauthorizedRefused: unauth.reverted === true && unauthTerm.reverted === true,
      terminateSucceeded: term.success && term.receipt.terminated.length === 1,
      codeRemoved: rc.success,
    };
  }
}
const net = await spent();
record.netSpendPlanck = net.toString();
record.netSpendTpot = tpot(net);
log("net spend", tpot(net), "checks", JSON.stringify(record.checks));
saveEvidence(
  `kasm-${PHASE}`,
  {
    kind: `seam3-kasm-${PHASE}`,
    network: "Portaldot V3 testnet",
    specVersion: api.runtimeVersion.specVersion.toNumber(),
    origin: O,
    toolchain: { ink: "5.1.1", cargoContract: "5.0.3", rustc: "1.86.0" },
    ...record,
    steps,
  },
  "kasm",
);
await api.disconnect();
