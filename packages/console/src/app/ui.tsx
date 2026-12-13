// SEAM design-system primitives for the consumer app. Plain React + CSS variables (app.css); no UI framework.
import { useEffect, useId, useRef, type ReactNode } from "react";
import { STATUS_LABEL, type ModuleStatus } from "./modules";
import { short } from "./format";
import type { UnsignedStep } from "./api";

export function Card({
  title,
  children,
  testId,
  actions,
  sub,
  className,
}: {
  title?: ReactNode;
  children: ReactNode;
  testId?: string;
  actions?: ReactNode;
  sub?: ReactNode;
  className?: string;
}) {
  const id = useId();
  return (
    <section
      className={`card${className ? ` ${className}` : ""}`}
      data-testid={testId}
      aria-labelledby={title ? id : undefined}
    >
      {(title || actions) && (
        <header className="card-head">
          <div>
            {title && <h2 id={id}>{title}</h2>}
            {sub && <p className="sub">{sub}</p>}
          </div>
          {actions && <div className="card-actions">{actions}</div>}
        </header>
      )}
      {children}
    </section>
  );
}

export function PageHead({
  title,
  status,
  children,
}: {
  title: string;
  status?: ModuleStatus;
  children?: ReactNode;
}) {
  return (
    <div className="page-head">
      <div className="page-title">
        <h1>{title}</h1>
        {status && <StatusBadge status={status} />}
      </div>
      {children && <p className="lede">{children}</p>}
    </div>
  );
}

export function StatusBadge({ status }: { status: ModuleStatus }) {
  return (
    <span className={`badge badge-${status}`} data-status={status}>
      {STATUS_LABEL[status]}
    </span>
  );
}

export function Stat({
  label,
  value,
  hint,
  testId,
}: {
  label: string;
  value: ReactNode;
  hint?: ReactNode;
  testId?: string;
}) {
  return (
    <div className="stat">
      <div className="stat-label">{label}</div>
      <div className="stat-value" data-testid={testId}>
        {value}
      </div>
      {hint && <div className="stat-hint">{hint}</div>}
    </div>
  );
}

export function Err({ e, retry }: { e?: string; retry?: () => void }) {
  return e ? (
    <div className="error" role="alert">
      <span>{e}</span>
      {retry && (
        <button type="button" className="btn ghost sm" onClick={retry}>
          Retry
        </button>
      )}
    </div>
  ) : null;
}

export function Loading({ label }: { label: string }) {
  return (
    <div className="loading" role="status" aria-live="polite">
      <span className="spinner" aria-hidden="true" />
      {label}
    </div>
  );
}

export function Skeleton({ rows = 3 }: { rows?: number }) {
  return (
    <div className="skeleton" aria-hidden="true">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="sk-row" style={{ width: `${90 - i * 12}%` }} />
      ))}
    </div>
  );
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <p className="empty-title">{title}</p>
      {children && <div className="empty-body">{children}</div>}
    </div>
  );
}

export function Notice({
  tone = "info",
  children,
}: {
  tone?: "info" | "warn" | "danger" | "ok";
  children: ReactNode;
}) {
  return <div className={`notice notice-${tone}`}>{children}</div>;
}

export function Provenance({ children }: { children: ReactNode }) {
  return <p className="provenance">{children}</p>;
}

export function Steps({ steps }: { steps: (UnsignedStep & { storageDepositTpot?: string })[] }) {
  return (
    <div className="steps" data-testid="unsigned-steps">
      <Notice tone="warn">
        Unsigned. Review each call in your wallet before signing. SEAM never signs for you.
      </Notice>
      <ol>
        {steps.map((s, i) => (
          <li key={i}>
            <b>{s.what}</b>
            <code title={s.data}>
              to {short(s.to)} · {s.data.slice(0, 10)}… ({(s.data.length - 2) / 2} bytes)
            </code>
            {s.storageDepositTpot && (
              <small>Storage deposit ≈ {s.storageDepositTpot} tPOT (held by the chain)</small>
            )}
          </li>
        ))}
      </ol>
    </div>
  );
}

