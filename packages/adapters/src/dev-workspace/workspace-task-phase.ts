import type { DevTaskDetail, DevTaskPhase, MessageBlock } from "@rakazo/contracts";
import { RunStatus } from "@rakazo/contracts";
import {
  ACTIVE_RUN_STATUSES,
  BACKGROUND_HELPER_TRIGGER,
  BACKGROUND_RUN_TRIGGERS,
  isBackgroundRunTrigger,
  isRunWaitingOnUser,
  isRunWorking,
  isTerminal,
  userVisibleMessages,
  visibleTranscriptBlock,
  WAITING_ON_USER_RUN_STATUSES,
  WORKING_RUN_STATUSES,
} from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { contentEncryptionOf, findTextAnswerableAsk, readMessageBlocks } from "@rakazo/db";
import { parsePlanStringList } from "./workspace-service-shared.js";

type CheckReceipt = { checkName: string; status: string; createdAt: Date };

function latestNamedCheckReceipts(
  checks: readonly CheckReceipt[],
  plan: { namedChecks: readonly string[]; createdAt: Date },
): CheckReceipt[] {
  const latest = new Map<string, CheckReceipt>();
  for (const check of checks) {
    if (check.createdAt < plan.createdAt || !plan.namedChecks.includes(check.checkName)) continue;
    const seen = latest.get(check.checkName);
    if (!seen || check.createdAt > seen.createdAt) latest.set(check.checkName, check);
  }
  return [...latest.values()];
}

export async function everyNamedCheckPassed(
  db: Prisma.TransactionClient,
  input: { taskId: string; planVersion: number; candidateId: string },
): Promise<boolean> {
  const plan = await db.devPlanRevision.findUniqueOrThrow({
    where: { taskId_version: { taskId: input.taskId, version: input.planVersion } },
    select: { id: true, namedChecks: true, createdAt: true },
  });
  const checks = await db.devTaskCheck.findMany({
    where: { taskId: input.taskId, candidateId: input.candidateId },
    select: { checkName: true, status: true, createdAt: true },
  });
  const namedChecks = parsePlanStringList(plan.id, "namedChecks", plan.namedChecks);
  const results = latestNamedCheckReceipts(checks, { namedChecks, createdAt: plan.createdAt });
  return (
    namedChecks.length > 0 &&
    namedChecks.every((name) =>
      results.some((check) => check.checkName === name && check.status === "passed"),
    )
  );
}

export function isUnfinishedCheck(check: { status: string }): boolean {
  return check.status === "queued" || check.status === "running";
}

export function liveCheckStatus(check: { status: string }, writerActive: boolean): string {
  return isUnfinishedCheck(check) && !writerActive ? "interrupted" : check.status;
}

export const taskPhasePlanRead = {
  select: {
    id: true,
    version: true,
    workspaceGeneration: true,
    status: true,
    namedChecks: true,
    createdAt: true,
  },
} satisfies Prisma.DevPlanRevisionFindManyArgs;

export const taskPhaseGrantRead = {
  where: { status: { in: ["granted", "consumed"] } },
  select: { planVersion: true, workspaceGeneration: true, operation: true, grantedAt: true },
} satisfies Prisma.DevPlanGrantFindManyArgs;

type ThreadTurn =
  | { kind: "asking" }
  | { kind: "working" }
  | { kind: "failed"; endedAt: Date }
  | { kind: "stopped" }
  | { kind: "idle" };

const FINISHED_RUN_STATUSES = RunStatus.options.filter(isTerminal);
const HELPER_ASKING_STATUS = "waiting_input" satisfies RunStatus;

