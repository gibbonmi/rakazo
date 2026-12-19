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
  acceptedBranchName,
  assertNameFree,
  assertNotSparse,
  buildAcceptedCommit,
  deleteAcceptedBranch,
  isAcceptedCommitIntact,
  placeAcceptedBranch,
  readBranches,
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

// Apart from the recovery receipts, so a previous release never meets an action it does not know.
function acceptReceiptsPath(stateDir: string, spaceId: string, taskId: string): string {
  return path.join(taskStateDirectory(stateDir, spaceId, taskId), ".accept-ops.json");
}

function readAcceptReceipts(filePath: string): Record<string, AcceptReceipt> {
  if (!existsSync(filePath)) return {};
  return AcceptReceiptsSchema.parse(JSON.parse(readFileSync(filePath, "utf8")));
}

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

type Acceptance = Pick<DevTaskCandidate, "acceptedRef" | "acceptedCommit" | "acceptedAt">;

interface AcceptanceChange {
  task: AuthorizedDevTask;
  candidate: DevTaskCandidate;
  save: (data: Partial<Acceptance>, expected: Partial<Acceptance>) => Promise<void>;
  lease: HeldLease;
}

/** `change` resolves false when it changed nothing. */
async function changeAcceptance<T>(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  input: AcceptanceInput,
  action: AcceptReceipt["action"],
  change: (context: AcceptanceChange) => Promise<T | false>,
): Promise<{ detail: DevTaskDetail; result: T | false }> {
  const result = await withTaskWriterLease(deps, input.taskId, async (lease) => {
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
      return false as const;
    }
    // Bound before accept or undo decides, so a call they refuse stays refused when replayed. A
    // refusal above this line binds nothing.
    writeAcceptReceipt(receiptsPath, input.operationKey, { candidateId: candidate.id, action });
    const save: AcceptanceChange["save"] = async (data, expected) => {
      lease.signal.throwIfAborted();
      await deps.prisma.$transaction(async (tx) => {
        await assertLeaseHeld(tx, lease);
        const { count } = await tx.devTaskCandidate.updateMany({
          where: { id: candidate.id, ...expected },
          data,
        });
        if (count !== 1) throw new Error("The acceptance record changed under the task's lease.");
      });
    };
    return change({ task, candidate, save, lease });
  });
  if (result !== false) await deps.events?.publishSpaceChange?.(actor.spaceId, "projects");
  return { detail: await getDevTaskDetail(deps, actor, input.taskId), result };
}

/**
 * The branch name and commit are recorded before the branch is written, and never cleared: a
 * write that lands after this call lost the task lands on a name the record already holds.
 */
export async function acceptDevTaskCandidate(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  input: AcceptanceInput,
): Promise<DevTaskDetail> {
  // Records drift that no read has noticed yet. It cannot do so while this holds the lease.
  await reconcileTaskWorkspace(deps, actor, input.taskId);
  const accepted = await changeAcceptance(deps, actor, input, "accept", async (context) => {
    const { task, candidate, save } = context;
    const { signal } = context.lease;
    const repoPath = task.project.repositoryPath;
    const ref =
      candidate.acceptedRef ?? acceptedBranchName(taskTitleSlug(task.title), candidate.id);
    const branches = await readBranches(repoPath, signal);
    const atName = branches.some((branch) => branch.name === ref);
    // Accepted already: whatever is at the name now is the person's to keep.
    if (candidate.acceptedAt && atName) return false;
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
    // With nothing recorded, anything at the name or in its way cannot hold this change.
    if (!candidate.acceptedCommit) await assertNameFree(repoPath, branches, ref, signal);
    let commit = candidate.acceptedCommit;
    // Replaced only while its object is gone and its branch absent: Git refuses a late write of it.
    if (
      !commit ||
      (!atName &&
        !(await isAcceptedCommitIntact({
          repoPath,
          commit,
          treeId: candidate.treeId,
          baseCommit: candidate.baseCommit,
          signal,
        })))
    ) {
      await assertNotSparse(task.workspacePath, signal);
      const built = await buildAcceptedCommit({
        repoPath,
        baseCommit: candidate.baseCommit,
        patchText: candidate.patchText,
        treeDigest: candidate.treeDigest,
        treeId: candidate.treeId,
        title: task.title,
        botName: task.bot.name,
        date: new Date(),
        signal,
      });
      await save(
        { acceptedRef: ref, acceptedCommit: built },
        {
          acceptedRef: candidate.acceptedRef,
          acceptedCommit: commit,
          acceptedAt: candidate.acceptedAt,
        },
      );
      commit = built;
    }
    await placeAcceptedBranch({
      repoPath,
      branches,
      ref,
      commit,
      candidateId: candidate.id,
      botName: task.bot.name,
      signal,
    });
    await save({ acceptedAt: new Date() }, { acceptedRef: ref, acceptedCommit: commit });
    return true;
  });
  return accepted.detail;
}

export async function undoDevTaskAccept(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  input: AcceptanceInput,
): Promise<DevTaskDetail & { undone: "deleted" | "already_gone" | null }> {
  // Before the lease, so a caller without access cannot learn that the task exists or is busy.
  await assertAuthorizedDevTask(deps.prisma, actor, input.taskId, {
    authorizedRoots: deps.config.authorizedRoots,
  });
  const { detail, result } = await changeAcceptance(deps, actor, input, "undo", async (context) => {
    const { task, candidate, save, lease } = context;
    const { acceptedRef: ref, acceptedCommit: commit } = candidate;
    if (!candidate.acceptedAt || !ref || !commit) return false;
    const undone = await deleteAcceptedBranch({
      repoPath: task.project.repositoryPath,
      ref,
      commit,
      signal: lease.signal,
    });
    await save({ acceptedAt: null }, { acceptedRef: ref, acceptedCommit: commit });
    return undone;
  });
  return { ...detail, undone: result || null };
}
