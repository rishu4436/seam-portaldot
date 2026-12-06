/**
 * Pre-signing transaction analysis. Takes decoded calls plus the context SEAM already has (chain
 * identity, runtime, balances, quote age, fee estimates, allow-lists) and returns findings and a
 * decision. A clean result means no supported check failed; it does not mean the transaction is
 * safe, and simulation success does not guarantee safety.
 */

export type Severity = "info" | "warning" | "block";

export interface Finding {
  code:
    | "WRONG_CHAIN"
    | "RUNTIME_MISMATCH"
    | "UNSUPPORTED_CALL"
    | "UNLIMITED_APPROVAL"
    | "UNKNOWN_DELEGATE"
    | "UNAUTHORIZED_RECIPIENT"
    | "UNKNOWN_CONTRACT"
    | "STALE_QUOTE"
    | "INSUFFICIENT_BALANCE"
    | "FEE_SPIKE"
    | "FEE_ABOVE_LIMIT"
    | "NO_MINIMUM_RECEIVED"
    | "SPEND_ABOVE_LIMIT"
    | "NESTING_TOO_DEEP";
  severity: Severity;
  message: string;
  callPath?: string;
}

export interface DecodedCall {
  pallet: string;
  method: string;
  args: Record<string, unknown>;
}

export interface AnalysisContext {
  signer: string;
  chain: { genesisHash: string; specName: string; specVersion: number };
  expected: { genesisHash: string; specName: string; specVersion: number };
  /** Spendable balances by asset key ("native" or "asset:<id>"), base units. */
  balances: Record<string, bigint>;
  fee: { estimate: bigint; limit: bigint; previousEstimate?: bigint };
  quote?: { observedAt: number; maxAgeSeconds: number };
  nowSeconds: number;
  allow: { recipients?: string[]; delegates?: string[]; contracts?: string[] };
  /** Maximum total spend per asset the user approved. */
  spendLimits?: Record<string, bigint>;
  /** Approvals at or above this are treated as unlimited. Default 2^127. */
  unlimitedThreshold?: bigint;
  /** Explicit user opt-in to an unlimited approval (still reported). */
  allowUnlimitedApproval?: boolean;
}

export interface Effect {
  purpose: string;
  spends: { asset: string; amount: bigint }[];
  minReceives: { asset: string; amount: bigint }[];
  recipients: string[];
  approvals: { asset: string; delegate: string; amount: bigint }[];
  contracts: string[];
}

export interface Analysis {
  decision: "allow" | "warn" | "block";
  findings: Finding[];
  effects: Effect[];
  totals: { spends: Record<string, bigint>; fee: bigint };
  disclaimer: string;
}

const big = (v: unknown): bigint => {
  if (typeof v === "bigint") return v;
  if (typeof v === "number" && Number.isSafeInteger(v)) return BigInt(v);
  if (typeof v === "string" && /^(0|[1-9]\d*)$/.test(v)) return BigInt(v);
  throw new Error(`not an integer amount: ${String(v)}`);
};
const account = (v: unknown): string => {
  if (typeof v === "string") return v;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    for (const k of ["Id", "id", "address20", "Address32"])
      if (typeof o[k] === "string") return o[k] as string;
  }
  throw new Error(`unsupported account argument: ${JSON.stringify(v)}`);
};
/** AssetConversion asset kinds: "Native" | { Native: null } | { WithId: n }. */
const assetKind = (v: unknown): string => {
  if (typeof v === "string" && v.toLowerCase() === "native") return "native";
  if (v && typeof v === "object") {
    const o = Object.fromEntries(Object.entries(v).map(([k, x]) => [k.toLowerCase(), x]));
    if ("native" in o) return "native";
    if ("withid" in o) return `asset:${String(o.withid)}`;
  }
  throw new Error(`unsupported asset kind: ${JSON.stringify(v)}`);
};

type Interpreter = (a: Record<string, unknown>, signer: string) => Effect;
const empty = (purpose: string): Effect => ({
  purpose,
  spends: [],
  minReceives: [],
  recipients: [],
  approvals: [],
  contracts: [],
});

