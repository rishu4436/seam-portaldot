// Wallet sign-in through a Polkadot-style extension (window.injectedWeb3). SEAM never sees keys: the extension signs
// the API's sign-in message (signRaw, type "bytes", which the API verifies with the <Bytes> wrapper).
import { decodeAddress, keccakAsHex } from "@polkadot/util-crypto";

interface InjectedAccount {
  address: string;
  name?: string;
}
interface Enabled {
  accounts: { get(): Promise<InjectedAccount[]> };
  signer: {
    signRaw?: (p: {
      address: string;
      data: string;
      type: "bytes";
    }) => Promise<{ signature: string }>;
  };
}
type Injected = Record<string, { enable(app: string): Promise<Enabled> }>;

export const injectedWallets = (): string[] =>
  Object.keys((globalThis as { injectedWeb3?: Injected }).injectedWeb3 ?? {});

export async function connectWallet(
  name: string,
): Promise<{ accounts: InjectedAccount[]; ext: Enabled }> {
  const inj = (globalThis as { injectedWeb3?: Injected }).injectedWeb3?.[name];
  if (!inj) throw new Error(`Wallet "${name}" is not installed.`);
  const ext = await inj.enable("SEAM app");
  const accounts = await ext.accounts.get();
  if (!accounts.length) throw new Error("The wallet shared no accounts.");
  return { accounts, ext };
}

const toHex = (s: string) =>
  "0x" + Array.from(new TextEncoder().encode(s), (b) => b.toString(16).padStart(2, "0")).join("");

export async function signMessage(ext: Enabled, address: string, message: string): Promise<string> {
  if (!ext.signer.signRaw) throw new Error("This wallet cannot sign messages.");
  return (await ext.signer.signRaw({ address, data: toHex(message), type: "bytes" })).signature;
}

/** pallet-revive address of a Substrate account (last 20 bytes of keccak256(public key)). */
export function reviveH160(ss58: string): string {
  return `0x${keccakAsHex(decodeAddress(ss58)).slice(26)}`;
}
