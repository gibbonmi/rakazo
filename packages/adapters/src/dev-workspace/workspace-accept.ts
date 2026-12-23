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
  isCommitAncestor,
  placeAcceptedBranch,
  readAcceptedBranch,
  readBranches,
} from "./workspace-accept-git.js";
import { matchesRecordedTree, reviewShowsWholePatch, taskStateDirectory } from "./workspace-git.js";
import type {
  AuthorizedDevTask,
  DevWorkspaceDeps,
  WorkspaceActor,
} from "./workspace-service-shared.js";
import {
  assertAuthorizedDevTask,
  parseCandidateFiles,
  taskTitleSlug,
  withTaskWriterLease,
} from "./workspace-service-shared.js";
import { getDevTaskDetail, reconcileWithCurrentTree } from "./workspace-tasks-service.js";

interface AcceptanceInput {
  taskId: string;
  candidateId: string;
  operationKey: string;
  expectedAcceptedAt?: string | null;
}

const AcceptReceiptSchema = z.object({
  candidateId: z.string(),
  action: z.enum(["accept", "undo"]),
});
type AcceptReceipt = z.infer<typeof AcceptReceiptSchema>;
const AcceptReceiptsSchema = z.record(z.string(), AcceptReceiptSchema);

function acceptReceiptsPath(stateDir: string, spaceId: string, taskId: string): string {
  return path.join(taskStateDirectory(stateDir, spaceId, taskId), ".accept-ops.json");
}

function readAcceptReceipts(filePath: string): Record<string, AcceptReceipt> {
  if (!existsSync(filePath)) return {};
  return AcceptReceiptsSchema.parse(JSON.parse(readFileSync(filePath, "utf8")));
}

