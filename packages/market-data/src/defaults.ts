/**
 * Reviewed reference-asset mappings for live market data. Portaldot (POT) and Portaldot testnet
 * assets are NOT listed by CoinGecko or CoinMarketCap (CoinGecko search "portaldot" returned no
 * coins on 2026-12-07), so they are deliberately absent: their prices must come from on-chain
 * venues, never from a ticker match. Every row records how it was verified.
 */
import { assetRef, type AssetRegistry, type ProviderMapping } from "./asset.js";
import { COINGECKO } from "./coingecko.js";
import { COINMARKETCAP } from "./coinmarketcap.js";

const CG_CHECK =
  "CoinGecko /coins/{id} public lookup 2026-12-07 (id, symbol, ethereum platform address)";
const CMC_CHECK =
  "CoinMarketCap listing id (manual review); re-verified by scripts/verify-market-data.mjs when a key is set";

const BTC = assetRef("bip122:000000000019d6689c085ae165831e93", "slip44", "0");
const ETH = assetRef("eip155:1", "slip44", "60");
const DOT = assetRef("polkadot:91b171bb158e2d3848fa23a9f1c25182", "slip44", "354");
const USDT = assetRef("eip155:1", "erc20", "0xdac17f958d2ee523a2206206994597c13d831ec7");
const USDC = assetRef("eip155:1", "erc20", "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");

export const REFERENCE_ASSETS = { BTC, ETH, DOT, USDT, USDC } as const;

export const DEFAULT_MAPPINGS: ProviderMapping[] = [
  { asset: BTC, provider: COINGECKO, providerId: "bitcoin", verifiedBy: CG_CHECK },
  { asset: ETH, provider: COINGECKO, providerId: "ethereum", verifiedBy: CG_CHECK },
  { asset: DOT, provider: COINGECKO, providerId: "polkadot", verifiedBy: CG_CHECK },
  { asset: USDT, provider: COINGECKO, providerId: "tether", verifiedBy: CG_CHECK },
  { asset: USDC, provider: COINGECKO, providerId: "usd-coin", verifiedBy: CG_CHECK },
  { asset: BTC, provider: COINMARKETCAP, providerId: "1", verifiedBy: CMC_CHECK },
  { asset: ETH, provider: COINMARKETCAP, providerId: "1027", verifiedBy: CMC_CHECK },
  { asset: DOT, provider: COINMARKETCAP, providerId: "6636", verifiedBy: CMC_CHECK },
  { asset: USDT, provider: COINMARKETCAP, providerId: "825", verifiedBy: CMC_CHECK },
  { asset: USDC, provider: COINMARKETCAP, providerId: "3408", verifiedBy: CMC_CHECK },
];

/** Add the reviewed default mappings to a registry (idempotent). */
export function registerDefaultMappings(registry: AssetRegistry): AssetRegistry {
  for (const m of DEFAULT_MAPPINGS) registry.add(m);
  return registry;
}
