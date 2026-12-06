/**
 * Stateless signed session tokens (HMAC-SHA256) with expiry and revocation by session id.
 * The secret comes from server configuration (SEAM_SESSION_SECRET) and is never logged.
 */
import { hmac } from "@noble/hashes/hmac";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils";
import { randomNonce } from "./challenge.js";

export interface SessionClaims {
  sid: string;
  sub: string;
  aud: string;
  iat: number;
  exp: number;
  /** Read-only wallets were imported without a signature and can never authorize actions. */
  scope: "read-only" | "signed-in";
}

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64url");
const unb64 = (s: string) => Buffer.from(s, "base64url").toString("utf8");

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i += 1) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

export class SessionSigner {
  private revoked = new Set<string>();

  constructor(
    private readonly secret: string,
    private readonly now: () => number = Date.now,
  ) {
    if (!secret || secret.length < 32)
      throw new Error("SEAM_SESSION_SECRET must be at least 32 characters");
  }

  private sign(payload: string): string {
    return bytesToHex(hmac(sha256, utf8ToBytes(this.secret), utf8ToBytes(payload)));
  }

  issue(
    sub: string,
    aud: string,
    scope: SessionClaims["scope"],
    ttlMs: number,
  ): { token: string; claims: SessionClaims } {
    if (ttlMs <= 0 || ttlMs > 7 * 86_400_000) throw new Error("session TTL must be at most 7 days");
    const iat = this.now();
    const claims: SessionClaims = { sid: randomNonce(), sub, aud, iat, exp: iat + ttlMs, scope };
    const payload = b64(JSON.stringify(claims));
    return { token: `${payload}.${this.sign(payload)}`, claims };
  }

  verify(token: string, aud: string): SessionClaims | null {
    const [payload, sig, extra] = token.split(".");
    if (!payload || !sig || extra !== undefined) return null;
    if (!timingSafeEqual(sig, this.sign(payload))) return null;
    let claims: SessionClaims;
    try {
      claims = JSON.parse(unb64(payload)) as SessionClaims;
    } catch {
      return null;
    }
    if (claims.aud !== aud || claims.exp <= this.now() || this.revoked.has(claims.sid)) return null;
    return claims;
  }

  revoke(sid: string): void {
    this.revoked.add(sid);
  }
}
