import { createContext, useContext, useState, type ReactNode } from "react";
import type { EarnSubmission } from "./earn";

export type RevokeResult = Pick<EarnSubmission, "hash" | "status">;

interface Submissions {
  earn?: EarnSubmission;
  revoke?: RevokeResult;
  setEarn: (receipt: EarnSubmission) => void;
  setRevoke: (receipt: RevokeResult) => void;
}

const Context = createContext<Submissions | null>(null);

// Key this provider by the signed-in account, above page navigation. A late response after
// sign-out can only update the discarded provider. No signatures or payloads are stored.
export function SubmissionProvider({ children }: { children: ReactNode }) {
  const [earn, setEarn] = useState<EarnSubmission>();
  const [revoke, setRevoke] = useState<RevokeResult>();
  return (
    <Context.Provider value={{ earn, revoke, setEarn, setRevoke }}>{children}</Context.Provider>
  );
}

export function useSubmissions() {
  const context = useContext(Context);
  if (!context) throw new Error("Missing submission provider");
  return context;
}
