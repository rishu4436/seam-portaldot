// Fail-closed page for modules without verified infrastructure. No actions, no numbers that could be mistaken for live.
import { useApp } from "../ctx";
import type { ModuleInfo } from "../modules";
import { Card, Icon, PageHead } from "../ui";

export function Unavailable({ m }: { m: ModuleInfo }) {
  const { go } = useApp();
  return (
    <>
      <PageHead title={m.label} status="blocked">
        {m.summary}
      </PageHead>
      <Card testId="unavailable" className="blocked">
        <div className="blocked-head">
          <span className="lock-badge" aria-hidden="true">
            <Icon name="lock" size={22} />
          </span>
          <div>
            <h2>Not available yet</h2>
            <p>{m.blocker}</p>
          </div>
        </div>
        {m.unblock && (
          <>
            <h3>What would make it available</h3>
            <ul className="checklist">
              {m.unblock.map((u) => (
                <li key={u}>{u}</li>
              ))}
            </ul>
          </>
        )}
        <p className="hint">
          SEAM keeps this module switched off rather than showing simulated products as live. It is
          turned on only with testnet evidence.
        </p>
        {m.id === "lending" && (
          <button className="btn" onClick={() => go("credit")}>
            Use peer-to-peer Credit instead
          </button>
        )}
      </Card>
    </>
  );
}
