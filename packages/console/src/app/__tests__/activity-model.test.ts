import { describe, expect, it } from "vitest";
import {
  approvalAlerts,
  duration,
  loanAlerts,
  sortAlerts,
  swapActivity,
  swapAlerts,
} from "../activity-model";
import type { LoanView } from "../api";
import type { NativeSwapRow } from "../../lib/native-swap-store";

const ME = "0x00000000000000000000000000000000000000aa";
const OTHER = "0x00000000000000000000000000000000000000bb";
const loan = (p: Partial<LoanView>): LoanView => ({
  id: "1",
  kind: "request",
  state: "active",
  phase: "current",
  borrower: ME,
  lender: OTHER,
  principalToken: "0x1",
  collateralToken: "0x2",
  principal: "1",
  interest: "0",
  collateral: "1",
  outstanding: "1",
  aprBps: "100",
  maturity: "0",
  secondsToMaturity: "100000000",
  riskNotes: [],
  ...p,
});

describe("loan alerts", () => {
  it("flags overdue and defaultable loans for the borrower, due-soon as a warning", () => {
    const a = loanAlerts(
      [
        loan({ id: "1", phase: "claimable-default", secondsToMaturity: "-90000" }),
        loan({ id: "2", phase: "in-grace", secondsToMaturity: "-7200" }),
        loan({ id: "3", phase: "current", secondsToMaturity: "3600" }),
        loan({ id: "4", phase: "current", secondsToMaturity: String(10 * 86400) }),
        loan({ id: "5", phase: "repaid", state: "repaid" }),
      ],
      ME.toUpperCase().replace("0X", "0x"),
    );
    expect(a.map((x) => [x.id, x.tone])).toEqual([
      ["loan-1-default", "critical"],
      ["loan-2-grace", "critical"],
      ["loan-3-due", "warning"],
    ]);
    expect(a[1].body).toContain("2 h ago");
    expect(a[2].title).toBe("Loan #3 is due in 1 h");
  });
  it("tells a lender when collateral can be claimed and ignores loans of others", () => {
    const a = loanAlerts(
      [
        loan({ id: "7", borrower: OTHER, lender: ME, phase: "claimable-default" }),
        loan({ id: "8", borrower: OTHER, lender: OTHER, phase: "claimable-default" }),
        loan({ id: "9", borrower: ME, lender: null, state: "open", phase: "open-expired" }),
      ],
      ME,
    );
    expect(a.map((x) => [x.id, x.tone])).toEqual([
      ["loan-7-claim", "info"],
      ["loan-9-expired", "info"],
    ]);
  });
});

describe("approval alerts", () => {
  it("treats >= 2^127 as unlimited and critical", () => {
    const a = approvalAlerts([
      { assetId: 7, delegate: "d1", amount: (2n ** 127n).toString() },
      { assetId: 8, delegate: "d2", amount: "5000" },
    ]);
    expect(a.map((x) => x.tone)).toEqual(["critical", "warning"]);
    expect(a[1].body).toContain("5,000 base units");
    expect(sortAlerts([...a].reverse())[0].tone).toBe("critical");
  });
});

describe("swap activity", () => {
  const row = (
    id: string,
    state: NativeSwapRow["state"],
    at: number,
    signer = "S",
  ): NativeSwapRow =>
    ({
      plan: {
        id,
        signer,
        assetId: 30,
        reverse: id === "b",
        createdAt: at,
      } as NativeSwapRow["plan"],
      state,
      ...(state === "not_sent" ? {} : { hash: `0x${"1".repeat(64)}` }),
      ...(state === "verified"
        ? {
            verification: {
              status: "verified",
              message: "ok",
              block: { number: 5, hash: `0x${"2".repeat(64)}` },
            },
          }
        : {}),
    }) as NativeSwapRow;
  it("filters by signer, sorts newest first and alerts only on unresolved swaps", () => {
    const s = swapActivity(
      [
        row("a", "verified", 1),
        row("b", "uncertain", 3),
        row("c", "submitted", 2),
        row("d", "verified", 9, "X"),
      ],
      "S",
    );
    expect(s.map((x) => x.id)).toEqual(["b", "c", "a"]);
    expect(s[0].direction).toBe("asset 30 → tPOT");
    expect(s[2]).toMatchObject({
      direction: "tPOT → asset 30",
      block: 5,
      label: "Verified on chain",
    });
    expect(swapAlerts(s).map((x) => [x.id, x.tone])).toEqual([
      ["swap-b", "warning"],
      ["swap-c", "info"],
    ]);
  });
  it("formats durations", () => {
    expect(duration(30)).toBe("1 min");
    expect(duration(-7200)).toBe("2 h");
    expect(duration(5 * 86400)).toBe("5 days");
  });
});