export async function readThreadTurns(
  prisma: PrismaClient,
  threads: readonly { threadId: string; botId: string }[],
): Promise<Map<string, ThreadTurn>> {
  if (threads.length === 0) return new Map();
  const background = [...BACKGROUND_RUN_TRIGGERS];
  const rows = await prisma.$queryRaw<
    Array<{
      threadId: string;
      active: "asking" | "working" | null;
      status: string | null;
      completedAt: Date | null;
      updatedAt: Date | null;
    }>
  >`SELECT t.id AS "threadId",
      CASE
        WHEN EXISTS (
          SELECT 1 FROM runs r
          WHERE r."threadId" = t.id AND r."botId" = t."botId"
            AND r.status = ANY(${[...WAITING_ON_USER_RUN_STATUSES]}::text[])
        ) OR EXISTS (
          SELECT 1 FROM runs h JOIN messages m ON m.id = h."sourceMessageId"
          WHERE m."threadId" = t.id AND h."botId" = t."botId"
            AND h.trigger = ${BACKGROUND_HELPER_TRIGGER} AND h.status = ${HELPER_ASKING_STATUS}
        ) THEN 'asking'
        WHEN EXISTS (
          SELECT 1 FROM runs r
          WHERE r."threadId" = t.id AND r."botId" = t."botId"
            AND r.status = ANY(${[...WORKING_RUN_STATUSES]}::text[])
            AND r.trigger <> ALL(${background}::text[])
        ) THEN 'working'
      END AS active,
      finished.status, finished."completedAt", finished."updatedAt"
    FROM unnest(
      ${threads.map((thread) => thread.threadId)}::text[],
      ${threads.map((thread) => thread.botId)}::text[]
    ) AS t(id, "botId")
    LEFT JOIN LATERAL (
      SELECT r.status, r."completedAt", r."updatedAt" FROM runs r
      WHERE r."threadId" = t.id AND r."botId" = t."botId"
        AND r.status = ANY(${FINISHED_RUN_STATUSES}::text[])
        AND r.trigger <> ALL(${background}::text[])
      ORDER BY r."createdAt" DESC, r.id DESC
      LIMIT 1
    ) finished ON true`;
  return new Map(
    rows.map((row): [string, ThreadTurn] => [
      row.threadId,
      row.active
        ? { kind: row.active }
        : row.status === "failed" && row.updatedAt
          ? { kind: "failed", endedAt: row.completedAt ?? row.updatedAt }
          : { kind: row.status === "cancelled" ? "stopped" : "idle" },
    ]),
  );
}

type AnswerRow = {
  id: string;
  threadId: string;
  role: string;
  botId: string | null;
  authorUserId: string | null;
  blocks: Prisma.JsonValue;
  replyToMessageId: string | null;
  runId: string | null;
  trigger: string | null;
  runStatus: string | null;
};

function answered(rows: AnswerRow[], botId: string, userId: string): boolean {
  const peerRuns = new Set<string>();
  const messages: (Omit<AnswerRow, "blocks" | "runId"> & {
    blocks: MessageBlock[];
    runId?: string;
  })[] = [];
  for (const row of rows) {
    if (row.runId && !row.trigger) return false;
    if (isBackgroundRunTrigger(row.trigger) || row.trigger === BACKGROUND_HELPER_TRIGGER) continue;
    const { blocks, intact } = readMessageBlocks(row);
    if (!intact) return false;
    if (
      blocks.some(
        (block) =>
          block.kind === "app_connect" &&
          block.requestedByUserId &&
          block.requestedByUserId !== userId,
      )
    )
      continue;
    if (row.runId && row.trigger === "bot_message") peerRuns.add(row.runId);
    messages.push({
      ...row,
      runId: row.runId ?? undefined,
      blocks: blocks.map(visibleTranscriptBlock),
    });
  }
  const visible = userVisibleMessages(messages, {
    knownPeerRunIds: peerRuns,
    includeDelegatedReplyText: false,
  });
  let prompt = false;
  let reply = false;
  for (const message of visible) {
    const text = message.blocks.some(
      (block) =>
        block.kind === "text" && typeof block.text === "string" && block.text.trim() !== "",
    );
    if (message.role === "user") {
      prompt =
        (!message.authorUserId || message.authorUserId === userId) &&
        (text || message.blocks.some((block) => block.kind === "file" || block.kind === "image"));
      reply = false;
    } else if (
      message.role === "bot" &&
      text &&
      (!message.runId || message.runStatus === "completed")
    ) {
      reply = prompt && message.botId === botId;
    }
  }
  return reply;
}

