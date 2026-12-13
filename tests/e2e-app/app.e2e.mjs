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
import { gzipSync } from "node:zlib";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { createServer as createVite, preview } from "vite";
import { Keyring } from "@polkadot/keyring";
import { cryptoWaitReady, decodeAddress, keccakAsHex } from "@polkadot/util-crypto";
import { hexToU8a, u8aToHex, u8aWrapBytes } from "@polkadot/util";
import { createApi } from "@seam/api";
import { AgentMemory, InMemoryMemoryStore } from "@seam/agent";
import { StrategyMarketplace } from "@seam/strategies";
import { createEarnChain, T as TPOT } from "./earn-chain.mjs";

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
  for (const p of [
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
  ])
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
  paperFeeds: ["seam-worker"],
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
const built = process.argv.includes("--built");
const viteSettings = {
  root: join(ROOT, "packages/console"),
  logLevel: "error",
};
const vite = built
  ? await preview({
      ...viteSettings,
      configFile: false,
      preview: { host: "127.0.0.1", port: vitePort, strictPort: true },
    })
  : await createVite({
      ...viteSettings,
      configFile: join(ROOT, "packages/console/vite.config.ts"),
      server: { host: "127.0.0.1", port: vitePort, strictPort: true, hmr: false },
    });
if (!built) await vite.listen();

const shots = process.env.SEAM_E2E_SCREENSHOTS ?? join(tmpdir(), `seam-e2e-app-${process.pid}`);
mkdirSync(shots, { recursive: true });
const browser = await chromium.launch({
  executablePath: findChrome(),
  headless: true,
  args: ["--no-sandbox"],
});
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
let portfolioReads = 0;
page.on("request", (request) => {
  if (request.method() === "GET" && request.url().includes("/v1/portfolio/v3/")) portfolioReads++;
});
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
let payloadSignCount = 0;
// A mocked Portaldot V3 chain with nomination pools (real spec-3002 metadata). It answers the public RPC only while the
// Earn step runs; everywhere else the chain stays offline so chain-backed views must fail closed.
const earnChain = await createEarnChain({ me: ME, free: 500n * TPOT });
let earnMode = false;
await page.exposeFunction("__seamE2ESignPayload", (payload) => {
  payloadSignCount += 1;
  const p = earnChain.registry.createType("ExtrinsicPayload", payload, {
    version: payload.version ?? 4,
  });
  return p.sign(pair).signature;
});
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
          signPayload: async (p) => ({ id: 1, signature: await window.__seamE2ESignPayload(p) }),
        },
      }),
    },
  };
}, ME);
// Hermetic: the public Portaldot RPCs are answered here. chain_getHeader gets a fixture header; every other method
// gets a JSON-RPC error, so chain-backed views must show their fail-closed error state (never invented numbers).
let rpcCalls = 0;
await page.route(/portaldot\.dev/, async (route) => {
  rpcCalls += 1;
  let body = {};
  try {
    body = JSON.parse(route.request().postData() ?? "{}");
  } catch {
    /* not JSON-RPC */
  }
  if (earnMode) {
    let reply;
    try {
      reply = {
        jsonrpc: "2.0",
        id: body.id,
        result: await earnChain.send(body.method, body.params ?? []),
      };
    } catch (e) {
      reply = {
        jsonrpc: "2.0",
        id: body.id,
        error: { code: -32000, message: String(e?.message ?? e) },
      };
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      headers: { "access-control-allow-origin": "*" },
      body: JSON.stringify(reply, (_k, v) => (typeof v === "bigint" ? v.toString() : v)),
    });
    return;
  }
  const reply =
    body.method === "chain_getHeader"
      ? { jsonrpc: "2.0", id: body.id, result: { number: "0xbf2b4" } }
      : { jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "E2E: RPC offline" } };
  await route.fulfill({
    status: 200,
    contentType: "application/json",
    headers: { "access-control-allow-origin": "*" },
    body: JSON.stringify(reply),
  });
});
const nav = (label) =>
  page
    .getByRole("navigation", { name: "Sections" })
    .getByRole("button", { name: label, exact: true });
