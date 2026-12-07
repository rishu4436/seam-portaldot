/**
 * Wallet sign-in challenges (SIWE-style, also for Substrate accounts). A challenge binds domain,
 * audience URI, chain, address, a single-use nonce, issuance and expiry. Verification checks every
 * field, consumes the nonce (replay protection) and verifies the signature for the address type.
 */
import {
  cryptoWaitReady,
  decodeAddress,
  encodeAddress,
  isEthereumAddress,
  signatureVerify,
} from "@polkadot/util-crypto";
import { bytesToHex } from "@noble/hashes/utils";

export interface ChallengeFields {
  domain: string;
  audience: string;
  chainId: string;
  address: string;
  statement: string;
  nonce: string;
  issuedAt: string;
  expiresAt: string;
}

export class AuthError extends Error {
  constructor(
    message: string,
    readonly code:
      | "malformed"
      | "domain-mismatch"
      | "audience-mismatch"
      | "chain-mismatch"
      | "expired"
      | "not-yet-valid"
      | "nonce-unknown"
      | "nonce-reused"
      | "bad-signature"
      | "address-invalid",
  ) {
    super(message);
    this.name = "AuthError";
  }
}

const HEADER = " wants you to sign in with your account:";
const DOMAIN_RE = /^[a-z0-9.-]+(:\d{1,5})?$/;

export function normalizeAddress(address: string): string {
  if (isEthereumAddress(address)) return address.toLowerCase();
  try {
    return encodeAddress(decodeAddress(address), 42);
  } catch {
    throw new AuthError(`invalid address ${address}`, "address-invalid");
  }
}

/** EIP-191 personal_sign payload for a UTF-8 message. */
export function eip191(message: string): string {
  return `\x19Ethereum Signed Message:\n${new TextEncoder().encode(message).length}${message}`;
}

export function randomNonce(): string {
  const b = new Uint8Array(16);
  globalThis.crypto.getRandomValues(b);
  return bytesToHex(b);
}

export function formatChallenge(f: ChallengeFields): string {
  if (!DOMAIN_RE.test(f.domain)) throw new AuthError("invalid domain", "malformed");
  if (/[\r\n]/.test(f.statement)) throw new AuthError("statement must be one line", "malformed");
  return [
    `${f.domain}${HEADER}`,
    f.address,
    "",
    f.statement,
    "",
    `URI: ${f.audience}`,
    `Chain ID: ${f.chainId}`,
    `Nonce: ${f.nonce}`,
    `Issued At: ${f.issuedAt}`,
    `Expiration Time: ${f.expiresAt}`,
  ].join("\n");
}

export function parseChallenge(message: string): ChallengeFields {
  const lines = message.split("\n");
  if (lines.length !== 10 || !lines[0].endsWith(HEADER) || lines[2] !== "" || lines[4] !== "") {
    throw new AuthError("challenge layout is invalid", "malformed");
  }
  const field = (i: number, label: string) => {
    if (!lines[i].startsWith(`${label}: `)) throw new AuthError(`missing ${label}`, "malformed");
    return lines[i].slice(label.length + 2);
  };
  const f: ChallengeFields = {
    domain: lines[0].slice(0, -HEADER.length),
    address: lines[1],
    statement: lines[3],
    audience: field(5, "URI"),
    chainId: field(6, "Chain ID"),
    nonce: field(7, "Nonce"),
    issuedAt: field(8, "Issued At"),
    expiresAt: field(9, "Expiration Time"),
  };
  if (!/^[0-9a-f]{32}$/.test(f.nonce))
    throw new AuthError("nonce must be 16 random bytes", "malformed");
  for (const t of [f.issuedAt, f.expiresAt])
    if (Number.isNaN(Date.parse(t))) throw new AuthError("bad timestamp", "malformed");
  return f;
}

export interface NonceStore {
  /** Record a newly issued nonce with its expiry (unix ms). Async stores (Postgres) return a promise. */
  issue(nonce: string, address: string, expiresAt: number): void | Promise<void>;
  /** Atomically consume; returns false if unknown, expired, used or bound to another address. */
  consume(
    nonce: string,
    address: string,
    now: number,
  ): "ok" | "unknown" | "reused" | Promise<"ok" | "unknown" | "reused">;
}

