#!/usr/bin/env node
// Read-only live check of SEAM's Earn reads on Portaldot V3: every nomination pool and (optionally) one account's position,
// read with the same functions the app uses (packages/chain/src/native-earn.ts). Spends nothing; signs nothing.
//   node packages/chain/scripts/earn/v3-earn-read.mjs [--who <ss58>]...
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { readNativeSwapContext, readEarnOverview, readEarnPosition } from "../../dist/index.js";

const HTTP = process.env.SEAM_V3_HTTP ?? "https://test-node-v3.portaldot.dev";
let id = 0;
const send = async (method, params = []) => {
  const r = await fetch(HTTP, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
  });
  const j = await r.json();
  if (j.error) throw new Error(method + ": " + j.error.message);
  return j.result;
};
const who = process.argv.flatMap((a, i, all) => (a === "--who" ? [all[i + 1]] : []));
const ctx = await readNativeSwapContext(send);
const overview = await readEarnOverview(send, ctx);
const positions = [];
for (const w of who) positions.push(await readEarnPosition(send, ctx, w));
const out = {
  kind: "seam3-earn-live-read",
  network: "Portaldot V3 testnet",
  specVersion: ctx.facts.fingerprint.specVersion,
  readAt: new Date().toISOString(),
  overview,
  positions,
};
const dir = fileURLToPath(new URL("../../../../evidence/testnet-v3/earn/", import.meta.url));
mkdirSync(dir, { recursive: true });
const file = dir + "earn-read-" + Math.floor(Date.now() / 1000) + ".json";
writeFileSync(file, JSON.stringify(out, null, 1) + "\n");
console.log(
  JSON.stringify(
    {
      block: overview.block.number,
      pools: overview.pools.map((p) => ({
        id: p.id,
        state: p.state,
        members: p.memberCount,
        bonded: p.bonded,
        commissionPpb: p.commissionPpb,
        name: p.name,
      })),
      minJoin: overview.minJoinBond,
      bondingEras: overview.bondingEras,
      bondingDays: overview.bondingDays,
      era: [overview.activeEra, overview.currentEra],
      positions: positions.map((p) => ({ who: p.who, wallet: p.wallet, member: p.member })),
      file,
    },
    null,
    1,
  ),
);