/** Calls Shield understands. Anything else is UNSUPPORTED_CALL. */
export const INTERPRETERS: Record<string, Interpreter> = {
  "Balances.transfer_keep_alive": (a) => ({
    ...empty("Send native tokens"),
    spends: [{ asset: "native", amount: big(a.value) }],
    recipients: [account(a.dest)],
  }),
  "Balances.transfer_allow_death": (a) => ({
    ...empty("Send native tokens (sender account may be removed)"),
    spends: [{ asset: "native", amount: big(a.value) }],
    recipients: [account(a.dest)],
  }),
  "Assets.transfer": (a) => ({
    ...empty(`Send asset ${String(a.id)}`),
    spends: [{ asset: `asset:${String(a.id)}`, amount: big(a.amount) }],
    recipients: [account(a.target)],
  }),
  "Assets.transfer_keep_alive": (a) => ({
    ...empty(`Send asset ${String(a.id)}`),
    spends: [{ asset: `asset:${String(a.id)}`, amount: big(a.amount) }],
    recipients: [account(a.target)],
  }),
  "Assets.approve_transfer": (a) => ({
    ...empty(`Allow another account to spend asset ${String(a.id)}`),
    approvals: [
      { asset: `asset:${String(a.id)}`, delegate: account(a.delegate), amount: big(a.amount) },
    ],
  }),
  "Assets.cancel_approval": (a) =>
    empty(`Revoke the allowance of ${account(a.delegate)} on asset ${String(a.id)}`),
  "AssetConversion.swap_exact_tokens_for_tokens": (a) => {
    const path = (a.path as unknown[]).map(assetKind);
    return {
      ...empty(`Swap ${path[0]} for ${path[path.length - 1]}`),
      spends: [{ asset: path[0], amount: big(a.amount_in) }],
      minReceives: [{ asset: path[path.length - 1], amount: big(a.amount_out_min) }],
      recipients: [account(a.send_to)],
    };
  },
  "AssetConversion.add_liquidity": (a) => ({
    ...empty(`Add liquidity to the ${assetKind(a.asset1)}/${assetKind(a.asset2)} pool`),
    spends: [
      { asset: assetKind(a.asset1), amount: big(a.amount1_desired) },
      { asset: assetKind(a.asset2), amount: big(a.amount2_desired) },
    ],
    recipients: [account(a.mint_to)],
  }),
  "AssetConversion.remove_liquidity": (a) => ({
    ...empty(`Remove liquidity from the ${assetKind(a.asset1)}/${assetKind(a.asset2)} pool`),
    minReceives: [
      { asset: assetKind(a.asset1), amount: big(a.amount1_min_receive) },
      { asset: assetKind(a.asset2), amount: big(a.amount2_min_receive) },
    ],
    recipients: [account(a.withdraw_to)],
  }),
  "Revive.call": (a) => ({
    ...empty("Call a contract"),
    spends: big(a.value ?? 0) > 0n ? [{ asset: "native", amount: big(a.value) }] : [],
    contracts: [String(a.dest).toLowerCase()],
  }),
};

const BATCH = new Set(["Utility.batch", "Utility.batch_all", "Utility.force_batch"]);