export async function readAnsweredThreads(
  prisma: PrismaClient,
  actor: { spaceId: string; userId: string },
  tasks: readonly { threadId: string; botId: string; phase: DevTaskPhase }[],
  turns: ReadonlyMap<string, ThreadTurn>,
): Promise<Set<string>> {
  const eligible = tasks.filter(
    (task) => task.phase === "new" && turns.get(task.threadId)?.kind === "idle",
  );
  const result = new Set<string>();
  if (!eligible.length) return result;
  const verifiedThreads = await prisma.thread.findMany({
    where: {
      id: { in: eligible.map((task) => task.threadId) },
      spaceId: actor.spaceId,
      userId: actor.userId,
      memberUserId: actor.userId,
      devTaskBot: { archivedAt: null },
      devTask: { archivedAt: null, project: { archivedAt: null } },
    },
    select: { id: true, spaceId: true, userId: true, devTaskBotId: true },
  });
  const bots = new Map(verifiedThreads.map((thread) => [thread.id, thread.devTaskBotId]));
  const threads = eligible.filter((task) => bots.get(task.threadId) === task.botId);
  if (!threads.length) return result;
  const rows = await prisma.$queryRaw<AnswerRow[]>`
    SELECT m.id, m."threadId", m.role, m."botId", m."authorUserId", m.blocks,
           m."replyToMessageId", m."runId", r.trigger, r.status AS "runStatus"
    FROM unnest(
      ${threads.map((task) => task.threadId)}::text[],
      ${threads.map((task) => task.botId)}::text[]
    ) AS t(id, "botId")
    CROSS JOIN LATERAL (
      SELECT id, "threadId", seq, role, "botId", "authorUserId", blocks, "replyToMessageId", "runId"
      FROM messages WHERE "threadId" = t.id ORDER BY seq DESC LIMIT 32
    ) m
    LEFT JOIN runs r ON r.id = m."runId" AND r."spaceId" = ${actor.spaceId} AND r."botId" = t."botId"
      AND (r."threadId" = t.id OR (r.trigger = ${BACKGROUND_HELPER_TRIGGER} AND EXISTS (
        SELECT 1 FROM messages source
        WHERE source.id = r."sourceMessageId" AND source."threadId" = t.id
      )))
    ORDER BY m."threadId", m.seq`;
  const opened = (await contentEncryptionOf(prisma)?.openRows("Message", rows)) ?? rows;
  const byThread = new Map<string, AnswerRow[]>();
  for (const row of opened) {
    const messages = byThread.get(row.threadId);
    if (messages) messages.push(row);
    else byThread.set(row.threadId, [row]);
  }
  for (const task of threads) {
    if (answered(byThread.get(task.threadId) ?? [], task.botId, actor.userId))
      result.add(task.threadId);
  }
  return result;
}

export interface TaskPhaseFacts {
  task: {
    status: string;
    archivedAt: Date | null;
    workspaceGeneration: number;
    activePlanVersion: number;
    approvedPlanVersion: number | null;
    approvedWorkspaceGeneration: number | null;
  };
  plans: readonly Prisma.DevPlanRevisionGetPayload<typeof taskPhasePlanRead>[];
  grants: readonly Prisma.DevPlanGrantGetPayload<typeof taskPhaseGrantRead>[];
  candidate: { planVersion: number; createdAt: Date; acceptedAt: Date | null } | null;
  checks: readonly CheckReceipt[];
  writerActive: boolean;
  turn: ThreadTurn;
}

