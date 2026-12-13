// SEAM consumer app shell: navigation for every module, wallet sign-in, theme, command palette. Testnet only.
// Every figure comes from the SEAM API or the Portaldot V3 chain (computed by SEAM, never by a model). Transactions are
// reviewed in the app and signed only in the user's own wallet; this app never signs and never auto-signs.
import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { api, apiBase, session } from "./api";
import { Ctx, errText } from "./ctx";
import { MODULES, moduleById, type ModuleId } from "./modules";
import { short } from "./format";
import { Dialog, Err, Icon, Loading, StatusBadge } from "./ui";
import {
  KVM,
  connectKvm,
  evmProvider,
  extFor,
  injectedWallets,
  listAccounts,
  reviveH160,
  signMessage,
  switchToKvm,
  walletLabel,
  type KvmConnection,
  type WalletAccount,
} from "./wallet";
import { browserKV } from "../lib/runstore";
import { readBestBlock } from "./chain";
import { Overview } from "./views/Overview";
import { Portfolio } from "./views/Portfolio";
import { Markets } from "./views/Markets";
import { Liquidity } from "./views/Liquidity";
import { Credit } from "./views/Credit";
import { Strategies } from "./views/Strategies";
import { Agent } from "./views/Agent";
import { Settings } from "./views/Settings";
import { Activity } from "./views/Activity";
import { Unavailable } from "./views/Unavailable";

const Swap = lazy(() => import("./views/Swap"));
const Shield = lazy(() => import("./views/Shield"));
const Earn = lazy(() => import("./views/Earn"));

const THEME_KEY = "seam.app.theme.v1";
type Theme = "dark" | "light";
const readTab = (): ModuleId => {
  const t = new URLSearchParams(location.search).get("tab");
  return moduleById(t ?? "")?.id ?? "overview";
};
const initialTheme = (): Theme => {
  const q = new URLSearchParams(location.search).get("theme");
  if (q === "light" || q === "dark") return q;
  const saved = browserKV()?.getItem(THEME_KEY);
  if (saved === "light" || saved === "dark") return saved;
  return "dark";
};