/** Accessible modal dialog: focus trapped on open, Escape closes, focus returns to the opener. */
export function Dialog({
  open,
  onClose,
  title,
  children,
  wide,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  wide?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  }, [onClose]);
  const id = useId();
  useEffect(() => {
    if (!open) return;
    const prev = document.activeElement as HTMLElement | null;
    const el = ref.current;
    const focusables = () =>
      Array.from(
        el?.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])',
        ) ?? [],
      );
    (el?.querySelector<HTMLElement>("[data-autofocus]") ?? focusables()[0] ?? el)?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close.current();
      } else if (e.key === "Tab") {
        const f = focusables();
        if (!f.length) return;
        const first = f[0]!;
        const last = f[f.length - 1]!;
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      prev?.focus?.();
    };
  }, [open]);
  if (!open) return null;
  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        className={`dialog${wide ? " wide" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={id}
        ref={ref}
        tabIndex={-1}
      >
        <header className="dialog-head">
          <h2 id={id}>{title}</h2>
          <button type="button" className="btn ghost icon" aria-label="Close" onClick={onClose}>
            <Icon name="close" />
          </button>
        </header>
        {children}
      </div>
    </div>
  );
}

const PATHS: Record<string, string> = {
  overview: "M3 12l9-8 9 8M5 10v10h5v-6h4v6h5V10",
  shield: "M12 3l8 3v6c0 4.5-3.4 8.3-8 9-4.6-.7-8-4.5-8-9V6l8-3zM9 12l2 2 4-4",
  portfolio: "M4 7h16v12H4zM8 7V5h8v2M4 12h16",
  markets: "M4 19V5M4 19h16M8 15l3-4 3 2 5-6",
  swap: "M3 7h17l-4-4M21 17H4l4 4",
  liquidity: "M12 3s6 7 6 11a6 6 0 01-12 0c0-4 6-11 6-11z",
  credit: "M3 7h18v10H3zM3 11h18M7 15h3",
  strategies: "M4 18l5-6 4 3 7-9M15 6h5v5",
  agent: "M5 5h14v10H9l-4 4zM9 10h.01M12 10h.01M15 10h.01",
  earn: "M4 20h16M12 20v-7C7 13 4 10 4 6c4 0 8 2 8 7ZM12 14C12 7 15 4 21 4c0 6-4 10-9 10Z",
  lending: "M4 10l8-5 8 5M6 10v8M10 10v8M14 10v8M18 10v8M4 20h16",
  rwa: "M4 20V9l8-5 8 5v11M9 20v-6h6v6",
  bridge: "M3 16c3-6 15-6 18 0M3 16v3M21 16v3M8 12v7M16 12v7",
  perps: "M4 17l5-5 4 4 7-8M4 7h4M6 5v4",
  settings:
    "M12 9a3 3 0 100 6 3 3 0 000-6zM19 12l2-1-1-3-2 .5-1.5-1.5.5-2-3-1-1 2h-2l-1-2-3 1 .5 2L6 7.5 4 7 3 10l2 1v2l-2 1 1 3 2-.5 1.5 1.5-.5 2 3 1 1-2h2l1 2 3-1-.5-2 1.5-1.5 2 .5 1-3-2-1z",
  activity: "M6 8a6 6 0 0112 0c0 7 3 9 3 9H3s3-2 3-9M10 21a2 2 0 004 0",
  arrow: "M4 12h16M14 6l6 6-6 6",
  feedback: "M4 4h16v13H9l-5 4zM8 9h8M8 12h5",
  close: "M6 6l12 12M18 6L6 18",
  search: "M11 4a7 7 0 100 14 7 7 0 000-14zM21 21l-5-5",
  menu: "M4 6h16M4 12h16M4 18h16",
  sun: "M12 7a5 5 0 100 10 5 5 0 000-10zM12 1v3M12 20v3M4 12H1M23 12h-3M5 5l2 2M17 17l2 2M5 19l2-2M17 7l2-2",
  moon: "M20 14A8 8 0 0110 4a8 8 0 1010 10z",
  wallet: "M3 7h16v12H3zM3 7l12-4v4M16 13h2",
  lock: "M6 11h12v9H6zM8 11V8a4 4 0 018 0v3",
  external: "M14 4h6v6M20 4l-9 9M18 14v6H4V6h6",
};
export function Icon({ name, size = 18 }: { name: string; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d={PATHS[name] ?? PATHS.overview} />
    </svg>
  );
}

/** Horizontal allocation bar. Shares are integers (basis points) so nothing is rounded twice. */
export function AllocationBar({ parts }: { parts: { label: string; bps: number }[] }) {
  const total = parts.reduce((s, p) => s + p.bps, 0) || 1;
  return (
    <div className="alloc">
      <div
        className="alloc-bar"
        role="img"
        aria-label={parts.map((p) => `${p.label} ${(p.bps / 100).toFixed(1)}%`).join(", ")}
      >
        {parts.map((p, i) => (
          <span
            key={p.label}
            className={`seg seg-${i % 6}`}
            style={{ width: `${(p.bps / total) * 100}%` }}
          />
        ))}
      </div>
      <ul className="alloc-legend">
        {parts.map((p, i) => (
          <li key={p.label}>
            <span className={`dot seg-${i % 6}`} aria-hidden="true" />
            {p.label} <b>{(p.bps / 100).toFixed(1)}%</b>
          </li>
        ))}
      </ul>
    </div>
  );
}
