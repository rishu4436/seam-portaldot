import { beforeAll, describe, expect, it } from "vitest";
import { Keyring } from "@polkadot/keyring";
import { cryptoWaitReady } from "@polkadot/util-crypto";
import { u8aToHex, stringToU8a } from "@polkadot/util";
import {
  AuthError,
  ChallengeIssuer,
  eip191,
  MemoryNonceStore,
  SessionSigner,
  linkStatement,
  parseChallenge,
  verifyLink,
} from "../src/index.js";

let sr: ReturnType<Keyring["addFromUri"]>;
let eth: ReturnType<Keyring["addFromUri"]>;
let other: ReturnType<Keyring["addFromUri"]>;
const sign = (pair: typeof sr, msg: string) => u8aToHex(pair.sign(stringToU8a(msg)));

beforeAll(async () => {
  await cryptoWaitReady();
  sr = new Keyring({ type: "sr25519", ss58Format: 42 }).addFromUri("//SeamTestAlice");
  other = new Keyring({ type: "sr25519", ss58Format: 42 }).addFromUri("//SeamTestMallory");
  eth = new Keyring({ type: "ethereum" }).addFromUri("0x" + "11".repeat(32));
});

function issuer(now: { t: number }, store = new MemoryNonceStore()) {
  return new ChallengeIssuer({
    domain: "seam.example",
    audience: "https://seam.example/app",
    chainId: "polkadot:d4f9acbcf7f52388d8b095abe3c198d1",
    ttlMs: 300_000,
    store,
    now: () => now.t,
  });
}

describe("sign-in challenge", () => {
  it("verifies an sr25519 signature once and rejects replay", async () => {
    const clock = { t: 1_800_000_000_000 };
    const iss = issuer(clock);
    const { message, fields } = iss.issue(sr.address);
    expect(parseChallenge(message)).toEqual(fields);
    expect(message).toContain("Nonce: ");
    const sig = sign(sr, message);
    expect(await iss.verify(message, sig)).toBe(sr.address);
    await expect(iss.verify(message, sig)).rejects.toMatchObject({ code: "nonce-reused" });
  });
  it("accepts polkadot.js <Bytes> wrapped signatures and EVM personal_sign style signatures", async () => {
    const clock = { t: 1_800_000_000_000 };
    const iss = issuer(clock);
    const a = iss.issue(sr.address);
    expect(await iss.verify(a.message, sign(sr, `<Bytes>${a.message}</Bytes>`))).toBe(sr.address);
    const b = iss.issue(eth.address);
    expect(await iss.verify(b.message, sign(eth, eip191(b.message)))).toBe(
      eth.address.toLowerCase(),
    );
  });
  it("rejects wrong signer, expiry, other domain/audience/chain and tampering", async () => {
    const clock = { t: 1_800_000_000_000 };
    const store = new MemoryNonceStore();
    const iss = issuer(clock, store);
    const { message } = iss.issue(sr.address);
    await expect(iss.verify(message, sign(other, message))).rejects.toMatchObject({
      code: "bad-signature",
    });
    // a forged attempt must not burn the nonce
    expect(await iss.verify(message, sign(sr, message))).toBe(sr.address);

    const m2 = iss.issue(sr.address).message;
    const tampered = m2.replace("Sign in to SEAM", "Sign in to SEAM and approve");
    await expect(iss.verify(tampered, sign(sr, m2))).rejects.toMatchObject({
      code: "bad-signature",
    });

    const otherSite = new ChallengeIssuer({
      domain: "evil.example",
      audience: "https://evil.example",
      chainId: "polkadot:d4f9acbcf7f52388d8b095abe3c198d1",
      ttlMs: 300_000,
      store,
      now: () => clock.t,
    });
    const phish = otherSite.issue(sr.address).message;
    await expect(iss.verify(phish, sign(sr, phish))).rejects.toMatchObject({
      code: "domain-mismatch",
    });

    const m3 = iss.issue(sr.address).message;
    clock.t += 300_001;
    await expect(iss.verify(m3, sign(sr, m3))).rejects.toMatchObject({ code: "expired" });

    const bad = m3.replace(/Nonce: [0-9a-f]+/, "Nonce: " + "0".repeat(32));
    clock.t -= 300_001;
    await expect(iss.verify(bad, sign(sr, bad))).rejects.toMatchObject({ code: "nonce-unknown" });
    expect(() => parseChallenge("hello")).toThrow(AuthError);
    expect(() => iss.issue("not-an-address")).toThrow(/invalid address/);
  });
});

describe("sessions", () => {
  it("issues, verifies, expires and revokes", () => {
    let t = 1000;
    const s = new SessionSigner("x".repeat(32), () => t);
    const { token, claims } = s.issue(sr.address, "seam", "signed-in", 60_000);
    expect(s.verify(token, "seam")?.sub).toBe(sr.address);
    expect(s.verify(token, "other")).toBeNull();
    expect(
      s.verify(
        token.replace(/.$/, (c) => (c === "a" ? "b" : "a")),
        "seam",
      ),
    ).toBeNull();
    const forged =
      Buffer.from(JSON.stringify({ ...claims, scope: "signed-in", sub: other.address })).toString(
        "base64url",
      ) +
      "." +
      token.split(".")[1];
    expect(s.verify(forged, "seam")).toBeNull();
    s.revoke(claims.sid);
    expect(s.verify(token, "seam")).toBeNull();
    const t2 = s.issue("a", "seam", "read-only", 10).token;
    t += 11;
    expect(s.verify(t2, "seam")).toBeNull();
    expect(() => new SessionSigner("short")).toThrow();
  });
});

describe("account linking", () => {
  it("requires both keys to sign the same statement", async () => {
    const msg = linkStatement(sr.address, eth.address, "n1", "seam.example");
    expect(
      await verifyLink({
        substrate: sr.address,
        evm: eth.address,
        nonce: "n1",
        domain: "seam.example",
        substrateSignature: sign(sr, msg),
        evmSignature: sign(eth, msg),
      }),
    ).toBe(true);
    expect(
      await verifyLink({
        substrate: sr.address,
        evm: eth.address,
        nonce: "n1",
        domain: "seam.example",
        substrateSignature: sign(other, msg),
        evmSignature: sign(eth, msg),
      }),
    ).toBe(false);
    expect(
      await verifyLink({
        substrate: sr.address,
        evm: eth.address,
        nonce: "n2",
        domain: "seam.example",
        substrateSignature: sign(sr, msg),
        evmSignature: sign(eth, msg),
      }),
    ).toBe(false);
  });
});
