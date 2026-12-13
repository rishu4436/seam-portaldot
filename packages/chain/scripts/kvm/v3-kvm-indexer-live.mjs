#!/usr/bin/env node
// Portaldot V3 TESTNET, read-only: runs SEAM's finalized-only eth_getLogs indexer (src/kvm/log-indexer.ts) over the
// refinancing range of SeamP2PCredit and the ERC-20 surface range of precompile 806707, simulates a restart, and
// reconciles indexed logs against the finalized receipts of the recorded transactions (§37.6).
import { readFileSync } from "node:fs";
import { EVM_RPC, connectApi, log, saveEvidence } from "./lib.mjs";
import { httpJsonRpc, indexOnce, MemoryCursorStore, mergeBlockLogs } from "../../dist/index.js";

const rpc = httpJsonRpc(EVM_RPC, { timeoutMs: 30_000 });
const CREDIT = "0x635c63e571ed25dd498582cf3a7b6e6214616764";
const P806707 = "0x000c4f3300000000000000000000000000010000";
const state = JSON.parse(readFileSync("evidence/testnet-v3/seam2/credit-state.json", "utf8"));
const refiTx = Object.values(state.refi?.steps ?? state.refi ?? {})
  .map((s) => s?.txHash ?? s?.hash)
  .filter((h) => typeof h === "string" && h.startsWith("0x"));
const erc = JSON.parse(
  readFileSync(process.argv[2] ?? "evidence/testnet-v3/kvm/erc20-surface-1796615001.json", "utf8"),
);
const ercTx = erc.steps.filter((s) => s.txHash && s.type).map((s) => s.txHash);

async function run(stream, filter, start, end, maxRange) {
  const store = new MemoryCursorStore();
  const steps = [];
  // first pass, deliberately stopped half-way (simulated crash), then a fresh loop on the same durable store
  for (let pass = 0; pass < 2; pass++) {
    for (;;) {
      const cur = await store.get(stream);
      if (cur !== null && cur >= end) break;
      if (pass === 0 && cur !== null && cur >= start + (end - start) / 2n) break;
      const r = await indexOnce({
        rpc,
        store,
        stream,
        chainId: 420420777,
        filter,
        startBlock: start,
        maxRange,
      });
      if (!r) break;
      steps.push({ pass, from: r.from.toString(), to: r.to.toString(), events: r.events.length });
    }
  }
  // idempotency: re-commit the same events again
  const before = store.events.size;
  await store.commit(stream, await store.get(stream), [...store.events.values()]);
  return { store, steps, idempotent: store.events.size === before };
}

const out = {};
for (const [name, filter, start, txs] of [
  ["credit-refinance", { address: CREDIT }, 787330n, refiTx],
  ["erc20-806707", { address: P806707 }, 787430n, ercTx],
]) {
  const end = start + 120n;
  const { store, steps, idempotent } = await run(name, filter, start, end, 15n);
  // reconcile against finalized receipts of the recorded transactions within range
  let expected = 0;
  const missing = [];
  for (const h of txs) {
    const rc = await rpc.request("eth_getTransactionReceipt", [h]);
    if (!rc || BigInt(rc.blockNumber) < start || BigInt(rc.blockNumber) > end) continue;
    for (const l of rc.logs.filter(
      (l) =>
        l.address.toLowerCase() ===
        (Array.isArray(filter.address) ? filter.address[0] : filter.address).toLowerCase(),
    )) {
      expected++;
      const key = `420420777:${l.blockHash.toLowerCase()}:${Number(BigInt(l.logIndex))}`;
      if (!store.events.has(key)) missing.push(key);
    }
  }
  out[name] = {
    filter,
    range: [start.toString(), end.toString()],
    steps,
    indexed: store.events.size,
    cursor: (await store.get(name))?.toString(),
    expectedFromReceipts: expected,
    missing,
    idempotent,
    sample: [...store.events.values()].slice(0, 3),
    allEvents: [...store.events.values()],
  };
  log(
    name,
    "indexed",
    store.events.size,
    "expected",
    expected,
    "missing",
    missing.length,
    "idempotent",
    idempotent,
    "passes",
    steps.length,
  );
}
// Merge with Substrate-side Revive.ContractEmitted for the credit range (native-wallet calls are invisible to eth_getLogs)
const api = await connectApi();
const merged = [];
const perBlock = [];
const credStore = out["credit-refinance"].allEvents;
for (let n = 787330; n <= 787410; n++) {
  const hash = (await api.rpc.chain.getBlockHash(n)).toHex();
  const recs = (await api.query.system.events.at(hash))
    .map((r, i) => ({ r, i }))
    .filter(
      ({ r }) =>
        r.event.section === "revive" &&
        r.event.method === "ContractEmitted" &&
        r.event.data[0].toHex() === CREDIT,
    )
    .map(({ r, i }) => ({
      eventIndex: i,
      extrinsicIndex: r.phase.isApplyExtrinsic ? r.phase.asApplyExtrinsic.toNumber() : null,
      contract: r.event.data[0].toHex(),
      data: r.event.data[1].toHex(),
      topics: r.event.data[2].map((t) => t.toHex()),
    }));
  const ethLogs = credStore.filter((l) => Number(l.blockNumber) === n);
  if (!recs.length && !ethLogs.length) continue;
  const ethBlock = await rpc.request("eth_getBlockByNumber", ["0x" + n.toString(16), false]);
  const m = mergeBlockLogs(
    420420777,
    { number: BigInt(n), substrateHash: hash, ethHash: ethBlock.hash },
    ethLogs,
    recs,
  );
  if (!out.blockHashes)
    out.blockHashes = {
      number: n,
      substrate: hash,
      eth: ethBlock.hash,
      equal: hash === ethBlock.hash,
    };
  merged.push(...m);
  perBlock.push({
    block: n,
    substrate: m.filter((x) => x.source === "substrate").length,
    both: m.filter((x) => x.source === "both").length,
    ethOnly: m.filter((x) => x.source === "eth").length,
  });
}
await api.disconnect();
out.mergedCreditRange = {
  perBlock,
  total: merged.length,
  substrateOnly: merged.filter((x) => x.source === "substrate").length,
  both: merged.filter((x) => x.source === "both").length,
  ethOnly: merged.filter((x) => x.source === "eth").length,
  keysUnique: new Set(merged.map((x) => x.key)).size === merged.length,
};
log("merged credit range", JSON.stringify(out.mergedCreditRange));
for (const v of Object.values(out)) delete v.allEvents;
saveEvidence("indexer-live", {
  kind: "seam3-kvm-indexer-live",
  network: "Portaldot V3 testnet",
  note: "MemoryCursorStore stands in for the durable store; the same CursorStore contract is used by the backend",
  ...out,
});
