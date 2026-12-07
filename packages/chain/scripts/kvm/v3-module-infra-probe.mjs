#!/usr/bin/env node
// Portaldot V3 TESTNET, read-only: what infrastructure exists for SEAM Earn / RWA / Bridge / pooled lending / perps (§37, item 8).
// Reads pallet lists, constants and live storage. Signs nothing.
import { connectApi, log, saveEvidence } from "./lib.mjs";
const api = await connectApi();
const head = await api.rpc.chain.getFinalizedHead();
const at = await api.at(head);
const pallets = api.runtimeMetadata.asLatest.pallets.map((p) => ({
  name: p.name.toString(),
  index: p.index.toNumber(),
}));
const has = (n) => pallets.some((p) => p.name === n);
const c = (sec, k) => {
  try {
    return api.consts[sec][k].toJSON();
  } catch {
    return null;
  }
};
const out = {
  finalized: {
    hash: head.toHex(),
    number: (await api.rpc.chain.getHeader(head)).number.toNumber(),
  },
  pallets,
};
const keysLen = async (q) => (await q.keys()).length;

// Earn: staking + nomination pools
if (has("Staking"))
  out.staking = {
    validatorCount: (await at.query.staking.validatorCount()).toNumber(),
    counterForValidators: (await at.query.staking.counterForValidators()).toNumber(),
    counterForNominators: (await at.query.staking.counterForNominators()).toNumber(),
    minNominatorBond: (await at.query.staking.minNominatorBond()).toString(),
    minValidatorBond: (await at.query.staking.minValidatorBond()).toString(),
    currentEra: (await at.query.staking.currentEra()).toJSON(),
    activeEra: (await at.query.staking.activeEra()).toJSON(),
    bondingDuration: c("staking", "bondingDuration"),
    sessionsPerEra: c("staking", "sessionsPerEra"),
    maxNominations: c("staking", "maxNominations") ?? null,
    historyDepth: c("staking", "historyDepth"),
  };
if (has("NominationPools")) {
  const pools = await at.query.nominationPools.bondedPools.entries();
  out.nominationPools = {
    palletId: c("nominationPools", "palletId"),
    maxPointsToBalance: c("nominationPools", "maxPointsToBalance"),
    minJoinBond: (await at.query.nominationPools.minJoinBond()).toString(),
    minCreateBond: (await at.query.nominationPools.minCreateBond()).toString(),
    lastPoolId: (await at.query.nominationPools.lastPoolId()).toNumber(),
    maxPools: (await at.query.nominationPools.maxPools()).toJSON(),
    counterForPoolMembers: (await at.query.nominationPools.counterForPoolMembers()).toNumber(),
    pools: pools
      .map(([k, v]) => ({ id: k.args[0].toNumber(), ...v.unwrap().toJSON() }))
      .slice(0, 20),
  };
}
// Liquidity: AssetConversion
if (has("AssetConversion")) {
  const pools = await at.query.assetConversion.pools.entries();
  out.assetConversion = {
    lpFee: c("assetConversion", "lpFee"),
    poolSetupFee: c("assetConversion", "poolSetupFee"),
    mintMinLiquidity: c("assetConversion", "mintMinLiquidity"),
    poolCount: pools.length,
    pools: pools.slice(0, 30).map(([k, v]) => ({ pair: k.args[0].toJSON(), info: v.toJSON() })),
  };
}
// Oracle
if (has("Oracle")) {
  const q = at.query.oracle ?? {};
  out.oracle = {
    storageItems: Object.keys(q),
    constants: Object.keys(api.consts.oracle ?? {}).reduce(
      (a, k) => ({ ...a, [k]: c("oracle", k) }),
      {},
    ),
  };
  for (const k of Object.keys(q)) {
    try {
      const e = await q[k].entries();
      out.oracle[k] = {
        entries: e.length,
        sample: e
          .slice(0, 10)
          .map(([kk, v]) => ({ key: kk.args.map((a) => a.toJSON()), value: v.toJSON() })),
      };
    } catch {
      try {
        out.oracle[k] = (await q[k]()).toJSON();
      } catch (e) {
        out.oracle[k] = `unreadable: ${e.message}`;
      }
    }
  }
  out.oracle.runtimeApis = api.runtimeVersion.apis.map(([id]) => id.toHex()).length;
}
// RWA: NFTs / fractionalization / uniques
for (const [p, sec] of [
  ["Nfts", "nfts"],
  ["Uniques", "uniques"],
  ["NftFractionalization", "nftFractionalization"],
])
  if (has(p)) {
    try {
      out[sec] = {
        collections:
          sec === "nftFractionalization"
            ? await keysLen(at.query.nftFractionalization.nftToAsset)
            : await keysLen(at.query[sec].collection),
        constants: Object.keys(api.consts[sec] ?? {}).reduce(
          (a, k) => ({ ...a, [k]: c(sec, k) }),
          {},
        ),
      };
    } catch (e) {
      out[sec] = `unreadable: ${e.message}`;
    }
  }
// Bridge / XCM / lending / perps markers
const markers =
  /bridge|xcm|polkadotxcm|xtokens|parachain|hrmp|dmp|ump|beefy|mmr|snowbridge|lending|loans|perp|margin|liquidat|stable|dex|orderbook|ethereum|evm|ismp|hyperbridge|wormhole/i;
out.bridgeAndMarketPallets = pallets.filter((p) => markers.test(p.name));
out.presence = Object.fromEntries(
  [
    "XcmPallet",
    "PolkadotXcm",
    "XTokens",
    "ParachainSystem",
    "Beefy",
    "Mmr",
    "BridgeGrandpa",
    "Ismp",
    "Loans",
    "Lending",
    "Perpetuals",
    "Oracle",
    "Nfts",
    "NftFractionalization",
    "AssetConversion",
    "NominationPools",
    "Staking",
    "PoolAssets",
    "AssetsFreezer",
    "Vesting",
    "VestingPrecompiles",
    "AssetsPrecompiles",
    "AssetsPrecompilesPermit",
    "Revive",
    "Contracts",
    "MetaTx",
    "Treasury",
    "Multisig",
    "Proxy",
    "Scheduler",
    "Utility",
  ].map((n) => [n, has(n)]),
);
log(JSON.stringify(out.presence));
log("bridge/market-like pallets:", JSON.stringify(out.bridgeAndMarketPallets));
saveEvidence("module-infra", {
  kind: "seam3-module-infrastructure",
  network: "Portaldot V3 testnet",
  specVersion: api.runtimeVersion.specVersion.toNumber(),
  ...out,
});
await api.disconnect();
