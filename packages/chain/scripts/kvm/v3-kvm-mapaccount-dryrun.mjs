#!/usr/bin/env node
// Portaldot V3 TESTNET: revive.map_account / unmap_account / dispatch_as_fallback_account behaviour by SIGNED DRY RUN
// (system_dryRun). Nothing is broadcast and nothing is spent. §37.2: "Check whether revive.mapAccount is supported,
// its required deposit and finality. Never map or move funds automatically without user approval."
//   SEAM_SIGNER=<keystore> SEAM_SIGNER_PASSWORD=... node packages/chain/scripts/kvm/v3-kvm-mapaccount-dryrun.mjs
import { connectApi, loadWalletPair, saveEvidence, signedDryRun, log } from "./lib.mjs";
import { h160OfAccountId } from "../../dist/index.js";
import { u8aToHex } from "@polkadot/util";

const api = await connectApi();
const pair = await loadWalletPair();
const id = u8aToHex(pair.publicKey);
const h160 = h160OfAccountId(id);
const orig = await api.query.revive.originalAccount(h160);
const acct = await api.query.system.account(pair.address);
const rows = {};
rows.mapAccount = await signedDryRun(api, api.tx.revive.mapAccount(), pair);
rows.unmapAccount = await signedDryRun(api, api.tx.revive.unmapAccount(), pair);
rows.dispatchAsFallbackAccount_remark = await signedDryRun(api, api.tx.revive.dispatchAsFallbackAccount(api.tx.system.remark("0x5345414d")), pair);
for (const [k, v] of Object.entries(rows)) log(k, v.outcome, v.docs ?? "");
const holds = await api.query.balances.holds(pair.address);
const file = saveEvidence("mapaccount-dryrun", {
  kind: "seam3-revive-mapaccount-dryrun",
  network: "Portaldot V3 testnet",
  specVersion: api.runtimeVersion.specVersion.toNumber(),
  at: (await api.rpc.chain.getHeader()).number.toNumber(),
  account: pair.address,
  h160,
  originalAccountBefore: orig.isSome ? orig.unwrap().toHex() : null,
  autoMap: api.consts.revive.autoMap?.toString(),
  freeReserved: { free: acct.data.free.toString(), reserved: acct.data.reserved.toString() },
  holds: holds.toJSON(),
  dryRuns: rows,
  note: "unmap_account was dry-run only; it was NOT submitted (the wallet stays mapped).",
});
await api.disconnect();
process.exit(0);
