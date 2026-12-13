/** Entry point: configuration from environment only. */
import {
  AssetRegistry,
  assetKey,
  providersFromEnv,
  registerDefaultMappings,
  type FetchLike,
} from "@seam/market-data";
import {
  createJsonRpcTransport,
  discoverNativePoolsReport,
  readNativeSwapContext,
} from "@seam/chain";
import { readV3PoolPrice, readV3Portfolio } from "@seam/protocol-adapters";
import { createPublicClient, http } from "viem";
import { CreditReader, assetPrecompileAddress, creditDeploymentFor } from "@seam/credit";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { StrategyMarketplace, type MarketplaceOptions } from "@seam/strategies";
import { AgentMemory, InMemoryMemoryStore } from "@seam/agent";
import { newsFromEnv, portfolioSnapshotFromV3, providerFromEnv } from "./agent.js";
import { createApi, type ApiOptions } from "./server.js";
import {
  DocumentConflictError,
  PgDocument,
  PgIdentityStore,
  PgIntentStore,
  PgMemoryStore,
  WorkerHeartbeats,
  createDb,
  migrate,
} from "@seam/db";
import {
  PaperFeed,
  WorkerRuntime,
  httpEthRpc,
  initialFeedState,
  lazySubstrateIndexer,
  type FeedState,
} from "@seam/worker";
import type { StoredIntent } from "./store.js";

const env = process.env;
const required = ["SEAM_SESSION_SECRET", "SEAM_API_ORIGIN", "SEAM_API_DOMAIN"];
const missing = required.filter((k) => !env[k]);
if (missing.length) {
  console.error(`Missing required configuration: ${missing.join(", ")}`);
  process.exit(2);
}
const registry = registerDefaultMappings(new AssetRegistry());
const byAsset = new Map<string, string[]>();
for (const m of registry.mappings())
  byAsset.set(assetKey(m.asset), [...(byAsset.get(assetKey(m.asset)) ?? []), m.provider]);
const marketAssets = [...byAsset].map(([asset, providers]) => ({ asset, providers }));
const { providers, missing: missingKeys } = providersFromEnv(
  env,
  registry,
  fetch as unknown as FetchLike,
);
const creditChainId = 420420777;
const creditDeployment = creditDeploymentFor(creditChainId);
const creditReader =
  env.SEAM_V3_CREDIT === "0" || !creditDeployment
    ? undefined
    : new CreditReader(
        createPublicClient({
          transport: http(env.SEAM_V3_EVM_RPC_URL ?? "https://test-evm-rpc-v3.portaldot.dev", {
            timeout: 20_000,
          }),
        }),
        creditDeployment.credit,
      );
const nowSec = () => BigInt(Math.floor(Date.now() / 1000));

const onShutdown: (() => void)[] = [];
// Strategy marketplace: in memory, optionally persisted to a JSON snapshot. Live records stay disabled until a
// receipt verifier is wired (fail closed); paper bars come only from the named worker feed.
const marketOptions: MarketplaceOptions = {
  validation: {
    supportedProtocols: ["portaldot-native-dex"],
    maxSpendCeiling: 10n ** 24n,
    minCooldownSeconds: 300,
  },
  moderators: (env.SEAM_MODERATORS ?? "").split(",").filter(Boolean),
  paperFeeds: ["seam-worker"],
};
// Persistence: PostgreSQL when DATABASE_URL is set (users, sessions, nonces, intents, agent memory,
// strategy marketplace, worker jobs and chain events); otherwise in memory with optional JSON snapshots.
const db = env.DATABASE_URL ? createDb(env.DATABASE_URL, { max: 5 }) : undefined;
if (db) {
  await migrate(db);
  console.log(`persistence: postgres (${db.label})`);
}
type Snapshot = ReturnType<StrategyMarketplace["snapshot"]>;
const strategyDoc = db
  ? await PgDocument.open<{ snapshot: Snapshot | null }>(db, "strategy-marketplace", () => ({
      snapshot: null,
    }))
  : undefined;
const marketFile = env.SEAM_STRATEGIES_FILE;
const strategies = strategyDoc?.get().snapshot
  ? StrategyMarketplace.restore(marketOptions, strategyDoc.get().snapshot!)
  : marketFile && existsSync(marketFile)
    ? StrategyMarketplace.restore(marketOptions, JSON.parse(readFileSync(marketFile, "utf8")))
    : new StrategyMarketplace(marketOptions);
