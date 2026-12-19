import type { DevTaskDetail } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { DevTaskCandidate, HeldLease, Prisma } from "@rakazo/db";
import { assertLeaseHeld, IsolationError } from "@rakazo/db";
import {
  buildAcceptedCommit,
  createAcceptedBranch,
  deleteAcceptedBranch,
} from "./workspace-accept-git.js";
import type {
  AuthorizedDevTask,
  DevWorkspaceDeps,
  WorkspaceActor,
} from "./workspace-service-shared.js";
import {
  assertAuthorizedDevTask,
  taskTitleSlug,
  withTaskWriterLease,
} from "./workspace-service-shared.js";
import { getDevTaskDetail, reconcileTaskWorkspace } from "./workspace-tasks-service.js";

interface AcceptanceInput {
  taskId: string;
  candidateId: string;
  operationKey: string;
}

/** Records what `change` did to the repository; `null` means there was nothing to do. */
async function changeAcceptance(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  input: AcceptanceInput,
  change: (
    task: AuthorizedDevTask,
    candidate: DevTaskCandidate,
    lease: HeldLease,
  ) => Promise<Prisma.DevTaskCandidateUpdateInput | null>,
): Promise<DevTaskDetail> {
  const changed = await withTaskWriterLease(deps, input.taskId, async (lease) => {
    const task = await assertAuthorizedDevTask(deps.prisma, actor, input.taskId, {
      authorizedRoots: deps.config.authorizedRoots,
    });
    const candidate = await deps.prisma.devTaskCandidate.findFirst({
      where: { id: input.candidateId, taskId: task.id, spaceId: actor.spaceId },
    });
    if (!candidate) throw new IsolationError();
    const data = await change(task, candidate, lease);
    if (!data) return false;
    await deps.prisma.$transaction(async (tx) => {
      await assertLeaseHeld(tx, lease);
      await tx.devTaskCandidate.update({ where: { id: candidate.id }, data });
    });
    return true;
  });
  if (changed) await deps.events?.publishSpaceChange?.(actor.spaceId, "projects");
  return getDevTaskDetail(deps, actor, input.taskId);
}

/** Puts the task's current change on a new branch in the person's repository. */
export async function acceptDevTaskCandidate(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  input: AcceptanceInput,
): Promise<DevTaskDetail> {
  // Records drift that no read has noticed yet. It cannot do so while this holds the lease.
  await reconcileTaskWorkspace(deps, actor, input.taskId);
  return changeAcceptance(deps, actor, input, async (task, candidate, lease) => {
    if (candidate.acceptedRef) return null;
    if (task.activeCandidateId !== candidate.id) {
      throw new ClientError(
        "CONFLICT",
        "Only the task's current change can be accepted. Refresh to review the latest diff.",
      );
    }
    if (task.status === "interrupted" || task.activeOperationKey) {
      throw new ClientError(
        "CONFLICT",
        "The last operation on this task did not finish. Clear the interruption or reset the workspace, then accept.",
      );
    }
    if (task.status === "drifted") {
      throw new ClientError(
        "CONFLICT",
        "The task's files changed outside Rakazo. Capture those changes or reset the workspace, then accept.",
      );
    }
    const repoPath = task.project.repositoryPath;
    const commit = await buildAcceptedCommit({
      repoPath,
      baseCommit: candidate.baseCommit,
      patchText: candidate.patchText,
      treeDigest: candidate.treeDigest,
      treeId: candidate.treeId,
      title: task.title,
      botName: task.bot.name,
      createdAt: candidate.createdAt,
    });
    lease.signal.throwIfAborted();
    const ref = await createAcceptedBranch({
      repoPath,
      slug: taskTitleSlug(task.title).replace(/-+$/, "") || "task",
      commit,
      candidateId: candidate.id,
      botName: task.bot.name,
    });
    return { acceptedRef: ref, acceptedCommit: commit, acceptedAt: new Date() };
  });
}

/** Removes the branch that accepting this change made, if nobody has built on it. */
export async function undoDevTaskAccept(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  input: AcceptanceInput,
): Promise<DevTaskDetail> {
  return changeAcceptance(deps, actor, input, async (task, candidate) => {
    if (!candidate.acceptedRef || !candidate.acceptedCommit) return null;
    await deleteAcceptedBranch({
      repoPath: task.project.repositoryPath,
      ref: candidate.acceptedRef,
      commit: candidate.acceptedCommit,
      candidateId: candidate.id,
    });
    return { acceptedRef: null, acceptedCommit: null, acceptedAt: null };
  });
}
