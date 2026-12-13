// External browser + API test against the HOSTED SEAM deployment (no local servers):
//   frontend  SEAM_HOSTED_APP (default https://seam-portaldot.vercel.app)
//   API       SEAM_HOSTED_API (default https://seam-portaldot-api-ccsv.onrender.com)
// A real Chromium loads the hosted pages and signs in through an injected Polkadot-style wallet backed by a
// throwaway sr25519 test key (//SeamHostedE2E). Nothing is signed on chain and no funds move.
// Persistence across a restart:  --phase=write  (sign in, save preferences + an intent, keep the session token in
// a 0600 file under /tmp)  ->  restart the API  ->  --phase=verify  (same token still valid; data still there).
// Output: JSON report on stdout (and SEAM_HOSTED_REPORT=path). Exit 1 on any failed step.
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { Keyring } from "@polkadot/keyring";
import { cryptoWaitReady } from "@polkadot/util-crypto";
import { hexToU8a, stringToU8a, u8aToHex, u8aWrapBytes } from "@polkadot/util";

const APP = process.env.SEAM_HOSTED_APP ?? "https://seam-portaldot.vercel.app";
const API = process.env.SEAM_HOSTED_API ?? "https://seam-portaldot-api-ccsv.onrender.com";
const ORIGIN = new URL(APP).origin;
const phase = (process.argv.find((a) => a.startsWith("--phase=")) ?? "--phase=all").slice(8);
const TOKEN_FILE = process.env.SEAM_HOSTED_TOKEN_FILE ?? "/tmp/seam-hosted-e2e.token";
const CHAIN = "polkadot:d4f9acbcf7f52388d8b095abe3c198d1";
const results = [];
const step = async (name, fn) => {
  const t0 = Date.now();
  try {
    const detail = await fn();
    results.push({ name, ok: true, ms: Date.now() - t0, ...(detail ? { detail } : {}) });
    console.error(`  ✓ ${name} (${Date.now() - t0} ms)`);
  } catch (e) {
    results.push({
      name,
      ok: false,
      ms: Date.now() - t0,
      error: String(e?.message ?? e).slice(0, 500),
    });
    console.error(`  ✗ ${name}: ${e?.message ?? e}`);
  }
};
function findChrome() {
  if (process.env.SEAM_E2E_CHROME) return process.env.SEAM_E2E_CHROME;
  try {
    const p = chromium.executablePath();
    if (existsSync(p)) return p;
  } catch {
    /* not installed for this playwright version */
  }
  const cache = join(homedir(), ".cache/ms-playwright");
  if (existsSync(cache))
    for (const d of readdirSync(cache)
      .filter((x) => /^chromium-\d+$/.test(x))
      .sort()
      .reverse()) {
      const p = join(cache, d, "chrome-linux64/chrome");
      if (existsSync(p)) return p;
    }
  throw new Error("No Chromium found. Set SEAM_E2E_CHROME.");
}
const api = (path, init = {}) =>
  fetch(API + path, {
    ...init,
    headers: { origin: ORIGIN, "content-type": "application/json", ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(90_000),
  });
const bearer = (t) => ({ authorization: `Bearer ${t}` });

await cryptoWaitReady();
const pair = new Keyring({ type: "sr25519", ss58Format: 42 }).addFromUri("//SeamHostedE2E");
const ME = pair.address;

async function signIn() {
  const c = await (
    await api("/v1/auth/challenge", { method: "POST", body: JSON.stringify({ address: ME }) })
  ).json();
  const r = await api("/v1/auth/verify", {
    method: "POST",
    body: JSON.stringify({
      message: c.message,
      signature: u8aToHex(pair.sign(stringToU8a(c.message))),
    }),
  });
  assert.equal(r.status, 200, `verify ${r.status}`);
  return (await r.json()).token;
}

let health;
await step("API is up (cold start allowed) and reports its persistence mode", async () => {
  const end = Date.now() + 180_000;
  for (;;) {
    try {
      const r = await api("/v1/health");
      if (r.status === 200) {
        health = await r.json();
        return {
          persistence: health.persistence ?? "memory (pre-Postgres build)",
          missingProviderKeys: health.missingProviderKeys,
        };
      }
    } catch {
      /* cold start */
    }
    if (Date.now() > end) throw new Error("API did not answer 200 within 180 s");
    await new Promise((r) => setTimeout(r, 5_000));
  }
});

if (phase === "all" || phase === "browser") {
  await step("CORS allows only the hosted frontend origin", async () => {
    const ok = await fetch(API + "/v1/strategies", { headers: { origin: ORIGIN } });
    const bad = await fetch(API + "/v1/strategies", {
      headers: { origin: "https://evil.example" },
    });
    assert.equal(ok.headers.get("access-control-allow-origin"), ORIGIN);
    assert.equal(bad.headers.get("access-control-allow-origin"), null);
  });
  const browser = await chromium.launch({
    executablePath: findChrome(),
    headless: true,
    args: ["--no-sandbox"],
  });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  const problems = [];
  page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
  page.on("console", (m) => {
    if (m.type() === "error" && !/status of (4\d\d)/.test(m.text()))
      problems.push(`console: ${m.text()}`);
  });
  for (const path of ["/", "/console.html", "/console.html?view=defi", "/app.html"])
    await step(`hosted page ${path} loads without script errors`, async () => {
      problems.length = 0;
      const r = await page.goto(APP + path, { waitUntil: "networkidle", timeout: 90_000 });
      assert.equal(r.status(), 200);
      await page.waitForTimeout(1_500);
      assert.deepEqual(problems, []);
      return { title: await page.title() };
    });
  await step(
    "hosted app: wallet sign-in against the hosted API (real signature check)",
    async () => {
      await page.exposeFunction("__seamSign", (hex) =>
        u8aToHex(pair.sign(u8aWrapBytes(hexToU8a(hex)))),
      );
      await ctx.addInitScript((address) => {
        window.injectedWeb3 = {
          "seam-hosted-e2e": {
            version: "0.0.0",
            enable: async () => ({
              accounts: { get: async () => [{ address, name: "Hosted E2E" }] },
              signer: {
                signRaw: async (p) => ({ id: 1, signature: await window.__seamSign(p.data) }),
              },
            }),
          },
        };
      }, ME);
      problems.length = 0;
      await page.goto(`${APP}/app.html?tab=overview`, {
        waitUntil: "networkidle",
        timeout: 90_000,
      });
      await page.getByTestId("sign-in").click();
      // The UI shell (#28) opens a "Connect a wallet" dialog; pick the injected account there.
      const account = page
        .locator('[role="dialog"] button')
        .filter({ hasText: "seam-hosted-e2e" })
        .first();
      await account.waitFor({ timeout: 30_000 });
      await account.click();
      await page.getByTestId("signed-in").waitFor({ timeout: 90_000 });
      assert.equal(await page.getByTestId("signed-in").getAttribute("title"), ME);
      await page.waitForTimeout(3_000);
      await page.screenshot({ path: "/tmp/seam-hosted-app-signed-in.png", fullPage: true });
      return { address: ME, consoleProblems: problems.slice(0, 5) };
    },
  );
  await step("hosted app: live V3 portfolio read for the signed-in address renders", async () => {
    // net-worth lives on the Portfolio view (the UI shell moved it off Overview).
    // Client-side navigation keeps the in-memory session (a reload would sign out).
    await page
      .getByRole("navigation", { name: "Sections" })
      .getByRole("button", { name: "Portfolio", exact: true })
      .click();
    await page.getByTestId("net-worth").waitFor({ timeout: 90_000 });
    return { netWorth: (await page.getByTestId("net-worth").innerText()).slice(0, 120) };
  });
  await browser.close();
}

if (phase === "all" || phase === "write") {
  await step("persistence write: sign in, save preferences and an intent", async () => {
    const token = await signIn();
    writeFileSync(TOKEN_FILE, token, { mode: 0o600 });
    const m = await api("/v1/agent/memory", {
      method: "POST",
      headers: bearer(token),
      body: JSON.stringify({ riskTolerance: "low", watchlist: ["DOT"] }),
    });
    assert.equal(m.status, 200, `memory ${m.status}`);
    const now = Math.floor(Date.now() / 1000);
    const intent = {
      version: "seam.intent/v1",
      owner: { account: ME, network: "portaldot-v3-testnet" },
      strategyId: `hosted-e2e-${now}`,
      network: CHAIN,
      allowedAssets: [`${CHAIN}/native:0`, `${CHAIN}/asset:8801000`],
      allowedProtocols: ["portaldot-native-dex"],
      objective: {
        kind: "accumulate",
        buyAsset: `${CHAIN}/asset:8801000`,
        payAsset: `${CHAIN}/native:0`,
        amountPerExecution: "100",
      },
      initialCapital: "1000",
      capitalAsset: `${CHAIN}/native:0`,
      limits: {
        maxSpendTotal: "500",
        maxSpendPerExecution: "100",
        maxExecutionsPerDay: 1,
        maxSlippageBps: 100,
        maxFeeBps: 100,
        cooldownSeconds: 3600,
      },
      // Validation requires a schedule for accumulation; one year is longer than
      // the 7-day expiry, so this intent can never come due.
      schedule: { everySeconds: 31_536_000 },
      authorization: "explicit-approval",
      createdAt: now - 10,
      expiresAt: now + 7 * 86400,
      expectedOutcome: "hosted persistence test (never comes due, never executes)",
    };
    const i = await api("/v1/intents", {
      method: "POST",
      headers: bearer(token),
      body: JSON.stringify(intent),
    });
    const ib = await i.json();
    assert.equal(i.status, 201, JSON.stringify(ib).slice(0, 300));
    return { intentId: ib.id, user: ME };
  });
}

if (phase === "all" || phase === "verify") {
  await step("persistence verify: same session token, preferences and intent survive", async () => {
    const token = readFileSync(TOKEN_FILE, "utf8").trim();
    const me = await api("/v1/me", { headers: bearer(token) });
    assert.equal(me.status, 200, `me ${me.status}`);
    const mem = await (await api("/v1/agent/memory", { headers: bearer(token) })).json();
    assert.equal(mem.preferences?.riskTolerance, "low");
    const list = await (await api("/v1/intents", { headers: bearer(token) })).json();
    const mine = list.intents.filter((x) => x.intent.strategyId.startsWith("hosted-e2e-"));
    assert.ok(mine.length >= 1, "no hosted-e2e intent found");
    return { intents: mine.length, preferences: mem.preferences };
  });
  await step("logout revokes the session in the database", async () => {
    const token = readFileSync(TOKEN_FILE, "utf8").trim();
    assert.equal(
      (await api("/v1/auth/logout", { method: "POST", headers: bearer(token), body: "{}" })).status,
      200,
    );
    assert.equal((await api("/v1/me", { headers: bearer(token) })).status, 401);
  });
}

const report = { at: new Date().toISOString(), app: APP, api: API, phase, health, results };
if (process.env.SEAM_HOSTED_REPORT)
  writeFileSync(process.env.SEAM_HOSTED_REPORT, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
process.exit(results.every((r) => r.ok) ? 0 : 1);
