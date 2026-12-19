import type { DevTaskCandidate } from "@rakazo/contracts";
import type { HeldLease } from "@rakazo/db";
import { assertLeaseHeld } from "@rakazo/db";
import { readAcceptedRefState } from "./workspace-accept-git.js";
import type { AuthorizedDevTask, DevWorkspaceDeps } from "./workspace-service-shared.js";
import { ifTaskWriterFree } from "./workspace-service-shared.js";

// An acceptance is pending while its record names a branch and commit but has no time: accept
// stopped somewhere between recording them and finishing, so the branch may or may not exist.
const PENDING = { acceptedAt: null, acceptedRef: { not: null }, acceptedCommit: { not: null } };

/**
 * Finishes each pending acceptance of the task whose branch is provably there, and clears one
 * whose branch is absent once its candidate is no longer current: only accept makes branches,
 * and it refuses such a candidate. A branch that is there unproven or moved stays recorded.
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
  const { activeCandidateId } = await deps.prisma.devTask.findUniqueOrThrow({
    where: { id: task.id },
    select: { activeCandidateId: true },
  });
  let changed = false;
  for (const row of pending) {
    const state = await readAcceptedRefState({
      repoPath: task.project.repositoryPath,
      ref: row.acceptedRef!,
      commit: row.acceptedCommit!,
      candidateId: row.id,
    });
    const data =
      state === "present"
        ? { acceptedAt: new Date() }
        : state === "gone" && row.id !== activeCandidateId
          ? { acceptedRef: null, acceptedCommit: null }
          : null;
    if (!data) continue;
    lease.signal.throwIfAborted();
    await deps.prisma.$transaction(async (tx) => {
      await assertLeaseHeld(tx, lease);
      await tx.devTaskCandidate.update({ where: { id: row.id }, data });
    });
    changed = true;
  }
  if (changed) await deps.events?.publishSpaceChange?.(task.spaceId, "projects");
}

/** For a task read: a writer busy with the task settles pending acceptances itself. */
export async function settlePendingAcceptancesIfIdle(
  deps: DevWorkspaceDeps,
  task: AuthorizedDevTask,
): Promise<void> {
  if (!(await deps.prisma.devTaskCandidate.count({ where: { taskId: task.id, ...PENDING } }))) {
    return;
  }
  await ifTaskWriterFree(deps, task.id, (lease) => settlePendingAcceptances(deps, task, lease));
}

/** A candidate's acceptance as the task detail reports it; a pending one once its branch exists. */
export async function readCandidateAcceptance(
  repoPath: string,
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
  const state = await readAcceptedRefState({
    repoPath,
    ref: row.acceptedRef,
    commit: row.acceptedCommit,
    candidateId: row.id,
  });
  if (!row.acceptedAt && state === "gone") return none;
  return {
    acceptedRef: row.acceptedRef,
    acceptedCommit: row.acceptedCommit,
    acceptedAt: row.acceptedAt?.toISOString() ?? null,
    acceptedRefState: state,
  };
}