if (marketFile && !db) {
  let last = "";
  const persist = () => {
    const json = JSON.stringify(strategies.snapshot());
    if (json === last) return;
    writeFileSync(`${marketFile}.tmp`, json, { mode: 0o600 });
    renameSync(`${marketFile}.tmp`, marketFile);
    last = json;
  };
  setInterval(persist, 15_000).unref();
  onShutdown.push(persist);
}
// Agent memory: user-written preferences (Postgres, or in memory with an optional 0600 JSON snapshot).
const memoryFile = env.SEAM_AGENT_MEMORY_FILE;
const fileMemory = db
  ? undefined
  : memoryFile && existsSync(memoryFile)
    ? InMemoryMemoryStore.restore(JSON.parse(readFileSync(memoryFile, "utf8")))
    : new InMemoryMemoryStore();
const memoryStore = db ? (new PgMemoryStore(db) as unknown as InMemoryMemoryStore) : fileMemory!;
const agentMemory = new AgentMemory(memoryStore);
if (memoryFile && fileMemory) {
  let last = "";
  const persist = () => {
    const json = JSON.stringify(fileMemory.snapshot());
    if (json === last) return;
    writeFileSync(`${memoryFile}.tmp`, json, { mode: 0o600 });
    renameSync(`${memoryFile}.tmp`, memoryFile);
    last = json;
  };
  setInterval(persist, 15_000).unref();
  onShutdown.push(persist);
}
// During a deploy two instances overlap briefly; a versioned document whose row was written by the other
// instance is reopened (the newer row wins for the feed; this instance's snapshot wins for strategies).
let strategyDocRef = strategyDoc;
const persistStrategies = async () => {
  if (!strategyDocRef) return;
  const write = async () => {
    strategyDocRef!.update((d) => {
      d.snapshot = strategies.snapshot();
    });
    await strategyDocRef!.flush();
  };
  try {
    await write();
  } catch (e) {
    if (!(e instanceof DocumentConflictError)) throw e;
    console.log("strategy snapshot changed elsewhere; reopening and rewriting");
    strategyDocRef = await PgDocument.open<{ snapshot: Snapshot | null }>(
      db!,
      "strategy-marketplace",
      () => ({ snapshot: null }),
    );
    await write();
  }
};
// Paper-trading feed "seam-worker": samples the real V3 native-pool mid price (tPOT per USDb, asset 272431, by default: the deepest live V3 pool on 2026-12-13; no DUCAT pool exists) and
// pushes completed OHLC bars to every running paper session. State (last bar, held samples) is in Postgres,
// so a restart never re-emits or backfills.
const paperAsset = Number(env.SEAM_PAPER_ASSET_ID ?? 272431);
const paperBarSeconds = Number(env.SEAM_PAPER_BAR_SECONDS ?? 300);
const paperEnabled = Boolean(db) && env.SEAM_WORKER === "1" && env.SEAM_PAPER_FEED !== "0";
const openPaperFeed = async () => {
  const doc = await PgDocument.open<FeedState>(db!, "paper-feed:seam-worker", initialFeedState);
  const feed = new PaperFeed({
    feed: "seam-worker",
    barSeconds: paperBarSeconds,
    doc,
    sink: strategies,
    sample: async () => {
      const p = await readV3PoolPrice(
        createJsonRpcTransport(env.SEAM_V3_RPC_URL ?? "https://test-node-v3.portaldot.dev", {
          timeoutMs: 20_000,
        }),
        paperAsset,
      );
      return {
        t: Math.floor(Date.now() / 1000),
        price: p.price,
        source: p.source,
        block: p.block.number,
      };
    },
  });
  return { doc, feed };
};
let paper = paperEnabled ? await openPaperFeed() : undefined;
const paperTick = async () => {
  let r;
  try {
    r = await paper!.feed.tick();
    await paper!.doc.flush();
  } catch (e) {
    if (!(e instanceof DocumentConflictError)) throw e;
    paper = await openPaperFeed();
    throw new Error("paper feed state changed elsewhere (deploy overlap); reopened", {
      cause: e,
    });
  }
  if (r.delivered) await persistStrategies();
  const st = paper!.feed.state();
  return {
    accepted: r.accepted,
    reason: r.reason,
    emitted: r.emitted.length,
    delivered: r.delivered,
    deliveryErrors: r.deliveryErrors.map((d) => d.error),
    lastPrice: st.lastPrice,
    lastBar: st.recentBars.at(-1) ?? null,
  };
};
// Worker: runs inside this web service when SEAM_WORKER=1 (free hosting has no background workers).
const runtime =
  db && env.SEAM_WORKER === "1"
    ? new WorkerRuntime({
        db,
        workerId: env.SEAM_WORKER_ID ?? `api-${env.RENDER_INSTANCE_ID ?? process.pid}`,
        idleMs: Number(env.SEAM_WORKER_IDLE_MS ?? 20 * 60_000),
        indexerIntervalMs: Number(env.SEAM_INDEXER_INTERVAL_MS ?? 20 * 60_000),
        leaseMs: Number(env.SEAM_WORKER_LEASE_MS ?? 60_000),
        indexers:
          env.SEAM_INDEX_CREDIT === "0"
            ? []
            : [
                {
                  stream: "v3-credit",
                  chainId: 420420777,
                  rpc: httpEthRpc(
                    env.SEAM_V3_EVM_RPC_URL ?? "https://test-evm-rpc-v3.portaldot.dev",
                  ),
                  addresses: [
                    creditDeployment?.credit ?? "0x635c63e571ed25dd498582cf3a7b6e6214616764",
                  ],
                  startBlock: Number(env.SEAM_CREDIT_START_BLOCK ?? 782270),
                  abiVersion: "SeamP2PCredit@1",
                },
              ],
        // Authoritative credit event stream: finalized System.Events (eth_getLogs misses revive.call events on V3).
        customIndexers:
          env.SEAM_INDEX_CREDIT === "0"
            ? []
            : [
                {
                  stream: "v3-credit-substrate",
                  create: lazySubstrateIndexer(
                    env.SEAM_V3_WS_URL ?? "wss://test-node-v3.portaldot.dev",
                    {
                      stream: "v3-credit-substrate",
                      genesisHash:
                        "0xd4f9acbcf7f52388d8b095abe3c198d19fc510e0343e643e87cfbccb155283bd",
                      chainLabel: "portaldot-v3",
                      contracts: [
                        creditDeployment?.credit ?? "0x635c63e571ed25dd498582cf3a7b6e6214616764",
                      ],
                      startBlock: Number(env.SEAM_CREDIT_START_BLOCK ?? 782270),
                      batchBlocks: 100,
                      maxBatchesPerTick: 10,
                      abiVersion: "SeamP2PCredit@1",
                    },
                  ),
                },
              ],
        tasks: paper
          ? [
              {
                name: "paper-feed:seam-worker",
                intervalMs: Number(env.SEAM_PAPER_SAMPLE_MS ?? 60_000),
                run: paperTick,
              },
            ]
          : [],
        log: (l) => console.log(l),
      })
    : undefined;