export function App() {
  const [tab, setTab] = useState<ModuleId>(readTab);
  const [user, setUser] = useState<string | null>(null);
  const [kvm, setKvm] = useState<KvmConnection | null>(null);
  const [authErr, setAuthErr] = useState<string>();
  const [walletOpen, setWalletOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [navOpen, setNavOpen] = useState(false);
  const [theme, setTheme] = useState<Theme>(initialTheme);
  const [pro, setPro] = useState(false);
  const [block, setBlock] = useState<number | null>(null);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      browserKV()?.setItem(THEME_KEY, theme);
    } catch {
      /* storage unavailable: theme stays in memory */
    }
  }, [theme]);
  useEffect(() => {
    let live = true;
    const tick = () =>
      readBestBlock()
        .then((n) => live && setBlock(n))
        .catch(() => live && setBlock(null));
    tick();
    const t = setInterval(tick, 30_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, []);
  useEffect(() => {
    if (!session.get()) return;
    api
      .me()
      .then((m) => setUser(m.address))
      .catch(() => session.clear());
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((o) => !o);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  // MetaMask account/network changes invalidate the KVM connection; the user reconnects explicitly.
  useEffect(() => {
    const p = evmProvider();
    if (!p?.on) return;
    const reset = () => setKvm(null);
    p.on("accountsChanged", reset);
    p.on("chainChanged", reset);
    return () => {
      p.removeListener?.("accountsChanged", reset);
      p.removeListener?.("chainChanged", reset);
    };
  }, []);

  const go = useCallback((t: ModuleId) => {
    const u = new URL(location.href);
    u.searchParams.set("tab", t);
    history.replaceState({}, "", u);
    setTab(t);
    setNavOpen(false);
    document.getElementById("main")?.focus({ preventScroll: true });
    window.scrollTo?.({ top: 0 });
  }, []);
  const signOut = async () => {
    await api.logout().catch(() => undefined);
    session.clear();
    setUser(null);
  };
  const h160 = useMemo(() => (user ? reviveH160(user) : null), [user]);
  const mod = moduleById(tab)!;
  const groups = useMemo(() => {
    const g = new Map<string, typeof MODULES>();
    for (const m of MODULES) g.set(m.group, [...(g.get(m.group) ?? []), m]);
    return [...g.entries()];
  }, []);

  return (
    <Ctx.Provider value={{ user, h160, kvm, pro, go, openWallet: () => setWalletOpen(true) }}>
      <a className="skip" href="#main">
        Skip to content
      </a>
      <div className={`shell${navOpen ? " nav-open" : ""}`}>
        <aside className="side" aria-label="SEAM">
          <div className="brand">
            <span className="logo" aria-hidden="true">
              S
            </span>
            <span>
              SEAM
              <small>Your entire DeFi world. Unified.</small>
            </span>
          </div>
          <nav aria-label="Sections">
            {groups.map(([g, mods]) => (
              <div key={g} className="nav-group">
                <div className="nav-group-label">{g}</div>
                {mods.map((m) => (
                  <button
                    key={m.id}
                    className="nav-item"
                    aria-current={tab === m.id ? "page" : undefined}
                    onClick={() => go(m.id)}
                  >
                    <Icon name={m.id} />
                    <span>{m.label}</span>
                    {m.status === "blocked" && (
                      <span className="nav-lock" aria-hidden="true" title="Not available yet">
                        <Icon name="lock" size={13} />
                      </span>
                    )}
                  </button>
                ))}
              </div>
            ))}
          </nav>
          <div className="side-foot">
            <span className="testnet">Portaldot V3 testnet · not audited</span>
          </div>
        </aside>
        <div className="scrim" onClick={() => setNavOpen(false)} aria-hidden="true" />
        <div className="body">
          <header className="top">
            <button
              className="btn ghost icon only-mobile"
              aria-label="Open navigation"
              aria-expanded={navOpen}
              onClick={() => setNavOpen((o) => !o)}
            >
              <Icon name="menu" />
            </button>
            <button className="search" onClick={() => setPaletteOpen(true)}>
              <Icon name="search" />
              <span>Search modules and actions</span>
              <kbd>Ctrl K</kbd>
            </button>
            <div className="top-right">
              <span
                className={`net${block ? " ok" : ""}`}
                title="Latest Portaldot V3 block, read from the public node"
                data-testid="net-status"
              >
                <span className="pulse" aria-hidden="true" />
                {block ? `V3 #${block.toLocaleString("en-US")}` : "V3 node…"}
              </span>
              <button
                className="btn ghost icon"
                aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} theme`}
                onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
              >
                <Icon name={theme === "dark" ? "sun" : "moon"} />
              </button>
              {user ? (
                <div className="who">
                  <button
                    className="btn chip"
                    data-testid="signed-in"
                    title={user}
                    onClick={() => setWalletOpen(true)}
                  >
                    <span className="avatar" aria-hidden="true" />
                    {short(user)}
                  </button>
                  <button className="btn ghost" onClick={() => void signOut()}>
                    Sign out
                  </button>
                </div>
              ) : (
                <button
                  className="btn primary"
                  data-testid="sign-in"
                  onClick={() => setWalletOpen(true)}
                >
                  <Icon name="wallet" /> Connect wallet
                </button>
              )}
            </div>
          </header>
          <Err e={authErr} />
          <main id="main" tabIndex={-1} data-module={tab}>
            {mod.status === "blocked" ? (
              <Unavailable m={mod} />
            ) : (
              <Suspense fallback={<Loading label="Loading…" />}>
                {tab === "overview" && <Overview />}
                {tab === "portfolio" && <Portfolio />}
                {tab === "markets" && <Markets />}
                {tab === "swap" && <Swap />}
                {tab === "liquidity" && <Liquidity />}
                {tab === "credit" && <Credit />}
                {tab === "shield" && <Shield />}
                {tab === "earn" && <Earn />}
                {tab === "strategies" && <Strategies />}
                {tab === "agent" && <Agent />}
                {tab === "activity" && <Activity />}
                {tab === "settings" && (
                  <Settings pro={pro} setPro={setPro} theme={theme} setTheme={setTheme} />
                )}
              </Suspense>
            )}
          </main>
          <footer className="foot">
            <span>
              API: {apiBase() || "same origin"} · Figures are computed by SEAM from chain and
              provider data, never by an AI model.
            </span>
            <span>
              <a href="/console.html">Execution console</a> · <a href="/">About SEAM</a>
            </span>
          </footer>
        </div>
      </div>
      <WalletDialog
        open={walletOpen}
        onClose={() => setWalletOpen(false)}
        user={user}
        kvm={kvm}
        setKvm={setKvm}
        onSignedIn={(a) => {
          setUser(a);
          setAuthErr(undefined);
          setWalletOpen(false);
        }}
        onSignOut={() => void signOut()}
      />
      <Palette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        go={go}
        actions={[
          { label: user ? "Wallet and account" : "Connect wallet", run: () => setWalletOpen(true) },
          {
            label: `Switch to ${theme === "dark" ? "light" : "dark"} theme`,
            run: () => setTheme(theme === "dark" ? "light" : "dark"),
          },
          {
            label: pro ? "Switch to beginner mode" : "Switch to professional mode",
            run: () => setPro(!pro),
          },
        ]}
      />
    </Ctx.Provider>
  );
}

function WalletDialog({
  open,
  onClose,
  user,
  kvm,
  setKvm,
  onSignedIn,
  onSignOut,
}: {
  open: boolean;
  onClose: () => void;
  user: string | null;
  kvm: KvmConnection | null;
  setKvm: (k: KvmConnection | null) => void;
  onSignedIn: (address: string) => void;
  onSignOut: () => void;
}) {
  const [accounts, setAccounts] = useState<WalletAccount[]>();
  const [errs, setErrs] = useState<string[]>([]);
  const [busy, setBusy] = useState<string>();
  const [e, setE] = useState<string>();
  const [kvmErr, setKvmErr] = useState<string>();
  const wallets = open ? injectedWallets() : [];
  useEffect(() => {
    if (!open || user) return;
    setE(undefined);
    if (!injectedWallets().length) return setAccounts([]);
    listAccounts()
      .then((r) => (setAccounts(r.accounts), setErrs(r.errors)))
      .catch((x) => setE(errText(x)));
  }, [open, user]);
  const signIn = async (a: WalletAccount) => {
    setBusy(a.address);
    setE(undefined);
    try {
      const { message } = await api.challenge(a.address);
      const signature = await signMessage(extFor(a.source), a.address, message);
      const v = await api.verify(message, signature);
      session.set(v.token);
      onSignedIn(v.address ?? a.address);
    } catch (x) {
      setE(errText(x));
    } finally {
      setBusy(undefined);
    }
  };
  const kvmConnect = async () => {
    setKvmErr(undefined);
    try {
      setKvm(await connectKvm());
    } catch (x) {
      setKvmErr(errText(x));
    }
  };
  const kvmSwitch = async () => {
    setKvmErr(undefined);
    try {
      await switchToKvm();
      setKvm(await connectKvm());
    } catch (x) {
      setKvmErr(errText(x));
    }
  };
  return (
    <Dialog open={open} onClose={onClose} title={user ? "Your wallets" : "Connect a wallet"}>
      <section className="wallet-sec">
        <h3>Portaldot native account</h3>
        <p className="hint">
          Sign a one-time message to prove you own the account. It is not a transaction, costs
          nothing and expires. SEAM never asks for your seed phrase or private key.
        </p>
        {user ? (
          <div className="acct">
            <span className="avatar" aria-hidden="true" />
            <div>
              <b>Signed in</b>
              <code>{user}</code>
              <small>KVM (revive) address derived from this account: {reviveH160(user)}</small>
            </div>
            <button className="btn ghost" onClick={onSignOut}>
              Sign out
            </button>
          </div>
        ) : !wallets.length ? (
          <div className="empty">
            <p className="empty-title">No Polkadot wallet extension found</p>
            <div className="empty-body">
              Install{" "}
              <a href="https://polkadot.js.org/extension/" target="_blank" rel="noreferrer">
                polkadot.js extension
              </a>{" "}
              and create or import a Portaldot account, then reload this page. Other Substrate
              extensions that inject the same interface may work but are not yet tested by SEAM.
            </div>
          </div>
        ) : !accounts ? (
          <Loading label="Asking your wallet for accounts…" />
        ) : (
          <ul className="acct-list">
            {accounts.map((a) => (
              <li key={`${a.source}:${a.address}`}>
                <button
                  className="acct-btn"
                  data-testid="account-option"
                  disabled={!!busy}
                  onClick={() => void signIn(a)}
                >
                  <span className="avatar" aria-hidden="true" />
                  <span>
                    <b>{a.name ?? "Account"}</b>
                    <small>
                      {short(a.address, 8, 6)} · {walletLabel(a.source)}
                    </small>
                  </span>
                  <span className="go">
                    {busy === a.address ? "Check your wallet…" : "Sign in"}
                  </span>
                </button>
              </li>
            ))}
            {!accounts.length && (
              <li className="hint">Your wallet shared no Substrate accounts.</li>
            )}
          </ul>
        )}
        {errs.map((x) => (
          <p className="hint" key={x}>
            {x}
          </p>
        ))}
        <Err e={e} />
      </section>
      <section className="wallet-sec">
        <h3>
          KVM (EVM) account <span className="badge badge-read-only">Read-only</span>
        </h3>
        <p className="hint">
          Portaldot documents MetaMask for KVM (chain {KVM.chainId}, {KVM.symbol}, 18 decimals).
          SEAM can connect, check the network and read the balance. It does not yet send KVM
          transactions from MetaMask, and it treats this address as a separate account unless an
          on-chain mapping is proven.
        </p>
        {kvm ? (
          <div className="acct">
            <span className="avatar evm" aria-hidden="true" />
            <div>
              <b>{kvm.isMetaMask ? "MetaMask" : "EVM wallet"}</b>
              <code>{kvm.address}</code>
              <small>
                {kvm.onKvm ? "On Portaldot KVM testnet" : `Wrong network (chain ${kvm.chainId})`}
              </small>
            </div>
            {!kvm.onKvm && (
              <button className="btn" onClick={() => void kvmSwitch()}>
                Switch network
              </button>
            )}
          </div>
        ) : (
          <button className="btn" onClick={() => void kvmConnect()} disabled={!evmProvider()}>
            {evmProvider() ? "Connect MetaMask" : "MetaMask not detected"}
          </button>
        )}
        <Err e={kvmErr} />
      </section>
    </Dialog>
  );
}

function Palette({
  open,
  onClose,
  go,
  actions,
}: {
  open: boolean;
  onClose: () => void;
  go: (t: ModuleId) => void;
  actions: { label: string; run: () => void }[];
}) {
  const [q, setQ] = useState("");
  const [i, setI] = useState(0);
  useEffect(() => {
    if (open) {
      setQ("");
      setI(0);
    }
  }, [open]);
  const items = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const mods = MODULES.map((m) => ({
      key: `m:${m.id}`,
      label: m.label,
      detail: m.summary,
      status: m.status,
      hay: [m.label, m.summary, ...(m.keywords ?? [])].join(" ").toLowerCase(),
      run: () => go(m.id),
    }));
    const acts = actions.map((a) => ({
      key: `a:${a.label}`,
      label: a.label,
      detail: "Action",
      status: undefined,
      hay: a.label.toLowerCase(),
      run: a.run,
    }));
    return [...mods, ...acts].filter((x) => !needle || x.hay.includes(needle));
  }, [q, actions, go]);
  const pick = (n: number) => {
    const it = items[n];
    if (!it) return;
    onClose();
    it.run();
  };
  return (
    <Dialog open={open} onClose={onClose} title="Go to" wide>
      <input
        className="palette-input"
        data-autofocus
        aria-label="Search modules and actions"
        placeholder="Type a module or action, e.g. swap, loan, theme"
        value={q}
        role="combobox"
        aria-expanded="true"
        aria-controls="palette-list"
        aria-activedescendant={items[i] ? `pal-${i}` : undefined}
        onChange={(e) => {
          setQ(e.target.value);
          setI(0);
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setI((x) => Math.min(items.length - 1, x + 1));
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setI((x) => Math.max(0, x - 1));
          } else if (e.key === "Enter") {
            e.preventDefault();
            pick(i);
          }
        }}
      />
      <ul className="palette" id="palette-list" role="listbox" aria-label="Results">
        {items.map((it, n) => (
          <li
            key={it.key}
            id={`pal-${n}`}
            role="option"
            aria-selected={n === i}
            className={n === i ? "sel" : ""}
            onMouseEnter={() => setI(n)}
            onClick={() => pick(n)}
          >
            <span>
              <b>{it.label}</b>
              <small>{it.detail}</small>
            </span>
            {it.status && <StatusBadge status={it.status} />}
          </li>
        ))}
        {!items.length && <li className="hint">Nothing matches “{q}”.</li>}
      </ul>
    </Dialog>
  );
}
