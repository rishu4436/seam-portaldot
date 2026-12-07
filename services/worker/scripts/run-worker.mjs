#!/usr/bin/env node
// Standalone SEAM worker runtime on Postgres. Config from env only (never logs the URL):
//   DATABASE_URL (required), SEAM_DB_SCHEMA (optional, tests), SEAM_WORKER_ID, SEAM_WORKER_IDLE_MS,
//   SEAM_INDEXER_INTERVAL_MS, SEAM_WORKER_LEASE_MS, SEAM_INDEX_CREDIT=1 (index the V3 credit contract).
import { createDb } from "@seam/db";
import { WorkerRuntime, httpEthRpc } from "@seam/worker";

const env = process.env;
if (!env.DATABASE_URL) {
  console.error("DATABASE_URL is required");
  process.exit(2);
}
const db = createDb(env.DATABASE_URL, env.SEAM_DB_SCHEMA ? { schema: env.SEAM_DB_SCHEMA } : {});
const indexers =
  env.SEAM_INDEX_CREDIT === "1"
    ? [
        {
          stream: "v3-credit",
          chainId: 420420777,
          rpc: httpEthRpc(env.SEAM_V3_EVM_RPC_URL ?? "https://test-evm-rpc-v3.portaldot.dev"),
          addresses: ["0x635c63e571ed25dd498582cf3a7b6e6214616764"],
          startBlock: Number(env.SEAM_CREDIT_START_BLOCK ?? 782270),
          abiVersion: "SeamP2PCredit@1",
        },
      ]
    : [];
const rt = new WorkerRuntime({
  db,
  ...(env.SEAM_WORKER_ID ? { workerId: env.SEAM_WORKER_ID } : {}),
  idleMs: Number(env.SEAM_WORKER_IDLE_MS ?? 1_000),
  indexerIntervalMs: Number(env.SEAM_INDEXER_INTERVAL_MS ?? 60_000),
  leaseMs: Number(env.SEAM_WORKER_LEASE_MS ?? 60_000),
  indexers,
  log: (l) => console.log(new Date().toISOString(), l),
});
await rt.start();
console.log(`worker ${rt.id} started on ${db.label}`);
const stop = async () => {
  await rt.stop();
  await db.close();
  process.exit(0);
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