export function analyzeTransaction(calls: DecodedCall[], ctx: AnalysisContext): Analysis {
  const findings: Finding[] = [];
  const effects: Effect[] = [];
  const add = (f: Finding) => findings.push(f);

  if (ctx.chain.genesisHash.toLowerCase() !== ctx.expected.genesisHash.toLowerCase())
    add({
      code: "WRONG_CHAIN",
      severity: "block",
      message: "The wallet is connected to a different chain than the plan.",
    });
  if (
    ctx.chain.specName !== ctx.expected.specName ||
    ctx.chain.specVersion !== ctx.expected.specVersion
  )
    add({
      code: "RUNTIME_MISMATCH",
      severity: "block",
      message: `Runtime ${ctx.chain.specName}/${ctx.chain.specVersion} differs from the reviewed ${ctx.expected.specName}/${ctx.expected.specVersion}.`,
    });

  const visit = (list: DecodedCall[], prefix: string, depth: number) => {
    if (depth > 2) {
      add({
        code: "NESTING_TOO_DEEP",
        severity: "block",
        message: "Batches nested more than two levels are not reviewed.",
        callPath: prefix,
      });
      return;
    }
    list.forEach((c, i) => {
      const name = `${c.pallet}.${c.method}`;
      const path = `${prefix}${i}:${name}`;
      if (BATCH.has(name)) {
        visit((c.args.calls as DecodedCall[]) ?? [], `${path}/`, depth + 1);
        return;
      }
      const interp = INTERPRETERS[name];
      if (!interp) {
        add({
          code: "UNSUPPORTED_CALL",
          severity: "block",
          message: `${name} is not a call Shield can explain.`,
          callPath: path,
        });
        return;
      }
      let e: Effect;
      try {
        e = interp(c.args, ctx.signer);
      } catch (err) {
        add({
          code: "UNSUPPORTED_CALL",
          severity: "block",
          message: `${name}: ${(err as Error).message}`,
          callPath: path,
        });
        return;
      }
      effects.push(e);
      for (const r of e.recipients)
        if (r !== ctx.signer && !(ctx.allow.recipients ?? []).includes(r))
          add({
            code: "UNAUTHORIZED_RECIPIENT",
            severity: "block",
            message: `Funds would go to ${r}, which is not you or an approved recipient.`,
            callPath: path,
          });
      for (const ap of e.approvals) {
        const limit = ctx.unlimitedThreshold ?? 2n ** 127n;
        if (ap.amount >= limit)
          add({
            code: "UNLIMITED_APPROVAL",
            severity: ctx.allowUnlimitedApproval ? "warning" : "block",
            message: `Unlimited allowance on ${ap.asset} for ${ap.delegate}.`,
            callPath: path,
          });
        if (!(ctx.allow.delegates ?? []).includes(ap.delegate))
          add({
            code: "UNKNOWN_DELEGATE",
            severity: "warning",
            message: `${ap.delegate} is not a known spender.`,
            callPath: path,
          });
      }
      for (const k of e.contracts)
        if (!(ctx.allow.contracts ?? []).map((x) => x.toLowerCase()).includes(k))
          add({
            code: "UNKNOWN_CONTRACT",
            severity: "warning",
            message: `Contract ${k} is not on the reviewed list.`,
            callPath: path,
          });
      if (
        name === "AssetConversion.swap_exact_tokens_for_tokens" &&
        e.minReceives.every((m) => m.amount === 0n)
      )
        add({
          code: "NO_MINIMUM_RECEIVED",
          severity: "block",
          message: "The swap accepts any output (minimum received is zero).",
          callPath: path,
        });
    });
  };
  visit(calls, "", 0);

  const spends: Record<string, bigint> = {};
  for (const e of effects)
    for (const s of e.spends) spends[s.asset] = (spends[s.asset] ?? 0n) + s.amount;
  const needs = { ...spends, native: (spends.native ?? 0n) + ctx.fee.estimate };
  for (const [asset, amount] of Object.entries(needs)) {
    const have = ctx.balances[asset];
    if (have === undefined || have < amount)
      add({
        code: "INSUFFICIENT_BALANCE",
        severity: "block",
        message: `Needs ${amount} of ${asset}${asset === "native" ? " including fees" : ""}; ${have === undefined ? "balance unknown" : `have ${have}`}.`,
      });
  }
  for (const [asset, amount] of Object.entries(spends)) {
    const lim = ctx.spendLimits?.[asset];
    if (lim !== undefined && amount > lim)
      add({
        code: "SPEND_ABOVE_LIMIT",
        severity: "block",
        message: `Spends ${amount} of ${asset}; approved limit is ${lim}.`,
      });
  }
  if (ctx.fee.estimate > ctx.fee.limit)
    add({
      code: "FEE_ABOVE_LIMIT",
      severity: "block",
      message: `Fee ${ctx.fee.estimate} exceeds the limit ${ctx.fee.limit}.`,
    });
  if (
    ctx.fee.previousEstimate !== undefined &&
    ctx.fee.previousEstimate > 0n &&
    ctx.fee.estimate > ctx.fee.previousEstimate * 2n
  )
    add({
      code: "FEE_SPIKE",
      severity: "warning",
      message: `Fee rose from ${ctx.fee.previousEstimate} to ${ctx.fee.estimate} since review.`,
    });
  if (ctx.quote && ctx.nowSeconds - ctx.quote.observedAt > ctx.quote.maxAgeSeconds)
    add({
      code: "STALE_QUOTE",
      severity: "block",
      message: `Quote is ${ctx.nowSeconds - ctx.quote.observedAt}s old (limit ${ctx.quote.maxAgeSeconds}s).`,
    });

  const decision = findings.some((f) => f.severity === "block")
    ? "block"
    : findings.some((f) => f.severity === "warning")
      ? "warn"
      : "allow";
  return {
    decision,
    findings,
    effects,
    totals: { spends, fee: ctx.fee.estimate },
    disclaimer:
      "Only the listed checks were performed. Passing them, or a successful simulation, does not guarantee safety.",
  };
}
