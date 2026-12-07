/**
 * KVM (pallet-revive, Ethereum RPC) event indexer, master prompt §37.6: range-based eth_getLogs
 * polling up to the chain's FINALIZED head (the `finalized` block tag, not a confirmation count),
 * bounded ranges, gap backfill after downtime, retry with backoff, and a durable cursor that is
 * advanced in the same transaction that stores the events. Best-block events are kept as
 * provisional and never count as settlement. A finalized cursor whose block hash no longer
 * matches the chain stops the indexer (recovery-required) instead of guessing.
 */

export interface EthLog {
  address: string;
  blockHash: string;
  blockNumber: string;
  data: string;
  logIndex: string;
  removed?: boolean;
  topics: string[];
  transactionHash?: string;
}

export interface IndexerEvent {
  chainId: string;
  blockNumber: number;
  blockHash: string;
  txHash?: string;
  logIndex: number;
  contract?: string;
  topics: string[];
  data: string;
  abiVersion?: string;
}

export interface IndexerCursor {
  finalizedBlock: number;
  finalizedHash?: string;
}

/** What the indexer needs from storage (@seam/db ChainEventStore). */
export interface IndexerStore {
  cursor(stream: string): Promise<IndexerCursor | undefined>;
  commitFinalized(
    stream: string,
    from: IndexerCursor | undefined,
    to: IndexerCursor,
    events: IndexerEvent[],
  ): Promise<number>;
  recordProvisional(stream: string, events: IndexerEvent[]): Promise<void>;
}

export type EthRpc = (method: string, params: unknown[]) => Promise<unknown>;

export interface KvmIndexerOptions {
  stream: string;
  chainId: number;
  rpc: EthRpc;
  store: IndexerStore;
  addresses: string[];
  /** First block to index when there is no cursor (e.g. the contract's deploy block). */
  startBlock: number;
  /** Max blocks per eth_getLogs call. */
  maxRange?: number;
  /** Max ranges per tick (bounds a backfill burst). */
  maxRangesPerTick?: number;
  abiVersion?: string;
  /** Also record best-block events above finality as provisional. */
  provisional?: boolean;
}

export class RecoveryRequiredError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "RecoveryRequiredError";
  }
}

const hexNum = (h: string) => {
  const n = Number.parseInt(h, 16);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`bad hex number ${h}`);
  return n;
};
const toHex = (n: number) => `0x${n.toString(16)}`;

export interface IndexerTick {
  finalizedHead: number;
  from?: number;
  to?: number;
  ranges: number;
  newEvents: number;
  provisional: number;
  caughtUp: boolean;
}

export class KvmLogIndexer {
  private readonly maxRange: number;
  private readonly maxRanges: number;

  constructor(private readonly o: KvmIndexerOptions) {
    this.maxRange = o.maxRange ?? 2_000;
    this.maxRanges = o.maxRangesPerTick ?? 10;
    if (!o.addresses.length) throw new Error("indexer needs at least one contract address");
  }

  private async block(tag: string | number): Promise<{ number: number; hash: string }> {
    const b = (await this.o.rpc("eth_getBlockByNumber", [
      typeof tag === "number" ? toHex(tag) : tag,
      false,
    ])) as { number: string; hash: string } | null;
    if (!b?.hash || !b.number) throw new Error(`no block for ${tag}`);
    return { number: hexNum(b.number), hash: b.hash.toLowerCase() };
  }

  private async logs(from: number, to: number): Promise<IndexerEvent[]> {
    const raw = (await this.o.rpc("eth_getLogs", [
      { fromBlock: toHex(from), toBlock: toHex(to), address: this.o.addresses },
    ])) as EthLog[];
    if (!Array.isArray(raw)) throw new Error("eth_getLogs returned a non-array");
    const allowed = new Set(this.o.addresses.map((a) => a.toLowerCase()));
    return raw
      .filter((l) => !l.removed)
      .map((l) => {
        if (!allowed.has(l.address.toLowerCase()))
          throw new Error(`log from unexpected contract ${l.address}`);
        return {
          chainId: String(this.o.chainId),
          blockNumber: hexNum(l.blockNumber),
          blockHash: l.blockHash.toLowerCase(),
          ...(l.transactionHash ? { txHash: l.transactionHash.toLowerCase() } : {}),
          logIndex: hexNum(l.logIndex),
          contract: l.address.toLowerCase(),
          topics: l.topics,
          data: l.data,
          ...(this.o.abiVersion ? { abiVersion: this.o.abiVersion } : {}),
        };
      });
  }

  /** One polling step: commit finalized ranges (backfilling gaps), then record provisional events. */
  async tick(): Promise<IndexerTick> {
    const chainId = Number.parseInt(String(await this.o.rpc("eth_chainId", [])), 16);
    if (chainId !== this.o.chainId)
      throw new RecoveryRequiredError(`RPC chain id ${chainId} != expected ${this.o.chainId}`);
    const fin = await this.block("finalized");
    let cursor = await this.o.store.cursor(this.o.stream);
    if (cursor?.finalizedHash) {
      const now = await this.block(cursor.finalizedBlock);
      if (now.hash !== cursor.finalizedHash.toLowerCase())
        throw new RecoveryRequiredError(
          `finalized block ${cursor.finalizedBlock} hash changed (${cursor.finalizedHash} -> ${now.hash})`,
        );
    }
    const out: IndexerTick = {
      finalizedHead: fin.number,
      ranges: 0,
      newEvents: 0,
      provisional: 0,
      caughtUp: false,
    };
    let next = cursor ? cursor.finalizedBlock + 1 : this.o.startBlock;
    while (next <= fin.number && out.ranges < this.maxRanges) {
      const to = Math.min(fin.number, next + this.maxRange - 1);
      const events = await this.logs(next, to);
      const toHash = to === fin.number ? fin.hash : (await this.block(to)).hash;
      out.newEvents += await this.o.store.commitFinalized(
        this.o.stream,
        cursor,
        { finalizedBlock: to, finalizedHash: toHash },
        events,
      );
      out.from ??= next;
      out.to = to;
      out.ranges += 1;
      cursor = { finalizedBlock: to, finalizedHash: toHash };
      next = to + 1;
    }
    out.caughtUp = next > fin.number;
    if (out.caughtUp && this.o.provisional) {
      const best = await this.block("latest");
      if (best.number > fin.number) {
        const prov = await this.logs(fin.number + 1, best.number);
        await this.o.store.recordProvisional(this.o.stream, prov);
        out.provisional = prov.length;
      }
    }
    return out;
  }
}

/** Minimal JSON-RPC client over fetch with a timeout (no API keys involved). */
export function httpEthRpc(url: string, timeoutMs = 20_000): EthRpc {
  let id = 0;
  return async (method, params) => {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const r = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
        signal: ctl.signal,
      });
      if (!r.ok) throw new Error(`${method}: HTTP ${r.status}`);
      const j = (await r.json()) as { result?: unknown; error?: { message?: string } };
      if (j.error) throw new Error(`${method}: ${j.error.message ?? "rpc error"}`);
      return j.result;
    } finally {
      clearTimeout(t);
    }
  };
}
