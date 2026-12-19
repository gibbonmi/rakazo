import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type { DevTaskDetail } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { DevTaskCandidate, HeldLease } from "@rakazo/db";
import { assertLeaseHeld, IsolationError } from "@rakazo/db";
import * as z from "zod";
import {
  ACCEPTED_BRANCH_PREFIX,
  acceptedBranchNames,
  buildAcceptedCommit,
  deleteAcceptedBranch,
  isAcceptedCommitIntact,
  placeAcceptedBranch,
} from "./workspace-accept-git.js";
import { settlePendingAcceptances } from "./workspace-accept-records.js";
import { taskStateDirectory } from "./workspace-git.js";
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

const AcceptReceiptSchema = z.object({
  candidateId: z.string(),
  action: z.enum(["accept", "undo"]),
});
type AcceptReceipt = z.infer<typeof AcceptReceiptSchema>;
const AcceptReceiptsSchema = z.record(z.string(), AcceptReceiptSchema);

/**
 * The operation keys accept and undo have acted on, beside the task's recovery receipts. A file
 * of their own, so a previous release reading those never meets an action it does not know.
 */
function acceptReceiptsPath(stateDir: string, spaceId: string, taskId: string): string {
  return path.join(taskStateDirectory(stateDir, spaceId, taskId), ".accept-ops.json");
}

function readAcceptReceipts(filePath: string): Record<string, AcceptReceipt> {
  if (!existsSync(filePath)) return {};
  return AcceptReceiptsSchema.parse(JSON.parse(readFileSync(filePath, "utf8")));
}

/** Saves the receipt durably before the operation acts, so no replay can act again. */
function writeAcceptReceipt(filePath: string, operationKey: string, receipt: AcceptReceipt) {
  const receipts = { ...readAcceptReceipts(filePath), [operationKey]: receipt };
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tempPath = `${filePath}.${process.pid}.tmp`;
  const file = openSync(tempPath, "w", 0o600);
  try {
    writeFileSync(file, JSON.stringify(receipts));
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
  renameSync(tempPath, filePath);
  // Windows cannot open a directory to flush the rename.
  if (process.platform !== "win32") {
    const folder = openSync(dir, "r");
    try {
      fsyncSync(folder);
    } finally {
      closeSync(folder);
    }
  }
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

/**
 * Runs `change` under the task's writer lease; it returns whether it changed anything. A key
 * seen before returns the task as it is, so an old accept or undo replayed later does nothing.
 */
async function changeAcceptance(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  input: AcceptanceInput,
  action: AcceptReceipt["action"],
  change: (context: AcceptanceChange) => Promise<boolean>,
): Promise<DevTaskDetail> {
  const changed = await withTaskWriterLease(deps, input.taskId, async (lease) => {
    const task = await assertAuthorizedDevTask(deps.prisma, actor, input.taskId, {
      authorizedRoots: deps.config.authorizedRoots,
    });
    await settlePendingAcceptances(deps, task, lease);
    const candidate = await deps.prisma.devTaskCandidate.findFirst({
      where: { id: input.candidateId, taskId: task.id, spaceId: actor.spaceId },
    });
    if (!candidate) throw new IsolationError();
    const receiptsPath = acceptReceiptsPath(deps.config.stateDir, task.spaceId, task.id);
    const seen = readAcceptReceipts(receiptsPath)[input.operationKey];
    if (seen) {
      if (seen.candidateId !== candidate.id || seen.action !== action) {
        throw new ClientError(
          "CONFLICT",
          "This operationKey was already used for a different change or action.",
        );
      }
      return false;
    }
    // Bound before anything is decided, so a refused call is not acted on when replayed either.
    writeAcceptReceipt(receiptsPath, input.operationKey, { candidateId: candidate.id, action });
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
  return changeAcceptance(deps, actor, input, "accept", async (context) => {
    const { task, candidate, save, lease } = context;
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
  return changeAcceptance(deps, actor, input, "undo", async (context) => {
    const { task, candidate, save, lease } = context;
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
