import { describe, expect, it } from "vitest";
import { compareCreditRefinancing, type LoanView } from "../src/index.js";

const ME = "0x81ed1dfbec067703fdca3daa7efcbeff4ba101ec" as const;
const P = "0x000c4f3300000000000000000000000000010000" as const;
const C = "0x000c4f3400000000000000000000000000010000" as const;
const X = "0x0000000100000000000000000000000000010000" as const;
const CREDIT = "0x635c63e571ed25dd498582cf3a7b6e6214616764" as const;
const NOW = 1_800_000_000n;
const D = 86_400n;
const base = (o: Partial<LoanView>): LoanView => ({
  id: 1n,
  kind: "request",
  state: "active",
  phase: "current",
  borrower: ME,
  lender: "0x3ff56307212d525628832b35de2150ac04a0decf",
  principalToken: P,
  collateralToken: C,
  principal: 1000n,
  interest: 50n,
  collateral: 1500n,
  repaid: 0n,
  totalDue: 1050n,
  outstanding: 1050n,
  aprBps: null,
  maturity: NOW + 5n * D,
  claimableAt: NOW + 6n * D + 1n,
  secondsToMaturity: 5n * D,
  duration: 30n * D,
  gracePeriod: D,
  openUntil: 0n,
  riskNotes: [],
  ...o,
});
const offer = (id: bigint, o: Partial<LoanView>) =>
  base({
    id,
    kind: "offer",
    state: "open",
    phase: "open",
    borrower: null,
    lender: "0x2222222222222222222222222222222222222222",
    openUntil: NOW + D,
    maturity: null,
    claimableAt: null,
    secondsToMaturity: null,
    ...o,
  });
const bal = { principal: 10_000n, collateral: { [C.toLowerCase()]: 5000n } };

describe("credit refinancing comparison", () => {
  it("prices the term extension, ranks by extension APR and builds the 4 unsigned steps", () => {
    const r = compareCreditRefinancing({
      loan: base({}),
      borrower: ME,
      creditContract: CREDIT,
      nowSec: NOW,
      balances: bal,
      offers: [
        offer(5n, { principal: 1100n, interest: 30n, duration: 65n * D }), // ext 60d
        offer(6n, { principal: 1050n, interest: 10n, duration: 35n * D }), // ext 30d, cheaper per year?
        offer(7n, { principal: 1050n, interest: 1n, duration: 3n * D }), // no extension
        offer(8n, { principalToken: X, principal: 2000n, interest: 1n, duration: 90n * D }), // wrong token
        offer(9n, { principal: 900n, interest: 5n, duration: 60n * D }), // 150 shortfall, affordable
      ],
    });
    expect(r.atomic).toBe(false);
    // extension APR: 5 -> 30/1100 over 60d = 1659 bps; 6 -> 10/1050 over 30d = 1159; 9 -> 5/900 over 55d ≈ 369
    expect(r.options.filter((o) => o.feasible).map((o) => o.offerId)).toEqual([9n, 6n, 5n]);
    expect(r.best).toBe(9n);
    const o9 = r.options[0]!;
    expect(o9.cashShortfall).toBe(150n);
    expect(o9.extensionSeconds).toBe(55n * D);
    expect(o9.steps!.map((s) => s.data.slice(0, 10))).toEqual([
      "0x095ea7b3",
      "0x4fd9efc4",
      "0x095ea7b3",
      "0xd8aed145",
    ]);
    expect(o9.steps![0]!.to).toBe(C);
    expect(o9.steps![2]!.data.endsWith((1050).toString(16).padStart(64, "0"))).toBe(true);
    const o7 = r.options.find((o) => o.offerId === 7n)!;
    expect(o7.feasible).toBe(false);
    expect(o7.reasons).toContain("does not extend your maturity");
    expect(r.options.find((o) => o.offerId === 8n)!.reasons).toContain(
      "lends a different token than you owe",
    );
    expect(r.notes[0]).toMatch(/Old interest is fixed/);
  });
  it("respects balances and the user's APR limit; never recommends when balances are unknown", () => {
    const poor = compareCreditRefinancing({
      loan: base({}),
      borrower: ME,
      creditContract: CREDIT,
      nowSec: NOW,
      balances: { principal: 10n, collateral: { [C.toLowerCase()]: 100n } },
      offers: [offer(9n, { principal: 900n, interest: 5n, duration: 60n * D })],
    });
    expect(poor.best).toBeNull();
    expect(poor.options[0]!.reasons.join("; ")).toMatch(/you have 10.*you have 100/);
    const unknown = compareCreditRefinancing({
      loan: base({}),
      borrower: ME,
      creditContract: CREDIT,
      nowSec: NOW,
      offers: [offer(6n, { principal: 1050n, interest: 10n, duration: 35n * D })],
    });
    expect(unknown.options[0]!.feasible).toBe(true);
    expect(unknown.best).toBeNull();
    const capped = compareCreditRefinancing({
      loan: base({}),
      borrower: ME,
      creditContract: CREDIT,
      nowSec: NOW,
      balances: bal,
      maxExtensionAprBps: 1000n,
      offers: [offer(6n, { principal: 1050n, interest: 10n, duration: 35n * D })],
    });
    expect(capped.best).toBeNull();
    expect(capped.options[0]!.reasons[0]).toMatch(/above your limit 1000/);
  });
  it("refuses loans that are not the caller's active loans and warns when default is claimable", () => {
    expect(
      compareCreditRefinancing({
        loan: base({ borrower: "0x1111111111111111111111111111111111111111" }),
        borrower: ME,
        creditContract: CREDIT,
        nowSec: NOW,
        offers: [],
      }).notes[0],
    ).toMatch(/not an active loan of yours/);
    const late = compareCreditRefinancing({
      loan: base({ phase: "claimable-default", maturity: NOW - 2n * D }),
      borrower: ME,
      creditContract: CREDIT,
      nowSec: NOW,
      balances: bal,
      offers: [],
    });
    expect(late.notes[0]).toMatch(/already claim/);
  });
});
