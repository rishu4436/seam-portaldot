// The single source of truth for what each SEAM module can do in this build. Statuses are deliberately conservative:
// a module is only "testnet" when SEAM has verified transactions for it on Portaldot V3. The CHAIN stream flips a
// module here (with evidence) when genuine infrastructure exists. Blocked modules never render actions.
export type ModuleStatus =
  | "testnet" // signs in the user's wallet on Portaldot V3 testnet, verified with real transactions
  | "read-only" // reads live chain/API data, no transactions from the app yet
  | "simulated" // backtests / paper / calculators: clearly hypothetical
  | "blocked"; // fail-closed: no verified venue or infrastructure

export type ModuleId =
  | "overview"
  | "portfolio"
  | "markets"
  | "swap"
  | "liquidity"
  | "credit"
  | "shield"
  | "strategies"
  | "agent"
  | "activity"
  | "settings"
  | "earn"
  | "lending"
  | "rwa"
  | "bridge"
  | "perps";

export interface ModuleInfo {
  id: ModuleId;
  label: string;
  group: "Home" | "Trade" | "Finance" | "Protect" | "Automate" | "Account" | "Coming later";
  status: ModuleStatus;
  summary: string;
  /** Why the module is blocked and what would unblock it (blocked modules only). */
  blocker?: string;
  unblock?: string[];
  keywords?: string[];
}

export const MODULES: ModuleInfo[] = [
  {
    id: "overview",
    label: "Overview",
    group: "Home",
    status: "read-only",
    summary: "Net worth, positions, loans and alerts at a glance.",
    keywords: ["dashboard", "home"],
  },
  {
    id: "portfolio",
    label: "Portfolio",
    group: "Home",
    status: "read-only",
    summary: "Live Portaldot V3 balances and LP positions, with stress tests.",
    keywords: ["balances", "holdings", "stress", "net worth"],
  },
  {
    id: "markets",
    label: "Markets",
    group: "Trade",
    status: "read-only",
    summary: "Native DEX pools and on-chain mid prices on Portaldot V3.",
    keywords: ["prices", "pools", "assets"],
  },
  {
    id: "swap",
    label: "Swap",
    group: "Trade",
    status: "testnet",
    summary: "Quote, review and sign native DEX swaps in your own wallet.",
    keywords: ["trade", "exchange", "dex", "buy", "sell"],
  },
  {
    id: "liquidity",
    label: "Liquidity",
    group: "Trade",
    status: "read-only",
    summary: "Pool reserves, your LP shares and impermanent-loss maths.",
    keywords: ["lp", "pool", "impermanent loss"],
  },
  {
    id: "credit",
    label: "Credit",
    group: "Finance",
    status: "testnet",
    summary: "Peer-to-peer fixed-term loans and refinancing comparisons.",
    keywords: ["loan", "borrow", "lend", "refinance", "p2p", "repay"],
  },
  {
    id: "shield",
    label: "Shield",
    group: "Protect",
    status: "read-only",
    summary: "Your live allowances, wallet-signed revokes and pre-sign checks of any call.",
    keywords: ["security", "approvals", "allowance", "revoke", "simulate", "check", "safety"],
  },
  {
    id: "strategies",
    label: "Strategies",
    group: "Automate",
    status: "simulated",
    summary: "Transparent strategy marketplace with SEAM-run backtests.",
    keywords: ["marketplace", "backtest", "dca", "automation"],
  },
  {
    id: "agent",
    label: "Agent",
    group: "Automate",
    status: "read-only",
    summary: "Ask SEAM about your portfolio, loans and strategies. It never signs.",
    keywords: ["ai", "assistant", "chat", "ask"],
  },
  {
    id: "earn",
    label: "Earn",
    group: "Coming later",
    status: "blocked",
    summary: "Native staking through Portaldot nomination pools; yield vaults later.",
    blocker:
      "Nomination-pool join and unbond are verified on V3 testnet with real transactions (evidence/testnet-v3/earn/nomination-pool-1797154678.json), but the in-app wallet flow is not built yet. Unbonding takes 672 eras (about 168 days), and a fully unbonding member cannot re-bond until it withdraws. No vault or yield venue with a verifiable APY exists, so SEAM shows no yields.",
    unblock: [
      "In-app join / unbond / withdraw flow signed in the user's wallet, with receipt verification",
      "Reward accrual observed on testnet (pending rewards are 0 so far)",
      "For vaults: a Portaldot yield protocol with on-chain rate sources",
    ],
    keywords: ["yield", "vault", "apy", "staking"],
  },
  {
    id: "lending",
    label: "Pooled lending",
    group: "Coming later",
    status: "blocked",
    summary: "Supply and borrow from shared pools.",
    blocker:
      "Pooled lending needs a reliable price oracle and liquidation design; none is verified on Portaldot V3. Use peer-to-peer Credit instead.",
    unblock: ["Verified oracle on Portaldot", "Lending pool contract with liquidation evidence"],
    keywords: ["supply", "borrow", "money market"],
  },
  {
    id: "rwa",
    label: "RWA",
    group: "Coming later",
    status: "blocked",
    summary: "Tokenized real-world assets.",
    blocker:
      "No issuer, custodian or legal framework for real-world assets exists on Portaldot. SEAM lists none rather than inventing them.",
    unblock: ["Licensed issuer and custody attestations", "Jurisdiction and compliance review"],
    keywords: ["real world", "treasury", "tokenized"],
  },
  {
    id: "bridge",
    label: "Bridge",
    group: "Coming later",
    status: "blocked",
    summary: "Move assets between Portaldot and other chains.",
    blocker:
      "No bridge to or from Portaldot V3 has been verified end-to-end (lock, mint, release and failure recovery).",
    unblock: ["A live bridge with published contracts", "Round-trip and failure-recovery evidence"],
    keywords: ["transfer", "cross-chain", "ethereum"],
  },
  {
    id: "perps",
    label: "Perpetuals",
    group: "Coming later",
    status: "blocked",
    summary: "Leveraged perpetual futures.",
    blocker:
      "No perpetuals venue, funding-rate source or liquidation engine exists on Portaldot. Market data alone is not execution support.",
    unblock: ["A perps venue on Portaldot", "Oracle and liquidation evidence", "Risk review"],
    keywords: ["futures", "leverage", "derivatives"],
  },
  {
    id: "activity",
    label: "Activity",
    group: "Account",
    status: "read-only",
    summary: "Alerts for loans near maturity, open allowances and unverified swaps.",
    keywords: ["notifications", "alerts", "history", "transactions"],
  },
  {
    id: "settings",
    label: "Settings",
    group: "Account",
    status: "read-only",
    summary: "Wallets, theme, mode and what SEAM remembers about you.",
    keywords: ["preferences", "memory", "theme", "wallet"],
  },
];

export const STATUS_LABEL: Record<ModuleStatus, string> = {
  testnet: "Testnet live",
  "read-only": "Read-only",
  simulated: "Simulated",
  blocked: "Not available",
};

export const moduleById = (id: string) => MODULES.find((m) => m.id === id);
