import { useCallback, useEffect, useRef, useState } from "react";
import { errText } from "./ctx";

/** Runs an async read, tracking loading/error, ignoring results from stale runs. `enabled=false` skips the read. */
export function useAsync<T>(fn: () => Promise<T>, deps: unknown[], enabled = true) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(enabled);
  const run = useRef(0);
  // The caller lists the read's inputs in `deps` (like useEffect); `fn` itself changes every render.
  const f = useCallback(fn, deps);
  const reload = useCallback(() => {
    if (!enabled) return;
    const n = ++run.current;
    setLoading(true);
    setError(undefined);
    f().then(
      (d) => {
        if (n !== run.current) return;
        setData(d);
        setLoading(false);
      },
      (e) => {
        if (n !== run.current) return;
        setError(errText(e));
        setLoading(false);
      },
    );
  }, [f, enabled]);
  useEffect(() => {
    if (enabled) reload();
    else {
      setData(undefined);
      setLoading(false);
    }
  }, [reload, enabled]);
  return { data, error, loading, reload, setData };
}
