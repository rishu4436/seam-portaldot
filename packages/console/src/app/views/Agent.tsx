import { useEffect, useRef, useState } from "react";
import { api, type AgentAnswer, type AgentMode } from "../api";
import { errText, useApp } from "../ctx";
import { Card, Err, Notice, PageHead, Steps } from "../ui";
import { SignInPrompt } from "./Portfolio";

const EXAMPLES = [
  "How is my portfolio today?",
  "What if DUCAT falls 20%?",
  "Which positions are at risk?",
  "Compare borrowing options",
  "Why did DUCAT decline?",
  "What do you remember about me?",
];
const MODES: [AgentMode, string, string][] = [
  ["read-only", "Read-only", "Answers only. Never prepares transactions."],
  ["planning", "Planning", "Drafts plans, no transaction data."],
  [
    "explicit-approval",
    "Explicit approval",
    "May prepare unsigned steps for you to review and sign.",
  ],
];

export function Agent() {
  const { user, pro } = useApp();
  const [q, setQ] = useState("");
  const [mode, setMode] = useState<AgentMode>("read-only");
  const [thread, setThread] = useState<{ q: string; a?: AgentAnswer; e?: string }[]>([]);
  const [busy, setBusy] = useState(false);
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Chrome may return a Promise here; an effect must return nothing.
    void end.current?.scrollIntoView?.({ block: "nearest" });
  }, [thread]);
  if (!user)
    return (
      <>
        <PageHead title="SEAM Agent" status="read-only">
          Ask about your portfolio, loans and strategies. Answers come from deterministic SEAM
          tools.
        </PageHead>
        <SignInPrompt what="the agent" />
      </>
    );
  const ask = async (question: string) => {
    setBusy(true);
    setThread((t) => [...t, { q: question }]);
    try {
      const a = (await api.ask(question, mode)).answer;
      setThread((t) => t.map((x, i) => (i === t.length - 1 ? { ...x, a } : x)));
    } catch (x) {
      const e = errText(x);
      setThread((t) => t.map((y, i) => (i === t.length - 1 ? { ...y, e } : y)));
    } finally {
      setBusy(false);
    }
  };
  const last = thread.length - 1;
  return (
    <>
      <PageHead title="SEAM Agent" status="read-only">
        Every number comes from SEAM's tools and the chain, never from a language model. The agent
        cannot sign, move funds or change settings.
      </PageHead>
      <Card testId="agent" className="chat">
        <div className="chat-log" aria-live="polite">
          {!thread.length && (
            <div className="chat-empty">
              <p>Try one of these:</p>
            </div>
          )}
          {thread.map((t, i) => (
            <div key={i} className="turn">
              <div className="bubble me">{t.q}</div>
              {t.e && <Err e={t.e} />}
              {!t.a && !t.e && <div className="bubble bot typing">Thinking…</div>}
              {t.a && (
                <div className="bubble bot answer" data-testid={i === last ? "answer" : undefined}>
                  <h3>{t.a.title}</h3>
                  {t.a.blocked && <Notice tone="warn">{t.a.blocked}</Notice>}
                  {t.a.unavailable && <Notice tone="info">{t.a.unavailable}</Notice>}
                  <ul>
                    {t.a.lines.map((l, j) => (
                      <li key={j}>{l}</li>
                    ))}
                  </ul>
                  {t.a.warnings.map((w, j) => (
                    <Notice tone="warn" key={j}>
                      {w}
                    </Notice>
                  ))}
                  {t.a.notes.map((n, j) => (
                    <p className="hint" key={j}>
                      {n}
                    </p>
                  ))}
                  {t.a.unsignedSteps && i === last && <Steps steps={t.a.unsignedSteps} />}
                  <p className="provenance">
                    Answered by {t.a.tool ?? "no tool"}
                    {pro && ` · router ${t.a.router}`} · mode {t.a.mode}
                  </p>
                </div>
              )}
            </div>
          ))}
          <div ref={end} />
        </div>
        <div className="chips">
          {EXAMPLES.map((x) => (
            <button
              key={x}
              type="button"
              className="chip-btn"
              disabled={busy}
              onClick={() => (setQ(x), void ask(x))}
            >
              {x}
            </button>
          ))}
        </div>
        <form
          className="composer"
          onSubmit={(ev) => {
            ev.preventDefault();
            if (q.trim().length >= 2) {
              void ask(q.trim());
              setQ("");
            }
          }}
        >
          <input
            className="input"
            aria-label="Question"
            value={q}
            maxLength={1000}
            onChange={(ev) => setQ(ev.target.value)}
            placeholder="Ask about your portfolio, loans or strategies"
          />
          <select
            className="input"
            aria-label="Mode"
            value={mode}
            title={MODES.find((m) => m[0] === mode)?.[2]}
            onChange={(ev) => setMode(ev.target.value as AgentMode)}
          >
            {MODES.map(([k, label]) => (
              <option key={k} value={k}>
                {label}
              </option>
            ))}
          </select>
          <button className="btn primary" disabled={busy}>
            Ask
          </button>
        </form>
        <p className="hint">{MODES.find((m) => m[0] === mode)?.[2]}</p>
      </Card>
    </>
  );
}
