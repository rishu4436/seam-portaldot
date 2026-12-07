/**
 * Browser-safe native (Substrate) helpers for Shield: read a wallet's Assets-pallet allowances, build the
 * unsigned `Assets.cancel_approval` call that revokes one, decode any call into runtime names for pre-sign
 * analysis, and prepare/submit a single wallet-signed call with the same checks as native swaps
 * (signed bytes must match the request, signed dry run must pass, submit once, hash computed locally).
 * Nothing here signs: the signature always comes from the user's wallet.
 */
import { u8aToHex } from "@polkadot/util";
import { blake2AsHex, decodeAddress, encodeAddress } from "@polkadot/util-crypto";
import type { Hex, RuntimeFacts } from "@seam/compiler/facts";
import { decodeRuntime } from "./runtime.js";
import { readNativeSwapContext, type NativeSwapContext } from "./native-swap.js";
import { fakeSignedExtrinsic } from "./preflight-core.js";
import {
  assembleSignedExtrinsic,
  buildSigningRequest,
  verifySignedAgainstRequest,
  type SigningRequest,
} from "./signing.js";
import { dryRunOne } from "./dryrun-core.js";
import { clientFromSend, toBigInt, toSafeNumber, type RpcSend } from "./rpc-core.js";

const need: (c: unknown, m: string) => asserts c = (c, m) => {
  if (!c) throw new Error(m);
};
const accountId = (address: string) => {
  const bytes = decodeAddress(address);
  need(bytes.length === 32, "A native AccountId32 address is required.");
  return bytes;
};

export interface NativeApproval {
  assetId: number;
  owner: string;
  delegate: string;
  amount: string;
  /** Native deposit held while the approval exists (returned when it is cancelled). */
  deposit: string;
}

type Entry = {
  keyPrefix(...a: unknown[]): Uint8Array;
  meta: { type: { asMap: { value: unknown } } };
};

/** Reads every allowance `owner` granted on the given assets at the context block (at most 64 assets). */
export async function readNativeApprovals(
  send: RpcSend,
  ctx: NativeSwapContext,
  owner: string,
  assetIds: number[],
): Promise<{ block: NativeSwapContext["block"]; approvals: NativeApproval[]; complete: boolean }> {
  need(assetIds.length <= 256, "At most 256 assets per scan.");
  need(
    assetIds.every((a) => Number.isSafeInteger(a) && a >= 0 && a < 2 ** 32),
    "Invalid asset id.",
  );
  accountId(owner);
  const rt = decodeRuntime(ctx.facts);
  const entry = (rt.decorated().query as unknown as { assets?: { approvals?: Entry } }).assets
    ?.approvals;
  need(entry, "This runtime has no Assets approvals storage.");
  const r = rt.registry as unknown as {
    createLookupType(t: unknown): string;
    createTypeUnsafe(
      t: string,
      p: unknown[],
      o: { isPedantic: boolean },
    ): Record<string, { toBigInt(): bigint }>;
  };
  const valueType = r.createLookupType(entry.meta.type.asMap.value);
  const approvals: NativeApproval[] = [];
  let complete = true;
  const scan = async (assetId: number) => {
    const prefix = u8aToHex(entry.keyPrefix(assetId, owner));
    const keys = (await send("state_getKeysPaged", [
      prefix,
      100,
      null,
      ctx.block.hash,
    ])) as string[];
    need(Array.isArray(keys), "Invalid approvals key page.");
    if (keys.length === 100) complete = false;
    for (const key of keys) {
      need(
        key.startsWith(prefix) && key.length === prefix.length + 2 * (16 + 32),
        "Unexpected approvals key layout.",
      );
      const raw = (await send("state_getStorage", [key, ctx.block.hash])) as string | null;
      if (!raw) continue;
      const v = r.createTypeUnsafe(valueType, [raw], { isPedantic: true });
      approvals.push({
        assetId,
        owner: encodeAddress(accountId(owner), 42),
        delegate: encodeAddress("0x" + key.slice(-64), 42),
        amount: v.amount.toBigInt().toString(),
        deposit: v.deposit.toBigInt().toString(),
      });
    }
  };
  // A few assets at a time: the public node drops large bursts. Any failed read fails the whole scan.
  const ids = [...new Set(assetIds)];
  for (let i = 0; i < ids.length; i += 4) await Promise.all(ids.slice(i, i + 4).map(scan));
  approvals.sort((a, b) => a.assetId - b.assetId || a.delegate.localeCompare(b.delegate));
  return { block: ctx.block, approvals, complete };
}

/** Every asset id registered in the Assets pallet at the context block (first `limit`; `complete` says if that was all). */
export async function listNativeAssetIds(
  send: RpcSend,
  ctx: NativeSwapContext,
  limit = 256,
): Promise<{ ids: number[]; complete: boolean }> {
  const rt = decodeRuntime(ctx.facts);
  const entry = (rt.decorated().query as unknown as { assets?: { asset?: Entry } }).assets?.asset;
  need(entry, "This runtime has no Assets pallet.");
  const prefix = u8aToHex(entry.keyPrefix());
  const keys = (await send("state_getKeysPaged", [
    prefix,
    limit + 1,
    null,
    ctx.block.hash,
  ])) as string[];
  need(Array.isArray(keys), "Invalid asset key page.");
  const ids = keys.slice(0, limit).map((k) => {
    // blake2_128_concat(u32): the id is the last 4 bytes, little-endian.
    need(
      k.startsWith(prefix) && k.length === prefix.length + 2 * (16 + 4),
      "Unexpected asset key layout.",
    );
    const le = k.slice(-8).match(/../g)!;
    return Number.parseInt(le.reverse().join(""), 16);
  });
  return { ids: ids.sort((a, b) => a - b), complete: keys.length <= limit };
}

