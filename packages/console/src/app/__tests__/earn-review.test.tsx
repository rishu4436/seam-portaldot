// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SubmissionProvider } from "../SubmissionProvider";
import { Ctx } from "../ctx";
import { Earn } from "../views/Earn";

const mock = vi.hoisted(() => ({
  prepare: vi.fn(),
  submit: vi.fn(),
  sign: vi.fn(),
  read: vi.fn(),
  overview: vi.fn(),
  send: vi.fn(),
  lookup: vi.fn(),
  signer: vi.fn(),
  head: 200,
}));
vi.mock("../chain", () => ({
  readContext: async () => ({ facts: {}, block: { number: mock.head, hash: "0x" + mock.head } }),
  v3Send: () => mock.send,
}));
vi.mock("../wallet", () => ({ payloadSigner: mock.signer }));
const overview = () => ({
  pools: [1, 2].map((id) => ({
    id,
    state: "Open",
    memberCount: 2,
    maxMembers: null,
    bonded: "2",
    commissionPpb: 0,
  })),
  minJoinBond: "100000000000000",
  existentialDeposit: "1",
  block: { number: 199, hash: "0x199" },
  bondingEras: 672,
  bondingDays: 168,
  complete: true,
});
vi.mock("@seam/chain/browser", () => ({
  readEarnOverview: mock.overview,
  readEarnPosition: mock.read,
  earnJoinCall: (_facts: unknown, pool: number, amount: bigint) => "0x" + pool + amount,
  earnBondExtraCall: () => "0x42",
  prepareNativeCall: mock.prepare,
  submitPreparedNativeCall: mock.submit,
  checkEarnAction: ({ action }: { action: { amount: bigint } }) => ({
    ok: true,
    spend: (action.amount ?? 0n) + 1n,
    freeAfter: 10n ** 16n - (action.amount ?? 0n) - 1n,
    warnings: [],
    blockers: [],
  }),
  lookupTxByHash: mock.lookup,
}));

const app = (user = "Alice", visible = true) => (
  <Ctx.Provider
    value={{ user, h160: null, kvm: null, pro: false, go: vi.fn(), openWallet: vi.fn() }}
  >
    <SubmissionProvider key={user}>{visible && <Earn />}</SubmissionProvider>
  </Ctx.Provider>
);
const open = async (pool = 1) => {
  fireEvent.click(await screen.findByRole("button", { name: "Join pool " + pool }));
};
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const check = () => click("Check before signing");
const sign = async () => {
  fireEvent.click(await screen.findByRole("button", { name: "Review in wallet and sign" }));
};
const edit = (value: string) =>
  fireEvent.change(screen.getByRole("textbox"), { target: { value } });
const prepared = { nonce: 3, fee: "1", request: { payload: {} } };
function delay<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

