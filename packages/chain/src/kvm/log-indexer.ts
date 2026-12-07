/**
 * Durable KVM event indexing (§37.6, KVM guide §4.4): range-based eth_getLogs polling over FINALIZED blocks only,
 * bounded ranges, idempotent event keys, and a cursor that advances only together with the events it covers
 * (CursorStore.commit is atomic). Restart = read the cursor and continue; gaps are backfilled by construction.
 * Provisional (unfinalized) logs can be read separately and are never committed.
 */
import type { JsonRpc } from "./json-rpc.js";

export interface IndexedLog {
  /** chainId:blockHash:logIndex - unique and stable once finalized. */
  key: string;
  chainId: number;
  address: `0x${string}`;
  topics: `0x${string}`[];
  data: `0x${string}`;
  blockNumber: bigint;
  blockHash: `0x${string}`;
  txHash: `0x${string}`;
  logIndex: number;
  finalized: true;
}

export interface CursorStore {
  /** Last fully indexed block for `stream`, or null. */
  get(stream: string): Promise<bigint | null>;
  /** Atomically persist `events` (deduplicated by key) AND set the cursor to `through`. */
  commit(stream: string, through: bigint, events: IndexedLog[]): Promise<void>;
}

export class MemoryCursorStore implements CursorStore {
  readonly cursors = new Map<string, bigint>();
  readonly events = new Map<string, IndexedLog>();
  async get(stream: string) {
    return this.cursors.get(stream) ?? null;
  }
  async commit(stream: string, through: bigint, events: IndexedLog[]) {
    for (const e of events) if (!this.events.has(e.key)) this.events.set(e.key, e);
    this.cursors.set(stream, through);
  }
}

export interface LogFilter {
  address?: `0x${string}` | `0x${string}`[];
  topics?: (`0x${string}` | `0x${string}`[] | null)[];
}

interface RawLog {
  address: `0x${string}`;
  topics: `0x${string}`[];
  data: `0x${string}`;
  blockNumber: string;
  blockHash: `0x${string}`;
  transactionHash: `0x${string}`;
  logIndex: string;
  removed?: boolean;
}

const hx = (v: bigint) => `0x${v.toString(16)}`;

export async function finalizedNumber(rpc: JsonRpc): Promise<bigint> {
  const b = await rpc.request<{ number: string } | null>("eth_getBlockByNumber", [
    "finalized",
    false,
  ]);
  if (!b) throw new Error("finalized block unavailable");
  return BigInt(b.number);
}

/**
 * One bounded indexing step. Returns what was committed. Throws on RPC failure WITHOUT moving the cursor
 * (callers retry with backoff; nothing is skipped).
 */
export async function indexOnce(i: {
  rpc: JsonRpc;
  store: CursorStore;
  stream: string;
  chainId: number;
  filter: LogFilter;
  startBlock: bigint;
  maxRange?: bigint;
}): Promise<{ from: bigint; to: bigint; events: IndexedLog[] } | null> {
  const maxRange = i.maxRange ?? 1000n;
  const cursor = await i.store.get(i.stream);
  const from = cursor === null ? i.startBlock : cursor + 1n;
  const fin = await finalizedNumber(i.rpc);
  if (from > fin) return null;
  const to = from + maxRange - 1n < fin ? from + maxRange - 1n : fin;
  const logs = await i.rpc.request<RawLog[]>("eth_getLogs", [
    { ...i.filter, fromBlock: hx(from), toBlock: hx(to) },
  ]);
  // Canonical check: every log's block hash must be the canonical hash at its number (finalized => stable).
  const hashes = new Map<string, string>();
  for (const l of logs) {
    if (l.removed) throw new Error(`removed log in finalized range at ${l.blockNumber}`);
    if (!hashes.has(l.blockNumber)) {
      const b = await i.rpc.request<{ hash: string } | null>("eth_getBlockByNumber", [
        l.blockNumber,
        false,
      ]);
      hashes.set(l.blockNumber, (b?.hash ?? "").toLowerCase());
    }
    if (hashes.get(l.blockNumber) !== l.blockHash.toLowerCase())
      throw new Error(`log block hash ${l.blockHash} is not canonical at ${l.blockNumber}`);
  }
  const events: IndexedLog[] = logs.map((l) => ({
    key: `${i.chainId}:${l.blockHash.toLowerCase()}:${Number(BigInt(l.logIndex))}`,
    chainId: i.chainId,
    address: l.address.toLowerCase() as `0x${string}`,
    topics: l.topics,
    data: l.data,
    blockNumber: BigInt(l.blockNumber),
    blockHash: l.blockHash,
    txHash: l.transactionHash,
    logIndex: Number(BigInt(l.logIndex)),
    finalized: true,
  }));
  await i.store.commit(i.stream, to, events);
  return { from, to, events };
}

/** Unfinalized activity for display as "pending"; never committed and never treated as settled. */
export async function provisionalLogs(rpc: JsonRpc, filter: LogFilter): Promise<RawLog[]> {
  const fin = await finalizedNumber(rpc);
  return rpc.request<RawLog[]>("eth_getLogs", [
    { ...filter, fromBlock: hx(fin + 1n), toBlock: "latest" },
  ]);
}
