// Browser end-to-end test of the SEAM consumer app (packages/console/app.html) against the REAL SEAM API server
// (services/api createApi) with fixture data sources. A real Chromium drives the UI. Sign-in goes through a
// Polkadot-style injected wallet whose signRaw is backed by a throwaway sr25519 test key (//SeamE2E) in this process,
// so the API verifies a real signature. No chain, no network, no funds.
// Run: npm run build && npm run test:e2e:app   (SEAM_E2E_CHROME=/path/to/chrome to pick a browser,
// SEAM_E2E_SCREENSHOTS=dir to keep screenshots).
import { createServer as createNet } from "node:net";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { createServer as createVite } from "vite";
import { Keyring } from "@polkadot/keyring";
import { cryptoWaitReady, decodeAddress, keccakAsHex } from "@polkadot/util-crypto";
import { hexToU8a, u8aToHex, u8aWrapBytes } from "@polkadot/util";
import { createApi } from "@seam/api";
import { AgentMemory, InMemoryMemoryStore } from "@seam/agent";
import { StrategyMarketplace } from "@seam/strategies";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const results = [];
const step = async (name, fn) => {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - t0 });
    console.log(`  ✓ ${name} (${Date.now() - t0} ms)`);
  } catch (e) {
    results.push({ name, ok: false });
    console.log(`  ✗ ${name}\n${e?.stack ?? e}`);
    throw e;
  }
};
const freePort = () =>
  new Promise((res) => {
    const s = createNet().listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => res(p));
    });
  });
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
  for (const p of ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"])
    if (existsSync(p)) return p;
  throw new Error(
    "No Chromium found. Set SEAM_E2E_CHROME or run `npx playwright-core install chromium`.",
  );
}

await cryptoWaitReady();
const pair = new Keyring({ type: "sr25519", ss58Format: 42 }).addFromUri("//SeamE2E");
const ME = pair.address;
const H160 = `0x${keccakAsHex(decodeAddress(ME)).slice(26)}`;
const NOW = () => BigInt(Math.floor(Date.now() / 1000));
const P = "0x000c4f3300000000000000000000000000010000";
const C = "0x000c4f3400000000000000000000000000010000";
const CREDIT = "0x635c63e571ed25dd498582cf3a7b6e6214616764";
const XSS = '<img src=x onerror="window.__xss=1">';

// ---- fixtures ------------------------------------------------------------------------------------------------
const loanView = (o) => {
  const now = NOW();
  return {
    kind: "request",
    state: "active",
    phase: "current",
    borrower: H160,
    lender: "0x3ff56307212d525628832b35de2150ac04a0decf",
    principalToken: P,
    collateralToken: C,
    principal: 1000n,
    interest: 25n,
    collateral: 1500n,
    repaid: 0n,
    totalDue: 1025n,
    outstanding: 1025n,
    aprBps: 912n,
    maturity: now + 86_400n,
    claimableAt: now + 90_001n,
    secondsToMaturity: 86_400n,
    duration: 30n * 86_400n,
    gracePeriod: 3600n,
    openUntil: 0n,
    riskNotes: [],
    ...o,
  };
};
const loans = () => [
  loanView({ id: 7n }),
  loanView({ id: 9n, borrower: "0x1111111111111111111111111111111111111111", lender: H160 }),
];
const offers = () => [
  loanView({
    id: 11n,
    kind: "offer",
    state: "open",
    phase: "open",
    borrower: null,
    principal: 1100n,
    interest: 30n,
    duration: 60n * 86_400n,
    openUntil: NOW() + 3600n,
    maturity: null,
    claimableAt: null,
    secondsToMaturity: null,
    aprBps: 1659n,
  }),
  loanView({
    id: 12n,
    kind: "offer",
    state: "open",
    phase: "open",
    borrower: null,
    principal: 1050n,
    interest: 5n,
    duration: 12n * 3600n,
    openUntil: NOW() + 3600n,
    maturity: null,
    claimableAt: null,
    secondsToMaturity: null,
    aprBps: 800n,
  }),
];
const t0 = Math.floor(Date.now() / 1000) - 400 * 3600;
const market = new StrategyMarketplace({
  validation: {
    supportedProtocols: ["portaldot-native-dex"],
    maxSpendCeiling: 10n ** 24n,
    minCooldownSeconds: 300,
  },
});
market.registerDataset({
  id: "seam-e2e-daily",
  source: "fixture (E2E)",
  quoteDecimals: 6,
  barSeconds: 3600,
  bars: Array.from({ length: 240 }, (_, i) => {
    const c = 100 * (1 + 0.05 * Math.sin(i / 12));
    return { t: t0 + i * 3600, o: c, h: c * 1.001, l: c * 0.999, c };
  }),
});
const graph = (id) => ({
  id,
  version: 0,
  nodes: [
    { id: "t", type: "trigger", kind: "interval", params: { everySeconds: 86400 } },
    {
      id: "p",
      type: "protection",
      config: {
        maxSpend: "500000000",
        maxLossBps: 1000,
        maxSlippageBps: 50,
        dailyLimit: 2,
        cooldownSeconds: 3600,
        manualApproval: true,
      },
    },
    {
      id: "a",
      type: "action",
      kind: "buy",
      protocol: "portaldot-native-dex",
      params: { quoteAmount: "100000000" },
    },
  ],
  edges: [
    { from: "t", to: "p" },
    { from: "p", to: "a" },
  ],
});
const creator = new Keyring({ type: "sr25519", ss58Format: 42 }).addFromUri(
  "//SeamE2ECreator",
).address;
market.create(creator, {
  id: "daily-dca",
  title: "Daily DCA",
  description: "Buys daily within a cap.",
  objective: "accumulate",
  graph: graph("daily-dca"),
});
market.publish(creator, "daily-dca", 1, "public");
market.create(creator, {
  id: "xss-check",
  title: `X ${XSS}`.slice(0, 80),
  description: XSS,
  objective: XSS.slice(0, 200),
  graph: graph("xss-check"),
});
market.publish(creator, "xss-check", 1, "public");
const memory = new AgentMemory(new InMemoryMemoryStore());

