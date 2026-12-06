/** Decode a SCALE call into the pallet/method/argument names Shield analyzes (metadata names). */
import { decodeRuntime } from "@seam/chain";

export interface DecodedCallView {
  pallet: string;
  method: string;
  args: Record<string, unknown>;
}

type Codec = { toJSON(): unknown; toBigInt?: () => bigint };

export function decodeCallForShield(
  facts: Parameters<typeof decodeRuntime>[0],
  callHex: string,
): DecodedCallView {
  const rt = decodeRuntime(facts);
  const call = rt.registry.createType("Call", callHex) as unknown as {
    callIndex: Uint8Array;
    args: Codec[];
    meta: { name: { toString(): string }; args: { name: { toString(): string } }[] };
  };
  const pallet = (
    rt.metadata as unknown as {
      asLatest: { pallets: { index: { toNumber(): number }; name: { toString(): string } }[] };
    }
  ).asLatest.pallets.find((p) => p.index.toNumber() === call.callIndex[0]);
  if (!pallet) throw new Error("Unknown pallet index.");
  const args: Record<string, unknown> = {};
  call.meta.args.forEach((a, i) => {
    const c = call.args[i];
    // Metadata arg names arrive camelCased; Shield uses the runtime snake_case names.
    const name = a.name.toString().replace(/[A-Z]/g, (m) => "_" + m.toLowerCase());
    if (name === "calls" && Array.isArray(c.toJSON()))
      args.calls = (c as unknown as { toHex(): string }[]).map((x) =>
        decodeCallForShield(facts, x.toHex()),
      );
    else args[name] = typeof c.toBigInt === "function" ? c.toBigInt().toString() : c.toJSON();
  });
  return { pallet: pallet.name.toString(), method: call.meta.name.toString(), args };
}