beforeEach(() => {
  mock.head = 200;
  mock.overview.mockImplementation(async () => overview());
  mock.read.mockResolvedValue({ member: null, wallet: { free: "10000000000000000", frozen: "0" } });
  mock.prepare.mockResolvedValue(prepared);
  mock.signer.mockResolvedValue(mock.sign);
  mock.sign.mockResolvedValue({ signature: "fixture" });
  mock.submit.mockResolvedValue("0x1234");
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it("ignores a late check after an edit even when it returns after the new result", async () => {
  const stale = delay<typeof prepared>();
  mock.prepare.mockReturnValueOnce(stale.promise);
  render(app());
  await open();
  edit("10");
  check();
  await waitFor(() => expect(mock.prepare).toHaveBeenCalledTimes(1));
  edit("1.00000000000001");
  check();
  await screen.findByText("Ready to sign.");
  await act(async () => stale.resolve(prepared));
  expect(screen.getByTestId("earn-review").textContent).toContain("1.00000000000001 tPOT");
  await sign();
  await screen.findByText(/Submitted once/);
  expect(mock.prepare.mock.calls[2]![2]).toBe("0x1100000000000001");
  expect(mock.submit).toHaveBeenCalledTimes(1);
  expect(screen.queryByText("Ready to sign.")).toBeNull();
});

it("drops an old pool's response on close and never carries a review across accounts", async () => {
  const stale = delay<typeof prepared>();
  mock.prepare.mockReturnValueOnce(stale.promise);
  const { rerender } = render(app());
  await open();
  check();
  await waitFor(() => expect(mock.prepare).toHaveBeenCalledTimes(1));
  click("Close");
  await open(2);
  await act(async () => stale.resolve(prepared));
  expect(screen.queryByTestId("earn-review")).toBeNull();
  check();
  await screen.findByText(/Account · Pool #2/);
  rerender(app("Bob"));
  expect(screen.queryByRole("dialog")).toBeNull();
  await open(2);
  expect(screen.queryByTestId("earn-review")).toBeNull();
  expect(mock.signer).not.toHaveBeenCalled();
});

it("requires another check if the fee changes before signing", async () => {
  mock.prepare.mockResolvedValueOnce(prepared).mockResolvedValueOnce({ ...prepared, fee: "2" });
  render(app());
  await open();
  check();
  await sign();
  expect((await screen.findByRole("alert")).textContent).toMatch(/Refresh your position/);
  expect(mock.sign).not.toHaveBeenCalled();
  expect(screen.queryByTestId("earn-review")).toBeNull();
});

it.each(["commission", "minimum", "state"])(
  "rejects a changed pool %s before a join signature",
  async (term) => {
    render(app());
    await open();
    check();
    await screen.findByText("Ready to sign.");
    const updated = overview();
    if (term === "commission") updated.pools[0]!.commissionPpb = 1_000_000_000;
    if (term === "minimum") updated.minJoinBond = "200000000000000";
    if (term === "state") updated.pools[0]!.state = "Blocked";
    mock.overview.mockResolvedValueOnce(updated);
    await sign();
    expect((await screen.findByRole("alert")).textContent).toMatch(/Pool terms changed/);
    expect(mock.sign).not.toHaveBeenCalled();
    expect(mock.submit).not.toHaveBeenCalled();
  },
);

it.each(["Add to my stake", "Compound rewards"])(
  "rechecks the commission for %s",
  async (action) => {
    mock.read.mockResolvedValue({
      member: { poolId: 1, bonded: "4", points: "4", claimable: "2", chunks: [] },
      wallet: { free: "10000000000000000", frozen: "0" },
    });
    render(app());
    fireEvent.click(await screen.findByRole("button", { name: action }));
    if (action === "Add to my stake") edit("1");
    check();
    await screen.findByText("Ready to sign.");
    const updated = overview();
    updated.pools[0]!.commissionPpb = 5_000_000;
    mock.overview.mockResolvedValueOnce(updated);
    await sign();
    expect((await screen.findByRole("alert")).textContent).toMatch(/Pool terms changed/);
    expect(mock.sign).not.toHaveBeenCalled();
  },
);

it("keeps amounts locked during signing and ignores signatures returned after closing", async () => {
  const wallet = delay<{ signature: string }>();
  mock.sign.mockReturnValueOnce(wallet.promise);
  render(app());
  await open();
  check();
  await sign();
  await waitFor(() => expect(mock.sign).toHaveBeenCalledTimes(1));
  expect((screen.getByRole("textbox") as HTMLInputElement).disabled).toBe(true);
  fireEvent.keyDown(document, { key: "Escape" });
  await act(async () => wallet.resolve({ signature: "late" }));
  expect(mock.submit).not.toHaveBeenCalled();
});

it("shows the hash and prevents a second action after closing during broadcast", async () => {
  const response = delay<string>();
  mock.submit.mockImplementationOnce((send) => send("author_submitExtrinsic", ["0x1234"]));
  mock.send.mockReturnValueOnce(response.promise);
  const { rerender } = render(app());
  await open();
  check();
  await sign();
  await screen.findByText(/Sending your transaction/);
  const hash = screen.getByText(/^0x[\da-f]{64}$/).textContent!;
  click("Close review");
  expect(screen.getByText(hash)).toBeTruthy();
  expect(screen.getByText(/Sending your transaction/)).toBeTruthy();
  expect(screen.queryByText("Check transaction")).toBeNull();
  const otherPool = screen.getByRole("button", { name: "Join pool 2" }) as HTMLButtonElement;
  expect(otherPool.disabled).toBe(true);
  fireEvent.click(otherPool);
  expect(screen.queryByRole("dialog")).toBeNull();
  rerender(app("Alice", false));
  await act(async () => response.resolve(hash));
  rerender(app());
  expect(await screen.findByText(/Submitted once/)).toBeTruthy();
  expect(screen.getByText(hash)).toBeTruthy();
  await waitFor(() =>
    expect(
      (screen.getByRole("button", { name: "Join pool 2" }) as HTMLButtonElement).disabled,
    ).toBe(false),
  );
  rerender(app("Bob"));
  expect(screen.queryByText(hash)).toBeNull();
  expect(mock.send).toHaveBeenCalledTimes(1);
});

it("retains the hash after a lost response and reports only a finalized result", async () => {
  mock.submit.mockImplementationOnce((send) => send("author_submitExtrinsic", ["0x1234"]));
  mock.send.mockRejectedValueOnce(new Error("Connection dropped"));
  mock.lookup.mockResolvedValueOnce({ status: "not_found" }).mockResolvedValueOnce({
    status: "found",
    blockNumber: 203,
    success: false,
    dispatchError: "Pool closed",
  });
  render(app());
  await open();
  check();
  await sign();
  await screen.findByText("Submission outcome unknown.");
  expect(screen.getByText(/^0x[\da-f]{64}$/)).toBeTruthy();
  click("Check transaction");
  await screen.findByText(/No match in the finalized blocks checked/);
  expect(mock.lookup).not.toHaveBeenCalled();
  mock.head = 201;
  click("Check transaction");
  await waitFor(() => expect(mock.lookup).toHaveBeenCalledTimes(1));
  await screen.findByText(/No match in the finalized blocks checked/);
  expect(mock.lookup.mock.calls[0]![1]).toMatchObject({ fromBlock: 201, toBlock: 201 });
  mock.head = 203;
  click("Check transaction");
  await screen.findByText(/Finalized in block #203 · Failed/);
  click("Close");
  expect(screen.getByText("Pool closed")).toBeTruthy();
  expect(mock.send).toHaveBeenCalledTimes(1);
});