// ---- servers -------------------------------------------------------------------------------------------------
const vitePort = await freePort();
const ORIGIN = `http://127.0.0.1:${vitePort}`;
const { server: apiServer } = createApi({
  domain: `127.0.0.1:${vitePort}`,
  origin: ORIGIN,
  chainId: "polkadot:d4f9acbcf7f52388d8b095abe3c198d1",
  sessionSecret: "e2e-".repeat(10),
  secureCookies: false,
  rateLimit: { perMinute: 2000 },
  strategies: market,
  portfolio: async () => ({
    address: ME,
    network: "portaldot-v3-testnet",
    block: { number: 782_900, hash: "0x00" },
    quoteCurrency: "tPOT",
    priceSource: "Portaldot V3 native DEX mid-price (fixture)",
    holdings: [
      {
        id: "native:free",
        assetId: "x/native:0",
        kind: "native",
        amount: 800n * 10n ** 14n,
        decimals: 14,
        price: { priceWad: 10n ** 18n },
      },
      {
        id: "asset:8801000",
        assetId: "x/asset:8801000",
        kind: "asset",
        amount: 50n * 10n ** 10n,
        decimals: 10,
        price: null,
      },
    ],
    lpPositions: [],
    valuation: {
      grossAssetsWad: 800n * 10n ** 18n,
      debtWad: 0n,
      netWorthWad: 800n * 10n ** 18n,
      unpriced: ["asset:8801000"],
      representedByWrapper: [],
      stale: [],
      complete: false,
      allocation: [],
    },
    incomplete: [],
  }),
  credit: {
    chainId: 420420777,
    contract: CREDIT,
    loan: async (id) => [...loans(), ...offers()].find((l) => l.id === id) ?? { id, state: "none" },
    loansOf: async (a) =>
      loans().filter((l) => l.borrower === a.toLowerCase() || l.lender === a.toLowerCase()),
    market: async () => offers(),
    tokenBalance: async (t) => (t.toLowerCase() === P ? 100n : 5000n),
  },
  agent: {
    memory,
    dataFor: ({ h160 }) => ({
      portfolio: async () => ({
        valueUnit: "tPOT",
        valueDecimals: 0,
        asOf: Number(NOW()),
        source: "fixture",
        holdings: [
          {
            asset: "native",
            symbol: "tPOT",
            decimals: 0,
            amount: 800n,
            value: 800n,
            change24hBps: 0,
          },
          {
            asset: "asset:8801000",
            symbol: "DUCAT",
            decimals: 0,
            amount: 50n,
            value: 200n,
            change24hBps: -350,
          },
        ],
      }),
      loans: async () => loans(),
      creditMarket: async () => offers(),
      tokenBalance: async (t) => (t.toLowerCase() === P ? 100n : 5000n),
      account: { evmAddress: h160 },
      credit: {
        contract: CREDIT,
        tokenSymbols: { [P]: "SEAMT", [C]: "SEAMC" },
        tokenDecimals: { [P]: 0, [C]: 0 },
      },
    }),
  },
});
await new Promise((r) => apiServer.listen(0, "127.0.0.1", r));
const API = `http://127.0.0.1:${apiServer.address().port}`;
const vite = await createVite({
  root: join(ROOT, "packages/console"),
  configFile: join(ROOT, "packages/console/vite.config.ts"),
  logLevel: "error",
  server: { host: "127.0.0.1", port: vitePort, strictPort: true, hmr: false },
});
await vite.listen();

