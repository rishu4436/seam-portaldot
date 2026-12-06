#!/usr/bin/env node
// Read-only: feeds live Portaldot V3 native-DEX DUCAT/tPOT mid prices into a paper-trading session for a few
// minutes and writes evidence. Signs nothing, spends nothing.
//   node services/worker/scripts/v3-paper-feed.mjs [--minutes 6] [--bar 60] [--every 15]
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJsonRpcTransport } from "@seam/chain";
import { readV3PoolPrice } from "@seam/protocol-adapters";
import { StrategyMarketplace } from "@seam/strategies";
import { PaperFeed } from "../dist/index.js";

const arg = (n, d) =>
  process.argv.includes(n) ? Number(process.argv[process.argv.indexOf(n) + 1]) : d;
const MINUTES = arg("--minutes", 6),
  BAR = arg("--bar", 60),
  EVERY = arg("--every", 15);
const URL_ = "https://test-node-v3.portaldot.dev";
const GENESIS = "0xd4f9acbcf7f52388d8b095abe3c198d19fc510e0343e643e87cfbccb155283bd";
const DUCAT = 8801000;
const FEED = `v3-dex:${DUCAT}:${BAR}s`;
const send = createJsonRpcTransport(URL_, { timeoutMs: 30_000 });
if ((await send("chain_getBlockHash", [0])) !== GENESIS) throw new Error("not the V3 testnet");

const m = new StrategyMarketplace({
  validation: {
    supportedProtocols: ["portaldot-native-dex"],
    maxSpendCeiling: 10n ** 24n,
    minCooldownSeconds: 60,
  },
  paperFeeds: [FEED],
});
m.create("seam-demo", {
  id: "ducat-dca-paper",
  title: "DUCAT DCA (paper)",
  description: "Buys 0.01 tPOT of DUCAT every bar, capped at 1 tPOT.",
  objective: "accumulate",
  graph: {
    id: "x",
    version: 1,
    nodes: [
      { id: "t", type: "trigger", kind: "interval", params: { everySeconds: BAR } },
      {
        id: "p",
        type: "protection",
        config: {
          maxSpend: String(10n ** 14n),
          maxLossBps: 1000,
          maxSlippageBps: 50,
          dailyLimit: 96,
          cooldownSeconds: 60,
          manualApproval: true,
        },
      },
      {
        id: "a",
        type: "action",
        kind: "buy",
        protocol: "portaldot-native-dex",
        params: { quoteAmount: String(10n ** 12n) },
      },
    ],
    edges: [
      { from: "t", to: "p" },
      { from: "p", to: "a" },
    ],
  },
});
m.publish("seam-demo", "ducat-dca-paper", 1, "public");
const session = m.startPaper("seam-demo", "ducat-dca-paper", 1, FEED, 14, {
  initialQuote: 1,
  feeBps: 30,
  slippageBps: 10,
});
const samples = [];
const feed = new PaperFeed({
  feed: FEED,
  barSeconds: BAR,
  path: join(mkdtempSync(join(tmpdir(), "seam-feed-")), "feed.json"),
  sink: m,
  sample: async () => {
    const p = await readV3PoolPrice(send, DUCAT);
    const s = {
      t: Math.floor(Date.now() / 1000),
      price: p.price,
      source: p.source,
      block: p.block.number,
    };
    samples.push({
      ...s,
      priceWad: p.priceWad.toString(),
      nativeReserve: p.nativeReserve,
      assetReserve: p.assetReserve,
    });
    return s;
  },
});
const ticks = [];
const end = Date.now() + MINUTES * 60_000;
while (Date.now() < end) {
  const r = await feed.tick();
  ticks.push({
    at: Math.floor(Date.now() / 1000),
    accepted: r.accepted,
    reason: r.reason,
    emitted: r.emitted.length,
    delivered: r.delivered,
    errors: r.deliveryErrors,
  });
  console.log(
    new Date().toISOString(),
    r.accepted ? "ok" : r.reason,
    r.emitted.length ? `emitted ${r.emitted.map((b) => b.t)}` : "",
  );
  await new Promise((res) => setTimeout(res, EVERY * 1000));
}
const s = m.paperSessions("seam-demo", "ducat-dca-paper").find((x) => x.id === session.id);
const out = {
  kind: "seam2-paper-feed",
  network: "Portaldot V3 testnet",
  genesisHash: GENESIS,
  readOnly: true,
  feed: FEED,
  pair: "DUCAT (asset 8801000) priced in tPOT, native-DEX mid price",
  barSeconds: BAR,
  sampleEverySeconds: EVERY,
  startedAt: session.startedAt,
  samples,
  ticks,
  feedState: feed.state(),
  paperSession: { id: s.id, label: s.label, bars: s.bars, result: s.result ?? null },
  note: "Mid prices from pool reserves only change when someone trades or changes liquidity; flat bars are expected on a quiet testnet pool.",
};
const file = fileURLToPath(
  new URL(
    `../../../evidence/testnet-v3/seam2/paper-feed-${Math.floor(Date.now() / 1000)}.json`,
    import.meta.url,
  ),
);
writeFileSync(file, JSON.stringify(out, null, 1) + "\n");
console.log("bars", s.bars.length, "fills", s.result?.fills.length ?? 0, "evidence", file);
