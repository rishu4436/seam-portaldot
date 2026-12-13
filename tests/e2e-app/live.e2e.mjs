// Live browser check of the HOSTED consumer app: real Vercel frontend, real Render API, real Portaldot V3 chain.
// Read-only: no wallet is injected, nothing is signed, no funds move.
// Run: SEAM_LIVE_URL=https://seam-portaldot.vercel.app node tests/e2e-app/live.e2e.mjs
//      (SEAM_LIVE_API=0 skips the API reachability check, e.g. for a local preview the API's CORS does not allow.)
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const BASE = (process.env.SEAM_LIVE_URL ?? "https://seam-portaldot.vercel.app").replace(/\/$/, "");
const EXPECT_API = process.env.SEAM_LIVE_API !== "0";
const shots = process.env.SEAM_E2E_SCREENSHOTS ?? join(tmpdir(), `seam-live-${process.pid}`);
mkdirSync(shots, { recursive: true });
function findChrome() {
  if (process.env.SEAM_E2E_CHROME) return process.env.SEAM_E2E_CHROME;
  try {
    const p = chromium.executablePath();
    if (existsSync(p)) return p;
  } catch {
    /* not installed */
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
const results = [];
const step = async (name, fn) => {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  ✓ ${name} (${Date.now() - t0} ms)`);
  } catch (e) {
    results.push({ name, ok: false });
    console.log(`  ✗ ${name}\n${e?.stack ?? e}`);
  }
};
const browser = await chromium.launch({
  executablePath: findChrome(),
  headless: true,
  args: ["--no-sandbox"],
});
const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
const page = await ctx.newPage();
const problems = [];
page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
// The public V3 node (behind Cloudflare) sometimes answers heavy reads with an error page that has no CORS header;
// the browser logs that as a CORS error. The app retries those reads and reports incomplete data, so they are
// counted and printed as node-side refusals rather than app failures.
let nodeRefusals = 0;
const nodeStatuses = new Map();
page.on("console", (m) => {
  if (m.type() !== "error" || /Failed to load resource/.test(m.text())) return;
  if (/portaldot\.dev.*blocked by CORS policy/.test(m.text())) nodeRefusals++;
  else problems.push(`console: ${m.text()}`);
});
page.on("response", (r) => {
  if (/portaldot\.dev/.test(r.url()) && r.status() !== 200 && r.request().method() === "POST")
    nodeStatuses.set(r.status(), (nodeStatuses.get(r.status()) ?? 0) + 1);
});
const apiResponses = [];
page.on("response", (r) => {
  if (/onrender\.com\/v1\//.test(r.url()) || r.url().startsWith(BASE + "/v1/"))
    apiResponses.push(`${r.status()} ${new URL(r.url()).pathname}`);
});
const go = (tab, extra = "") =>
  page.goto(`${BASE}/app.html?tab=${tab}${extra}`, { waitUntil: "domcontentloaded" });
console.log(`SEAM live check · ${BASE}`);

await step("app loads with testnet labelling and a live V3 block height", async () => {
  await go("overview");
  await page.getByText("Portaldot V3 testnet · not audited").waitFor({ timeout: 60_000 });
  await page
    .getByTestId("net-status")
    .getByText(/V3 #[\d,]+/)
    .waitFor({ timeout: 60_000 });
  await page.screenshot({ path: join(shots, "live-01-overview.png"), fullPage: true });
});
if (EXPECT_API)
  await step("the API answers a service status check", async () => {
    const summary = page.getByText("Feature availability and service status");
    if (await summary.isVisible()) await summary.click();
    await page.getByText("SEAM API").waitFor({ timeout: 90_000 }); // Render free tier may cold-start
    await page.locator(".kv b.ok", { hasText: "online" }).waitFor({ timeout: 90_000 });
    assert.ok(
      apiResponses.some((r) => r.startsWith("200 /v1/health")),
      apiResponses.join(", "),
    );
  });
await step("markets: real native DEX pools with prices read from the chain", async () => {
  await go("markets");
  await page.locator('[data-testid="markets"] tbody tr').first().waitFor({ timeout: 90_000 });
  const rows = await page.locator('[data-testid="markets"] tbody tr').count();
  assert.ok(rows >= 1, "no pools");
  assert.match(await page.getByTestId("markets").innerText(), /Portaldot V3 block #\d+/);
  await page.screenshot({ path: join(shots, "live-02-markets.png"), fullPage: true });
  console.log(`    ${rows} pools`);
});
await step("swap: the native swap workspace renders inside the app", async () => {
  await go("swap");
  await page.getByRole("heading", { level: 1, name: "Swap" }).waitFor({ timeout: 60_000 });
  await page
    .getByRole("heading", { name: /^(Swap assets|Swap with what you have\.)$/ })
    .first()
    .waitFor({ timeout: 60_000 });
  await page.waitForTimeout(4000);
  await page.screenshot({ path: join(shots, "live-03-swap.png"), fullPage: true });
});
for (const tab of [
  "portfolio",
  "liquidity",
  "credit",
  "shield",
  "strategies",
  "agent",
  "settings",
  "earn",
  "lending",
  "rwa",
  "bridge",
  "perps",
])
  await step(`${tab}: renders (signed out) with one h1`, async () => {
    await go(tab);
    await page.locator(`main[data-module="${tab}"] h1`).waitFor({ timeout: 60_000 });
    assert.equal(await page.locator("h1").count(), 1);
    if (["credit", "strategies"].includes(tab) && EXPECT_API) await page.waitForTimeout(2500);
    if (["credit", "earn", "strategies"].includes(tab))
      await page.screenshot({ path: join(shots, `live-${tab}.png`), fullPage: true });
  });
await step(
  "earn: every nomination pool is read live from the chain with commission and the unbonding period",
  async () => {
    await go("earn");
    await page.locator('[data-testid="earn-pools"] tbody tr').first().waitFor({ timeout: 90_000 });
    const t = await page.getByTestId("earn-pools").innerText();
    assert.match(t, /Open|Blocked|Destroying/);
    assert.match(t, /\d+(\.\d+)?%|None set/);
    assert.match(await page.locator("main").innerText(), /Unbonding takes \d+ eras/);
    assert.match(t, /Read at finalized block #\d+/);
    await page.screenshot({ path: join(shots, "live-earn-pools.png"), fullPage: true });
  },
);
if (EXPECT_API)
  await step("credit: the deployment record comes from the API", async () => {
    await go("credit");
    await page.getByText(/Contract 0x635c63e5/).waitFor({ timeout: 60_000 });
  });
// Shield's pre-sign check against the real chain: a public testnet address and two native swap calls (1 tPOT for
// asset 8801000), one with a minimum received and one accepting any output. Nothing is signed.
const SHIELD_SIGNER = "5ExjaoAwuDG42GbnX6GQBdhNugSv59nXj2HKiUXoS7qkhFV1";
const SWAP_CALL =
  "0x4103080001e84a860000407a10f35a000000000000000000000100000000000000000000000000000080270a11d7b2e2b8b2dfb1ca3a45ab3b3f2339613709108c72f04074a804846701";
const SWAP_ANY_OUTPUT =
  "0x4103080001e84a860000407a10f35a000000000000000000000000000000000000000000000000000080270a11d7b2e2b8b2dfb1ca3a45ab3b3f2339613709108c72f04074a804846701";
await step("shield: decodes real call data with the live runtime and checks it", async () => {
  await go("shield");
  const check = page.getByTestId("shield-check");
  await check.getByLabel("Signer").fill(SHIELD_SIGNER);
  await check.getByLabel("Call data").fill(SWAP_ANY_OUTPUT);
  await check.getByRole("button", { name: "Check call" }).click();
  const review = page.getByTestId("shield-review");
  await review.waitFor({ timeout: 90_000 });
  assert.equal(await review.getAttribute("data-decision"), "block");
  assert.match(await review.innerText(), /accepts any output/);
  assert.match(await review.innerText(), /AssetConversion\.swap_exact_tokens_for_tokens/);
  await check.getByLabel("Call data").fill(SWAP_CALL);
  await check.getByRole("button", { name: "Check call" }).click();
  await review.waitFor({ timeout: 90_000 });
  assert.ok(["allow", "warn"].includes(await review.getAttribute("data-decision")));
  assert.match(await review.innerText(), /Swap native for asset:8801000/);
  console.log(`    decision: ${await review.getAttribute("data-decision")}`);
  await page.screenshot({ path: join(shots, "live-shield.png"), fullPage: true });
});
await step("mobile 390px: overview and markets without horizontal overflow", async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  for (const tab of ["overview", "markets", "credit"]) {
    await go(tab);
    await page.locator("main h1").waitFor({ timeout: 60_000 });
    await page.waitForTimeout(1500);
    const over = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    assert.ok(over <= 1, `${tab}: overflow ${over}px`);
  }
  await page.screenshot({ path: join(shots, "live-mobile-credit.png"), fullPage: true });
});
await step("no page errors or unexpected console errors", async () => {
  assert.deepEqual(problems, []);
});
await browser.close();
const ok = results.filter((r) => r.ok).length;
console.log(
  `\n${ok}/${results.length} live checks passed. Node refusals (CORS-less error responses, retried by the app): ${nodeRefusals}${nodeStatuses.size ? ` statuses ${JSON.stringify([...nodeStatuses])}` : ""}. API responses: ${[...new Set(apiResponses)].slice(0, 12).join(", ")}\nScreenshots: ${shots}`,
);
process.exit(ok === results.length ? 0 : 1);
