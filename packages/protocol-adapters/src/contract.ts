/**
 * Adapter contract checks shared by every adapter's test suite. They assert behavior that the
 * rest of SEAM relies on: declared capabilities match behavior, unsupported calls fail with the
 * "unsupported" class, quotes carry expiry and a bound plan, and expired quotes cannot be built.
 */
import {
  AdapterError,
  CAPABILITIES,
  CAPABILITY_STATES,
  type ProtocolAdapter,
  type QuoteRequest,
} from "./types.js";

export interface ContractCheck {
  name: string;
  ok: boolean;
  detail?: string;
}

export async function runAdapterContract(
  adapter: ProtocolAdapter,
  quoteReq?: QuoteRequest,
): Promise<ContractCheck[]> {
  const checks: ContractCheck[] = [];
  const caps = adapter.getCapabilities();
  checks.push({
    name: "capabilities use known names and states",
    ok: Object.entries(caps).every(
      ([k, v]) => (CAPABILITIES as readonly string[]).includes(k) && CAPABILITY_STATES.includes(v!),
    ),
  });
  checks.push({
    name: "descriptor names network and targets",
    ok: !!adapter.descriptor.network && adapter.descriptor.targets.length > 0,
  });
  if (!caps.getPositions || caps.getPositions === "UNKNOWN") {
    try {
      await adapter.getPositions("x");
      checks.push({
        name: "undeclared getPositions fails as unsupported",
        ok: false,
        detail: "returned a value",
      });
    } catch (e) {
      checks.push({
        name: "undeclared getPositions fails as unsupported",
        ok: e instanceof AdapterError && e.errorClass === "unsupported",
      });
    }
  }
  if (quoteReq) {
    const q = await adapter.getQuote(quoteReq);
    checks.push({ name: "quote has expiry after creation", ok: q.expiresAt > q.createdAt });
    checks.push({ name: "minOut <= quotedOut", ok: BigInt(q.minOut) <= BigInt(q.quotedOut) });
    checks.push({
      name: "quote is bound to a plan",
      ok: q.plan !== undefined && q.quoteId.length > 0,
    });
    try {
      await adapter.buildTransaction(q, q.expiresAt + 1);
      checks.push({ name: "expired quote cannot be built", ok: false });
    } catch (e) {
      checks.push({
        name: "expired quote cannot be built",
        ok: e instanceof AdapterError && e.errorClass === "stale",
      });
    }
    try {
      await adapter.buildTransaction({ ...q, minOut: "0" });
      checks.push({ name: "tampered quote is rejected", ok: false });
    } catch (e) {
      checks.push({
        name: "tampered quote is rejected",
        ok: e instanceof AdapterError && e.errorClass === "invalid-input",
      });
    }
  }
  return checks;
}
