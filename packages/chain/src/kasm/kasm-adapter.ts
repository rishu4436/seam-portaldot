/**
 * KasmAdapter: SEAM's adapter for Portaldot KASM (pallet-contracts, ink! 5.x Wasm). Separate from the native runtime
 * adapter and the KvmAdapter (§37.1): SS58/AccountId32 contract addresses, SCALE-encoded ink! messages (blake2_256
 * selectors), two-dimensional Weight (ref_time, proof_size) plus a separate storage deposit, and receipts verified from
 * finalized System.Events (Contracts.ContractEmitted with ink! v5 signature topics), never from a dry run alone.
 *
 * Read-only simulation (ContractsApi_*) and state-changing extrinsics are separate methods; this adapter never signs.
 * Behaviour verified live: evidence/testnet-v3/kasm/*.json.
 */
import { blake2AsU8a } from "@polkadot/util-crypto";
import { u8aToHex, hexToU8a, compactToU8a, u8aConcat } from "@polkadot/util";

import type { Hex } from "../types.js";

export interface Weight2D {
  refTime: bigint;
  proofSize: bigint;
}

/** Normalised ContractsApi result (call / instantiate). */
export interface KasmDryRun {
  gasConsumed: Weight2D;
  gasRequired: Weight2D;
  /** Positive = charge, negative = refund (planck). */
  storageDeposit: bigint;
  /** Dispatch-level error (module error name) or undefined. */
  dispatchError?: string;
  /** Contract-level: REVERT flag set (ink! returns Err(LangError) / Err(user error) with revert, or traps). */
  reverted: boolean;
  data: Hex;
  /** Instantiate only. */
  account?: string;
  debugMessage?: string;
}

export interface KasmUploadDryRun {
  codeHash?: Hex;
  deposit?: bigint;
  dispatchError?: string;
}

export interface KasmRuntime {
  call(
    origin: string,
    dest: string,
    value: bigint,
    gasLimit: Weight2D | null,
    depositLimit: bigint | null,
    input: Hex,
  ): Promise<KasmDryRun>;
  instantiate(
    origin: string,
    value: bigint,
    gasLimit: Weight2D | null,
    depositLimit: bigint | null,
    code: { upload: Hex } | { existing: Hex },
    data: Hex,
    salt: Hex,
  ): Promise<KasmDryRun>;
  uploadCode(origin: string, code: Hex, depositLimit: bigint | null): Promise<KasmUploadDryRun>;
}

/** ink! message/constructor selector: first 4 bytes of blake2_256(label). Matches the metadata `selector`. */
export function inkSelector(label: string): Hex {
  return u8aToHex(blake2AsU8a(new TextEncoder().encode(label), 256).slice(0, 4));
}

/** Encodes `selector ++ SCALE(args)`; args must already be SCALE-encoded byte strings. */
export function inkInput(selector: Hex, ...scaleArgs: (Uint8Array | Hex)[]): Hex {
  return u8aToHex(
    u8aConcat(
      hexToU8a(selector),
      ...scaleArgs.map((a) => (typeof a === "string" ? hexToU8a(a) : a)),
    ),
  );
}

export const scaleBool = (b: boolean): Uint8Array => new Uint8Array([b ? 1 : 0]);
export const scaleBytes = (b: Uint8Array): Uint8Array => u8aConcat(compactToU8a(b.length), b);

/**
 * Decodes an ink! 5 message return `Result<T, LangError>`; T for a fallible message is itself `Result<V, E>`.
 * Returns the outer/inner tags so callers can tell LangError, a returned user Err, and success apart.
 */
export function decodeInkResult(
  data: Hex,
  opts: { fallible?: boolean } = {},
): { lang: "ok" | "lang-error"; inner?: "ok" | "err"; payload: Hex } {
  const u = hexToU8a(data);
  if (u.length === 0) return { lang: "lang-error", payload: "0x" };
  if (u[0] !== 0) return { lang: "lang-error", payload: u8aToHex(u.slice(1)) };
  const rest = u.slice(1);
  // `inner` only for messages declared to return Result (a plain bool `true` is also byte 0x01).
  return {
    lang: "ok",
    payload: u8aToHex(rest),
    ...(opts.fallible && rest.length > 0 && (rest[0] === 0 || rest[0] === 1)
      ? { inner: rest[0] === 0 ? ("ok" as const) : ("err" as const) }
      : {}),
  };
}