type Decoded = { pallet: string; method: string; args: Record<string, unknown> };
type CallCodec = {
  callIndex: Uint8Array;
  args: { toJSON(): unknown; toBigInt?: () => bigint; toHex(): string }[];
  meta: { name: { toString(): string }; args: { name: { toString(): string } }[] };
};

/** Decodes call bytes into pallet/method/snake_case argument names (the shape Shield analyzes). */
export function decodeNativeCall(facts: RuntimeFacts, callHex: string, depth = 0): Decoded {
  need(/^0x([0-9a-fA-F]{2}){2,}$/.test(callHex), "Call data must be 0x-prefixed hex.");
  need(depth <= 3, "Batches nested too deeply.");
  const rt = decodeRuntime(facts);
  const call = rt.registry.createType("Call", callHex) as unknown as CallCodec & {
    toHex(): string;
  };
  need(call.toHex() === callHex.toLowerCase(), "The call data has trailing or invalid bytes.");
  const pallet = rt.metadata.asLatest.pallets.find((p) => p.index.toNumber() === call.callIndex[0]);
  need(pallet, "Unknown pallet index.");
  const args: Record<string, unknown> = {};
  call.meta.args.forEach((a, i) => {
    const c = call.args[i]!;
    const name = a.name.toString().replace(/[A-Z]/g, (m) => "_" + m.toLowerCase());
    if (name === "calls" && Array.isArray(c.toJSON()))
      args.calls = (c as unknown as { toHex(): string }[]).map((x) =>
        decodeNativeCall(facts, x.toHex(), depth + 1),
      );
    else args[name] = typeof c.toBigInt === "function" ? c.toBigInt().toString() : c.toJSON();
  });
  return { pallet: pallet.name.toString(), method: call.meta.name.toString(), args };
}

/** Unsigned `Assets.cancel_approval(id, delegate)`, checked by decoding it back. */
export function cancelApprovalCall(facts: RuntimeFacts, assetId: number, delegate: string): Hex {
  need(Number.isSafeInteger(assetId) && assetId >= 0 && assetId < 2 ** 32, "Invalid asset id.");
  const id = u8aToHex(accountId(delegate));
  const tx = (
    decodeRuntime(facts).decorated().tx as unknown as Record<
      string,
      Record<string, ((...a: unknown[]) => { toHex(): string }) | undefined> | undefined
    >
  ).assets?.cancelApproval;
  need(tx, "This runtime has no Assets.cancel_approval call.");
  const hex = tx(assetId, { Id: id }).toHex() as Hex;
  const d = decodeNativeCall(facts, hex);
  need(
    d.pallet === "Assets" &&
      d.method === "cancel_approval" &&
      String(d.args.id) === String(assetId) &&
      delegateHex(d.args.delegate) === id.toLowerCase(),
    "The revoke call did not round-trip.",
  );
  return hex;
}

/** MultiAddress JSON ({ id: "5..." } or { Id: "0x.." }) -> lowercase AccountId32 hex, or "" if not an Id. */
function delegateHex(v: unknown): string {
  const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const raw = o.id ?? o.Id;
  try {
    return typeof raw === "string" ? u8aToHex(accountId(raw)).toLowerCase() : "";
  } catch {
    return "";
  }
}

export interface PreparedNativeCall {
  callHex: Hex;
  signer: string;
  nonce: number;
  /** Estimated network fee (planck, 14 decimals). */
  fee: string;
  facts: RuntimeFacts;
  block: NativeSwapContext["block"];
  request: SigningRequest;
}

/** Reads nonce and a fee estimate and builds the exact wallet request for one call (mortal, tip 0). */
export async function prepareNativeCall(
  send: RpcSend,
  signer: string,
  callHex: Hex,
  ctx?: NativeSwapContext,
): Promise<PreparedNativeCall> {
  const c = ctx ?? (await readNativeSwapContext(send));
  const who = encodeAddress(accountId(signer), 42);
  const nonce = toSafeNumber(await send("system_accountNextIndex", [who]));
  const fake = fakeSignedExtrinsic(
    callHex,
    c.facts,
    u8aToHex(accountId(who)) as Hex,
    nonce,
    c.block,
  );
  const info = (await send("payment_queryInfo", [fake, c.block.hash])) as { partialFee?: unknown };
  const fee = toBigInt(info?.partialFee);
  need(fee > 0n, "A positive fee estimate is required.");
  const request = buildSigningRequest(callHex, c.facts, {
    signer: who,
    nonce,
    mortalityBlocks: 64,
    checkpoint: c.block,
  });
  return {
    callHex,
    signer: who,
    nonce,
    fee: fee.toString(),
    facts: c.facts,
    block: c.block,
    request,
  };
}

/** Assembles the wallet signature, verifies it against the request, dry-runs it, then submits exactly once. */
export async function submitPreparedNativeCall(
  send: RpcSend,
  p: PreparedNativeCall,
  signature: string,
): Promise<Hex> {
  const signed = assembleSignedExtrinsic(p.request.payload, signature, p.facts) as Hex;
  need(
    verifySignedAgainstRequest(signed, p.request, { facts: p.facts }).ok,
    "The signed bytes do not match the reviewed call. Nothing was submitted.",
  );
  const dry = await dryRunOne(clientFromSend(send), p.facts, signed, 0);
  need(
    dry.outcome === "ok",
    `The signed dry run did not pass: ${dry.detail}. Nothing was submitted.`,
  );
  const hash = blake2AsHex(signed, 256) as Hex;
  const result = await send("author_submitExtrinsic", [signed]);
  need(
    result === hash,
    "The node did not confirm the expected transaction hash. Do not resend; refresh to check the result.",
  );
  return hash;
}