export class MemoryNonceStore implements NonceStore {
  private nonces = new Map<string, { address: string; expiresAt: number; used: boolean }>();
  issue(nonce: string, address: string, expiresAt: number) {
    if (this.nonces.has(nonce)) throw new Error("nonce collision");
    this.nonces.set(nonce, { address, expiresAt, used: false });
  }
  consume(nonce: string, address: string, now: number) {
    const n = this.nonces.get(nonce);
    if (!n || n.address !== address || n.expiresAt <= now) return "unknown" as const;
    if (n.used) return "reused" as const;
    n.used = true;
    return "ok" as const;
  }
  prune(now: number) {
    for (const [k, v] of this.nonces) if (v.expiresAt <= now) this.nonces.delete(k);
  }
}

export interface ChallengeIssuerOptions {
  domain: string;
  audience: string;
  chainId: string;
  ttlMs: number;
  store: NonceStore;
  now?: () => number;
}

export class ChallengeIssuer {
  constructor(private readonly o: ChallengeIssuerOptions) {
    if (o.ttlMs <= 0 || o.ttlMs > 15 * 60_000)
      throw new Error("challenge TTL must be at most 15 minutes");
  }

  private now() {
    return (this.o.now ?? Date.now)();
  }

  issue(
    address: string,
    statement = "Sign in to SEAM. This request will not trigger a transaction or cost any fees.",
  ): { message: string; fields: ChallengeFields } {
    const addr = normalizeAddress(address);
    const now = this.now();
    const fields: ChallengeFields = {
      domain: this.o.domain,
      audience: this.o.audience,
      chainId: this.o.chainId,
      address: addr,
      statement,
      nonce: randomNonce(),
      issuedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + this.o.ttlMs).toISOString(),
    };
    const stored = this.o.store.issue(fields.nonce, addr, now + this.o.ttlMs);
    if (stored instanceof Promise)
      throw new Error("this nonce store is asynchronous: use issueAsync()");
    return { message: formatChallenge(fields), fields };
  }

  /** Like `issue`, but waits until an asynchronous (e.g. Postgres) store has recorded the nonce. */
  async issueAsync(
    address: string,
    statement?: string,
  ): Promise<{ message: string; fields: ChallengeFields }> {
    const store = this.o.store;
    let pending: Promise<void> | undefined;
    const capture: NonceStore = {
      issue: (n, a, e) => {
        const r = store.issue(n, a, e);
        if (r instanceof Promise) pending = r;
      },
      consume: (n, a, t) => store.consume(n, a, t),
    };
    const out = new ChallengeIssuer({ ...this.o, store: capture }).issue(address, statement);
    await pending;
    return out;
  }

  /** Verify a signed challenge. Throws AuthError; returns the normalized address on success. */
  async verify(message: string, signature: string): Promise<string> {
    const f = parseChallenge(message);
    if (f.domain !== this.o.domain)
      throw new AuthError("challenge was issued for another domain", "domain-mismatch");
    if (f.audience !== this.o.audience)
      throw new AuthError("challenge was issued for another audience", "audience-mismatch");
    if (f.chainId !== this.o.chainId)
      throw new AuthError("challenge is for another chain", "chain-mismatch");
    const now = this.now();
    if (Date.parse(f.issuedAt) > now + 30_000)
      throw new AuthError("challenge is not yet valid", "not-yet-valid");
    if (Date.parse(f.expiresAt) <= now) throw new AuthError("challenge expired", "expired");
    const addr = normalizeAddress(f.address);
    if (addr !== f.address)
      throw new AuthError("address is not in canonical form", "address-invalid");
    await cryptoWaitReady();
    const check = (m: string) => {
      try {
        return signatureVerify(m, signature, f.address).isValid;
      } catch {
        return false;
      }
    };
    const evm = isEthereumAddress(f.address);
    // MetaMask personal_sign hashes the EIP-191 prefixed message; polkadot.js wraps raw messages
    // in <Bytes>...</Bytes> before signing.
    const valid =
      check(message) || (evm ? check(eip191(message)) : check(`<Bytes>${message}</Bytes>`));
    if (!valid) throw new AuthError("signature does not match the address", "bad-signature");
    // Consume the nonce only after the signature is valid, so a forged attempt cannot burn it.
    const c = await this.o.store.consume(f.nonce, addr, now);
    if (c === "unknown")
      throw new AuthError(
        "nonce was not issued, expired, or belongs to another address",
        "nonce-unknown",
      );
    if (c === "reused") throw new AuthError("nonce was already used", "nonce-reused");
    return addr;
  }
}
