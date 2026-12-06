/**
 * Financial Engine execution pipeline. Each stage is an injected, deterministic function so the
 * existing SEAM kernel (compiler, policy, chain, receipt verifier) can be plugged in unchanged.
 * The pipeline itself enforces ordering, mandatory revalidation before signing, spend caps,
 * idempotency and honest terminal states: a step that cannot be verified ends UNVERIFIED, never
 * SUCCEEDED.
 */
import {
  approve,
  planDigest,
  revalidateApproval,
  type Approval,
  type ApprovalProblem,
  type ExecutionPlan,
} from "./binding.js";
import { SpendLedger } from "./ledger.js";
import { intentActive, intentDigest, validateIntent, type FinancialIntent } from "./schema.js";

export type PipelineState =
  | "RECEIVED"
  | "VALIDATED"
  | "PLANNED"
  | "SIMULATED"
  | "POLICY_PASSED"
  | "AWAITING_AUTHORIZATION"
  | "AUTHORIZED"
  | "REVALIDATED"
  | "SUBMITTED"
  | "FINALIZED"
  | "SUCCEEDED"
  | "UNVERIFIED"
  | "BLOCKED"
  | "FAILED";

export interface SimulationResult {
  ok: boolean;
  feeTotal: bigint;
  notes: string[];
}

export interface PolicyResult {
  allowed: boolean;
  reasons: string[];
}

export interface SubmissionResult {
  txHashes: string[];
}

export interface FinalityResult {
  finalized: boolean;
  blockHashes: string[];
}

export interface VerificationResult {
  verdict: "verified" | "failed" | "unknown";
  details: string[];
}

export interface LiveContext {
  network: string;
  runtimeSpecVersion: number;
  feeTotal: bigint;
}

export interface PipelineStages {
  plan(intent: FinancialIntent, digest: string): Promise<ExecutionPlan>;
  simulate(plan: ExecutionPlan): Promise<SimulationResult>;
  policy(
    intent: FinancialIntent,
    plan: ExecutionPlan,
    sim: SimulationResult,
  ): Promise<PolicyResult>;
  /** Fresh chain context read immediately before signing. */
  live(plan: ExecutionPlan): Promise<LiveContext>;
  /** Hands the exact plan to the user's wallet or a bounded session key; never raw AI calldata. */
  submit(plan: ExecutionPlan, approval: Approval): Promise<SubmissionResult>;
  finality(sub: SubmissionResult): Promise<FinalityResult>;
  verify(plan: ExecutionPlan, sub: SubmissionResult): Promise<VerificationResult>;
}

export interface PipelineEvent {
  state: PipelineState;
  at: number;
  detail?: string;
}

export interface PipelineRun {
  runId: string;
  state: PipelineState;
  intentDigest?: string;
  plan?: ExecutionPlan;
  planDigest?: string;
  approval?: Approval;
  submission?: SubmissionResult;
  verification?: VerificationResult;
  problems: string[];
  events: PipelineEvent[];
}

export type Authorizer = (plan: ExecutionPlan, intent: FinancialIntent) => Promise<Approval | null>;

export interface PipelineOptions {
  stages: PipelineStages;
  ledger: SpendLedger;
  now: () => number;
  /** Seconds an approval stays valid. */
  approvalTtlSeconds?: number;
  maxQuoteAgeSeconds?: number;
}

export class FinancialEngine {
  constructor(private readonly o: PipelineOptions) {}

  /** Make the approval object a wallet UI would sign off on. */
  approvalFor(plan: ExecutionPlan, approvedBy: string): Approval {
    return approve(
      plan,
      approvedBy,
      this.o.now(),
      this.o.approvalTtlSeconds ?? 300,
      this.o.maxQuoteAgeSeconds ?? 60,
    );
  }

