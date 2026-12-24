import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type {
  DevRecoveryAction,
  DevTaskDetail,
  DevTaskSummary,
  DevWorkspaceReconciliation,
  TaskPreference,
  ThinkingLevel,
} from "@rakazo/contracts";
import {
  DevCheckStatusSchema,
  DevExecutorKindSchema,
  DevTaskStatusSchema,
  resolveBotAvatarSet,
} from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import {
  assertLeaseHeld,
  canViewBot,
  IsolationError,
  isUniqueViolation,
  safeIsSpaceOwner,
  visibleBotWhere,
} from "@rakazo/db";
import * as z from "zod";
import { readBranches } from "./workspace-accept-git.js";
import { readCandidateAcceptance } from "./workspace-accept-records.js";
import { publishTaskCandidateSnapshot } from "./workspace-candidates.js";
import { interruptRunningChecks, recoverOrphanedChecks } from "./workspace-check-recovery.js";
import {
  captureWorkspaceSnapshot,
  cleanBaseTreeDigest,
  ensureTaskWorktree,
  matchesRecordedPatch,
  matchesRecordedTree,
  resolveBaseCommit,
  taskStateDirectory,
} from "./workspace-git.js";
import { approvablePlan } from "./workspace-plan-grants.js";
import { resolveAuthorizedRepository, resolveProjectRepository } from "./workspace-security.js";
import type {
  AuthorizedDevTask,
  DevWorkspaceDeps,
  WorkspaceActor,
} from "./workspace-service-shared.js";
import {
  assertAuthorizedDevTask,
  assertSpaceWorkspaceAccess,
  captureBotPinnedSkills,
  invalidatePendingTaskGrants,
  mapCandidate,
  mapCheck,
  mapFeedback,
  mapPlanGrant,
  mapPlanRevision,
  mapProject,
  parseCandidateFiles,
  parsePinnedSkills,
  parseTaskPreferences,
  resolveEffectiveModelForTask,
  withTaskWriterLease,
  workspaceRequestId,
} from "./workspace-service-shared.js";
import type { TaskModelDeps } from "./workspace-task-model.js";
import { assertTaskModelOffered } from "./workspace-task-model.js";
import {
  everyNamedCheckPassed,
  isUnfinishedCheck,
  liveCheckStatus,
  planReadyBehindQuestion,
  readAnsweredThreads,
  readThreadTurns,
  taskPhase,
  taskPhaseGrantRead,
  taskPhasePlanRead,
} from "./workspace-task-phase.js";
import { activeTaskWriters, isTaskWriterActive } from "./workspace-task-writer.js";
import type { UnreadReason } from "./workspace-unread-reason.js";
import { interruptionSentence, readUnreadReason } from "./workspace-unread-reason.js";

const RecoveryReceiptSchema = z.object({
  operationKey: z.string(),
  action: z.enum(["capture_drift", "reset_to_base", "clear_interruption"]),
  fromGeneration: z.number().int().positive(),
  toGeneration: z.number().int().positive(),
  completedAt: z.string(),
});

const RecoveryReceiptsFileSchema = z.record(z.string(), RecoveryReceiptSchema);

type RecoveryReceipt = z.infer<typeof RecoveryReceiptSchema>;

function recoveryReceiptsPath(stateDir: string, spaceId: string, taskId: string): string {
  return path.join(taskStateDirectory(stateDir, spaceId, taskId), ".recovery-ops.json");
}

