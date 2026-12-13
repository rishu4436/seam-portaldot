// SEAM consumer app shell: navigation for every module, wallet sign-in, theme, command palette. Testnet only.
// Every figure comes from the SEAM API or the Portaldot V3 chain (computed by SEAM, never by a model). Transactions are
// reviewed in the app and signed only in the user's own wallet; this app never signs and never auto-signs.
import {
  Component,
  type ReactNode,
  useRef,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react";
import { api, apiBase, session } from "./api";
import { SubmissionProvider } from "./SubmissionProvider";
import { Ctx } from "./ctx";
import { MODULES, moduleById, type ModuleId } from "./modules";
import { short } from "./format";
import { Dialog, Icon, Loading, StatusBadge } from "./ui";
import { evmProvider } from "./evm-provider";
import type { KvmConnection } from "./wallet";
import { browserKV } from "../lib/browser-kv";
import { readBestBlock } from "./network-status";
import { Overview } from "./views/Overview";
import { Portfolio } from "./views/Portfolio";
import { Unavailable } from "./views/Unavailable";

const loadWallet = () => import("./WalletDialog");
const WalletDialog = lazy(loadWallet);
const Markets = lazy(() => import("./views/Markets").then((m) => ({ default: m.Markets })));
const Liquidity = lazy(() => import("./views/Liquidity").then((m) => ({ default: m.Liquidity })));
const Credit = lazy(() => import("./views/Credit").then((m) => ({ default: m.Credit })));
const Strategies = lazy(() =>
  import("./views/Strategies").then((m) => ({ default: m.Strategies })),
);
const Agent = lazy(() => import("./views/Agent").then((m) => ({ default: m.Agent })));
const Settings = lazy(() => import("./views/Settings").then((m) => ({ default: m.Settings })));
const Activity = lazy(() => import("./views/Activity").then((m) => ({ default: m.Activity })));

const Swap = lazy(() => import("./views/Swap"));
const Shield = lazy(() => import("./views/Shield"));
const Earn = lazy(() => import("./views/Earn"));

// A failed import (e.g. an old tab after a deployment) must leave navigation usable.
// Never reload automatically during a wallet interaction.
class ViewBoundary extends Component<{ children: ReactNode; close?: () => void }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (!this.state.failed) return this.props.children;
    const error = (
      <div className="error" role="alert">
        <span>
          This view could not load. Check any pending wallet request before reloading. You will need
          to sign in again.
        </span>
        <button className="btn sm" onClick={() => location.reload()}>
          Reload app
        </button>
      </div>
    );
    return this.props.close ? (
      <Dialog title="Wallet unavailable" open onClose={this.props.close}>
        {error}
      </Dialog>
    ) : (
      error
    );
  }
}

const THEME_KEY = "seam.app.theme.v1";
type Theme = "dark" | "light";
const readTab = (): ModuleId => {
  const t = new URLSearchParams(location.search).get("tab");
  return moduleById(t ?? "")?.id ?? "overview";
};
function readAsset() {
  const v = new URLSearchParams(location.search).get("asset");
  return readTab() === "swap" && v && /^\d{1,10}$/.test(v) && Number(v) <= 0xffffffff
    ? Number(v)
    : undefined;
}
const initialTheme = (): Theme => {
  const q = new URLSearchParams(location.search).get("theme");
  if (q === "light" || q === "dark") return q;
  let saved: string | null;
  try {
    saved = browserKV()?.getItem(THEME_KEY) ?? null;
  } catch {
    return "dark";
  }
  if (saved === "light" || saved === "dark") return saved;
  return "dark";
};

