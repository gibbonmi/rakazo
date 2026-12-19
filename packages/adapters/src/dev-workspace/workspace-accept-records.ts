import type { DevTaskCandidate } from "@rakazo/contracts";
import type { HeldLease } from "@rakazo/db";
import { assertLeaseHeld } from "@rakazo/db";
import type { Branches } from "./workspace-accept-git.js";
import { readAcceptedBranch, readBranches } from "./workspace-accept-git.js";
import type { AuthorizedDevTask, DevWorkspaceDeps } from "./workspace-service-shared.js";
import { ifTaskWriterFree } from "./workspace-service-shared.js";

// Accept stopped between recording the branch and finishing: the branch may or may not exist.
const PENDING = { acceptedAt: null, acceptedRef: { not: null }, acceptedCommit: { not: null } };

/**
 * One whose branch is absent stays pending: its name belongs to no other change, and a write that
 * lands later shows on the next read.
 */
export async function settlePendingAcceptances(
  deps: DevWorkspaceDeps,
  task: AuthorizedDevTask,
  lease: HeldLease,
): Promise<void> {
  const pending = await deps.prisma.devTaskCandidate.findMany({
    where: { taskId: task.id, ...PENDING },
    select: { id: true, acceptedRef: true, acceptedCommit: true },
  });
  if (pending.length === 0) return;
  const repoPath = task.project.repositoryPath;
  const branches = await readBranches(repoPath);
  let changed = false;
  for (const row of pending) {
    const state = await readAcceptedBranch({
      repoPath,
      branches,
      ref: row.acceptedRef!,
      commit: row.acceptedCommit!,
      candidateId: row.id,
    });
    if (state === "gone" || state === "foreign") continue;
    lease.signal.throwIfAborted();
    await deps.prisma.$transaction(async (tx) => {
      await assertLeaseHeld(tx, lease);
      await tx.devTaskCandidate.updateMany({
        where: { id: row.id, acceptedAt: null },
        data: { acceptedAt: new Date() },
      });
    });
    changed = true;
  }
  if (changed) await deps.events?.publishSpaceChange?.(task.spaceId, "projects");
}

export async function settlePendingAcceptancesIfIdle(
  deps: DevWorkspaceDeps,
  task: AuthorizedDevTask,
): Promise<void> {
  if (!(await deps.prisma.devTaskCandidate.count({ where: { taskId: task.id, ...PENDING } }))) {
    return;
  }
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
  const state = await readAcceptedBranch({
    repoPath,
    branches,
    ref: row.acceptedRef,
    commit: row.acceptedCommit,
    candidateId: row.id,
  });
  if (state === "foreign" || (state === "gone" && !row.acceptedAt)) return none;
  return {
    acceptedRef: row.acceptedRef,
    acceptedCommit: row.acceptedCommit,
    acceptedAt: row.acceptedAt?.toISOString() ?? null,
    acceptedRefState: state,
  };
}