function readRecoveryReceipts(
  stateDir: string,
  spaceId: string,
  taskId: string,
): Record<string, RecoveryReceipt> {
  const filePath = recoveryReceiptsPath(stateDir, spaceId, taskId);
  if (!existsSync(filePath)) return {};
  try {
    const parsed = RecoveryReceiptsFileSchema.safeParse(JSON.parse(readFileSync(filePath, "utf8")));
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

function writeRecoveryReceipt(
  stateDir: string,
  spaceId: string,
  taskId: string,
  receipt: RecoveryReceipt,
): void {
  const filePath = recoveryReceiptsPath(stateDir, spaceId, taskId);
  const existing = readRecoveryReceipts(stateDir, spaceId, taskId);
  existing[receipt.operationKey] = receipt;
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tempPath, JSON.stringify(existing, null, 2), "utf8");
  renameSync(tempPath, filePath);
}

function computeReconciledTaskStatus(input: {
  currentStatus: string;
  interrupted: boolean;
  driftDetected: boolean;
  hasActiveCandidate: boolean;
  hasApprovedPlan: boolean;
}): string {
  if (input.interrupted) return "interrupted";
  if (input.driftDetected) return "drifted";
  if (input.currentStatus === "drifted") {
    if (input.hasActiveCandidate) return "review";
    if (input.hasApprovedPlan) return "ready";
    return "planning";
  }
  return input.currentStatus;
}

function computeStatusAfterClearingInterruption(input: {
  driftDetected: boolean;
  hasActiveCandidate: boolean;
  hasApprovedPlan: boolean;
}): string {
  if (input.driftDetected) return "drifted";
  if (input.hasActiveCandidate) return "review";
  if (input.hasApprovedPlan) return "ready";
  return "planning";
}

export async function listDevTasks(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  input: { projectId?: string; botId?: string; includeArchived?: boolean } = {},
): Promise<DevTaskSummary[]> {
  await assertSpaceWorkspaceAccess(deps.prisma, actor);
  const rows = await deps.prisma.devTask.findMany({
    where: {
      spaceId: actor.spaceId,
      ownerUserId: actor.userId,
      bot: {
        spaceId: actor.spaceId,
        ...visibleBotWhere(actor.userId, await safeIsSpaceOwner(deps.prisma, actor)),
        ...(input.includeArchived ? {} : { archivedAt: null }),
      },
      ...(input.projectId ? { projectId: input.projectId } : {}),
      ...(input.botId ? { botId: input.botId } : {}),
      ...(input.includeArchived ? {} : { archivedAt: null, project: { archivedAt: null } }),
    },
    include: {
      project: { select: { name: true } },
      bot: {
        select: {
          id: true,
          name: true,
          color: true,
          avatarSet: true,
          modelProvider: true,
          modelId: true,
        },
      },
      plans: taskPhasePlanRead,
      grants: taskPhaseGrantRead,
    },
    orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
  });

  const activeCandidateIds = rows
    .map((row) => row.activeCandidateId)
    .filter((id): id is string => Boolean(id));
  const [activeCandidates, activeChecks, turns] = await Promise.all([
    activeCandidateIds.length > 0
      ? deps.prisma.devTaskCandidate.findMany({
          where: { id: { in: activeCandidateIds }, spaceId: actor.spaceId },
          select: {
            id: true,
            changedFiles: true,
            planVersion: true,
            createdAt: true,
            acceptedRef: true,
            acceptedAt: true,
          },
        })
      : [],
    activeCandidateIds.length > 0
      ? deps.prisma.devTaskCheck.findMany({
          where: { candidateId: { in: activeCandidateIds }, spaceId: actor.spaceId },
          orderBy: { createdAt: "desc" },
          select: { candidateId: true, status: true, checkName: true, createdAt: true },
        })
      : [],
    readThreadTurns(
      deps.prisma,
      rows.map((row) => ({ threadId: row.threadId, botId: row.botId })),
    ),
  ]);

  const candidateById = new Map(activeCandidates.map((candidate) => [candidate.id, candidate]));
  const checksByCandidateId = new Map<string, (typeof activeChecks)[number][]>();
  for (const check of activeChecks) {
    const checks = checksByCandidateId.get(check.candidateId);
    if (checks) checks.push(check);
    else checksByCandidateId.set(check.candidateId, [check]);
  }

  const checksOf = (row: (typeof rows)[number]) =>
    (row.activeCandidateId && checksByCandidateId.get(row.activeCandidateId)) || [];
  const writers = await activeTaskWriters(
    deps.prisma,
    rows.filter((row) => checksOf(row).some(isUnfinishedCheck)).map((row) => row.id),
  );

  const summaries: DevTaskSummary[] = [];
  for (const row of rows) {
    const activeCandidate = row.activeCandidateId
      ? (candidateById.get(row.activeCandidateId) ?? null)
      : null;
    const checks = activeCandidate ? checksOf(row) : [];
    const writerActive = writers.has(row.id);
    const latestCheck = checks[0];
    const turn = turns.get(row.threadId) ?? { kind: "idle" };
    summaries.push({
      id: row.id,
      spaceId: row.spaceId,
      projectId: row.projectId,
      projectName: row.project.name,
      ownerUserId: row.ownerUserId,
      botId: row.botId,
      bot: {
        id: row.bot.id,
        name: row.bot.name,
        color: row.bot.color,
        avatarSet: resolveBotAvatarSet(row.bot.avatarSet),
        modelProvider: row.bot.modelProvider,
        modelId: row.bot.modelId,
      },
      threadId: row.threadId,
      title: row.title,
      status: DevTaskStatusSchema.catch("planning").parse(row.status),
      executorKind: DevExecutorKindSchema.catch("native").parse(row.executorKind),
      baseRef: row.baseRef,
      baseCommit: row.baseCommit,
      workspaceGeneration: row.workspaceGeneration,
      version: row.version,
      activePlanVersion: row.activePlanVersion,
      approvedPlanVersion: row.approvedPlanVersion,
      approvedWorkspaceGeneration: row.approvedWorkspaceGeneration,
      activeCandidateId: row.activeCandidateId,
      modelProvider: row.modelProvider,
      modelId: row.modelId,
      thinkingLevel: row.thinkingLevel,
      interruptionReason: interruptionSentence(row.interruptionReason),
      hasPendingApproval: turn.kind === "asking",
      latestCheckStatus: latestCheck
        ? DevCheckStatusSchema.catch("failed").parse(liveCheckStatus(latestCheck, writerActive))
        : null,
      phase: taskPhase({
        task: row,
        plans: row.plans,
        grants: row.grants,
        candidate: activeCandidate,
        checks,
        writerActive,
        turn,
      }),
      changedFileCount: activeCandidate
        ? parseCandidateFiles(activeCandidate.id, activeCandidate.changedFiles).length
        : 0,
      acceptedRef: activeCandidate?.acceptedAt ? activeCandidate.acceptedRef : null,
      archivedAt: row.archivedAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    });
  }
  const answers = await readAnsweredThreads(deps.prisma, actor, summaries, turns);
  return summaries.map((summary) => ({ ...summary, hasAnswer: answers.has(summary.threadId) }));
}

async function readExpectedTree(deps: DevWorkspaceDeps, task: AuthorizedDevTask) {
  const activeCandidate = task.activeCandidateId
    ? await deps.prisma.devTaskCandidate.findFirst({
        where: { id: task.activeCandidateId, taskId: task.id },
      })
    : null;
  const expectedTree = activeCandidate ?? {
    treeDigest: cleanBaseTreeDigest(task.baseCommit),
    treeId: null,
  };
  return { activeCandidate, expectedTree };
}

export async function reconcileTaskWorkspace(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  taskId: string,
): Promise<DevWorkspaceReconciliation> {
  return (await reconcileWithCurrentTree(deps, actor, taskId)).reconciliation;
}

export async function reconcileWithCurrentTree(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  taskId: string,
) {
  const task = await assertAuthorizedDevTask(deps, actor, taskId, {
    includeArchived: true,
    authorizedRoots: deps.config.authorizedRoots,
  });
  let writerLeaseHeld = await isTaskWriterActive(deps.prisma, task.id);
  if (!writerLeaseHeld) {
    const recovery = await recoverOrphanedChecks(deps, { taskId: task.id });
    writerLeaseHeld = recovery === "writer-active";
  }

  const { activeCandidate, expectedTree } = await readExpectedTree(deps, task);
  const workspaceExists = Boolean(
    task.workspacePath && existsSync(path.join(task.workspacePath, ".git")),
  );
  let currentTree: Awaited<ReturnType<typeof captureWorkspaceSnapshot>> | null = null;
  let driftDetected = false;
  let filesUnread = false;
  if (workspaceExists && task.workspacePath) {
    try {
      currentTree = await captureWorkspaceSnapshot({
        worktreePath: task.workspacePath,
        baseCommit: task.baseCommit,
      });
      driftDetected = !writerLeaseHeld && !matchesRecordedTree(currentTree, expectedTree);
    } catch (error) {
      driftDetected = true;
      filesUnread = !(error instanceof ClientError);
    }
  }
  const interrupted = Boolean(
    (!writerLeaseHeld && task.activeOperationKey) || task.status === "interrupted",
  );
  const savedUnreadReason = readUnreadReason(task.interruptionReason);
  const passHidden = task.status === "drifted" && savedUnreadReason === "files-unread-pass-hidden";
  const unreadReason: UnreadReason =
    passHidden || task.status === "verified" ? "files-unread-pass-hidden" : "files-unread";
  const otherSavedReason = savedUnreadReason ? null : task.interruptionReason;
  const interruptionReason =
    (interrupted || driftDetected ? otherSavedReason : null) ??
    (!writerLeaseHeld && task.activeOperationKey
      ? `Previous workspace operation (${task.activeOperationKey}) ended before completion. Reconcile before writing again.`
      : filesUnread
        ? unreadReason
        : driftDetected
          ? "Workspace files changed outside recorded task edits. Capture drift or reset before continuing."
          : null);
  const reconciledAt = new Date();
  let nextStatus = computeReconciledTaskStatus({
    currentStatus: task.status,
    interrupted,
    driftDetected,
    hasActiveCandidate: Boolean(activeCandidate),
    hasApprovedPlan: Boolean(task.approvedPlanVersion),
  });
  if (
    passHidden &&
    nextStatus === "review" &&
    activeCandidate &&
    currentTree &&
    matchesRecordedPatch(currentTree, activeCandidate) &&
    (await everyNamedCheckPassed(deps.prisma, {
      taskId: task.id,
      planVersion: task.activePlanVersion,
      candidateId: activeCandidate.id,
    }))
  ) {
    nextStatus = "verified";
  }
  const changed =
    nextStatus !== task.status ||
    interruptionReason !== (savedUnreadReason ?? task.interruptionReason);
  if (!writerLeaseHeld && (changed || !task.lastReconciledAt)) {
    const reconciled = await deps.prisma.devTask.updateMany({
      where: {
        id: task.id,
        version: task.version,
        activeOperationKey: task.activeOperationKey,
        ...(driftDetected && !filesUnread
          ? {}
          : { status: task.status, interruptionReason: task.interruptionReason }),
      },
      data: {
        status: nextStatus,
        interruptionReason,
        lastReconciledAt: reconciledAt,
      },
    });
    if (reconciled.count > 0 && changed) {
      await deps.events?.publishSpaceChange?.(actor.spaceId, "projects");
    }
  }
  const reconciliation: DevWorkspaceReconciliation = {
    workspaceExists,
    driftDetected,
    interrupted,
    currentTreeDigest: currentTree?.treeDigest ?? null,
    expectedTreeDigest: expectedTree.treeDigest,
    interruptionReason: interruptionSentence(interruptionReason),
    reconciledAt: reconciledAt.toISOString(),
  };
  return { reconciliation, currentTree };
}

export async function getDevTaskDetail(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  taskId: string,
): Promise<DevTaskDetail> {
  const task = await assertAuthorizedDevTask(deps, actor, taskId, {
    includeArchived: true,
    authorizedRoots: deps.config.authorizedRoots,
  });
  const reconciliation = await reconcileTaskWorkspace(deps, actor, taskId);
  const [freshTask, plans, grants, candidates, feedback, checks, turns, effectiveModel] =
    await Promise.all([
      deps.prisma.devTask.findUniqueOrThrow({
        where: { id: task.id },
        include: { grants: taskPhaseGrantRead },
      }),
      deps.prisma.devPlanRevision.findMany({
        where: { taskId: task.id },
        orderBy: { version: "desc" },
      }),
      deps.prisma.devPlanGrant.findMany({
        where: { taskId: task.id },
        orderBy: { grantedAt: "desc" },
        take: 20,
      }),
      deps.prisma.devTaskCandidate.findMany({
        where: { taskId: task.id },
        orderBy: { sequence: "desc" },
      }),
      deps.prisma.devTaskFeedback.findMany({
        where: { taskId: task.id },
        orderBy: { createdAt: "asc" },
      }),
      deps.prisma.devTaskCheck.findMany({
        where: { taskId: task.id },
        orderBy: { createdAt: "desc" },
        take: 50,
      }),
      readThreadTurns(deps.prisma, [{ threadId: task.threadId, botId: task.botId }]),
      resolveEffectiveModelForTask(deps, task),
    ]);
  const turn = turns.get(task.threadId) ?? { kind: "idle" };
  const phaseCandidate =
    candidates.find((candidate) => candidate.id === freshTask.activeCandidateId) ?? null;
  const phaseChecks = phaseCandidate
    ? await deps.prisma.devTaskCheck.findMany({
        where: { taskId: task.id, candidateId: phaseCandidate.id },
        orderBy: { createdAt: "desc" },
        select: { checkName: true, status: true, createdAt: true },
      })
    : [];
  const writerActive =
    [...checks, ...phaseChecks].some(isUnfinishedCheck) &&
    (await isTaskWriterActive(deps.prisma, task.id));
  const phaseFacts = {
    task: freshTask,
    plans,
    grants: freshTask.grants,
    candidate: phaseCandidate,
    checks: phaseChecks,
    writerActive,
    turn,
  };
  const phase = taskPhase(phaseFacts);
  const planApprovable =
    planReadyBehindQuestion(phaseFacts) &&
    "plan" in
      approvablePlan({ ...freshTask, project: task.project }, plans, {
        planVersion: freshTask.activePlanVersion,
        workspaceGeneration: freshTask.workspaceGeneration,
      });
  const answers = await readAnsweredThreads(
    deps.prisma,
    actor,
    [{ threadId: task.threadId, botId: task.botId, phase }],
    turns,
  );
  const repoPath = task.project.repositoryPath;
  const branches = candidates.some((row) => row.acceptedRef) ? await readBranches(repoPath) : [];
  const mappedCandidates = candidates.map((row) => ({
    ...mapCandidate(row),
    ...readCandidateAcceptance(branches, row),
  }));
  const activeCandidate = freshTask.activeCandidateId
    ? (mappedCandidates.find((candidate) => candidate.id === freshTask.activeCandidateId) ?? null)
    : null;
  const mappedChecks = checks.map((check) =>
    mapCheck({ ...check, status: liveCheckStatus(check, writerActive) }),
  );
  const latestActiveCheck = activeCandidate
    ? (mappedChecks.find((check) => check.candidateId === activeCandidate.id) ?? null)
    : null;
  return {
    id: freshTask.id,
    spaceId: freshTask.spaceId,
    projectId: freshTask.projectId,
    projectName: task.project.name,
    ownerUserId: freshTask.ownerUserId,
    botId: freshTask.botId,
    bot: {
      id: task.bot.id,
      name: task.bot.name,
      color: task.bot.color,
      avatarSet: resolveBotAvatarSet(task.bot.avatarSet),
      modelProvider: task.bot.modelProvider,
      modelId: task.bot.modelId,
    },
    threadId: freshTask.threadId,
    title: freshTask.title,
    status: DevTaskStatusSchema.catch("planning").parse(freshTask.status),
    executorKind: DevExecutorKindSchema.catch("native").parse(freshTask.executorKind),
    baseRef: freshTask.baseRef,
    baseCommit: freshTask.baseCommit,
    workspaceGeneration: freshTask.workspaceGeneration,
    version: freshTask.version,
    activePlanVersion: freshTask.activePlanVersion,
    approvedPlanVersion: freshTask.approvedPlanVersion,
    approvedWorkspaceGeneration: freshTask.approvedWorkspaceGeneration,
    activeCandidateId: freshTask.activeCandidateId,
    modelProvider: freshTask.modelProvider,
    modelId: freshTask.modelId,
    thinkingLevel: freshTask.thinkingLevel,
    interruptionReason: interruptionSentence(freshTask.interruptionReason),
    hasPendingApproval: turn.kind === "asking",
    hasAnswer: answers.has(task.threadId),
    latestCheckStatus: latestActiveCheck?.status ?? null,
    phase,
    changedFileCount: activeCandidate?.changedFiles.length ?? 0,
    acceptedRef: activeCandidate?.acceptedRef ?? null,
    archivedAt: freshTask.archivedAt?.toISOString() ?? null,
    createdAt: freshTask.createdAt.toISOString(),
    updatedAt: freshTask.updatedAt.toISOString(),
    project: mapProject(task.project),
    pinnedSkills: parsePinnedSkills(freshTask.id, freshTask.pinnedSkills),
    taskPreferences: parseTaskPreferences(freshTask.id, freshTask.taskPreferences),
    effectiveModel,
    ...(planApprovable && { planApprovableWhileAsking: true as const }),
    plans: plans.map(mapPlanRevision),
    grants: grants.map(mapPlanGrant),
    candidates: mappedCandidates,
    activeCandidate,
    feedback: feedback.map(mapFeedback),
    checks: mappedChecks,
    reconciliation,
  };
}

export async function createDevTask(
  deps: TaskModelDeps,
  actor: WorkspaceActor,
  input: {
    projectId: string;
    botId: string;
    title: string;
    clientNonce?: string;
    baseRef?: string;
    modelProvider?: string | null;
    modelId?: string | null;
    thinkingLevel?: ThinkingLevel | null;
    taskPreferences?: TaskPreference[];
  },
): Promise<DevTaskDetail> {
  await assertSpaceWorkspaceAccess(deps.prisma, actor);
  if (Boolean(input.modelProvider) !== Boolean(input.modelId)) {
    throw new ClientError(
      "BAD_REQUEST",
      "Provide both modelProvider and modelId for a task model override.",
    );
  }
  const project = await deps.prisma.devProject.findFirst({
    where: { id: input.projectId, spaceId: actor.spaceId, archivedAt: null },
  });
  if (!project) throw new IsolationError();
  const repo = await resolveProjectRepository(deps.config.authorizedRoots, project);
  const botAccessible = await canViewBot(deps.prisma, actor, input.botId);
  if (!botAccessible) throw new IsolationError();
  const bot = await deps.prisma.bot.findFirst({
    where: { id: input.botId, spaceId: actor.spaceId, archivedAt: null },
    select: { id: true, modelProvider: true, modelId: true, thinkingLevel: true },
  });
  if (!bot) throw new IsolationError();

  const requestId = workspaceRequestId(actor, "task", project.id, input.clientNonce);
  if (requestId) {
    const previous = await deps.prisma.devTask.findUnique({
      where: { id: requestId },
      select: { id: true },
    });
    if (previous) return getDevTaskDetail(deps, actor, previous.id);
  }
  await assertTaskModelOffered(deps, actor, bot, input);
  const explicitBaseRef = input.baseRef?.trim();
  const baseRef = explicitBaseRef || project.defaultBaseRef;
  const baseCommit = explicitBaseRef
    ? await resolveBaseCommit(repo.canonicalPath, explicitBaseRef)
    : await resolveBaseCommit(repo.canonicalPath, project.defaultBaseCommit);
  const pinnedSkills = await captureBotPinnedSkills(deps.prisma, actor, bot.id);

  const created = await deps.prisma
    .$transaction(async (tx) => {
      const thread = await tx.thread.create({
        data: {
          spaceId: actor.spaceId,
          userId: actor.userId,
          devTaskBotId: bot.id,
          memberUserId: actor.userId,
        },
        select: { id: true },
      });
      return tx.devTask.create({
        data: {
          spaceId: actor.spaceId,
          id: requestId,
          projectId: project.id,
          ownerUserId: actor.userId,
          botId: bot.id,
          threadId: thread.id,
          title: input.title.trim(),
          status: "planning",
          executorKind: "native",
          baseRef,
          baseCommit,
          workspaceGeneration: 1,
          version: 1,
          activePlanVersion: 0,
          modelProvider: input.modelProvider ?? null,
          modelId: input.modelId ?? null,
          thinkingLevel: input.thinkingLevel ?? null,
          pinnedSkills,
          taskPreferences: input.taskPreferences ?? [],
        },
        select: { id: true },
      });
    })
    .catch((error: unknown) => {
      if (requestId && isUniqueViolation(error)) return { id: requestId };
      throw error;
    });

  await deps.events?.publishSpaceChange?.(actor.spaceId, "projects");
  return getDevTaskDetail(deps, actor, created.id);
}

export async function updateDevTask(
  deps: TaskModelDeps,
  actor: WorkspaceActor,
  input: {
    taskId: string;
    title?: string;
    modelProvider?: string | null;
    modelId?: string | null;
    thinkingLevel?: ThinkingLevel | null;
    taskPreferences?: TaskPreference[];
  },
): Promise<DevTaskDetail> {
  const task = await assertAuthorizedDevTask(deps, actor, input.taskId, {
    authorizedRoots: deps.config.authorizedRoots,
  });
  if (
    (input.modelProvider !== undefined || input.modelId !== undefined) &&
    Boolean(input.modelProvider) !== Boolean(input.modelId)
  ) {
    throw new ClientError("BAD_REQUEST", "Provide both modelProvider and modelId, or clear both.");
  }
  const { modelProvider = task.modelProvider, modelId = task.modelId } = input;
  const modelChanged = modelProvider !== task.modelProvider || modelId !== task.modelId;
  const { thinkingLevel = modelChanged ? null : undefined } = input;
  await assertTaskModelOffered(deps, actor, task.bot, { ...input, thinkingLevel }, task);
  await deps.prisma.devTask.update({
    where: { id: task.id },
    data: {
      ...(input.title ? { title: input.title.trim() } : {}),
      ...(input.modelProvider !== undefined ? { modelProvider: input.modelProvider } : {}),
      ...(input.modelId !== undefined ? { modelId: input.modelId } : {}),
      ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
      ...(input.taskPreferences !== undefined ? { taskPreferences: input.taskPreferences } : {}),
      version: { increment: 1 },
    },
  });
  await deps.events?.publishSpaceChange?.(actor.spaceId, "projects");
  return getDevTaskDetail(deps, actor, task.id);
}

export async function archiveDevTask(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  taskId: string,
  archived = true,
): Promise<DevTaskSummary> {
  const task = await assertAuthorizedDevTask(deps, actor, taskId, {
    includeArchived: true,
    authorizedRoots: deps.config.authorizedRoots,
  });
  await deps.prisma.$transaction(async (tx) => {
    await tx.devTask.update({
      where: { id: task.id },
      data: {
        archivedAt: archived ? new Date() : null,
        status: archived ? "archived" : "planning",
        version: { increment: 1 },
      },
    });
    if (archived) {
      await invalidatePendingTaskGrants(tx, task.id, "Task archived.");
    }
  });
  try {
    if (!archived) await reconcileTaskWorkspace(deps, actor, task.id);
  } finally {
    await deps.events?.publishSpaceChange?.(actor.spaceId, "projects");
  }
  const all = await listDevTasks(deps, actor, { projectId: task.projectId, includeArchived: true });
  const found = all.find((item) => item.id === task.id);
  if (!found) throw new IsolationError();
  return found;
}

export async function recoverTaskWorkspace(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  input: {
    taskId: string;
    action: DevRecoveryAction;
    operationKey: string;
    expectedVersion?: number;
  },
): Promise<DevTaskDetail> {
  let committed = false;
  await withTaskWriterLease(deps, input.taskId, async (lease) => {
    const task = await assertAuthorizedDevTask(deps, actor, input.taskId, {
      authorizedRoots: deps.config.authorizedRoots,
    });
    const repo = await resolveAuthorizedRepository(
      deps.config.authorizedRoots,
      task.project.repositoryKey,
    );
    const receipts = readRecoveryReceipts(deps.config.stateDir, task.spaceId, task.id);
    const existingReceipt = receipts[input.operationKey];
    if (existingReceipt && existingReceipt.action !== input.action) {
      throw new ClientError(
        "CONFLICT",
        "Recovery operationKey was already used for a different recovery action.",
      );
    }
    const { activeCandidate, expectedTree } = await readExpectedTree(deps, task);
    const assertTaskAsSeen = ({ version }: { version: number }) => {
      if (input.expectedVersion !== undefined && input.expectedVersion !== version) {
        throw new ClientError(
          "CONFLICT",
          "This task has changed since you looked at it, so nothing was recovered. Check it, then choose again.",
        );
      }
    };
    const lockTaskAsSeen = async (tx: Prisma.TransactionClient) => {
      await assertLeaseHeld(tx, lease);
      await tx.$queryRaw`SELECT id FROM dev_tasks WHERE id = ${task.id} FOR UPDATE`;
      assertTaskAsSeen(
        await tx.devTask.findUniqueOrThrow({
          where: { id: task.id },
          select: { version: true },
        }),
      );
    };

    if (input.action === "capture_drift") {
      if (!task.workspacePath || !existsSync(path.join(task.workspacePath, ".git"))) {
        throw new ClientError("CONFLICT", "No materialized workspace exists to capture.");
      }
      const replay = await deps.prisma.devTaskCandidate.findUnique({
        where: { taskId_operationKey: { taskId: task.id, operationKey: input.operationKey } },
      });
      if (!replay) {
        const snapshot = await captureWorkspaceSnapshot({
          worktreePath: task.workspacePath,
          baseCommit: task.baseCommit,
        });
        if (
          snapshot.treeDigest === expectedTree.treeDigest &&
          matchesRecordedPatch(snapshot, expectedTree)
        ) {
          return;
        }
        await deps.prisma.$transaction(async (tx) => {
          await lockTaskAsSeen(tx);
          await interruptRunningChecks(tx, task.id);
          await publishTaskCandidateSnapshot(tx, {
            task,
            operationKey: input.operationKey,
            summary: "Captured drifted workspace changes",
            snapshot,
          });
        });
        committed = true;
        writeRecoveryReceipt(deps.config.stateDir, task.spaceId, task.id, {
          operationKey: input.operationKey,
          action: "capture_drift",
          fromGeneration: task.workspaceGeneration,
          toGeneration: task.workspaceGeneration,
          completedAt: new Date().toISOString(),
        });
      }
    } else if (input.action === "reset_to_base") {
      const existingCandidateWithKey = await deps.prisma.devTaskCandidate.findUnique({
        where: { taskId_operationKey: { taskId: task.id, operationKey: input.operationKey } },
        select: { id: true },
      });
      if (existingCandidateWithKey) {
        throw new ClientError(
          "CONFLICT",
          "Recovery operationKey was already used for a workspace candidate operation.",
        );
      }
      if (existingReceipt && task.workspaceGeneration >= existingReceipt.toGeneration) {
        return;
      }
      assertTaskAsSeen(task);
      const nextGeneration = existingReceipt?.toGeneration ?? task.workspaceGeneration + 1;
      const nextPath = await ensureTaskWorktree({
        stateDir: deps.config.stateDir,
        spaceId: task.spaceId,
        taskId: task.id,
        generation: nextGeneration,
        repoPath: repo.canonicalPath,
        baseCommit: task.baseCommit,
      });
      // Record the target generation before committing so a retry after crash cannot reset newer work.
      writeRecoveryReceipt(deps.config.stateDir, task.spaceId, task.id, {
        operationKey: input.operationKey,
        action: "reset_to_base",
        fromGeneration: task.workspaceGeneration,
        toGeneration: nextGeneration,
        completedAt: new Date().toISOString(),
      });
      await deps.prisma.$transaction(async (tx) => {
        await lockTaskAsSeen(tx);
        await invalidatePendingTaskGrants(
          tx,
          task.id,
          `Workspace reset to generation ${nextGeneration}.`,
        );
        await interruptRunningChecks(tx, task.id);
        await tx.devTask.update({
          where: { id: task.id },
          data: {
            workspacePath: nextPath,
            workspaceGeneration: nextGeneration,
            approvedPlanVersion: null,
            approvedWorkspaceGeneration: null,
            activeCandidateId: null,
            activeOperationKey: null,
            interruptionReason: null,
            status: "planning",
            lastReconciledAt: new Date(),
            version: { increment: 1 },
          },
        });
      });
      committed = true;
    } else if (input.action === "clear_interruption") {
      if (existingReceipt) return;
      let drifted = false;
      if (task.workspacePath && existsSync(path.join(task.workspacePath, ".git"))) {
        const snap = await captureWorkspaceSnapshot({
          worktreePath: task.workspacePath,
          baseCommit: task.baseCommit,
        });
        drifted = snap.treeDigest !== expectedTree.treeDigest;
      }
      const nextStatus = computeStatusAfterClearingInterruption({
        driftDetected: drifted,
        hasActiveCandidate: Boolean(activeCandidate),
        hasApprovedPlan: Boolean(task.approvedPlanVersion),
      });
      await deps.prisma.$transaction(async (tx) => {
        await lockTaskAsSeen(tx);
        await interruptRunningChecks(tx, task.id);
        await tx.devTask.update({
          where: { id: task.id },
          data: {
            activeOperationKey: null,
            interruptionReason: drifted
              ? "Workspace files still differ from the last saved candidate. Capture drift or reset."
              : null,
            status: nextStatus,
            lastReconciledAt: new Date(),
            version: { increment: 1 },
          },
        });
      });
      committed = true;
      writeRecoveryReceipt(deps.config.stateDir, task.spaceId, task.id, {
        operationKey: input.operationKey,
        action: "clear_interruption",
        fromGeneration: task.workspaceGeneration,
        toGeneration: task.workspaceGeneration,
        completedAt: new Date().toISOString(),
      });
    }
  }).finally(async () => {
    if (committed) await deps.events?.publishSpaceChange?.(actor.spaceId, "projects");
  });
  return getDevTaskDetail(deps, actor, input.taskId);
}
