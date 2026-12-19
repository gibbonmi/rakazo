import type { DevTaskDetail } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { DevTaskCandidate, HeldLease } from "@rakazo/db";
import { assertLeaseHeld, IsolationError } from "@rakazo/db";
import {
  ACCEPTED_BRANCH_PREFIX,
  acceptedBranchNames,
  buildAcceptedCommit,
  deleteAcceptedBranch,
  isAcceptedCommitIntact,
  placeAcceptedBranch,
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

interface AcceptanceChange {
  task: AuthorizedDevTask;
  candidate: DevTaskCandidate;
  /** Writes the candidate's acceptance record while the writer lease is still held. */
  save: (data: {
    acceptedRef: string | null;
    acceptedCommit: string | null;
    acceptedAt: Date | null;
  }) => Promise<void>;
  lease: HeldLease;
}

/** Runs `change` under the task's writer lease; it returns whether it changed anything. */
async function changeAcceptance(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  input: AcceptanceInput,
  change: (context: AcceptanceChange) => Promise<boolean>,
): Promise<DevTaskDetail> {
  const changed = await withTaskWriterLease(deps, input.taskId, async (lease) => {
    const task = await assertAuthorizedDevTask(deps.prisma, actor, input.taskId, {
      authorizedRoots: deps.config.authorizedRoots,
    });
    const candidate = await deps.prisma.devTaskCandidate.findFirst({
      where: { id: input.candidateId, taskId: task.id, spaceId: actor.spaceId },
    });
    if (!candidate) throw new IsolationError();
    const save: AcceptanceChange["save"] = async (data) => {
      lease.signal.throwIfAborted();
      await deps.prisma.$transaction(async (tx) => {
        await assertLeaseHeld(tx, lease);
        await tx.devTaskCandidate.update({ where: { id: candidate.id }, data });
      });
    };
    return change({ task, candidate, save, lease });
  });
  if (changed) await deps.events?.publishSpaceChange?.(actor.spaceId, "projects");
  return getDevTaskDetail(deps, actor, input.taskId);
}

/**
 * Puts the task's current change on a new branch in the person's repository. The commit is
 * built first and the branch name recorded as pending (`acceptedAt` null) before the branch is
 * created, so a retry finishes the same acceptance instead of starting another.
 */
export async function acceptDevTaskCandidate(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  input: AcceptanceInput,
): Promise<DevTaskDetail> {
  // Records drift that no read has noticed yet. It cannot do so while this holds the lease.
  await reconcileTaskWorkspace(deps, actor, input.taskId);
  return changeAcceptance(deps, actor, input, async ({ task, candidate, save, lease }) => {
    if (candidate.acceptedAt) return false;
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
    let ref = candidate.acceptedRef;
    let commit = candidate.acceptedCommit;
    if (
      ref &&
      commit &&
      !(await isAcceptedCommitIntact({
        repoPath,
        commit,
        treeId: candidate.treeId,
        baseCommit: candidate.baseCommit,
      }))
    ) {
      await save({ acceptedRef: null, acceptedCommit: null, acceptedAt: null });
      ref = null;
      commit = null;
    }
    const names = ref
      ? acceptedBranchNames(ref.slice(ACCEPTED_BRANCH_PREFIX.length))
      : acceptedBranchNames(taskTitleSlug(task.title).replace(/-+$/, "") || "task");
    const acceptedCommit =
      commit ??
      (await buildAcceptedCommit({
        repoPath,
        baseCommit: candidate.baseCommit,
        patchText: candidate.patchText,
        treeDigest: candidate.treeDigest,
        treeId: candidate.treeId,
        title: task.title,
        botName: task.bot.name,
        date: new Date(),
      }));
    const placed = await placeAcceptedBranch({
      repoPath,
      names,
      ref,
      commit: acceptedCommit,
      candidateId: candidate.id,
      botName: task.bot.name,
      record: (pending) => save({ acceptedRef: pending, acceptedCommit, acceptedAt: null }),
      signal: lease.signal,
    });
    await save({ acceptedRef: placed, acceptedCommit, acceptedAt: new Date() });
    return true;
  });
}

/** Removes the branch that accepting this change made, if nobody has built on it. */
export async function undoDevTaskAccept(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  input: AcceptanceInput,
): Promise<DevTaskDetail> {
  return changeAcceptance(deps, actor, input, async ({ task, candidate, save, lease }) => {
    if (!candidate.acceptedRef || !candidate.acceptedCommit) return false;
    lease.signal.throwIfAborted();
    await deleteAcceptedBranch({
      repoPath: task.project.repositoryPath,
      ref: candidate.acceptedRef,
      commit: candidate.acceptedCommit,
      candidateId: candidate.id,
    });
    await save({ acceptedRef: null, acceptedCommit: null, acceptedAt: null });
    return true;
  });
}