function currentPlan({ task, plans, grants }: TaskPhaseFacts) {
  const plan = plans.find(
    (revision) =>
      revision.version === task.activePlanVersion &&
      revision.workspaceGeneration === task.workspaceGeneration,
  );
  if (!plan) return null;
  const approvals = grants.filter(
    (grant) =>
      grant.planVersion === plan.version && grant.workspaceGeneration === task.workspaceGeneration,
  );
  const approved =
    plan.status === "approved" &&
    task.approvedPlanVersion === plan.version &&
    task.approvedWorkspaceGeneration === task.workspaceGeneration;
  const writeApprovedAt = approvals
    .filter((grant) => grant.operation === "workspace.write")
    .map((grant) => grant.grantedAt);
  return {
    version: plan.version,
    createdAt: plan.createdAt,
    namedChecks: parsePlanStringList(plan.id, "namedChecks", plan.namedChecks),
    approved,
    mayWrite: approved && writeApprovedAt.length > 0,
    approvedAt: approvals.map((grant) => grant.grantedAt),
    writeApprovedAt,
  };
}

function movedOnSince(
  facts: TaskPhaseFacts,
  plan: ReturnType<typeof currentPlan>,
  ended: Date,
): boolean {
  return [
    plan?.createdAt,
    ...(plan?.approvedAt ?? []),
    facts.candidate?.createdAt,
    facts.candidate?.acceptedAt ?? undefined,
    ...facts.checks.map((check) => check.createdAt),
  ].some((at) => at !== undefined && at > ended);
}

export function taskPhase(facts: TaskPhaseFacts): DevTaskPhase {
  const { task, candidate, turn } = facts;
  if (task.archivedAt || task.status === "archived") return "archived";
  if (turn.kind === "asking") return "asking";
  const plan = currentPlan(facts);
  if (turn.kind === "working") return plan?.mayWrite ? "working" : "planning";
  const checks = facts.checks.map((check) => ({
    ...check,
    status: liveCheckStatus(check, facts.writerActive),
  }));
  if (checks.some(isUnfinishedCheck)) return "checking";
  if (task.status === "interrupted") return "interrupted";
  if (task.status === "drifted") return "drifted";
  if (turn.kind === "failed" && !movedOnSince(facts, plan, turn.endedAt)) return "failed";
  if (plan && !plan.approved) return "plan_ready";
  if (plan && candidate) {
    const acceptedAt = candidate.acceptedAt;
    const acceptedAfterWriteGrant =
      acceptedAt !== null && plan.writeApprovedAt.every((grantedAt) => acceptedAt >= grantedAt);
    if (candidate.planVersion < plan.version && plan.mayWrite && !acceptedAfterWriteGrant) {
      return "stopped";
    }
    if (acceptedAt !== null) return "accepted";
    if (task.status === "verified") return "verified";
    const receipts = latestNamedCheckReceipts(checks, plan);
    if (receipts.some((check) => check.status === "failed")) return "check_failed";
    if (receipts.some((check) => check.status === "interrupted")) return "check_interrupted";
    return "changed";
  }
  if (candidate?.acceptedAt) return "accepted";
  if (plan) return plan.mayWrite ? "stopped" : "plan_ready";
  return turn.kind === "stopped" && facts.plans.length === 0 ? "stopped" : "new";
}

export async function readPlanApprovalWhileAsking(
  prisma: PrismaClient,
  actor: { userId: string },
  { threadId, botId }: { threadId: string; botId: string },
  facts: TaskPhaseFacts,
): Promise<DevTaskDetail["planApprovalWhileAsking"]> {
  if (facts.turn.kind !== "asking") return undefined;
  if (taskPhase({ ...facts, turn: { kind: "idle" } }) !== "plan_ready") return undefined;
  const runs = await prisma.run.findMany({
    where: { threadId, botId, status: { in: [...ACTIVE_RUN_STATUSES] } },
    orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
    select: { id: true, status: true, trigger: true, userId: true },
  });
  if (runs.some((run) => isRunWorking(run.status) && !isBackgroundRunTrigger(run.trigger)))
    return undefined;
  const waiting = runs.filter((run) => isRunWaitingOnUser(run.status));
  if (waiting.length === 0) return { replyToMessageId: null };
  for (const run of waiting) {
    if (run.status !== "waiting_input" || run.userId !== actor.userId) continue;
    const question = await findTextAnswerableAsk(prisma, { threadId, runId: run.id });
    if (question) return { replyToMessageId: question.messageId };
  }
  return undefined;
}
