import type { DevTaskCandidate } from "@rakazo/contracts";
import type { Branches } from "./workspace-accept-git.js";
import { readAcceptedBranch } from "./workspace-accept-git.js";

export function readCandidateAcceptance(
  branches: Branches,
  row: {
    acceptedRef: string | null;
    acceptedCommit: string | null;
    acceptedAt: Date | null;
  },
): Pick<DevTaskCandidate, "acceptedRef" | "acceptedCommit" | "acceptedAt" | "acceptedRefState"> {
  const none = {
    acceptedRef: null,
    acceptedCommit: null,
    acceptedAt: null,
    acceptedRefState: null,
  };
  if (!row.acceptedRef || !row.acceptedCommit) return none;
  const accepted = row.acceptedAt !== null;
  const state = readAcceptedBranch({
    branches,
    ref: row.acceptedRef,
    commit: row.acceptedCommit,
    accepted,
  });
  if (state === "unrelated" || (state === "gone" && !accepted)) return none;
  return {
    acceptedRef: row.acceptedRef,
    acceptedCommit: row.acceptedCommit,
    acceptedAt: row.acceptedAt?.toISOString() ?? null,
    acceptedRefState: state,
  };
}