if (runtime) {
  await runtime.start();
  console.log(`worker ${runtime.id} running in-process`);
  onShutdown.push(() => void runtime.stop());
}
const heartbeats = db ? new WorkerHeartbeats(db) : undefined;
const persistence: Partial<ApiOptions> = db
  ? {
      identity: new PgIdentityStore(db),
      intents: new PgIntentStore<StoredIntent["intent"]>(db) as unknown as ApiOptions["intents"],
      afterWrite: async (area) => {
        if (area === "strategies") await persistStrategies();
        if (area === "intents") runtime?.wake();
      },
      status: async () => {
        const [jobs, workers, credit, creditSub] = await Promise.all([
          runtime?.queue.counts(),
          heartbeats!.list(),
          runtime?.events.cursor("v3-credit"),
          runtime?.events.cursor("v3-credit-substrate"),
        ]);
        const count = async (s: string) =>
          runtime ? (await runtime.events.events(s, "finalized", 5000)).length : undefined;
        return {
          persistence: "postgres",
          worker: runtime
            ? {
                id: runtime.id,
                startedAt: runtime.status.startedAt,
                loops: runtime.status.loops,
                jobsProcessed: runtime.status.jobsProcessed,
                lastLoopAt: runtime.status.lastLoopAt,
                lastError: runtime.status.lastError,
                indexers: runtime.status.indexers,
                tasks: runtime.status.tasks,
              }
            : "not running in this process",
          jobs,
          paperFeed: paper
            ? {
                feed: "seam-worker",
                assetId: paperAsset,
                quote: "tPOT per whole asset unit (native-pool mid, not an executable quote)",
                barSeconds: paperBarSeconds,
                lastPrice: paper.feed.state().lastPrice,
                recentBars: paper.feed.state().recentBars.slice(-5),
                stats: paper.feed.state().stats,
                sessions: strategies.paperSessionsForFeed("seam-worker").length,
              }
            : "off",
          heartbeats: workers
            .slice(0, 10)
            .map((w) => ({ workerId: w.workerId, startedAt: w.startedAt, lastBeat: w.lastBeat })),
          indexer: {
            "v3-credit": {
              source: "eth_getLogs (ethTransact logs only)",
              cursor: credit,
              finalizedEvents: await count("v3-credit"),
            },
            "v3-credit-substrate": {
              source: "finalized System.Events Revive.ContractEmitted",
              cursor: creditSub,
              finalizedEvents: await count("v3-credit-substrate"),
            },
          },
        };
      },
    }
  : {};