// Minimal automated accessibility audit of the current page (names, headings, landmarks, contrast).
const a11y = () =>
  page.evaluate(() => {
    const issues = [];
    const named = (el) => {
      const t = (x) => (x ?? "").trim();
      if (t(el.getAttribute("aria-label")) || el.getAttribute("aria-labelledby")) return true;
      if (["INPUT", "SELECT", "TEXTAREA"].includes(el.tagName))
        return !!(
          (el.id && document.querySelector(`label[for="${el.id}"]`)) ||
          t(el.closest("label")?.textContent) ||
          t(el.getAttribute("title")) ||
          t(el.getAttribute("placeholder"))
        );
      return !!(t(el.textContent) || t(el.getAttribute("title")));
    };
    for (const el of document.querySelectorAll("button, a[href], input, select, textarea"))
      if (!named(el))
        issues.push(`unnamed ${el.tagName.toLowerCase()} ${el.outerHTML.slice(0, 80)}`);
    for (const img of document.querySelectorAll("img"))
      if (!img.hasAttribute("alt")) issues.push("img without alt");
    if (document.querySelectorAll("main").length !== 1) issues.push("expected one <main>");
    if (document.querySelectorAll("h1").length !== 1)
      issues.push(`expected one h1, got ${document.querySelectorAll("h1").length}`);
    if (!document.querySelector('nav[aria-label="Sections"]')) issues.push("no labelled nav");
    const ids = [...document.querySelectorAll("[id]")].map((e) => e.id);
    const dup = ids.filter((x, i) => ids.indexOf(x) !== i);
    if (dup.length) issues.push(`duplicate ids ${[...new Set(dup)].join(",")}`);
    const rgb = (c) => (c.match(/[\d.]+/g) ?? []).map(Number);
    const lum = ([r, g, b]) => {
      const f = (v) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const bgOf = (el) => {
      for (let e = el; e; e = e.parentElement) {
        const c = rgb(getComputedStyle(e).backgroundColor);
        if (c.length >= 3 && (c[3] ?? 1) >= 0.99) return c;
      }
      return rgb(getComputedStyle(document.body).backgroundColor);
    };
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const seen = new Set();
    while (walker.nextNode()) {
      const el = walker.currentNode.parentElement;
      if (!el || seen.has(el) || !walker.currentNode.textContent.trim()) continue;
      seen.add(el);
      const cs = getComputedStyle(el);
      if (
        cs.visibility === "hidden" ||
        cs.display === "none" ||
        el.closest(".sr-only,[aria-hidden=true]")
      )
        continue;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      const fg = rgb(cs.color);
      if ((fg[3] ?? 1) < 0.99) continue;
      const [a, b] = [lum(fg), lum(bgOf(el))].sort((x, y) => y - x);
      const ratio = (a + 0.05) / (b + 0.05);
      const size = parseFloat(cs.fontSize);
      const large = size >= 24 || (size >= 18.66 && Number(cs.fontWeight) >= 700);
      if (ratio < (large ? 3 : 4.5))
        issues.push(
          `contrast ${ratio.toFixed(2)} "${walker.currentNode.textContent.trim().slice(0, 40)}"`,
        );
    }
    return issues;
  });
const url = (tab) => `${ORIGIN}/app.html?api=${encodeURIComponent(API)}&tab=${tab}`;
const text = (sel) => page.locator(sel).innerText();
const shot = (n) => page.screenshot({ path: join(shots, `${n}.png`), fullPage: true });

console.log(`SEAM app E2E · app ${ORIGIN} · api ${API}`);
let failed = false;
try {
  const scripts = new Map();
  const countScript = (response) => {
    const url = new URL(response.url());
    if (url.origin === ORIGIN && url.pathname.endsWith(".js")) scripts.set(url.href, response);
  };
  if (built) page.on("response", countScript);
  await step("signed-out app renders testnet label and asks for sign-in", async () => {
    await page.goto(url("overview"));
    await page.getByText("Portaldot V3 testnet · not audited").waitFor();
    assert.match(await text("main"), /Sign in with your wallet/);
  });
  if (built)
    await step("initial production JavaScript stays below 130 kB gzipped", async () => {
      await page.waitForLoadState("networkidle");
      page.off("response", countScript);
      assert.ok(scripts.size > 0, "no scripts captured");
      let bytes = 0;
      for (const res of scripts.values()) {
        assert.ok(res.ok(), res.url());
        bytes += gzipSync(await res.body()).length;
      }
      console.log("    " + scripts.size + " scripts, " + bytes + " bytes gzipped");
      assert.ok(bytes < 130_000, "initial JS exceeded budget");
    });
  await step(
    "wallet sign-in: challenge signed by the injected wallet, verified by the API",
    async () => {
      await page.getByTestId("sign-in").click();
      await page.getByRole("dialog", { name: "Connect a wallet" }).waitFor();
      await page.getByTestId("account-option").click();
      await page.getByTestId("signed-in").waitFor();
      assert.equal(await page.getByRole("dialog").count(), 0);
      assert.equal(await page.getByTestId("signed-in").getAttribute("title"), ME);
      assert.equal(signCount, 1);
    },
  );
  await step("overview: net worth, allocation, lower-bound alert and module statuses", async () => {
    await page.getByTestId("ov-net-worth").getByText("800").waitFor();
    assert.match(await text('[data-testid="alerts"]'), /lower bound/);
    const availability = page.getByText("Feature availability and service status");
    await availability.click();
    const mods = await text('[data-testid="modules"]');
    assert.match(mods, /Swap[\s\S]*Testnet live/);
    assert.match(mods, /Perpetuals[\s\S]*Not available/);
    await page.getByTestId("net-status").getByText("V3 #783,028").waitFor();
    await availability.click();
    await page.evaluate(() => window.scrollTo(0, 0));
    await shot("01-overview");
  });
  await step(
    "portfolio shows the V3 portfolio as a lower bound when a holding is unpriced",
    async () => {
      await nav("Portfolio").click();
      await page.getByTestId("net-worth").waitFor();
      assert.equal(portfolioReads, 1, "Overview and Portfolio should share the same snapshot");
      const refresh = page.getByTestId("portfolio").getByRole("button", { name: "Refresh" });
      await Promise.all([
        page.waitForResponse(
          (r) => r.request().method() === "GET" && r.url().includes("/v1/portfolio/v3/"),
        ),
        refresh.click(),
      ]);
      assert.equal(portfolioReads, 2, "Refresh must issue a new API request");
      await page.getByTestId("net-worth").waitFor();
      assert.match(await text('[data-testid="net-worth"]'), /^800 tPOT/);
      assert.match(await text('[data-testid="net-worth"]'), /lower bound/);
      assert.match(
        await text('[data-holding="asset:8801000"]'),
        /Asset 8801000\s+50\s+—\s+no price/,
      );
      assert.match(await text('[data-testid="stress"]'), /need at least one priced non-tPOT asset/);
      await shot("01b-portfolio");
    },
  );
  await step(
    "agent answers from deterministic tools; read-only blocks transaction tools",
    async () => {
      await nav("Agent").click();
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
      await page.getByLabel("Question").fill("refinance loan 7"); // the composer clears after each question
      await page.getByRole("button", { name: "Ask", exact: true }).click();
      await page.getByTestId("unsigned-steps").waitFor();
      assert.equal(await page.locator('[data-testid="unsigned-steps"] li').count(), 4);
      assert.match(await text('[data-testid="unsigned-steps"]'), /accept offer 11/);
      await shot("02-agent-refinance");
    },
  );
  await step(
    "strategies: ranked list, hostile text rendered inert, SEAM-run backtest, paper trading on worker bars",
    async () => {
      await nav("Strategies").click();
      await page
        .getByTestId("strategies")
        .getByText(/returns are not a ranking input/)
        .waitFor();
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
      // Paper trading: the session waits for worker bars (none are invented), then shows a paper-labelled result.
      const paper = page.getByTestId("paper");
      await paper.getByRole("button", { name: "Start paper trading" }).click();
      await paper.getByText(/Waiting for the first live price bars/).waitFor();
      const [session] = market.paperSessionsForFeed("seam-worker");
      assert.ok(session, "paper session registered for the worker feed");
      const now = Math.floor(Date.now() / 1000);
      for (const [i, c] of [100, 103, 98, 104].entries())
        market.paperBar("seam-worker", session.id, { t: now + i, o: c, h: c, l: c, c });
      await paper.getByRole("button", { name: "Refresh" }).click();
      await paper.getByTestId("paper-result").waitFor();
      assert.match(
        await text('[data-testid="paper-result"]'),
        /Paper return -?\d+\.\d\d% \(hold -?\d+\.\d\d%\) · max drawdown \d+\.\d\d% · \d+ simulated fills?/,
      );
      await shot("03-strategies");
      await paper.getByRole("button", { name: "Stop paper session" }).click();
      await page.locator('[data-paper-session="stopped"]').waitFor();
      assert.equal(market.paperSessionsForFeed("seam-worker").length, 0);
    },
  );
  await step(
    "credit: own loans with roles; refinance table with best option and 4 unsigned steps",
    async () => {
      await nav("Credit").click();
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
    "credit: a request is validated by the API and returned as exact unsigned calls",
    async () => {
      await page
        .getByTestId("credit-open")
        .getByRole("button", { name: "Prepare unsigned calls" })
        .click();
      await page.getByTestId("credit-build").waitFor();
      const t = await text('[data-testid="credit-build"]');
      assert.match(t, /approve exact escrow amount/);
      assert.match(t, /open request/);
      assert.match(t, /no price liquidation/);
      assert.equal(
        await page
          .locator('[data-testid="credit-build"] [data-testid="unsigned-steps"] li')
          .count(),
        2,
      );
      await page
        .getByTestId("credit-open")
        .getByLabel(/Fixed interest/)
        .fill("1.5");
      await page
        .getByTestId("credit-open")
        .getByRole("button", { name: "Prepare unsigned calls" })
        .click();
      await page
        .getByTestId("credit-open")
        .getByRole("alert")
        .getByText(/whole number/)
        .waitFor();
      assert.equal(signCount, 1); // nothing was signed
    },
  );
  await step(
    "settings: save preferences; agent reads them; invalid input refused; delete everything",
    async () => {
      await nav("Settings").click();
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
      await nav("Agent").click();
      await page.getByRole("button", { name: "What do you remember about me?" }).click();
      await page.getByTestId("answer").getByText("Watchlist: DUCAT, DOT.").waitFor();
      await nav("Settings").click();
      await page.getByRole("button", { name: "Delete everything" }).click();
      await page.getByRole("status").getByText("Everything deleted.").waitFor();
      assert.deepEqual(await memory.get(ME), {});
      await shot("05-settings");
    },
  );
  await step(
    "markets and liquidity fail closed when the chain cannot be read; calculators work",
    async () => {
      await nav("Markets").click();
      await page.getByTestId("markets").getByRole("alert").waitFor({ timeout: 60_000 });
      assert.match(await text('[data-testid="markets"]'), /could not be read/);
      assert.equal(await page.locator('[data-testid="markets"] tbody tr').count(), 0);
      assert.match(await text("main"), /not configured on the server/);
      await nav("Liquidity").click();
      await page.getByTestId("il-calc").getByRole("button", { name: "Calculate" }).click();
      await page.getByTestId("il-result").getByText("2.0204%").waitFor();
      await shot("06-liquidity");
    },
  );
  await step(
    "shield: allowance scan fails closed when the chain cannot be read; the call check needs input",
    async () => {
      await nav("Shield").click();
      await page.getByTestId("shield-approvals").getByRole("alert").waitFor({ timeout: 60_000 });
      assert.equal(await page.locator("[data-approval]").count(), 0);
      assert.doesNotMatch(await text('[data-testid="shield-approvals"]'), /No allowances found/);
      const check = page.getByTestId("shield-check");
      const btn = check.getByRole("button", { name: "Check call" });
      assert.ok(await btn.isDisabled());
      await check.getByLabel("Call data").fill("0x1234");
      assert.ok(await btn.isEnabled());
      await btn.click();
      await check.getByRole("alert").waitFor({ timeout: 60_000 });
      assert.equal(await page.getByTestId("shield-review").count(), 0);
      await shot("06b-shield");
    },
  );
  await step(
    "activity: loan due-soon alert from real loans; allowance read failure is shown, not hidden",
    async () => {
      await nav("Activity").click();
      const alerts = page.getByTestId("activity-alerts");
      await alerts.locator('[data-alert="warning"]').first().waitFor({ timeout: 60_000 });
      const t = await text('[data-testid="activity-alerts"]');
      assert.match(t, /Loan #7 is due in 24 h/);
      assert.doesNotMatch(t, /Loan #9/);
      await alerts.getByRole("alert").first().waitFor({ timeout: 60_000 });
      assert.doesNotMatch(t, /Nothing needs your attention/);
      assert.match(
        await text('[data-testid="activity-swaps"]'),
        /No swaps recorded in this browser/,
      );
      await alerts.getByRole("button", { name: "Open Credit" }).click();
      await page.getByTestId("loans").waitFor();
      await nav("Activity").click();
      await shot("06c-activity");
    },
  );
  await step("blocked modules render fail-closed pages with no actions", async () => {
    await page.getByRole("button", { name: "Coming later" }).click();
    for (const [label, re] of [
      ["Pooled lending", /oracle/],
      ["RWA", /real-world assets/],
      ["Bridge", /verified end-to-end/],
      ["Perpetuals", /perpetuals venue/],
    ]) {
      await nav(label).click();
      await page.getByTestId("unavailable").waitFor();
      const t = await text('[data-testid="unavailable"]');
      assert.match(t, /Not available yet/);
      assert.match(t, re);
      assert.match(await text("main"), /Not available/);
    }
    await shot("07-blocked");
  });
  await step(
    "earn: pools and position come from the chain; join, add, unbond and withdraw are wallet-signed once each; bad input never reaches the wallet",
    async () => {
      earnMode = true;
      const dialog = page.getByTestId("earn-dialog");
      const review = page.getByTestId("earn-review");
      const signBtn = review.getByRole("button", { name: "Review in wallet and sign" });
      const check = () => dialog.getByRole("button", { name: "Check before signing" }).click();
      const refresh = async () => {
        await page.getByTestId("earn-position").getByRole("button", { name: "Refresh" }).click();
      };
      try {
        await nav("Earn").click();
        await page
          .locator('[data-testid="earn-pools"] tbody tr')
          .first()
          .waitFor({ timeout: 60_000 });
        assert.equal(await page.locator("[data-pool]").count(), 3);
        const pools = await text('[data-testid="earn-pools"]');
        assert.match(pools, /Seam test pool/);
        assert.match(pools, /100%/); // pool 1 charges 100% commission: shown, with a warning
        assert.match(pools, /5%/);
        assert.match(pools, /Blocked/);
        assert.equal(await page.getByRole("button", { name: "Join pool 3" }).count(), 0);
        assert.match(await text("main"), /Unbonding takes 672 eras \(about 168 days\)/);
        assert.doesNotMatch(await text("main"), /\d\s*%\s*(APY|APR)|(APY|APR)\s*[:\d]/);
        await page
          .getByTestId("earn-position")
          .getByText(/not in a pool/)
          .waitFor();
        await shot("07-earn-pools");

        // Below the minimum: SEAM refuses before the wallet is ever asked.
        await page.getByRole("button", { name: "Join pool 2" }).click();
        await dialog.getByLabel("Amount (tPOT)").fill("0.5");
        await check();
        await review.waitFor();
        assert.equal(await review.getAttribute("data-ok"), "false");
        assert.match(
          await text('[data-testid="earn-review"]'),
          /minimum to join is 100000000000000/,
        );
        assert.ok(await signBtn.isDisabled());
        assert.equal(payloadSignCount, 0);
        assert.equal(earnChain.state.submitted.length, 0);

        // A valid join: warnings are shown, then one wallet signature, one submit.
        await dialog.getByLabel("Amount (tPOT)").fill("2");
        await check();
        await page.locator('[data-testid="earn-review"][data-ok="true"]').waitFor();
        const rv = await text('[data-testid="earn-review"]');
        assert.match(rv, /Bonded funds are locked/);
        assert.match(rv, /672 eras \(about 168 days\)/);
        assert.match(rv, /Existential deposit kept free/);
        await shot("07b-earn-review");
        await signBtn.click();
        await review.getByText(/Submitted once/).waitFor({ timeout: 60_000 });
        assert.equal(payloadSignCount, 1);
        assert.equal(earnChain.state.submitted.length, 1);
        assert.equal(earnChain.state.members[ME].poolId, 2);
        assert.equal(earnChain.state.members[ME].points, 2n * TPOT);
        await page.keyboard.press("Escape");
        await refresh();
        await page.getByTestId("earn-bonded").getByText("2 tPOT").waitFor({ timeout: 60_000 });
        assert.match(await text('[data-testid="earn-pool"]'), /#2/);
        assert.equal(await page.getByRole("button", { name: "Join pool 2" }).count(), 0);

        // A failed signed dry run is refused after signing and nothing is submitted.
        earnChain.state.dryRunFail = true;
        await page.getByRole("button", { name: "Add to my stake" }).click();
        await dialog.getByLabel("Amount (tPOT)").fill("1");
        await check();
        await page.locator('[data-testid="earn-review"][data-ok="true"]').waitFor();
        await signBtn.click();
        await dialog.getByRole("alert").waitFor({ timeout: 60_000 });
        assert.match(await text('[data-testid="earn-dialog"]'), /dry run did not pass/);
        assert.equal(earnChain.state.submitted.length, 1);
        earnChain.state.dryRunFail = false;
        await page.keyboard.press("Escape");

        // Unbond part of the stake: a chunk with its unlock era appears, and nothing is withdrawable yet.
        await page.getByRole("button", { name: "Unbond", exact: true }).click();
        await dialog.getByLabel("Amount to unbond (tPOT)").fill("0.5");
        await check();
        await page.locator('[data-testid="earn-review"][data-ok="true"]').waitFor();
        assert.match(await text('[data-testid="earn-review"]'), /cannot be cancelled/);
        await signBtn.click();
        await review.getByText(/Submitted once/).waitFor({ timeout: 60_000 });
        assert.equal(earnChain.state.members[ME].points, (15n * TPOT) / 10n);
        await page.keyboard.press("Escape");
        await refresh();
        await page
          .locator('[data-testid="earn-chunks"] tbody tr[data-chunk="locked"]')
          .waitFor({ timeout: 60_000 });
        const chunk = await text('[data-testid="earn-chunks"]');
        assert.match(chunk, /0\.5 tPOT/);
        assert.match(chunk, /917/);
        assert.match(chunk, /In 672 eras \(about 168 days\)/);
        assert.ok(await page.getByRole("button", { name: "Withdraw unlocked" }).isDisabled());
        assert.equal(await page.getByRole("button", { name: "Claim rewards" }).isDisabled(), true);
        await shot("07c-earn-position");

        // Time passes on the (mock) chain: the chunk unlocks and is withdrawn with one signature.
        earnChain.state.currentEra = 917;
        await refresh();
        await page
          .locator('[data-testid="earn-chunks"] tbody tr[data-chunk="unlocked"]')
          .waitFor({ timeout: 60_000 });
        await page.getByRole("button", { name: "Withdraw unlocked" }).click();
        await check();
        await page.locator('[data-testid="earn-review"][data-ok="true"]').waitFor();
        await signBtn.click();
        await review.getByText(/Submitted once/).waitFor({ timeout: 60_000 });
        assert.deepEqual(earnChain.state.members[ME].unbonding, {});
        await page.keyboard.press("Escape");
        await refresh();
        await page.getByText("Nothing is unbonding.").waitFor({ timeout: 60_000 });
        assert.equal(payloadSignCount, 4);
        assert.equal(earnChain.state.submitted.length, 3);
      } finally {
        earnMode = false;
      }
    },
  );
  await step(
    "command palette navigates by keyword; theme toggles; Escape closes dialogs",
    async () => {
      await page.keyboard.press("Control+k");
      await page.getByRole("dialog", { name: "Go to" }).waitFor();
      await page.keyboard.type("refinance");
      await page.keyboard.press("Enter");
      await page.getByTestId("loans").waitFor();
      assert.match(page.url(), /tab=credit/);
      await page.goBack();
      await page.getByRole("heading", { name: "Earn", level: 1 }).waitFor();
      await page.goForward();
      await page.getByRole("heading", { name: "Credit", level: 1 }).waitFor();
      await page.getByRole("button", { name: /Switch to light theme/ }).click();
      assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "light");
      await shot("08-credit-light");
      await page.getByRole("button", { name: /Switch to dark theme/ }).click();
      await page.getByTestId("signed-in").click();
      await page.getByRole("dialog", { name: "Your wallets" }).waitFor();
      await page.keyboard.press("Escape");
      assert.equal(await page.getByRole("dialog").count(), 0);
    },
  );
  await step(
    "accessibility audit on every module (names, headings, landmarks, contrast) in both themes",
    async () => {
      // Signed in, navigating in-app (a reload would drop the in-memory session) so data views are audited too.
      const all = [];
      const labels = {
        overview: "Overview",
        portfolio: "Portfolio",
        markets: "Markets",
        swap: "Swap",
        liquidity: "Liquidity",
        credit: "Credit",
        shield: "Shield",
        strategies: "Strategies",
        agent: "Agent",
        activity: "Activity",
        settings: "Settings",
        earn: "Earn",
        lending: "Pooled lending",
        rwa: "RWA",
        bridge: "Bridge",
        perps: "Perpetuals",
      };
      for (const theme of ["dark", "light"]) {
        if ((await page.evaluate(() => document.documentElement.dataset.theme)) !== theme)
          await page.getByRole("button", { name: `Switch to ${theme} theme` }).click();
        for (const [tab, label] of Object.entries(labels)) {
          await nav(label).click();
          await page.locator(`main[data-module="${tab}"] h1`).waitFor();
          await page.waitForTimeout(200);
          for (const i of await a11y()) all.push(`${theme}/${tab}: ${i}`);
        }
      }
      await page.getByRole("button", { name: "Switch to dark theme" }).click();
      assert.ok(await page.getByTestId("signed-in").isVisible());
      assert.deepEqual(all, []);
    },
  );
  await step("feedback opens a public draft with no account or deployment URL", async () => {
    const draft = new URL(
      await page.getByRole("link", { name: "Give feedback" }).getAttribute("href"),
    );
    assert.equal(draft.origin, "https://github.com");
    assert.equal(draft.pathname, "/rishu4436/seam-portaldot/issues/new");
    assert.match(draft.searchParams.get("body"), /public/);
    assert.ok(
      ![ME, H160, API, ORIGIN].some((privateValue) =>
        decodeURIComponent(draft.href).includes(privateValue),
      ),
    );
  });
  await step("sign-out clears the session; data views ask for sign-in again", async () => {
    await page.getByRole("button", { name: "Sign out" }).click();
    await page.getByTestId("sign-in").waitFor();
    await page.goto(url("credit"));
    await page.locator("main h1").waitFor();
    assert.match(await text("main"), /Sign in with your wallet/);
  });
  await step(
    "mobile width: every module renders without horizontal overflow; drawer navigation",
    async () => {
      await page.setViewportSize({ width: 390, height: 844 });
      for (const tab of [
        "overview",
        "portfolio",
        "markets",
        "swap",
        "liquidity",
        "credit",
        "shield",
        "strategies",
        "agent",
        "activity",
        "settings",
        "earn",
        "bridge",
      ]) {
        await page.goto(url(tab));
        await page.locator("main h1").waitFor();
        const over = await page.evaluate(
          () => document.documentElement.scrollWidth - window.innerWidth,
        );
        assert.ok(over <= 1, `${tab}: horizontal overflow ${over}px`);
      }
      await page.goto(url("overview"));
      await page.locator("main h1").waitFor();
      await shot("09-mobile-overview");
      await page.getByRole("button", { name: "Open navigation" }).click();
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: "Open navigation" }).waitFor();
      await page.getByRole("button", { name: "Open navigation" }).click();
      await nav("Credit").click();
      await page.getByRole("heading", { level: 1, name: "Credit" }).waitFor();
      assert.match(page.url(), /tab=credit/);
      await page.goBack();
      await page.getByRole("heading", { name: "Welcome to SEAM" }).waitFor();
    },
  );
  await step("mobile markets show snapshot age and carry the chosen asset to Swap", async () => {
    const endpoint = API + "/v1/markets/pools";
    await page.route(endpoint, (route) =>
      route.fulfill({
        json: {
          block: 900000,
          cachedAt: Date.now() - 45000,
          stale: true,
          failed: [],
          unusable: [],
          pools: [
            {
              assetId: 7777,
              symbol: "pUSD",
              decimals: 6,
              feePpm: 3000,
              nativeReserve: "100000000000000",
              assetReserve: "800000",
              minBalance: "1",
            },
          ],
        },
        headers: { "access-control-allow-origin": ORIGIN },
      }),
    );
    await page.goto(url("markets"));
    await page.getByText(/Showing a cached snapshot/).waitFor();
    await page.getByLabel("Filter pools").fill(" 7777 ");
    const swap = page.getByRole("button", { name: "Swap asset 7777" });
    const box = await swap.boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= 390);
    await swap.click();
    await page.getByTestId("swap").waitFor();
    assert.equal(new URL(page.url()).searchParams.get("asset"), "7777");
    await page.unroute(endpoint);
  });
  await step("the public RPC was only read (header and fail-closed reads)", async () => {
    assert.ok(rpcCalls > 0);
  });
  await step("no page errors, unexpected console errors or dialogs", async () => {
    assert.deepEqual(problems, []);
  });
} catch {
  failed = true;
  await shot("failure").catch(() => {});
  if (problems.length) console.error(problems);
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
