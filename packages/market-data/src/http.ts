import { ProviderError, type FetchLike } from "./types.js";

export async function getJson(
  fetchImpl: FetchLike,
  provider: string,
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<unknown> {
  let res: Awaited<ReturnType<FetchLike>>;
  try {
    res = await fetchImpl(url, { headers: { accept: "application/json", ...headers }, signal });
  } catch (e) {
    throw new ProviderError(
      `${provider} request failed: ${e instanceof Error ? e.message : String(e)}`,
      provider,
      "unavailable",
    );
  }
  if (res.status === 401)
    throw new ProviderError(`${provider} rejected the API key`, provider, "auth", 401);
  if (res.status === 403) {
    // Both providers use 403 for plan entitlement limits; this is not retryable.
    throw new ProviderError(
      `${provider} plan does not include this endpoint`,
      provider,
      "unsupported",
      403,
    );
  }
  if (res.status === 429)
    throw new ProviderError(`${provider} rate limit reached`, provider, "rate-limit", 429);
  if (res.status >= 500)
    throw new ProviderError(
      `${provider} is unavailable (${res.status})`,
      provider,
      "unavailable",
      res.status,
    );
  if (!res.ok)
    throw new ProviderError(
      `${provider} returned ${res.status}`,
      provider,
      "bad-response",
      res.status,
    );
  try {
    return await res.json();
  } catch {
    throw new ProviderError(
      `${provider} returned invalid JSON`,
      provider,
      "bad-response",
      res.status,
    );
  }
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function finiteNumber(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}
