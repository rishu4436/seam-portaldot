/**
 * Durable chain event storage for the indexer (master prompt §37.6). Finalized events and the
 * finalized cursor are written in ONE transaction, and the cursor only advances when it still
 * holds the value the indexer started from (so two indexers cannot both advance it). Event keys
 * are chain + block hash + log index, so re-processing a range is idempotent. Provisional (best
 * block) events are kept separately and marked orphaned when finality picks another block.
 */
import { num, type Db } from "./pool.js";
import { toJson } from "./stores.js";

export interface ChainEvent {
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

export interface Cursor {
  finalizedBlock: number;
  finalizedHash?: string;
}

export const eventKey = (e: ChainEvent): string =>
  `${e.chainId}:${e.blockHash.toLowerCase()}:${e.logIndex}`;

export class CursorMovedError extends Error {
  constructor(stream: string) {
    super(`cursor for ${stream} was advanced by another indexer`);
    this.name = "CursorMovedError";
  }
}

export class ChainEventStore {
  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {}

  async cursor(stream: string): Promise<Cursor | undefined> {
    const r = await this.db.query<{ finalized_block: string; finalized_hash: string | null }>(
      "SELECT finalized_block, finalized_hash FROM seam_chain_cursors WHERE stream = $1",
      [stream],
    );
    const x = r.rows[0];
    return (
      x && {
        finalizedBlock: num(x.finalized_block),
        ...(x.finalized_hash ? { finalizedHash: x.finalized_hash } : {}),
      }
    );
  }

  /**
   * Persist finalized events for (from.finalizedBlock, to.finalizedBlock] and advance the cursor
   * atomically. `from` undefined means "no cursor yet". Returns the number of NEW events.
   */
  async commitFinalized(
    stream: string,
    from: Cursor | undefined,
    to: Cursor,
    events: ChainEvent[],
  ): Promise<number> {
    const now = this.now();
    return this.db.tx(async (c) => {
      const cur = await c.query<{ finalized_block: string }>(
        "SELECT finalized_block FROM seam_chain_cursors WHERE stream = $1 FOR UPDATE",
        [stream],
      );
      const have = cur.rows[0] ? num(cur.rows[0].finalized_block) : undefined;
      if (have !== from?.finalizedBlock) throw new CursorMovedError(stream);
      let fresh = 0;
      for (const e of events) {
        if (e.blockNumber <= (from?.finalizedBlock ?? -1) || e.blockNumber > to.finalizedBlock)
          throw new Error(`event at block ${e.blockNumber} is outside the committed range`);
        const r = await c.query(
          `INSERT INTO seam_chain_events (event_key, stream, chain_id, block_number, block_hash, tx_hash, log_index,
             contract, topics, data, abi_version, status, first_seen_at, finalized_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,'finalized',$12,$12)
           ON CONFLICT (event_key) DO UPDATE SET status = 'finalized', finalized_at = COALESCE(seam_chain_events.finalized_at, EXCLUDED.finalized_at)
           WHERE seam_chain_events.status <> 'finalized'
           RETURNING (xmax = 0) AS inserted`,
          [
            eventKey(e),
            stream,
            e.chainId,
            e.blockNumber,
            e.blockHash.toLowerCase(),
            e.txHash?.toLowerCase() ?? null,
            e.logIndex,
            e.contract?.toLowerCase() ?? null,
            toJson(e.topics),
            e.data,
            e.abiVersion ?? null,
            now,
          ],
        );
        if (r.rowCount === 1) fresh += 1;
      }
      // Provisional events at finalized heights whose block did not finalize were reorged out.
      await c.query(
        `UPDATE seam_chain_events SET status = 'orphaned' WHERE stream = $1 AND status = 'provisional'
           AND block_number <= $2 AND NOT (event_key = ANY($3::text[]))`,
        [stream, to.finalizedBlock, events.map(eventKey)],
      );
      await c.query(
        `INSERT INTO seam_chain_cursors (stream, finalized_block, finalized_hash, updated_at) VALUES ($1,$2,$3,$4)
         ON CONFLICT (stream) DO UPDATE SET finalized_block = EXCLUDED.finalized_block,
           finalized_hash = EXCLUDED.finalized_hash, updated_at = EXCLUDED.updated_at`,
        [stream, to.finalizedBlock, to.finalizedHash ?? null, now],
      );
      return fresh;
    });
  }

  /** Record best-block (not yet final) events. Never counts as settlement. */
  async recordProvisional(stream: string, events: ChainEvent[]): Promise<void> {
    const now = this.now();
    for (const e of events)
      await this.db.query(
        `INSERT INTO seam_chain_events (event_key, stream, chain_id, block_number, block_hash, tx_hash, log_index,
           contract, topics, data, abi_version, status, first_seen_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,'provisional',$12) ON CONFLICT (event_key) DO NOTHING`,
        [
          eventKey(e),
          stream,
          e.chainId,
          e.blockNumber,
          e.blockHash.toLowerCase(),
          e.txHash?.toLowerCase() ?? null,
          e.logIndex,
          e.contract?.toLowerCase() ?? null,
          toJson(e.topics),
          e.data,
          e.abiVersion ?? null,
          now,
        ],
      );
  }

  async events(
    stream: string,
    status?: "provisional" | "finalized" | "orphaned",
    limit = 500,
  ): Promise<(ChainEvent & { key: string; status: string })[]> {
    const r = await this.db.query<{
      event_key: string;
      chain_id: string;
      block_number: string;
      block_hash: string;
      tx_hash: string | null;
      log_index: number;
      contract: string | null;
      topics: string[];
      data: string;
      abi_version: string | null;
      status: string;
    }>(
      `SELECT * FROM seam_chain_events WHERE stream = $1 AND ($2::text IS NULL OR status = $2)
       ORDER BY block_number, log_index LIMIT $3`,
      [stream, status ?? null, limit],
    );
    return r.rows.map((x) => ({
      key: x.event_key,
      status: x.status,
      chainId: x.chain_id,
      blockNumber: num(x.block_number),
      blockHash: x.block_hash,
      ...(x.tx_hash ? { txHash: x.tx_hash } : {}),
      logIndex: x.log_index,
      ...(x.contract ? { contract: x.contract } : {}),
      topics: x.topics,
      data: x.data,
      ...(x.abi_version ? { abiVersion: x.abi_version } : {}),
    }));
  }
}
