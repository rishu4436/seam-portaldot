import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { errText } from "./ctx";

/** Keep the previous result during a refresh, but never carry it across accounts or a failed read. */
export function useAsync<T>(fn: () => Promise<T>, deps: unknown[], enabled = true) {
  // The caller supplies the read's inputs. The inline function itself changes on every render.
  const read = useCallback(fn, deps);
  const scope = useMemo(() => ({ read, enabled }), [read, enabled]);
  const [state, setState] = useState<{
    scope: typeof scope;
    loading: boolean;
    data?: T;
    error?: string;
  }>();
  const active = useRef<{ scope: typeof scope } | null>(null);
  const load = useCallback(async () => {
    const request = { scope };
    active.current = request;
    try {
      const data = await scope.read();
      if (active.current === request) setState({ scope, data, loading: false });
    } catch (e) {
      if (active.current === request) setState({ scope, error: errText(e), loading: false });
    }
  }, [scope]);
  useEffect(() => {
    if (scope.enabled) void load();
    return () => {
      active.current = null;
    };
  }, [load, scope]);
  const reload = useCallback(() => {
    // An old timer can call reload after a wallet switch or after leaving the page.
    if (active.current?.scope !== scope) return;
    setState((prev) => ({
      scope,
      loading: true,
      data: prev?.scope === scope ? prev.data : undefined,
    }));
    void load();
  }, [load, scope]);
  const setData = useCallback(
    (data: T) => {
      if (active.current?.scope !== scope) return;
      active.current = { scope };
      setState({ scope, data, loading: false });
    },
    [scope],
  );
  // Hide old data on the first render of a new scope, before the effect starts its read.
  const current = state?.scope === scope ? state : undefined;
  return {
    data: current?.data,
    error: current?.error,
    loading: current?.loading ?? enabled,
    reload,
    setData,
  };
}
