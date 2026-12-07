/**
 * Portaldot V3 account identity across representations (KVM guide §2.3, verified live 2026-12-07):
 *  - Ethereum (secp256k1) H160 -> AccountId32 "fallback": H160 ++ 12 x 0xEE (reversible).
 *  - AccountId32 ending in 12 x 0xEE -> H160 = first 20 bytes.
 *  - Native sr25519/ed25519 AccountId32 -> H160 = last 20 bytes of keccak256(public key) (irreversible).
 *  - H160 -> AccountId32 for reverse lookups: the runtime checks Revive.OriginalAccount first; only when no mapping
 *    exists does it use the fallback. So resolving an H160 needs a live storage read; `resolveH160` takes the
 *    storage result as input and never guesses.
 * Balances/identities are never merged across representations unless the mapping is verified on chain.
 */
import { keccakAsU8a } from "@polkadot/util-crypto";

const hex = (u: Uint8Array) => `0x${Buffer.from(u).toString("hex")}` as `0x${string}`;
const bytes = (h: string) => {
  const s = h.startsWith("0x") ? h.slice(2) : h;
  if (s.length % 2 || /[^0-9a-fA-F]/.test(s)) throw new Error(`bad hex: ${h}`);
  return Uint8Array.from(Buffer.from(s, "hex"));
};

export type H160 = `0x${string}`;
export type AccountId32Hex = `0x${string}`;

export function assertH160(a: string): H160 {
  if (!/^0x[0-9a-fA-F]{40}$/.test(a)) throw new Error(`not an H160: ${a}`);
  return a.toLowerCase() as H160;
}
export function assertAccountId32(a: string): AccountId32Hex {
  if (!/^0x[0-9a-fA-F]{64}$/.test(a)) throw new Error(`not a 32-byte AccountId: ${a}`);
  return a.toLowerCase() as AccountId32Hex;
}

/** True when the AccountId32 is an Ethereum-derived fallback account (last 12 bytes are 0xEE). */
export function isEthDerived(id: string): boolean {
  return bytes(assertAccountId32(id))
    .slice(20)
    .every((b) => b === 0xee);
}

/** H160 -> fallback AccountId32 (does NOT consult Revive.OriginalAccount). */
export function fallbackAccountId(h160: string): AccountId32Hex {
  return `${assertH160(h160)}${"ee".repeat(12)}` as AccountId32Hex;
}

/** AccountId32 -> the H160 the runtime uses for it (guide §2.3). */
export function h160OfAccountId(id: string): H160 {
  const b = bytes(assertAccountId32(id));
  if (b.slice(20).every((x) => x === 0xee)) return hex(b.slice(0, 20));
  return hex(keccakAsU8a(b, 256).slice(12));
}

export type H160Resolution =
  | { kind: "mapped"; accountId: AccountId32Hex; source: "Revive.OriginalAccount" }
  | {
      kind: "fallback";
      accountId: AccountId32Hex;
      source: "0xEE fallback (no OriginalAccount entry)";
    };

/**
 * Resolves an H160 exactly as the runtime does, given the live `Revive.OriginalAccount(h160)` value (null = absent).
 * A mapping entry is only accepted if it hashes back to the same H160 (defends against a wrong storage read).
 */
export function resolveH160(
  h160: string,
  originalAccount: string | null | undefined,
): H160Resolution {
  const a = assertH160(h160);
  if (originalAccount) {
    const id = assertAccountId32(originalAccount);
    if (h160OfAccountId(id) !== a)
      throw new Error(
        `OriginalAccount(${a}) = ${id} does not hash back to ${a}; refusing the mapping`,
      );
    return { kind: "mapped", accountId: id, source: "Revive.OriginalAccount" };
  }
  return {
    kind: "fallback",
    accountId: fallbackAccountId(a),
    source: "0xEE fallback (no OriginalAccount entry)",
  };
}

/**
 * Whether a native account's balance is what the KVM side sees for its H160. Only true when the account is mapped
 * (or is itself an Ethereum fallback account). Unmapped native accounts and their keccak-H160 are DIFFERENT
 * balances: funds sent to that H160 land on its fallback account, not on the native account.
 */
export function sameBalance(nativeId: string, resolution: H160Resolution): boolean {
  return resolution.accountId === assertAccountId32(nativeId);
}
