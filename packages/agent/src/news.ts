/**
 * News source for the agent. Fail-closed: with no provider configured (no API key) the agent says it has no news
 * source. Headlines are untrusted third-party text: they are sanitized, shown to the user as quoted, dated,
 * attributed items, never presented as the cause of a move and never sent to a model.
 */
export interface NewsItem {
  title: string;
  source: string;
  url: string | null;
  publishedAt: number;
}
export interface NewsProvider {
  id: string;
  label: string;
  headlines(symbol: string, o: { sinceSec: number; limit: number }): Promise<NewsItem[]>;
}

/** Plain text only: no control characters, markup or link syntax; collapsed whitespace; bounded length. */
export function sanitizeHeadline(s: unknown, max = 160): string {
  if (typeof s !== "string") return "";
  const t = s
    .normalize("NFKC")
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/[<>[\]{}`|\\]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}
function safeUrl(u: unknown): string | null {
  if (typeof u !== "string") return null;
  try {
    const x = new URL(u);
    return x.protocol === "https:" && !x.username && !x.password ? x.toString() : null;
  } catch {
    return null;
  }
}

/** CryptoPanic v2 posts API (https://cryptopanic.com/developers/api/). Needs an auth token. */
export function cryptoPanic(o: {
  authToken: string;
  plan?: "developer" | "growth" | "enterprise";
  fetch?: typeof fetch;
  timeoutMs?: number;
}): NewsProvider {
  const f = o.fetch ?? fetch;
  return {
    id: "cryptopanic",
    label: "CryptoPanic",
    async headlines(symbol, { sinceSec, limit }) {
      if (!/^[A-Za-z0-9]{1,16}$/.test(symbol)) return [];
      const u = new URL(`https://cryptopanic.com/api/${o.plan ?? "developer"}/v2/posts/`);
      u.searchParams.set("auth_token", o.authToken);
      u.searchParams.set("currencies", symbol.toUpperCase());
      u.searchParams.set("kind", "news");
      u.searchParams.set("public", "true");
      const r = await f(u, { signal: AbortSignal.timeout(o.timeoutMs ?? 10_000) });
      if (!r.ok) throw new Error(`news provider HTTP ${r.status}`);
      const j = (await r.json()) as { results?: unknown[] };
      if (!Array.isArray(j.results)) throw new Error("news provider returned an unexpected shape");
      const out: NewsItem[] = [];
      for (const x of j.results as Record<string, unknown>[]) {
        const at = Date.parse(String(x?.published_at ?? "")) / 1000;
        const title = sanitizeHeadline(x?.title);
        if (!title || !Number.isFinite(at) || at < sinceSec) continue;
        const src = x?.source as { title?: unknown; domain?: unknown } | undefined;
        out.push({
          title,
          source: sanitizeHeadline(src?.domain ?? src?.title ?? "unknown", 60),
          url: safeUrl(x?.original_url ?? x?.url),
          publishedAt: Math.floor(at),
        });
      }
      return out.sort((a, b) => b.publishedAt - a.publishedAt).slice(0, limit);
    },
  };
}