function writeAcceptReceipt(
  filePath: string,
  existing: Record<string, AcceptReceipt>,
  operationKey: string,
  receipt: AcceptReceipt,
) {
  const receipts = { ...existing, [operationKey]: receipt };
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

async function changeAcceptance<T>(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  input: AcceptanceInput,
  action: AcceptReceipt["action"],
  change: (context: AcceptanceChange) => Promise<T | false>,
): Promise<{ detail: DevTaskDetail; result: T | false }> {
  const result = await withTaskWriterLease(deps, input.taskId, async (lease) => {
    const task = await assertAuthorizedDevTask(deps, actor, input.taskId, {
      authorizedRoots: deps.config.authorizedRoots,
      signal: lease.signal,
    });
    const candidate = await deps.prisma.devTaskCandidate.findFirst({
      where: { id: input.candidateId, taskId: task.id, spaceId: actor.spaceId },
    });
    if (!candidate) throw new IsolationError();
    const receiptsPath = acceptReceiptsPath(deps.config.stateDir, task.spaceId, task.id);
    const receipts = readAcceptReceipts(receiptsPath);
    if (Object.hasOwn(receipts, input.operationKey)) {
      const seen = receipts[input.operationKey]!;
      if (seen.candidateId !== candidate.id || seen.action !== action) {
        throw new ClientError(
          "CONFLICT",
          "This request key was already used for a different change or action.",
        );
      }
      return false as const;
    }
    if (
      input.expectedAcceptedAt !== undefined &&
      input.expectedAcceptedAt !== (candidate.acceptedAt?.toISOString() ?? null)
    ) {
      throw new ClientError(
        "CONFLICT",
        "This change was accepted or undone since you looked at it, so it was left as it is. Check it, then choose again.",
      );
    }
    writeAcceptReceipt(receiptsPath, receipts, input.operationKey, {
      candidateId: candidate.id,
      action,
    });
    const save: AcceptanceChange["save"] = async (data, expected) => {
      lease.signal.throwIfAborted();
      await deps.prisma.$transaction(async (tx) => {
        await assertLeaseHeld(tx, lease);
        const { count } = await tx.devTaskCandidate.updateMany({
          where: { id: candidate.id, ...expected },
          data,
        });
        if (count !== 1) throw new Error("The acceptance record changed under the task's lease.");
        await tx.devTask.update({
          where: { id: task.id },
          data: { version: { increment: 1 } },
        });
      });
    };
    return change({ task, candidate, save, lease });
  });
  if (result !== false) await deps.events?.publishSpaceChange?.(actor.spaceId, "projects");
  return { detail: await getDevTaskDetail(deps, actor, input.taskId), result };
}

export async function acceptDevTaskCandidate(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  input: AcceptanceInput,
): Promise<DevTaskDetail> {
  const { reconciliation, currentTree } = await reconcileWithCurrentTree(deps, actor, input.taskId);
  const accepted = await changeAcceptance(deps, actor, input, "accept", async (context) => {
    const { task, candidate, save } = context;
    const { signal } = context.lease;
    const repoPath = task.project.repositoryPath;
    const ref =
      candidate.acceptedRef ?? acceptedBranchName(taskTitleSlug(task.title), candidate.id);
    const branches = await readBranches(repoPath, signal);
    const found = branches.find((branch) => branch.name === ref);
    const alreadyAccepted =
      Boolean(candidate.acceptedAt) &&
      Boolean(found) &&
      !found!.symbolic &&
      (found!.commit === candidate.acceptedCommit ||
        (Boolean(candidate.acceptedCommit) &&
          (await isCommitAncestor(repoPath, candidate.acceptedCommit!, found!.commit, signal))));
    if (alreadyAccepted) return false;
    const state = readAcceptedBranch({
      branches,
      ref,
      commit: candidate.acceptedCommit ?? "",
      accepted: false,
    });
    if (task.activeCandidateId !== candidate.id) {
      throw new ClientError(
        "CONFLICT",
        "This is no longer the task's current change, so nothing was accepted.",
      );
    }
    if (task.status === "interrupted" || task.activeOperationKey) {
      throw new ClientError(
        "CONFLICT",
        "The last operation on this task did not finish. Clear the interruption, then accept.",
      );
    }
    if (reconciliation.workspaceExists && !currentTree) {
      throw new ClientError(
        "CONFLICT",
        "Rakazo could not compare the task's files with the change you reviewed, so nothing was accepted.",
      );
    }
    if (
      task.status === "drifted" ||
      (currentTree && !matchesRecordedTree(currentTree, candidate))
    ) {
      throw new ClientError(
        "CONFLICT",
        "The task's files no longer match the change you reviewed, so nothing was accepted. Capture them to review what is there now.",
      );
    }
    const changedFiles = parseCandidateFiles(candidate.id, candidate.changedFiles);
    if (!reviewShowsWholePatch(changedFiles, candidate.patchText)) {
      throw new ClientError(
        "CONFLICT",
        "The saved review did not show the change correctly, so no new branch was created. Download the patch to keep a copy, then ask the agent to save one of the changed files again without editing it. Review the new change before accepting it.",
      );
    }
    if (!candidate.acceptedCommit) await assertNameFree(repoPath, branches, ref, signal);
    let commit = candidate.acceptedCommit;
    if (
      !commit ||
      (state === "gone" &&
        !(await isAcceptedCommitIntact({
          repoPath,
          commit,
          treeId: candidate.treeId,
          baseCommit: candidate.baseCommit,
          signal,
        })))
    ) {
      await assertNotSparse(task.workspacePath, signal);
      commit = await buildAcceptedCommit({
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
    }
    await placeAcceptedBranch(
      {
        repoPath,
        branches,
        ref,
        commit,
        candidateId: candidate.id,
        botName: task.bot.name,
        signal,
      },
      () =>
        save(
          { acceptedRef: ref, acceptedCommit: commit, acceptedAt: new Date() },
          {
            acceptedRef: candidate.acceptedRef,
            acceptedCommit: candidate.acceptedCommit,
            acceptedAt: candidate.acceptedAt,
          },
        ),
    );
    return true;
  });
  return accepted.detail;
}

export async function undoDevTaskAccept(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  input: AcceptanceInput,
): Promise<DevTaskDetail & { undone: "deleted" | "already_gone" | null }> {
  await assertAuthorizedDevTask(deps, actor, input.taskId, {
    authorizedRoots: deps.config.authorizedRoots,
  });
  const { detail, result } = await changeAcceptance(deps, actor, input, "undo", async (context) => {
    const { task, candidate, save, lease } = context;
    const { acceptedRef: ref, acceptedCommit: commit } = candidate;
    if (!ref || !commit) return false;
    return deleteAcceptedBranch(
      {
        repoPath: task.project.repositoryPath,
        ref,
        commit,
        accepted: candidate.acceptedAt !== null,
        signal: lease.signal,
      },
      () =>
        save(
          { acceptedAt: null },
          { acceptedRef: ref, acceptedCommit: commit, acceptedAt: candidate.acceptedAt },
        ),
    );
  });
  return { ...detail, undone: result || null };
}