export interface RuntimeEventLike {
  phase?: { applyExtrinsic?: number } | string | null;
  section: string;
  method: string;
  data: unknown;
  topics?: Hex[];
}

export interface KasmReceipt {
  dispatchOk: boolean;
  dispatchError?: string;
  emitted: { contract: string; data: Hex; topics: Hex[] }[];
  instantiated: { deployer: string; contract: string }[];
  codeStored: Hex[];
  terminated: string[];
  called: { caller: unknown; contract: string }[];
  depositEvents: { method: string; data: unknown }[];
}

/**
 * Verifies a KASM receipt from the events of ONE extrinsic (already filtered by phase, read at a finalized block).
 * A dispatch can succeed while the contract reverted: pallet-contracts reports a reverting call as ExtrinsicFailed
 * (Contracts.ContractReverted), so `dispatchOk` false covers both trap and Err-with-revert.
 */
export function judgeKasmReceipt(events: RuntimeEventLike[], dispatchError?: string): KasmReceipt {
  const r: KasmReceipt = {
    dispatchOk: true,
    emitted: [],
    instantiated: [],
    codeStored: [],
    terminated: [],
    called: [],
    depositEvents: [],
  };
  for (const e of events) {
    const d = e.data as Record<string, unknown> | unknown[];
    const pick = (i: number, k: string): unknown =>
      Array.isArray(d) ? d[i] : (d as Record<string, unknown>)[k];
    if (e.section === "system" && e.method === "ExtrinsicFailed") {
      r.dispatchOk = false;
      r.dispatchError = dispatchError ?? "System.ExtrinsicFailed";
    } else if (e.section === "contracts") {
      if (e.method === "ContractEmitted")
        r.emitted.push({
          contract: String(pick(0, "contract")),
          data: pick(1, "data") as Hex,
          topics: e.topics ?? [],
        });
      else if (e.method === "Instantiated")
        r.instantiated.push({
          deployer: String(pick(0, "deployer")),
          contract: String(pick(1, "contract")),
        });
      else if (e.method === "CodeStored") r.codeStored.push(pick(0, "codeHash") as Hex);
      else if (e.method === "Terminated") r.terminated.push(String(pick(0, "contract")));
      else if (e.method === "Called")
        r.called.push({ caller: pick(0, "caller"), contract: String(pick(1, "contract")) });
      else if (/Deposit|StorageDeposit/i.test(e.method))
        r.depositEvents.push({ method: e.method, data: e.data });
    } else if (
      e.section === "balances" &&
      /Reserved|Unreserved|ReserveRepatriated|Held|Released|TransferOnHold|TransferAndHold|Endowed/.test(
        e.method,
      )
    ) {
      r.depositEvents.push({ method: `balances.${e.method}`, data: e.data });
    }
  }
  return r;
}

const withMargin = (w: Weight2D, pct = 20n): Weight2D => ({
  refTime: (w.refTime * (100n + pct)) / 100n,
  proofSize: (w.proofSize * (100n + pct)) / 100n,
});

export interface KasmPreflight {
  ok: boolean;
  reasons: string[];
  dryRun: KasmDryRun;
  /** Approval-bound limits: weight never below gasRequired; deposit limit = the dry-run charge exactly (no slack). */
  limits?: { gasLimit: Weight2D; storageDepositLimit: bigint };
}

export class KasmAdapter {
  readonly env = "kasm" as const;
  readonly feeModel =
    "Weight (ref_time, proof_size) -> transaction fee, plus a separate storage deposit held on the origin";
  constructor(private readonly runtime: KasmRuntime) {}

  /** Read-only public simulation of a message; nothing is signed or submitted. */
  async query(origin: string, contract: string, input: Hex, value = 0n): Promise<KasmDryRun> {
    return this.runtime.call(origin, contract, value, null, null, input);
  }

  /** Preflight for a state-changing call: refuses when the dry run fails or reverts (Err-with-revert or trap). */
  async preflightCall(
    origin: string,
    contract: string,
    input: Hex,
    value = 0n,
  ): Promise<KasmPreflight> {
    const dryRun = await this.runtime.call(origin, contract, value, null, null, input);
    return this.judge(dryRun);
  }

