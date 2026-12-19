import type { DevTaskCandidate } from "@rakazo/contracts";
import type { HeldLease } from "@rakazo/db";
import { assertLeaseHeld } from "@rakazo/db";
import type { Branches } from "./workspace-accept-git.js";
import { readAcceptedBranch, readBranches } from "./workspace-accept-git.js";
import type { AuthorizedDevTask, DevWorkspaceDeps } from "./workspace-service-shared.js";
import { ifTaskWriterFree } from "./workspace-service-shared.js";

// Accept stopped between recording the branch and finishing: the branch may or may not exist.
const PENDING = { acceptedAt: null, acceptedRef: { not: null }, acceptedCommit: { not: null } };

/** Pending records whose name now holds their commit, the only ones a read has a time to write for. */
async function settleable(
  deps: DevWorkspaceDeps,
  task: AuthorizedDevTask,
  signal?: AbortSignal,
): Promise<string[]> {
  const pending = await deps.prisma.devTaskCandidate.findMany({
    where: { taskId: task.id, ...PENDING },
    select: { id: true, acceptedRef: true, acceptedCommit: true },
  });
  if (pending.length === 0) return [];
  const repoPath = task.project.repositoryPath;
  const branches = await readBranches(repoPath, signal);
  const ids: string[] = [];
  for (const row of pending) {
    const state = await readAcceptedBranch({
      repoPath,
      branches,
      ref: row.acceptedRef!,
      commit: row.acceptedCommit!,
      accepted: false,
      signal,
    });
    if (state === "present" || state === "moved") ids.push(row.id);
  }
  return ids;
}

export async function settlePendingAcceptances(
  deps: DevWorkspaceDeps,
  task: AuthorizedDevTask,
  lease: HeldLease,
): Promise<void> {
  const ids = await settleable(deps, task, lease.signal);
  for (const id of ids) {
    lease.signal.throwIfAborted();
    await deps.prisma.$transaction(async (tx) => {
      await assertLeaseHeld(tx, lease);
      await tx.devTaskCandidate.updateMany({
        where: { id, acceptedAt: null },
        data: { acceptedAt: new Date() },
      });
    });
  }
  if (ids.length > 0) await deps.events?.publishSpaceChange?.(task.spaceId, "projects");
}

/** Takes the task's writer lease only to record a time, so other reads leave it to the person. */
export async function settlePendingAcceptancesIfIdle(
  deps: DevWorkspaceDeps,
  task: AuthorizedDevTask,
): Promise<void> {
  if ((await settleable(deps, task)).length === 0) return;
  await ifTaskWriterFree(deps, task.id, (lease) => settlePendingAcceptances(deps, task, lease));
}

export async function readCandidateAcceptance(
  repoPath: string,
  branches: Branches,
  row: {
    id: string;
    acceptedRef: string | null;
    acceptedCommit: string | null;
    acceptedAt: Date | null;
  },
): Promise<
  Pick<DevTaskCandidate, "acceptedRef" | "acceptedCommit" | "acceptedAt" | "acceptedRefState">
> {
  const none = {
    acceptedRef: null,
    acceptedCommit: null,
    acceptedAt: null,
    acceptedRefState: null,
  };
  if (!row.acceptedRef || !row.acceptedCommit) return none;
  const accepted = row.acceptedAt !== null;
  const state = await readAcceptedBranch({
    repoPath,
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
