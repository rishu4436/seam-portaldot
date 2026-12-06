/**
 * Guest calculators: credit, impermanent loss, refinancing, yield and portfolio stress. Inputs are
 * decimal strings, validated with zod and converted to exact fixed point; outputs are decimal strings.
 */
import { z } from "zod";
import {
  WAD,
  aprToApy,
  compareRefinance,
  constantProductImpermanentLoss,
  formatUnits,
  formatWad,
  liquidationPrice,
  parseUnits,
  stressPortfolio,
  summarizeCredit,
  wad,
} from "@seam/finance";

const dec = z.string().regex(/^\d{1,30}(\.\d{1,18})?$/, "non-negative decimal string");
const bpsNum = z.number().int().min(0).max(10_000);

const CreditInput = z
  .object({
    collateral: z
      .array(
        z.object({
          assetId: z.string().min(1).max(160),
          amount: dec,
          decimals: z.number().int().min(0).max(36),
          price: dec,
          ltvBps: bpsNum,
          liquidationThresholdBps: bpsNum,
        }),
      )
      .min(1)
      .max(16),
    debt: z
      .array(
        z.object({
          assetId: z.string().min(1).max(160),
          amount: dec,
          decimals: z.number().int().min(0).max(36),
          price: dec,
        }),
      )
      .max(16),
  })
  .strict();

export function creditCalculator(input: unknown) {
  const i = CreditInput.parse(input);
  const position = {
    collateral: i.collateral.map((c) => ({
      assetId: c.assetId,
      amount: parseUnits(c.amount, c.decimals),
      decimals: c.decimals,
      priceWad: wad(c.price),
      ltvBps: BigInt(c.ltvBps),
      liquidationThresholdBps: BigInt(c.liquidationThresholdBps),
    })),
    debt: i.debt.map((d) => ({
      assetId: d.assetId,
      amount: parseUnits(d.amount, d.decimals),
      decimals: d.decimals,
      priceWad: wad(d.price),
    })),
  };
  const s = summarizeCredit(position);
  return {
    collateralValue: formatWad(s.collateralValueWad),
    debtValue: formatWad(s.debtValueWad),
    borrowLimit: formatWad(s.borrowLimitWad),
    availableToBorrow: formatWad(s.availableToBorrowWad),
    healthFactor: s.healthFactorWad === null ? null : formatWad(s.healthFactorWad, 4),
    currentLtvBps: s.currentLtvBps === null ? null : Number(s.currentLtvBps),
    liquidatable: s.liquidatable,
    liquidationPrices: Object.fromEntries(
      position.collateral.map((c) => {
        const p = liquidationPrice(position, c.assetId);
        return [c.assetId, p === null ? null : formatWad(p, 8)];
      }),
    ),
    note: "Hypothetical calculation from the prices you entered; not a quote or protocol state.",
  };
}

export function impermanentLossCalculator(input: unknown) {
  const i = z.object({ entryPrice: dec, currentPrice: dec }).strict().parse(input);
  const entry = wad(i.entryPrice);
  if (entry === 0n)
    throw new z.ZodError([
      { code: "custom", path: ["entryPrice"], message: "must be positive", input: i.entryPrice },
    ]);
  const ratio = (wad(i.currentPrice) * WAD) / entry;
  return {
    priceRatio: formatWad(ratio, 8),
    impermanentLoss: formatWad(constantProductImpermanentLoss(ratio), 8),
    note: "50/50 constant-product pool, excluding fees.",
  };
}

export function yieldCalculator(input: unknown) {
  const i = z
    .object({
      apr: dec,
      periodsPerYear: z.number().int().min(1).max(31_536_000),
      principal: dec.optional(),
    })
    .strict()
    .parse(input);
  const apy = aprToApy(wad(i.apr), BigInt(i.periodsPerYear));
  return {
    apy: formatWad(apy, 8),
    yearEarnings: i.principal ? formatWad((wad(i.principal) * apy) / WAD, 8) : undefined,
    note: "Assumes a constant rate; variable rates change.",
  };
}

export function refinanceCalculator(input: unknown) {
  const loan = z.object({ principal: dec, apr: dec, healthFactor: dec.nullable() });
  const i = z
    .object({
      current: loan,
      candidate: loan,
      costs: z.object({ origination: dec, gas: dec, slippage: dec, bridgeOrExit: dec }),
      horizonDays: z.number().int().min(1).max(3650),
      minNetSavings: dec,
    })
    .strict()
    .parse(input);
  const terms = (label: string, l: z.infer<typeof loan>) => ({
    label,
    principalWad: wad(l.principal),
    aprWad: wad(l.apr),
    healthFactorWad: l.healthFactor === null ? null : wad(l.healthFactor),
  });
  const r = compareRefinance({
    current: terms("current", i.current),
    candidate: terms("candidate", i.candidate),
    costs: {
      originationFeeWad: wad(i.costs.origination),
      gasWad: wad(i.costs.gas),
      slippageWad: wad(i.costs.slippage),
      bridgeOrExitFeeWad: wad(i.costs.bridgeOrExit),
    },
    horizonSeconds: BigInt(i.horizonDays) * 86_400n,
    minNetSavingsWad: wad(i.minNetSavings),
    atomicVerified: false,
  });
  return {
    interestCurrent: formatWad(r.interestCurrentWad, 8),
    interestCandidate: formatWad(r.interestCandidateWad, 8),
    totalCosts: formatWad(r.totalCostsWad, 8),
    netSavings: formatWad(r.netSavingsWad, 8),
    breakEvenDays:
      r.breakEvenSeconds === null ? null : formatUnits((r.breakEvenSeconds * 100n) / 86_400n, 2),
    recommend: r.recommend,
    execution: r.execution,
    reasons: r.reasons,
  };
}

export function stressCalculator(input: unknown, nowSeconds: number) {
  const i = z
    .object({
      holdings: z
        .array(z.object({ assetId: z.string().min(1).max(160), amount: dec, price: dec }))
        .min(1)
        .max(32),
      scenarios: z
        .array(z.object({ name: z.string().min(1).max(80), shocks: z.record(z.string(), dec) }))
        .min(1)
        .max(8),
    })
    .strict()
    .parse(input);
  const prov = { source: "user-input", observedAt: nowSeconds };
  const holdings = i.holdings.map((h, idx) => ({
    id: `h${idx}`,
    assetId: h.assetId,
    kind: "token" as const,
    amount: wad(h.amount),
    decimals: 18,
    price: { priceWad: wad(h.price), provenance: prov },
    balanceProvenance: prov,
  }));
  const res = stressPortfolio(
    holdings,
    [],
    i.scenarios.map((s) => ({
      name: s.name,
      priceShocksWad: Object.fromEntries(Object.entries(s.shocks).map(([k, v]) => [k, wad(v)])),
    })),
    nowSeconds,
  );
  return res.map((r) => ({
    name: r.name,
    before: formatWad(r.before, 8),
    after: formatWad(r.after, 8),
    change: formatWad(r.changeWad, 8),
    changeBps: Number(r.changeBps),
  }));
}