  async preflightInstantiate(
    origin: string,
    code: { upload: Hex } | { existing: Hex },
    data: Hex,
    salt: Hex,
    value = 0n,
  ): Promise<KasmPreflight> {
    const dryRun = await this.runtime.instantiate(origin, value, null, null, code, data, salt);
    return this.judge(dryRun);
  }

  async preflightUpload(origin: string, code: Hex): Promise<KasmUploadDryRun & { ok: boolean }> {
    const r = await this.runtime.uploadCode(origin, code, null);
    return { ...r, ok: !r.dispatchError && r.codeHash !== undefined };
  }

  private judge(dryRun: KasmDryRun): KasmPreflight {
    const reasons: string[] = [];
    if (dryRun.dispatchError) reasons.push(`dispatch error: ${dryRun.dispatchError}`);
    if (dryRun.reverted) reasons.push("contract reverted (REVERT flag)");
    if (reasons.length) return { ok: false, reasons, dryRun };
    return {
      ok: true,
      reasons,
      dryRun,
      limits: {
        gasLimit: withMargin(dryRun.gasRequired),
        storageDepositLimit: dryRun.storageDeposit > 0n ? dryRun.storageDeposit : 0n,
      },
    };
  }
}

/** Binds a polkadot.js ApiPromise (structurally typed so this package needs no runtime dependency on it). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function polkadotKasmRuntime(api: any): KasmRuntime {
  const w = (x: Weight2D | null) => (x ? { refTime: x.refTime, proofSize: x.proofSize } : null);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const norm = (r: any, kind: "call" | "instantiate"): KasmDryRun => {
    const sd = r.storageDeposit;
    const storageDeposit = sd.isCharge ? sd.asCharge.toBigInt() : -sd.asRefund.toBigInt();
    const base = {
      gasConsumed: {
        refTime: r.gasConsumed.refTime.toBigInt(),
        proofSize: r.gasConsumed.proofSize.toBigInt(),
      },
      gasRequired: {
        refTime: r.gasRequired.refTime.toBigInt(),
        proofSize: r.gasRequired.proofSize.toBigInt(),
      },
      storageDeposit,
      debugMessage: r.debugMessage
        ? new TextDecoder().decode(r.debugMessage.toU8a(true))
        : undefined,
    };
    if (r.result.isErr) {
      const e = r.result.asErr;
      const name = e.isModule
        ? (({ section, name }: { section: string; name: string }) => `${section}.${name}`)(
            api.registry.findMetaError(e.asModule),
          )
        : e.toString();
      return { ...base, dispatchError: name, reverted: false, data: "0x" };
    }
    const ok = r.result.asOk;
    const exec = kind === "instantiate" ? ok.result : ok;
    const fj = exec.flags.toJSON();
    const bits =
      typeof fj === "object" && fj !== null
        ? Number((fj as { bits?: number }).bits ?? 0)
        : Number(fj);
    return {
      ...base,
      reverted: (bits & 1) === 1,
      data: exec.data.toHex(),
      ...(kind === "instantiate" ? { account: ok.accountId.toString() } : {}),
    };
  };
  return {
    async call(origin, dest, value, gasLimit, depositLimit, input) {
      return norm(
        await api.call.contractsApi.call(origin, dest, value, w(gasLimit), depositLimit, input),
        "call",
      );
    },
    async instantiate(origin, value, gasLimit, depositLimit, code, data, salt) {
      const c = "upload" in code ? { Upload: code.upload } : { Existing: code.existing };
      return norm(
        await api.call.contractsApi.instantiate(
          origin,
          value,
          w(gasLimit),
          depositLimit,
          c,
          data,
          salt,
        ),
        "instantiate",
      );
    },
    async uploadCode(origin, code, depositLimit) {
      const r = await api.call.contractsApi.uploadCode(origin, code, depositLimit, "Enforced");
      if (r.isErr) {
        const e = r.asErr;
        return {
          dispatchError: e.isModule
            ? (({ section, name }: { section: string; name: string }) => `${section}.${name}`)(
                api.registry.findMetaError(e.asModule),
              )
            : e.toString(),
        };
      }
      const ok = r.asOk;
      return { codeHash: ok.codeHash.toHex(), deposit: ok.deposit.toBigInt() };
    },
  };
}
