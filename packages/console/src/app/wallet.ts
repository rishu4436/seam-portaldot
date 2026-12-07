// Wallets. SEAM never sees keys or seed phrases.
// - Native (Substrate) accounts: Polkadot-style extensions (window.injectedWeb3: polkadot.js, Talisman, SubWallet...).
//   Sign-in signs the API's challenge with signRaw (type "bytes"; the API verifies the <Bytes>-wrapped form).
// - KVM (pallet-revive, chain 420420777): MetaMask is the wallet documented by Portaldot. This build only connects,
//   checks/switches the network and reads the balance; it does not send KVM transactions from MetaMask yet.
import { decodeAddress, keccakAsHex } from "@polkadot/util-crypto";

export interface InjectedAccount {
  address: string;
  name?: string;
  type?: string;
}
export interface WalletAccount extends InjectedAccount {
  source: string;
}
interface Enabled {
  accounts: { get(): Promise<InjectedAccount[]> };
  signer: {
    signRaw?: (p: {
      address: string;
      data: string;
      type: "bytes";
    }) => Promise<{ signature: string }>;
    signPayload?: (p: unknown) => Promise<{ signature: string }>;
  };
}
type Injected = Record<string, { enable(app: string): Promise<Enabled> }>;

const KNOWN: Record<string, string> = {
  "polkadot-js": "Polkadot{.js}",
  talisman: "Talisman",
  "subwallet-js": "SubWallet",
};
export const walletLabel = (source: string) => KNOWN[source] ?? source;

export const injectedWallets = (): string[] =>
  Object.keys((globalThis as { injectedWeb3?: Injected }).injectedWeb3 ?? {});

const enabled = new Map<string, Enabled>();

export async function connectWallet(
  name: string,
): Promise<{ accounts: InjectedAccount[]; ext: Enabled }> {
  const inj = (globalThis as { injectedWeb3?: Injected }).injectedWeb3?.[name];
  if (!inj) throw new Error(`Wallet "${name}" is not installed.`);
  const ext = await inj.enable("SEAM app");
  enabled.set(name, ext);
  const accounts = await ext.accounts.get();
  if (!accounts.length) throw new Error("The wallet shared no accounts.");
  return { accounts, ext };
}

/** Accounts from every installed extension; errors per extension are reported, not fatal. */
export async function listAccounts(): Promise<{ accounts: WalletAccount[]; errors: string[] }> {
  const accounts: WalletAccount[] = [];
  const errors: string[] = [];
  for (const n of injectedWallets()) {
    try {
      const { accounts: a } = await connectWallet(n);
      // Ethereum-type accounts in Substrate extensions cannot sign the sr25519/ed25519 challenge.
      for (const x of a) if (x.type !== "ethereum") accounts.push({ ...x, source: n });
    } catch (e) {
      errors.push(`${walletLabel(n)}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { accounts, errors };
}

export function extFor(source: string): Enabled {
  const e = enabled.get(source);
  if (!e) throw new Error("Connect the wallet first.");
  return e;
}

/**
 * Transaction signer for the signed-in account, found in whichever installed extension holds it. Every call opens
 * the wallet's own review prompt; SEAM never signs and never auto-signs.
 */
export async function payloadSigner(
  address: string,
): Promise<(payload: unknown) => Promise<{ signature: string }>> {
  const want = decodeAddress(address).join(",");
  const { accounts } = await listAccounts();
  const a = accounts.find((x) => {
    try {
      return decodeAddress(x.address).join(",") === want;
    } catch {
      return false;
    }
  });
  if (!a)
    throw new Error(
      "The signed-in account is not available in any connected wallet extension. Open your wallet and allow SEAM.",
    );
  const sign = extFor(a.source).signer.signPayload;
  if (!sign) throw new Error(`${walletLabel(a.source)} cannot sign transactions.`);
  return (p) => sign(p);
}

const toHex = (s: string) =>
  "0x" + Array.from(new TextEncoder().encode(s), (b) => b.toString(16).padStart(2, "0")).join("");

export async function signMessage(ext: Enabled, address: string, message: string): Promise<string> {
  if (!ext.signer.signRaw) throw new Error("This wallet cannot sign messages.");
  return (await ext.signer.signRaw({ address, data: toHex(message), type: "bytes" })).signature;
}

/**
 * pallet-revive H160 of a native sr25519/ed25519 account: last 20 bytes of keccak256(public key). This is the
 * address the revive runtime uses for this account; it is not proof that a separately held EVM key is the same owner.
 */
export function reviveH160(ss58: string): string {
  return `0x${keccakAsHex(decodeAddress(ss58)).slice(26)}`;
}

// ---- KVM / MetaMask -----------------------------------------------------------------------------------------
export const KVM = {
  chainId: 420420777,
  chainIdHex: "0x190f1ca9",
  name: "Portaldot V3 KVM testnet",
  rpc: "https://test-evm-rpc-v3.portaldot.dev",
  symbol: "tPOTv3",
  decimals: 18,
} as const;

interface Eip1193 {
  request(a: { method: string; params?: unknown[] }): Promise<unknown>;
  isMetaMask?: boolean;
  on?(event: string, fn: (...a: unknown[]) => void): void;
  removeListener?(event: string, fn: (...a: unknown[]) => void): void;
}
export const evmProvider = (): Eip1193 | undefined =>
  (globalThis as { ethereum?: Eip1193 }).ethereum;

export interface KvmConnection {
  address: string;
  chainId: number;
  onKvm: boolean;
  isMetaMask: boolean;
}

export async function connectKvm(): Promise<KvmConnection> {
  const p = evmProvider();
  if (!p) throw new Error("No EVM wallet found. Install MetaMask to use KVM features.");
  const accounts = (await p.request({ method: "eth_requestAccounts" })) as string[];
  if (!accounts?.length) throw new Error("MetaMask shared no accounts.");
  const chainId = Number.parseInt(String(await p.request({ method: "eth_chainId" })), 16);
  return {
    address: accounts[0]!.toLowerCase(),
    chainId,
    onKvm: chainId === KVM.chainId,
    isMetaMask: !!p.isMetaMask,
  };
}

/** Asks the wallet to switch to (or add) the KVM testnet. The user approves in the wallet. */
export async function switchToKvm(): Promise<void> {
  const p = evmProvider();
  if (!p) throw new Error("No EVM wallet found.");
  try {
    await p.request({
      method: "wallet_switchEthereumChain",
      params: [{ chainId: KVM.chainIdHex }],
    });
  } catch (e) {
    if ((e as { code?: number }).code !== 4902) throw e;
    await p.request({
      method: "wallet_addEthereumChain",
      params: [
        {
          chainId: KVM.chainIdHex,
          chainName: KVM.name,
          rpcUrls: [KVM.rpc],
          nativeCurrency: { name: KVM.symbol, symbol: KVM.symbol, decimals: KVM.decimals },
        },
      ],
    });
  }
}

/** Balance read straight from the KVM RPC (18 decimals), not from the wallet. */
export async function kvmBalance(address: string, fetcher: typeof fetch = fetch): Promise<bigint> {
  const r = await fetcher(KVM.rpc, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "eth_getBalance",
      params: [address, "latest"],
    }),
  });
  const j = (await r.json()) as { result?: string; error?: { message?: string } };
  if (!j.result) throw new Error(j.error?.message ?? "KVM RPC returned no balance.");
  return BigInt(j.result);
}
