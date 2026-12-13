// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SubmissionProvider } from "../SubmissionProvider";
import { Ctx } from "../ctx";
import { REVIEWED_RUNTIME, scanApprovals } from "../shield";
import { Shield } from "../views/Shield";

const mock = vi.hoisted(() => ({
  context: vi.fn(),
  scan: vi.fn(),
  prepare: vi.fn(),
  allowance: vi.fn(),
  submit: vi.fn(),
  signer: vi.fn(),
  sign: vi.fn(),
  send: vi.fn(),
}));
vi.mock("../chain", () => ({
  h160OfMapped: () => null,
  readContext: mock.context,
  readApprovals: mock.scan,
  mappedAccountOf: (h160: string) => h160 + "ee".repeat(12),
  v3Send: () => mock.send,
}));
vi.mock("../wallet", () => ({ payloadSigner: mock.signer }));
vi.mock("@seam/chain/browser", () => ({
  listNativeAssetIds: async () => ({ ids: [1, 2], complete: true }),
  cancelApprovalCall: (_facts: unknown, asset: number) => "0x000" + asset,
  decodeNativeCall: (_facts: unknown, call: string) => ({
    pallet: "Assets",
    method: "cancel_approval",
    args: { id: Number(call), delegate: "delegate" },
  }),
  prepareNativeCall: mock.prepare,
  readNativeApprovals: mock.allowance,
  readAccountReadiness: async () => ({
    native: { known: true, value: { free: "1000", frozen: "0" } },
    assets: [],
  }),
  submitPreparedNativeCall: mock.submit,
}));

const approval = (owner: string, assetId: number) => ({
  owner,
  assetId,
  delegate: "0x" + "11".repeat(32),
  amount: "500",
  deposit: "1",
});
const prepared = { fee: "10", nonce: 1, request: { payload: {} } };
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
const app = (user = "Alice", visible = true) => (
  <Ctx.Provider
    value={{ user, h160: null, kvm: null, pro: false, go: vi.fn(), openWallet: vi.fn() }}
  >
    <SubmissionProvider key={user}>{visible && <Shield />}</SubmissionProvider>
  </Ctx.Provider>
);
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const open = async (asset = 1) =>
  fireEvent.click(
    await screen.findByRole("button", { name: new RegExp("Revoke allowance on asset " + asset) }),
  );
const sign = async () => {
  await screen.findByTestId("shield-review");
  click("Review in wallet and sign");
};
const edit = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });

beforeEach(() => {
  mock.context.mockResolvedValue({
    facts: { fingerprint: REVIEWED_RUNTIME },
    block: { number: 10 },
  });
  mock.scan.mockImplementation(async (owner: string) => ({
    approvals: [approval(owner, 1), approval(owner, 2)],
    block: { number: 10 },
    complete: true,
  }));
  mock.prepare.mockResolvedValue(prepared);
  mock.allowance.mockImplementation(async (_send, _ctx, user, ids) => ({
    approvals: [approval(user, ids[0])],
  }));
  mock.signer.mockResolvedValue(mock.sign);
  mock.sign.mockResolvedValue({ signature: "fixture" });
  mock.submit.mockResolvedValue("0x1234");
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it("invalidates a manual check on call or signer edits and ignores late results", async () => {
  const old = deferred<typeof prepared>();
  mock.prepare.mockReturnValueOnce(old.promise);
  const { rerender } = render(app());
  await screen.findByRole("button", { name: /Revoke allowance on asset 1/ });
  edit("Call data", "0x0001");
  click("Check call");
  await waitFor(() => expect(mock.prepare).toHaveBeenCalledTimes(1), { timeout: 4000 });
  edit("Call data", "0x0002");
  click("Check call");
  await screen.findByText(/Revoke the allowance of delegate on asset 2/);
  await act(async () => old.resolve(prepared));
  expect(screen.getByTestId("shield-review").textContent).toContain("asset 2");
  edit("Signer", "Bob");
  expect(screen.queryByTestId("shield-review")).toBeNull();
  click("Check call");
  await screen.findByTestId("shield-review");
  expect(mock.prepare.mock.calls[2]![1]).toBe("Bob");
  rerender(app("Bob"));
  expect(screen.queryByTestId("shield-review")).toBeNull();
});

it("scopes the review to the open allowance even if a closed review resolves later", async () => {
  const old = deferred<typeof prepared>();
  mock.prepare.mockReturnValueOnce(old.promise);
  render(app());
  await open(1);
  await waitFor(() => expect(mock.prepare).toHaveBeenCalledTimes(1));
  click("Cancel");
  await open(2);
  await screen.findByText(/Revoke the allowance of delegate on asset 2/);
  await act(async () => old.resolve(prepared));
  await sign();
  await screen.findByText(/Revoke submitted/);
  expect(mock.prepare.mock.calls[2]![2]).toBe("0x0002");
  expect(mock.submit).toHaveBeenCalledTimes(1);
});

it.each(["close", "switch signer"])(
  "ignores a pending wallet signature after %s",
  async (action) => {
    const pending = deferred<{ signature: string }>();
    mock.sign.mockReturnValueOnce(pending.promise);
    const { rerender } = render(app());
    await open();
    await sign();
    await waitFor(() => expect(mock.sign).toHaveBeenCalledTimes(1));
    expect(screen.getByText(/discards any pending signature/)).toBeTruthy();
    if (action === "close") click("Discard request");
    else rerender(app("Bob"));
    expect(screen.queryByRole("dialog")).toBeNull();
    await act(async () => pending.resolve({ signature: "late" }));
    expect(mock.submit).not.toHaveBeenCalled();
    expect(mock.send).not.toHaveBeenCalled();
  },
);

it("requires a fresh review if the allowance changed before signing", async () => {
  mock.allowance.mockResolvedValueOnce({ approvals: [{ ...approval("Alice", 1), amount: "10" }] });
  render(app());
  await open();
  await sign();
  await screen.findByText(/allowance, account or fee changed/);
  expect(mock.sign).not.toHaveBeenCalled();
  expect(mock.submit).not.toHaveBeenCalled();
});

it("discards a signature if the dialog closes during the dry run", async () => {
  const dry = deferred<void>();
  mock.submit.mockImplementationOnce(async (send) => {
    await dry.promise;
    return send("author_submitExtrinsic", ["0x1234"]);
  });
  render(app());
  await open();
  await sign();
  await waitFor(() => expect(mock.submit).toHaveBeenCalledTimes(1));
  fireEvent.keyDown(document, { key: "Escape" });
  await act(async () => dry.resolve());
  expect(mock.send).not.toHaveBeenCalled();
});

it("preserves the hash and unknown status after losing the node response", async () => {
  mock.submit.mockImplementationOnce((send) => send("author_submitExtrinsic", ["0x1234"]));
  mock.send.mockRejectedValueOnce(new Error("Connection lost"));
  const { rerender } = render(app());
  await open();
  await sign();
  await screen.findByText(/Submission outcome unknown/);
  click("Done");
  rerender(app("Alice", false));
  rerender(app());
  expect(screen.getByText(/Submission outcome unknown/)).toBeTruthy();
  expect(screen.getByText(/^0x[\da-f]{64}$/)).toBeTruthy();
  rerender(app("Bob"));
  expect(screen.queryByText(/Submission outcome unknown/)).toBeNull();
  expect(mock.send).toHaveBeenCalledTimes(1);
});

it("pins native and mapped approvals to the asset discovery block", async () => {
  const snapshot = { block: { number: 42, hash: "0x42" } };
  mock.context.mockResolvedValueOnce(snapshot);
  const kvm = "0x" + "ab".repeat(20);
  const result = await scanApprovals({ native: "Alice", kvm }, true);
  expect(mock.context).toHaveBeenCalledTimes(1);
  expect(mock.scan).toHaveBeenCalledWith("Alice", [1, 2], snapshot);
  expect(mock.scan).toHaveBeenCalledWith(kvm + "ee".repeat(12), [1, 2], snapshot);
  expect(result.block).toBe(42);
});