const shots = process.env.SEAM_E2E_SCREENSHOTS ?? join(tmpdir(), `seam-e2e-app-${process.pid}`);
mkdirSync(shots, { recursive: true });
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
  if (
    m.type() === "error" &&
    !/Failed to load resource: the server responded with a status of (4\d\d)/.test(m.text())
  )
    problems.push(`console: ${m.text()}`);
});
page.on("dialog", (d) => (problems.push(`dialog: ${d.message()}`), d.dismiss()));
let signCount = 0;
await page.exposeFunction("__seamE2ESign", (hex) => {
  signCount += 1;
  return u8aToHex(pair.sign(u8aWrapBytes(hexToU8a(hex))));
});
await page.addInitScript((address) => {
  window.injectedWeb3 = {
    "seam-e2e": {
      version: "0.0.0",
      enable: async () => ({
        accounts: { get: async () => [{ address, name: "E2E" }] },
        signer: {
          signRaw: async (p) => ({ id: 1, signature: await window.__seamE2ESign(p.data) }),
        },
      }),
    },
  };
}, ME);
const url = (tab) => `${ORIGIN}/app.html?api=${encodeURIComponent(API)}&tab=${tab}`;
const text = (sel) => page.locator(sel).innerText();
const shot = (n) => page.screenshot({ path: join(shots, `${n}.png`), fullPage: true });

