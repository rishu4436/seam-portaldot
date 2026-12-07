/**
 * Substrate-side indexer for pallet-revive contract events (master prompt §37.6, KASM guide ch. 6).
 *
 * Verified on Portaldot V3 (2026-12-07): the Ethereum RPC's eth_getLogs only returns logs of
 * `revive.ethTransact` transactions. Events emitted during a Substrate-signed `revive.call` exist
 * only as `Revive.ContractEmitted` in finalized `System.Events`. So the authoritative stream reads
 * finalized System.Events block by block (bounded, with bounded concurrency), keeps the extrinsic
 * phase and event index, and commits events + cursor atomically like the KVM log indexer.
 */
import { RecoveryRequiredError, type IndexerStore, type IndexerEvent } from "./indexer.js";

export interface ReviveEventRecord {
  /** Index of the event inside the block's System.Events. */
  eventIndex: number;
  /** Extrinsic index from the ApplyExtrinsic phase (undefined for initialization/finalization). */
  extrinsicIndex?: number;
  contract: string;
  topics: string[];
  data: string;
}

/** What the indexer needs from a Substrate node (implemented with @polkadot/api in substrate-source.ts). */
export interface SubstrateSource {
  genesisHash(): Promise<string>;
  finalizedHead(): Promise<{ number: number; hash: string }>;
  blockHash(n: number): Promise<string>;
  /** Revive.ContractEmitted events of a block, in event order. */
  reviveEvents(blockHash: string): Promise<ReviveEventRecord[]>;
}

export interface SubstrateIndexerOptions {
  stream: string;
  /** Expected genesis hash (network identity check before every tick). */
  genesisHash: string;
  /** Stored chain id label for events (e.g. "portaldot-v3"). */
  chainLabel: string;
  source: SubstrateSource;
  store: IndexerStore;
  contracts: string[];
  startBlock: number;
  /** Blocks committed per transaction. */
  batchBlocks?: number;
  /** Batches per tick (bounds a backfill burst). */
  maxBatchesPerTick?: number;
  concurrency?: number;
  abiVersion?: string;
}

export interface SubstrateTick {
  finalizedHead: number;
  from?: number;
  to?: number;
  blocks: number;
  newEvents: number;
  caughtUp: boolean;
}

export class SubstrateEventIndexer {
  private readonly batch: number;
  private readonly maxBatches: number;
  private readonly conc: number;
  private readonly contracts: Set<string>;

  constructor(private readonly o: SubstrateIndexerOptions) {
    this.batch = o.batchBlocks ?? 100;
    this.maxBatches = o.maxBatchesPerTick ?? 10;
    this.conc = o.concurrency ?? 6;
    this.contracts = new Set(o.contracts.map((c) => c.toLowerCase()));
    if (!this.contracts.size) throw new Error("indexer needs at least one contract");
  }

  private async scan(
    from: number,
    to: number,
  ): Promise<{ events: IndexerEvent[]; toHash: string }> {
    const nums = Array.from({ length: to - from + 1 }, (_, i) => from + i);
    const out: IndexerEvent[][] = new Array(nums.length);
    let toHash = "";
    let next = 0;
    const work = async () => {
      while (next < nums.length) {
        const k = next++;
        const n = nums[k]!;
        const hash = (await this.o.source.blockHash(n)).toLowerCase();
        if (n === to) toHash = hash;
        const evs = await this.o.source.reviveEvents(hash);
        out[k] = evs
          .filter((e) => this.contracts.has(e.contract.toLowerCase()))
          .map((e) => ({
            chainId: this.o.chainLabel,
            blockNumber: n,
            blockHash: hash,
            ...(e.extrinsicIndex !== undefined ? { txHash: `ext:${n}-${e.extrinsicIndex}` } : {}),
            logIndex: e.eventIndex,
            contract: e.contract.toLowerCase(),
            topics: e.topics,
            data: e.data,
            ...(this.o.abiVersion ? { abiVersion: this.o.abiVersion } : {}),
          }));
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.conc, nums.length) }, work));
    return { events: out.flat(), toHash };
  }

  async tick(): Promise<SubstrateTick> {
    const g = (await this.o.source.genesisHash()).toLowerCase();
    if (g !== this.o.genesisHash.toLowerCase())
      throw new RecoveryRequiredError(`genesis ${g} != expected ${this.o.genesisHash}`);
    const fin = await this.o.source.finalizedHead();
    let cursor = await this.o.store.cursor(this.o.stream);
    if (cursor?.finalizedHash) {
      const h = (await this.o.source.blockHash(cursor.finalizedBlock)).toLowerCase();
      if (h !== cursor.finalizedHash.toLowerCase())
        throw new RecoveryRequiredError(
          `finalized block ${cursor.finalizedBlock} hash changed (${cursor.finalizedHash} -> ${h})`,
        );
    }
    const t: SubstrateTick = {
      finalizedHead: fin.number,
      blocks: 0,
      newEvents: 0,
      caughtUp: false,
    };
    let next = cursor ? cursor.finalizedBlock + 1 : this.o.startBlock;
    for (let b = 0; b < this.maxBatches && next <= fin.number; b += 1) {
      const to = Math.min(fin.number, next + this.batch - 1);
      const { events, toHash } = await this.scan(next, to);
      t.newEvents += await this.o.store.commitFinalized(
        this.o.stream,
        cursor,
        { finalizedBlock: to, finalizedHash: toHash },
        events,
      );
      t.from ??= next;
      t.to = to;
      t.blocks += to - next + 1;
      cursor = { finalizedBlock: to, finalizedHash: toHash };
      next = to + 1;
    }
    t.caughtUp = next > fin.number;
    return t;
  }
}
