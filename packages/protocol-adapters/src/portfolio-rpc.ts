import type { RpcSend } from "@seam/chain";

type Value = string | null;
function storageValue(raw: unknown): Value {
  if (raw === null || (typeof raw === "string" && /^0x([0-9a-f]{2})*$/i.test(raw))) return raw;
  throw new Error("Invalid storage value.");
}

/** A batch must describe exactly the requested keys at the requested block. Missing is not zero. */
function decodeBatch(raw: unknown, keys: string[], at: string): Map<string, Value> {
  if (!Array.isArray(raw) || raw.length !== 1 || raw[0]?.block !== at)
    throw new Error("Unexpected storage block.");
  const changes = raw[0].changes;
  if (!Array.isArray(changes) || changes.length !== keys.length)
    throw new Error("Incomplete storage response.");
  const remaining = new Set(keys);
  const values = new Map<string, Value>();
  for (const item of changes) {
    if (!Array.isArray(item) || item.length !== 2 || !remaining.delete(item[0]))
      throw new Error("Unexpected or duplicate storage key.");
    values.set(item[0], storageValue(item[1]));
  }
  return values;
}

/**
 * One reader per portfolio request. Reuse immutable header/metadata and raw storage only at the
 * same block. Keep the kernel's checks and decoding, and cap fan-out even on nodes without
 * state_queryStorageAt. Nothing here survives the read or is shared with a signing path.
 */
export function portfolioRpc(raw: RpcSend): RpcSend {
  const cache = new Map<string, Promise<unknown>>();
  const waiting: (() => void)[] = [];
  let slots = 6;
  const send: RpcSend = async (method, params) => {
    if (slots) slots--;
    else await new Promise<void>((resume) => waiting.push(resume));
    try {
      return await raw(method, params);
    } finally {
      const next = waiting.shift();
      if (next) next();
      else slots++;
    }
  };
  type Read = { key: string; resolve: (value: Value) => void; reject: (error: unknown) => void };
  const pending = new Map<string, Read[]>();
  let canBatch = true;
  async function flush(at: string, reads: Read[]) {
    if (canBatch && reads.length > 1) {
      const keys = reads.map((r) => r.key);
      try {
        const values = decodeBatch(await send("state_queryStorageAt", [keys, at]), keys, at);
        for (const r of reads) r.resolve(values.get(r.key)!);
        return;
      } catch {
        // Discard the whole response. Independent pinned reads can still recover the page.
        canBatch = false;
      }
    }
    for (const r of reads)
      void send("state_getStorage", [r.key, at]).then(storageValue).then(r.resolve, r.reject);
  }
  function storage(key: string, at: string) {
    return new Promise<Value>((resolve, reject) => {
      const group = pending.get(at) ?? [];
      if (!group.length) {
        pending.set(at, group);
        queueMicrotask(() => {
          pending.delete(at);
          for (let i = 0; i < group.length; i += 64) void flush(at, group.slice(i, i + 64));
        });
      }
      group.push({ key, resolve, reject });
    });
  }
  return (method, params) => {
    const at = params.at(-1);
    if (
      typeof at !== "string" ||
      !/^0x[0-9a-f]{64}$/i.test(at) ||
      ![
        "state_getStorage",
        "chain_getHeader",
        "state_getMetadata",
        "state_getRuntimeVersion",
      ].includes(method)
    )
      return send(method, params);
    const id = JSON.stringify([method, params]);
    const cached = cache.get(id);
    if (cached) return cached;
    const value =
      method === "state_getStorage" ? storage(String(params[0]), at) : send(method, params);
    cache.set(id, value);
    value.catch(() => cache.delete(id));
    return value;
  };
}