process.on("SIGTERM", () => {
  for (const f of onShutdown) f();
  setTimeout(() => process.exit(0), 500).unref();
});
const newsProvider = newsFromEnv(env);
const assetSymbols: Record<string, string> = Object.fromEntries(
  (env.SEAM_ASSET_SYMBOLS ?? "8801000:DUCAT,806707:SEAMT,806708:SEAMC")
    .split(",")
    .map((x) => x.split(":") as [string, string])
    .filter(([id, sym]) => /^\d+$/.test(id) && /^[A-Za-z0-9._-]{1,16}$/.test(sym ?? "")),
);
const v3Rpc = () =>
  createJsonRpcTransport(env.SEAM_V3_RPC_URL ?? "https://test-node-v3.portaldot.dev", {
    timeoutMs: 20_000,
  });
const { server } = createApi({
  ...persistence,
  sourceCommit: env.RENDER_GIT_COMMIT,
  agent:
    env.SEAM_AGENT === "0"
      ? undefined
      : {
          provider: providerFromEnv(env),
          memory: agentMemory,
          ...(newsProvider ? { news: newsProvider } : {}),
          dataFor: ({ ss58, h160 }) => ({
            portfolio: async () =>
              portfolioSnapshotFromV3(
                await readV3Portfolio(v3Rpc(), ss58),
                assetSymbols,
                Math.floor(Date.now() / 1000),
              ),
            ...(creditReader && creditDeployment
              ? {
                  loans: () => creditReader.loansOf(h160, nowSec(), 200n),
                  creditMarket: () => creditReader.openLoans(nowSec(), 100n),
                  tokenBalance: (t: `0x${string}`) => creditReader.tokenBalance(t, h160),
                  credit: {
                    contract: creditDeployment.credit,
                    tokenSymbols: Object.fromEntries(
                      creditDeployment.assets.map((a) => [
                        assetPrecompileAddress(a.assetId).toLowerCase(),
                        assetSymbols[String(a.assetId)] ?? `ASSET${a.assetId}`,
                      ]),
                    ),
                    tokenDecimals: Object.fromEntries(
                      creditDeployment.assets.map((a) => [
                        assetPrecompileAddress(a.assetId).toLowerCase(),
                        a.decimals,
                      ]),
                    ),
                  },
                }
              : {}),
            account: { evmAddress: h160 },
            strategyValidation: marketOptions.validation,
          }),
        },
  domain: env.SEAM_API_DOMAIN!,
  origin: env.SEAM_API_ORIGIN!,
  chainId: env.SEAM_CHAIN_ID ?? "polkadot:d4f9acbcf7f52388d8b095abe3c198d1",
  sessionSecret: env.SEAM_SESSION_SECRET!,
  providers,
  missingProviderKeys: missingKeys,
  marketAssets,
  pools:
    env.SEAM_V3_POOLS === "0"
      ? undefined
      : async () => {
          const send = v3Rpc();
          const ctx = await readNativeSwapContext(send);
          const r = await discoverNativePoolsReport(send, ctx);
          if (!r.pools.length && r.failed.length) throw new Error(r.failed[0]!.error);
          return {
            pools: r.pools,
            unusable: r.unusable,
            failed: r.failed.map((f) => f.assetId),
            block: ctx.block.number,
            blockHash: ctx.block.hash,
            readAt: Date.now(),
            source: "portaldot-v3 finalized AssetConversion state (read by the SEAM API)",
            label: "testnet, read-only",
          };
        },
  secureCookies: env.SEAM_INSECURE_COOKIES !== "1",
  strategies,
  credit: creditReader && {
    chainId: creditChainId,
    loan: (id) => creditReader.loan(id, nowSec()),
    loansOf: (a) => creditReader.loansOf(a, nowSec(), 200n),
    contract: creditReader.address,
    market: () => creditReader.openLoans(nowSec(), 100n),
    tokenBalance: (t, w) => creditReader.tokenBalance(t, w),
  },
  portfolio:
    env.SEAM_V3_PORTFOLIO === "0"
      ? undefined
      : (address) =>
          readV3Portfolio(
            createJsonRpcTransport(env.SEAM_V3_RPC_URL ?? "https://test-node-v3.portaldot.dev", {
              timeoutMs: 20_000,
            }),
            address,
          ),
});
const port = Number(env.PORT ?? 8787);
server.listen(port, env.SEAM_API_HOST, () =>
  console.log(
    `SEAM API listening on :${port} (market data: ${providers.length ? "configured" : "missing " + missingKeys.join(", ")})`,
  ),
);