console.log(`SEAM app E2E · app ${ORIGIN} · api ${API}`);
let failed = false;
try {
  await step("signed-out app renders testnet label and asks for sign-in", async () => {
    await page.goto(url("overview"));
    await page.getByText("Portaldot V3 testnet · not audited").waitFor();
    assert.match(await text("main"), /Sign in with your wallet/);
  });
  await step(
    "wallet sign-in: challenge signed by the injected wallet, verified by the API",
    async () => {
      await page.getByTestId("sign-in").click();
      await page.getByTestId("signed-in").waitFor();
      assert.equal(await page.getByTestId("signed-in").getAttribute("title"), ME);
      assert.equal(signCount, 1);
    },
  );
  await step(
    "overview shows the V3 portfolio as a lower bound when a holding is unpriced",
    async () => {
      await page.getByTestId("net-worth").waitFor();
      assert.match(await text('[data-testid="net-worth"]'), /^800 tPOT/);
      assert.match(await text('[data-testid="net-worth"]'), /lower bound/);
      assert.match(await text('[data-testid="portfolio"]'), /asset:8801000\s+50\s+no price/);
      await shot("01-overview");
    },
  );
  await step(
    "agent answers from deterministic tools; read-only blocks transaction tools",
    async () => {
      await page.getByRole("button", { name: "Agent" }).click();
      await page.getByRole("button", { name: "What if DUCAT falls 20%?" }).click();
      await page.getByTestId("answer").getByText("After the move: 960 tPOT (-40).").waitFor();
      await page.getByLabel("Question").fill("prepare a repayment for loan 7");
      await page.getByRole("button", { name: "Ask", exact: true }).click();
      await page
        .getByTestId("answer")
        .getByText(/needs explicit-approval mode/)
        .first()
        .waitFor();
      assert.equal(await page.getByTestId("unsigned-steps").count(), 0);
    },
  );
  await step(
    "planning compares refinancing without wallet steps; explicit-approval adds unsigned steps",
    async () => {
      await page.getByLabel("Mode").selectOption("planning");
      await page.getByLabel("Question").fill("refinance loan 7");
      await page.getByRole("button", { name: "Ask", exact: true }).click();
      await page.getByTestId("answer").getByText("Refinancing loan 7").waitFor();
      assert.match(await text('[data-testid="answer"]'), /Wallet steps are hidden/);
      assert.equal(await page.getByTestId("unsigned-steps").count(), 0);
      await page.getByLabel("Mode").selectOption("explicit-approval");
      await page.getByRole("button", { name: "Ask", exact: true }).click();
      await page.getByTestId("unsigned-steps").waitFor();
      assert.equal(await page.locator('[data-testid="unsigned-steps"] li').count(), 4);
      assert.match(await text('[data-testid="unsigned-steps"]'), /accept offer 11/);
      await shot("02-agent-refinance");
    },
  );
  await step(
    "strategies: ranked list, hostile text rendered inert, SEAM-run backtest",
    async () => {
      await page.getByRole("button", { name: "Strategies" }).click();
      await page.getByText(/returns are not a ranking input/).waitFor();
      assert.match(await text('[data-testid="strategies"]'), /<img src=x onerror=/); // shown as text
      assert.equal(await page.locator('[data-testid="strategies"] img').count(), 0);
      await page.getByRole("button", { name: /Daily DCA/ }).click();
      await page
        .getByTestId("strategy-detail")
        .getByText(/never combined/)
        .waitFor();
      await page.getByRole("button", { name: "Run backtest on SEAM data" }).click();
      await page.getByTestId("backtest-result").waitFor();
      assert.match(
        await text('[data-testid="backtest-result"]'),
        /Return -?\d+\.\d\d% \(hold: -?\d+\.\d\d%\) · max drawdown \d+\.\d\d% · 5 fills/,
      );
      await page.getByTestId("backtest-count").getByText("1 on record").waitFor(); // record refreshed from the API
      assert.equal(await page.evaluate(() => window.__xss ?? 0), 0);
      await shot("03-strategies");
    },
  );
  await step(
    "credit: own loans with roles; refinance table with best option and 4 unsigned steps",
    async () => {
      await page.getByRole("button", { name: "Credit" }).click();
      await page.getByRole("button", { name: "Compare refinancing" }).click();
      await page.getByTestId("refinance").waitFor();
      const t = await text('[data-testid="refinance"]');
      assert.match(t, /Old interest is fixed/);
      assert.match(t, /#11 \(best\)/);
      assert.match(t, /#12\s+no: does not extend your maturity/);
      assert.equal(
        await page.locator('[data-testid="refinance"] [data-testid="unsigned-steps"] li').count(),
        4,
      );
      assert.match(await text('[data-testid="loans"]'), /#9\s+lender/);
      assert.equal(await page.getByRole("button", { name: "Compare refinancing" }).count(), 1); // not on the lender row
      await shot("04-credit-refinance");
    },
  );
  await step(
    "settings: save preferences; agent reads them; invalid input refused; delete everything",
    async () => {
      await page.getByRole("button", { name: "Settings" }).click();
      await page.getByLabel("Watchlist").fill("ducat, dot");
      await page.getByLabel("Max borrowing APR").fill("12.5");
      await page.getByLabel("Risk tolerance").selectOption("low");
      await page.getByRole("button", { name: "Save" }).click();
      await page.getByRole("status").getByText("Saved.").waitFor();
      assert.deepEqual(await memory.get(ME), {
        riskTolerance: "low",
        maxBorrowAprBps: 1250,
        watchlist: ["DUCAT", "DOT"],
      });
      await page.getByLabel("Watchlist").fill("bad<sym>");
      await page.getByRole("button", { name: "Save" }).click();
      await page
        .getByRole("alert")
        .getByText(/Invalid preferences/)
        .waitFor();
      await page.getByRole("button", { name: "Agent" }).click();
      await page.getByRole("button", { name: "What do you remember about me?" }).click();
      await page.getByTestId("answer").getByText("Watchlist: DUCAT, DOT.").waitFor();
      await page.getByRole("button", { name: "Settings" }).click();
      await page.getByRole("button", { name: "Delete everything" }).click();
      await page.getByRole("status").getByText("Everything deleted.").waitFor();
      assert.deepEqual(await memory.get(ME), {});
      await shot("05-settings");
    },
  );
  await step("sign-out clears the session; data views ask for sign-in again", async () => {
    await page.getByRole("button", { name: "Sign out" }).click();
    await page.getByTestId("sign-in").waitFor();
    await page.goto(url("credit"));
    assert.match(await text("main"), /Sign in with your wallet/);
  });
  await step("mobile width renders without horizontal overflow", async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(url("overview"));
    const over = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    assert.ok(over <= 1, `horizontal overflow ${over}px`);
  });
  await step("no page errors, unexpected console errors or dialogs", async () => {
    assert.deepEqual(problems, []);
  });
} catch {
  failed = true;
} finally {
  await browser.close();
  await vite.close();
  apiServer.close();
}
const ok = results.filter((r) => r.ok).length;
console.log(
  `\n${ok}/${results.length} steps passed${failed ? " — FAILED" : ""}. Screenshots: ${shots}`,
);
process.exit(failed ? 1 : 0);
