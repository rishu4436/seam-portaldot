// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NATIVE_SWAP_STORE } from "../../lib/native-swap-store";
import { api } from "../api";
import { Ctx, type AppCtx } from "../ctx";
import { useAsync } from "../hooks";
import { SubmissionProvider } from "../SubmissionProvider";
import { scanApprovals } from "../shield";
import { Activity } from "../views/Activity";
import { Shield } from "../views/Shield";

vi.mock("../api", () => ({ api: { loansOf: vi.fn() } }));
vi.mock("../shield", () => ({ scanApprovals: vi.fn() }));
vi.mock("../../lib/runstore", () => ({ browserKV: () => localStorage }));
vi.mock("@seam/chain/browser", () => ({ parseNativeSwapPlan: (plan: unknown) => plan }));

const account: AppCtx = {
  user: "Alice",
  h160: "0x" + "a".repeat(40),
  kvm: null,
  pro: false,
  go: vi.fn(),
  openWallet: vi.fn(),
};
const scan = { complete: true, block: 42, assets: 3, approvals: [] };
const view = (ctx = account) => (
  <Ctx.Provider value={ctx}>
    <Activity />
  </Ctx.Provider>
);
const clear = "Nothing needs your attention";

beforeEach(() => {
  vi.mocked(api.loansOf).mockResolvedValue({ loans: [] });
  vi.mocked(scanApprovals).mockResolvedValue(scan);
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.resetAllMocks();
});

it("only shows an all-clear after every check succeeds, including on refresh", async () => {
  vi.mocked(scanApprovals).mockResolvedValueOnce({ ...scan, complete: false });
  render(view());
  await screen.findByText(/Some assets could not be checked/);
  expect(screen.queryByText(clear)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await screen.findByText(clear);
  vi.mocked(api.loansOf).mockRejectedValueOnce(new Error("Offline"));
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  expect(screen.queryByText(clear)).toBeNull();
  await screen.findByText("Loan check failed. Offline");
  expect(screen.queryByText(clear)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await screen.findByText(clear);
});

it("distinguishes a broken journal from an empty one, refreshes across tabs and scopes swaps to the signer", async () => {
  localStorage.setItem(NATIVE_SWAP_STORE, "invalid");
  const { rerender } = render(view());
  await screen.findByText(/Some checks are incomplete/);
  expect(screen.queryByText(clear)).toBeNull();
  expect(screen.queryByText(/No swaps recorded/)).toBeNull();
  localStorage.removeItem(NATIVE_SWAP_STORE);
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await screen.findByText(clear);
  localStorage.setItem(
    NATIVE_SWAP_STORE,
    JSON.stringify({
      version: 1,
      rows: [
        { plan: { id: "a", signer: "Alice", createdAt: Date.now(), assetId: 7 }, state: "signing" },
      ],
    }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await screen.findByText("Waiting for wallet");
  await screen.findByText(/1 open/);
  expect(screen.queryByText(clear)).toBeNull();
  rerender(view({ ...account, user: "Bob", h160: "0x" + "b".repeat(40) }));
  expect(screen.queryByText("Waiting for wallet")).toBeNull();
  await screen.findByText(clear);
  rerender(view());
  await screen.findByText(/1 open/);
  localStorage.removeItem(NATIVE_SWAP_STORE);
  fireEvent(window, new StorageEvent("storage", { key: NATIVE_SWAP_STORE }));
  await screen.findByText(clear);
  rerender(view({ ...account, user: null, h160: null }));
  expect(screen.queryByTestId("activity-swaps")).toBeNull();
  expect(screen.queryByText(clear)).toBeNull();
});

it("limits KVM-only sessions to allowances", async () => {
  render(
    view({
      ...account,
      user: null,
      h160: null,
      kvm: { address: account.h160!, chainId: 420420777, onKvm: true, isMetaMask: true },
    }),
  );
  await screen.findByText(/Only KVM allowances/);
  await screen.findByText(/Some checks are incomplete/);
  expect(api.loansOf).not.toHaveBeenCalled();
  expect(screen.queryByText(clear)).toBeNull();
  expect(screen.queryByTestId("activity-swaps")).toBeNull();
});

it("never reassures Shield users about an incomplete or failed rescan", async () => {
  render(
    <Ctx.Provider value={account}>
      <SubmissionProvider key={account.user}>
        <Shield />
      </SubmissionProvider>
    </Ctx.Provider>,
  );
  await screen.findByText(/No open allowances/);
  vi.mocked(scanApprovals).mockResolvedValueOnce({ ...scan, complete: false });
  fireEvent.click(screen.getByRole("button", { name: "Rescan" }));
  await screen.findByText(/The scan was incomplete/);
  expect(screen.queryByText(/No open allowances/)).toBeNull();
  vi.mocked(scanApprovals).mockRejectedValueOnce(new Error("Node timeout"));
  fireEvent.click(screen.getByRole("button", { name: "Rescan" }));
  await screen.findByText("Node timeout");
  expect(screen.queryByText(/The scan was incomplete/)).toBeNull();
  expect(screen.queryByText(/No open allowances/)).toBeNull();
});

it("keeps data during a refresh, then rejects delayed reads and callbacks from a different account", async () => {
  let finish!: (result: string) => void;
  const delayed = new Promise<string>((resolve) => {
    finish = resolve;
  });
  const read = vi
    .fn()
    .mockResolvedValueOnce("Alice")
    .mockReturnValueOnce(delayed)
    .mockResolvedValueOnce("Bob");
  const { result, rerender } = renderHook(
    (id: string) => useAsync<string>(() => read(id), [id], !!id),
    { initialProps: "Alice" },
  );
  await waitFor(() => expect(result.current.data).toBe("Alice"));
  const alice = result.current;
  act(alice.reload);
  expect(result.current).toMatchObject({ loading: true, data: "Alice" });
  rerender("Bob");
  expect(result.current.data).toBeUndefined();
  await act(async () => {
    finish("Delayed Alice");
    alice.reload();
    alice.setData("Alice");
  });
  expect(read).toHaveBeenCalledTimes(3);
  expect(result.current).toMatchObject({ loading: false, data: "Bob" });
  rerender("");
  expect(result.current).toMatchObject({ loading: false, data: undefined, error: undefined });
});