  async run(runId: string, input: unknown, authorize: Authorizer): Promise<PipelineRun> {
    const run: PipelineRun = { runId, state: "RECEIVED", problems: [], events: [] };
    const to = (state: PipelineState, detail?: string) => {
      run.state = state;
      run.events.push({ state, at: this.o.now(), detail });
    };
    const stop = (state: "BLOCKED" | "FAILED", problems: string[]) => {
      run.problems.push(...problems);
      to(state, problems.join("; "));
      return run;
    };
    to("RECEIVED");

    const v = validateIntent(input);
    if (!v.ok || !v.intent)
      return stop(
        "BLOCKED",
        v.errors.map((e) => `${e.path}: ${e.message}`),
      );
    const intent = v.intent;
    const active = intentActive(intent, this.o.now());
    if (!active.active) return stop("BLOCKED", [`intent ${active.reason}`]);
    run.intentDigest = intentDigest(intent);
    to("VALIDATED");

    let plan: ExecutionPlan;
    try {
      plan = await this.o.stages.plan(intent, run.intentDigest);
    } catch (e) {
      return stop("FAILED", [`planning failed: ${(e as Error).message}`]);
    }
    if (plan.intentDigest !== run.intentDigest)
      return stop("BLOCKED", ["plan is not bound to this intent"]);
    if (plan.steps.length === 0) return stop("BLOCKED", ["plan has no steps"]);
    const unknownProtocol = plan.steps.find((s) => !intent.allowedProtocols.includes(s.protocol));
    if (unknownProtocol)
      return stop("BLOCKED", [`protocol ${unknownProtocol.protocol} is not allowed by the intent`]);
    const totalSpend = BigInt(plan.material.totalSpend);
    const stepSpend = plan.steps.reduce((a, s) => a + BigInt(s.spendAmount), 0n);
    if (stepSpend !== totalSpend)
      return stop("BLOCKED", ["plan total spend does not match its steps"]);
    run.plan = plan;
    run.planDigest = planDigest(plan);
    to("PLANNED");

    const sim = await this.o.stages
      .simulate(plan)
      .catch((e: Error) => ({ ok: false, feeTotal: 0n, notes: [e.message] }));
    if (!sim.ok) return stop("BLOCKED", [`simulation failed: ${sim.notes.join(", ")}`]);
    if (sim.feeTotal > BigInt(plan.material.maxFeeTotal))
      return stop("BLOCKED", ["simulated fees exceed plan limit"]);
    to("SIMULATED", sim.notes.join("; ") || undefined);

    const pol = await this.o.stages.policy(intent, plan, sim);
    if (!pol.allowed)
      return stop(
        "BLOCKED",
        pol.reasons.map((r) => `policy: ${r}`),
      );
    to("POLICY_PASSED");

    if (intent.authorization === "read-only" || intent.authorization === "planning") {
      run.problems.push(`authorization mode ${intent.authorization} never signs`);
      to("BLOCKED", `authorization mode ${intent.authorization} never signs`);
      return run;
    }

    to("AWAITING_AUTHORIZATION");
    const approval = await authorize(plan, intent);
    if (!approval) return stop("BLOCKED", ["user declined"]);
    run.approval = approval;
    to("AUTHORIZED");

    const live = await this.o.stages.live(plan);
    const problems: ApprovalProblem[] = revalidateApproval(approval, {
      plan,
      intentDigest: run.intentDigest,
      liveNetwork: live.network,
      liveRuntimeSpecVersion: live.runtimeSpecVersion,
      liveFeeTotal: live.feeTotal,
      nowSeconds: this.o.now(),
    });
    if (problems.length) return stop("BLOCKED", problems);
    const reservation = this.o.ledger.reserve(
      intent,
      `${intent.strategyId}:${runId}`,
      totalSpend,
      this.o.now(),
    );
    if (!reservation.ok)
      return stop("BLOCKED", [`spend limit: ${reservation.reason} (${reservation.detail})`]);
    if (reservation.duplicate)
      return stop("BLOCKED", ["duplicate run: this execution was already reserved"]);
    to("REVALIDATED");

    let sub: SubmissionResult;
    try {
      sub = await this.o.stages.submit(plan, approval);
    } catch (e) {
      // Nothing reached the chain: free the reservation.
      this.o.ledger.release(reservation.record.idempotencyKey);
      return stop("FAILED", [`submission failed: ${(e as Error).message}`]);
    }
    this.o.ledger.commit(reservation.record.idempotencyKey);
    run.submission = sub;
    to("SUBMITTED", sub.txHashes.join(","));

    const fin = await this.o.stages.finality(sub);
    if (!fin.finalized) {
      run.problems.push("not finalized");
      to("UNVERIFIED", "submitted but finality not observed");
      return run;
    }
    to("FINALIZED");

    const ver = await this.o.stages.verify(plan, sub);
    run.verification = ver;
    if (ver.verdict === "verified") to("SUCCEEDED");
    else if (ver.verdict === "failed") return stop("FAILED", ver.details);
    else {
      run.problems.push(...ver.details);
      to("UNVERIFIED", ver.details.join("; "));
    }
    return run;
  }
}