export function App() {
  const [tab, setTab] = useState<ModuleId>(readTab);
  const [user, setUser] = useState<string | null>(null);
  const [kvm, setKvm] = useState<KvmConnection | null>(null);
  const [h160, setH160] = useState<string | null>(null);
  const [expired, setExpired] = useState(false);
  const [walletOpen, setWalletOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [navOpen, setNavOpen] = useState(false);
  const [showLater, setShowLater] = useState(false);
  const [theme, setTheme] = useState<Theme>(initialTheme);
  const [pro, setPro] = useState(false);
  const [block, setBlock] = useState<number | null>();
  const [asset, setAsset] = useState<number | undefined>(() => readAsset());
  const menu = useRef<HTMLButtonElement>(null);
  const rail = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!navOpen) return;
    const wide = window.matchMedia("(min-width: 901px)");
    const close = () => setNavOpen(false);
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        close();
        requestAnimationFrame(() => menu.current?.focus());
      }
    };
    rail.current?.querySelector<HTMLElement>('[aria-current="page"]')?.focus();
    wide.addEventListener("change", close);
    document.addEventListener("keydown", onKey);
    return () => {
      wide.removeEventListener("change", close);
      document.removeEventListener("keydown", onKey);
    };
  }, [navOpen]);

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
    const current = session.get();
    if (!current) return;
    api
      .me()
      .then(async (m) => {
        const { reviveH160 } = await import("./wallet");
        if (session.get() === current) {
          setH160(reviveH160(m.address));
          setUser(m.address);
        }
      })
      .catch(() => {
        if (session.get() === current) session.clear();
      });
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (document.querySelector('[role="dialog"]') && !paletteOpen) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setNavOpen(false);
        setPaletteOpen((o) => !o);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [paletteOpen]);
  useEffect(() => {
    const expire = () => {
      setUser(null);
      setH160(null);
      setWalletOpen(false);
      setExpired(true);
    };
    window.addEventListener("seam:session-expired", expire);
    return () => window.removeEventListener("seam:session-expired", expire);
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

  const syncLocation = useCallback(() => {
    setTab(readTab());
    setAsset(readAsset());
    setNavOpen(false);
    setWalletOpen(false);
    setPaletteOpen(false);
    requestAnimationFrame(() => {
      document.getElementById("main")?.focus({ preventScroll: true });
      window.scrollTo({ top: 0 });
    });
  }, []);
  useEffect(() => {
    window.addEventListener("popstate", syncLocation);
    return () => window.removeEventListener("popstate", syncLocation);
  }, [syncLocation]);
  const go = useCallback(
    (t: ModuleId, selectedAsset?: number) => {
      const u = new URL(location.href);
      u.searchParams.set("tab", t);
      if (t === "swap" && selectedAsset !== undefined)
        u.searchParams.set("asset", String(selectedAsset));
      else u.searchParams.delete("asset");
      if (u.href !== location.href) history.pushState({}, "", u);
      syncLocation();
    },
    [syncLocation],
  );
  const signOut = () => {
    void api.logout().catch(() => undefined);
    setH160(null);
    session.clear();
    setUser(null);
  };

  const mod = moduleById(tab)!;
  const groups = useMemo(() => {
    const g = new Map<string, typeof MODULES>();
    for (const m of MODULES) g.set(m.group, [...(g.get(m.group) ?? []), m]);
    return [...g.entries()].sort(
      ([x], [y]) => Number(x === "Coming later") - Number(y === "Coming later"),
    );
  }, []);

  return (
    <Ctx.Provider value={{ user, h160, kvm, pro, go, openWallet: () => setWalletOpen(true) }}>
      <a className="skip" href="#main">
        Skip to content
      </a>
      <div className={`shell${navOpen ? " nav-open" : ""}`}>
        <aside ref={rail} className="side" id="navigation" aria-label="SEAM">
          <div className="brand">
            <img src="/seam-mark.svg" alt="" width="33" height="33" />
            SEAM
            <button
              className="btn ghost icon only-mobile"
              aria-label="Close navigation"
              onClick={() => {
                setNavOpen(false);
                requestAnimationFrame(() => menu.current?.focus());
              }}
            >
              <Icon name="close" />
            </button>
          </div>
          <nav aria-label="Sections">
            {groups.map(([g, mods]) => (
              <div key={g} className="nav-group">
                {g === "Coming later" ? (
                  <button
                    className="nav-group-label nav-fold"
                    aria-expanded={showLater || mod.status === "blocked"}
                    disabled={mod.status === "blocked"}
                    onClick={() => setShowLater(!showLater)}
                  >
                    {g} <Icon name="arrow" size={14} />
                  </button>
                ) : (
                  <div className="nav-group-label">{g}</div>
                )}
                {(g !== "Coming later" || showLater || mod.status === "blocked") &&
                  mods.map((m) => (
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
            <a
              className="feedback-link"
              href={feedbackUrl(mod.label)}
              target="_blank"
              rel="noopener noreferrer"
              title="Opens a public GitHub issue draft"
            >
              <Icon name="feedback" /> Give feedback <Icon name="external" size={14} />
            </a>
          </div>
        </aside>
        <div className="scrim" onClick={() => setNavOpen(false)} aria-hidden="true" />
        <div className="body" inert={navOpen}>
          <header className="top">
            <button
              className="btn ghost icon only-mobile"
              ref={menu}
              aria-controls="navigation"
              aria-label="Open navigation"
              aria-expanded={navOpen}
              onClick={() => setNavOpen((o) => !o)}
            >
              <Icon name="menu" />
            </button>
            <button
              aria-label="Search modules and actions"
              className="search"
              onClick={() => setPaletteOpen(true)}
            >
              <Icon name="search" />
              <span>Search actions and pages</span>
              <kbd>Ctrl K</kbd>
            </button>
            <div className="top-right">
              <span className="network-label">Portaldot V3 testnet · not audited</span>
              <span className="mobile-testnet">Testnet · unaudited</span>
              <span
                className={`net${block ? " ok" : ""}`}
                title="Latest Portaldot V3 block, read from the public node"
                data-testid="net-status"
              >
                <span className="pulse" aria-hidden="true" />
                {block
                  ? `V3 #${block.toLocaleString("en-US")}`
                  : block === null
                    ? "V3 unavailable"
                    : "Connecting to V3…"}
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
                  onPointerEnter={() => void loadWallet().catch(() => undefined)}
                  onFocus={() => void loadWallet().catch(() => undefined)}
                  onClick={() => setWalletOpen(true)}
                >
                  <Icon name="wallet" /> Connect wallet
                </button>
              )}
            </div>
          </header>

          <main id="main" tabIndex={-1} data-module={tab}>
            {expired && (
              <div role="status" className="notice notice-warn">
                Your session expired.{" "}
                <button className="link" onClick={() => setWalletOpen(true)}>
                  Sign in again
                </button>
              </div>
            )}
            <SubmissionProvider key={user}>
              {mod.status === "blocked" ? (
                <Unavailable m={mod} />
              ) : (
                <ViewBoundary key={tab}>
                  <Suspense fallback={<Loading label={"Opening " + mod.label + "…"} />}>
                    {tab === "overview" && <Overview />}
                    {tab === "portfolio" && <Portfolio />}
                    {tab === "markets" && <Markets />}
                    {tab === "swap" && <Swap key={asset} asset={asset} />}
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
                </ViewBoundary>
              )}
            </SubmissionProvider>
          </main>
          <footer className="foot">
            <span>
              <span title={apiBase() || "Same origin"}>Portaldot V3 testnet</span> · Unaudited ·
              Test assets have no monetary value.
            </span>
            <span>
              <a href={feedbackUrl(mod.label)} target="_blank" rel="noopener noreferrer">
                Feedback on GitHub
              </a>{" "}
              · <a href="/console.html">Execution console</a> · <a href="/">About SEAM</a>
            </span>
          </footer>
        </div>
      </div>
      {walletOpen && (
        <ViewBoundary close={() => setWalletOpen(false)}>
          <Suspense
            fallback={
              <Dialog title="Connecting" open onClose={() => setWalletOpen(false)}>
                <Loading label="Opening wallets…" />
              </Dialog>
            }
          >
            <WalletDialog
              open={walletOpen}
              onClose={() => setWalletOpen(false)}
              user={user}
              kvm={kvm}
              setKvm={setKvm}
              onSignedIn={(a, address) => {
                setExpired(false);
                setUser(a);
                setH160(address);
                setWalletOpen(false);
              }}
              onSignOut={() => void signOut()}
            />
          </Suspense>
        </ViewBoundary>
      )}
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

// Only the public section name goes to GitHub. Never include the current URL, account or activity.
export function feedbackUrl(section: string) {
  const url = new URL("https://github.com/rishu4436/seam-portaldot/issues/new");
  url.searchParams.set("title", "[Testnet feedback] " + section);
  url.searchParams.set(
    "body",
    [
      "This report is public. Leave out wallet addresses, signatures, keys, and personal details.",
      "Section — " + section,
      "What I tried — ",
      "Result (finished, needed help, or blocked) — ",
      "Where I waited or got confused — ",
      "Device and browser — ",
    ].join("\n\n"),
  );
  return url.href;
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
  useEffect(() => {
    if (open) document.getElementById("pal-" + i)?.scrollIntoView?.({ block: "nearest" });
  }, [open, i]);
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
            setI((x) => Math.max(0, Math.min(items.length - 1, x + 1)));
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
