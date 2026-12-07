#!/usr/bin/env node
// Portaldot V3 TESTNET, free: ContractsApi upload_code / instantiate dry runs for the built ink! artifacts.
// Exact code deposit, instance deposit and Weight from the live runtime. Signs nothing.
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { u8aToHex } from "@polkadot/util";
import { connectApi, log, saveEvidence } from "../kvm/lib.mjs";
import {
  polkadotKasmRuntime,
  KasmAdapter,
  inkInput,
  inkSelector,
  scaleBool,
} from "../../dist/index.js";

const ORIGIN = process.env.SEAM_KASM_ORIGIN ?? "5ExjaoAwuDG42GbnX6GQBdhNugSv59nXj2HKiUXoS7qkhFV1";
const api = await connectApi();
const k = new KasmAdapter(polkadotKasmRuntime(api));
const consts = Object.fromEntries(
  Object.keys(api.consts.contracts).map((n) => [n, api.consts.contracts[n].toJSON()]),
);
const arts = ["seam_flipper", "guide_flipper"].map((n) => {
  const wasm = readFileSync(`contracts/kasm-flipper/artifacts/${n}.wasm`);
  const meta = JSON.parse(readFileSync(`contracts/kasm-flipper/artifacts/${n}.json`, "utf8"));
  return {
    name: n,
    wasm: u8aToHex(wasm),
    bytes: wasm.length,
    sha256: createHash("sha256").update(wasm).digest("hex"),
    codeHash: meta.source.hash,
    ink: meta.source.language,
    compiler: meta.source.compiler,
    cargoContract: meta.source.build_info?.cargo_contract_version,
  };
});
const out = [];
for (const a of arts) {
  const upload = await k.preflightUpload(ORIGIN, a.wasm);
  const inst = await k.preflightInstantiate(
    ORIGIN,
    { upload: a.wasm },
    inkInput(inkSelector("new"), scaleBool(false)),
    u8aToHex(new TextEncoder().encode(`seam-${Date.now()}`)),
  );
  const r = {
    ...a,
    wasm: undefined,
    upload: { ...upload, deposit: upload.deposit?.toString() },
    instantiateWithCode: {
      ok: inst.ok,
      reasons: inst.reasons,
      storageDeposit: inst.dryRun.storageDeposit.toString(),
      gasRequired: {
        refTime: inst.dryRun.gasRequired.refTime.toString(),
        proofSize: inst.dryRun.gasRequired.proofSize.toString(),
      },
      account: inst.dryRun.account,
      debug: inst.dryRun.debugMessage,
    },
  };
  r.instanceDepositOnly =
    upload.deposit !== undefined ? (inst.dryRun.storageDeposit - upload.deposit).toString() : null;
  r.codeHashMatchesMetadata = upload.codeHash === a.codeHash;
  log(
    a.name,
    a.bytes,
    "bytes; upload deposit",
    r.upload.deposit,
    "instantiateWithCode deposit",
    r.instantiateWithCode.storageDeposit,
    "weight",
    JSON.stringify(r.instantiateWithCode.gasRequired),
    "codeHash ok",
    r.codeHashMatchesMetadata,
    inst.reasons.join(";"),
  );
  out.push(r);
}
saveEvidence(
  "kasm-dryrun",
  {
    kind: "seam3-kasm-dryrun",
    network: "Portaldot V3 testnet",
    specVersion: api.runtimeVersion.specVersion.toNumber(),
    origin: ORIGIN,
    contractsConstants: consts,
    artifacts: out,
  },
  "kasm",
);
await api.disconnect();
