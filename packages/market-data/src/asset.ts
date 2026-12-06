/**
 * Normalized asset identity. Assets are identified by chain + contract (CAIP-19 style), never by
 * ticker. Provider IDs map to assets only through an explicit, verified mapping table.
 */

export type AssetNamespace = "slip44" | "erc20" | "asset" | "spl" | "native";

export interface AssetRef {
  /** CAIP-2 chain id, e.g. "eip155:1", "eip155:420420777", "polkadot:<genesis-prefix>". */
  chainId: string;
  namespace: AssetNamespace;
  /** Contract address, asset id, or slip44 coin type. */
  reference: string;
}

const CHAIN_RE = /^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,64}$/;
const REF_RE = /^[-.%a-zA-Z0-9]{1,128}$/;

export class AssetIdError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AssetIdError";
  }
}

function normalizeReference(namespace: AssetNamespace, reference: string): string {
  // EVM addresses are case-insensitive; normalize to lower case so mappings cannot diverge.
  if (namespace === "erc20") {
    if (!/^0x[0-9a-fA-F]{40}$/.test(reference))
      throw new AssetIdError(`invalid ERC-20 address ${reference}`);
    return reference.toLowerCase();
  }
  return reference;
}

export function assetRef(chainId: string, namespace: AssetNamespace, reference: string): AssetRef {
  if (!CHAIN_RE.test(chainId)) throw new AssetIdError(`invalid chain id ${chainId}`);
  if (!REF_RE.test(reference)) throw new AssetIdError(`invalid asset reference ${reference}`);
  return { chainId, namespace, reference: normalizeReference(namespace, reference) };
}

export function assetKey(a: AssetRef): string {
  return `${a.chainId}/${a.namespace}:${a.reference}`;
}

export function parseAssetKey(key: string): AssetRef {
  const m = /^([^/]+)\/([a-z0-9]+):(.+)$/.exec(key);
  if (!m) throw new AssetIdError(`not an asset key: ${key}`);
  const ns = m[2] as AssetNamespace;
  if (!["slip44", "erc20", "asset", "spl", "native"].includes(ns))
    throw new AssetIdError(`unknown namespace ${ns}`);
  return assetRef(m[1], ns, m[3]);
}

export interface ProviderMapping {
  asset: AssetRef;
  provider: string;
  providerId: string;
  /** How the mapping was verified (e.g. provider contract-address lookup, manual review). */
  verifiedBy: string;
}

/** Bidirectional asset <-> provider id registry. Ticker lookups are deliberately unsupported. */
export class AssetRegistry {
  private byAsset = new Map<string, Map<string, ProviderMapping>>();
  private byProviderId = new Map<string, ProviderMapping>();

  add(m: ProviderMapping): void {
    const key = assetKey(m.asset);
    const pkey = `${m.provider}:${m.providerId}`;
    const existing = this.byProviderId.get(pkey);
    if (existing && assetKey(existing.asset) !== key) {
      throw new AssetIdError(`${pkey} is already mapped to ${assetKey(existing.asset)}`);
    }
    const perProvider = this.byAsset.get(key) ?? new Map<string, ProviderMapping>();
    const prior = perProvider.get(m.provider);
    if (prior && prior.providerId !== m.providerId) {
      throw new AssetIdError(`${key} already maps to ${m.provider}:${prior.providerId}`);
    }
    perProvider.set(m.provider, m);
    this.byAsset.set(key, perProvider);
    this.byProviderId.set(pkey, m);
  }

  providerId(asset: AssetRef, provider: string): string | undefined {
    return this.byAsset.get(assetKey(asset))?.get(provider)?.providerId;
  }

  assetFor(provider: string, providerId: string): AssetRef | undefined {
    return this.byProviderId.get(`${provider}:${providerId}`)?.asset;
  }

  mappings(): ProviderMapping[] {
    return [...this.byProviderId.values()];
  }
}
