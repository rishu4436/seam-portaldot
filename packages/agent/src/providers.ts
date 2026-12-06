/**
 * LLM providers, all optional and user-configured. They are used ONLY to route a question to one typed tool; they
 * never see portfolio data, external content or tool results, and never produce figures. Keys are passed in by the
 * caller and are never logged or echoed.
 */
export interface RouteRequest {
  system: string;
  user: string;
}
export interface LlmProvider {
  readonly id: string;
  route(r: RouteRequest): Promise<string>;
}
export type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

const timeout = (ms: number) => AbortSignal.timeout(ms);
async function json(res: Response, who: string): Promise<unknown> {
  if (!res.ok) throw new Error(`${who} HTTP ${res.status}`);
  return res.json();
}

/** OpenAI Chat Completions shape: OpenAI, xAI Grok, and local OpenAI-compatible servers (Ollama, LM Studio, vLLM). */
export function openAiCompatible(o: {
  id?: string;
  baseUrl: string;
  model: string;
  apiKey?: string;
  fetch?: FetchFn;
  timeoutMs?: number;
}): LlmProvider {
  const f = o.fetch ?? (fetch as FetchFn);
  return {
    id: o.id ?? `openai-compatible:${o.model}`,
    async route(r) {
      const res = await f(`${o.baseUrl.replace(/\/$/, "")}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(o.apiKey ? { authorization: `Bearer ${o.apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: o.model,
          temperature: 0,
          max_tokens: 300,
          messages: [
            { role: "system", content: r.system },
            { role: "user", content: r.user },
          ],
        }),
        signal: timeout(o.timeoutMs ?? 20_000),
      });
      const j = (await json(res, "provider")) as { choices?: { message?: { content?: string } }[] };
      return j.choices?.[0]?.message?.content ?? "";
    },
  };
}

export const providerPresets = {
  openai: (apiKey: string, model = "gpt-4o-mini", fetchFn?: FetchFn) =>
    openAiCompatible({
      id: `openai:${model}`,
      baseUrl: "https://api.openai.com/v1",
      model,
      apiKey,
      fetch: fetchFn,
    }),
  grok: (apiKey: string, model = "grok-3-mini", fetchFn?: FetchFn) =>
    openAiCompatible({
      id: `xai:${model}`,
      baseUrl: "https://api.x.ai/v1",
      model,
      apiKey,
      fetch: fetchFn,
    }),
  local: (baseUrl = "http://127.0.0.1:11434/v1", model = "llama3.1", fetchFn?: FetchFn) =>
    openAiCompatible({ id: `local:${model}`, baseUrl, model, fetch: fetchFn }),
};

export function anthropic(o: {
  apiKey: string;
  model: string;
  fetch?: FetchFn;
  timeoutMs?: number;
}): LlmProvider {
  const f = o.fetch ?? (fetch as FetchFn);
  return {
    id: `anthropic:${o.model}`,
    async route(r) {
      const res = await f("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": o.apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: o.model,
          max_tokens: 300,
          temperature: 0,
          system: r.system,
          messages: [{ role: "user", content: r.user }],
        }),
        signal: timeout(o.timeoutMs ?? 20_000),
      });
      const j = (await json(res, "provider")) as { content?: { type?: string; text?: string }[] };
      return j.content?.find((c) => c.type === "text")?.text ?? "";
    },
  };
}

export function gemini(o: {
  apiKey: string;
  model: string;
  fetch?: FetchFn;
  timeoutMs?: number;
}): LlmProvider {
  const f = o.fetch ?? (fetch as FetchFn);
  return {
    id: `gemini:${o.model}`,
    async route(r) {
      const res = await f(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(o.model)}:generateContent`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": o.apiKey },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: r.system }] },
            contents: [{ role: "user", parts: [{ text: r.user }] }],
            generationConfig: { temperature: 0, maxOutputTokens: 300 },
          }),
          signal: timeout(o.timeoutMs ?? 20_000),
        },
      );
      const j = (await json(res, "provider")) as {
        candidates?: { content?: { parts?: { text?: string }[] } }[];
      };
      return j.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
    },
  };
}
