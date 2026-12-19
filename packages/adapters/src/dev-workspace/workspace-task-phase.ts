import type { DevTaskPhase } from "@rakazo/contracts";
import { RunStatus } from "@rakazo/contracts";
import {
  BACKGROUND_HELPER_TRIGGER,
  BACKGROUND_RUN_TRIGGERS,
  isTerminal,
  WAITING_ON_USER_RUN_STATUSES,
  WORKING_RUN_STATUSES,
} from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { parsePlanStringList } from "./workspace-service-shared.js";

type CheckReceipt = { checkName: string; status: string; createdAt: Date };

/**
 * The receipt each check a plan names stands on: its newest run on the candidate since the plan was
 * created. `checks` are the candidate's, newest first.
 */
export function latestNamedCheckReceipts<T extends CheckReceipt>(
  checks: readonly T[],
  plan: { namedChecks: readonly string[]; createdAt: Date },
): T[] {
  const latest = new Map<string, T>();
  for (const check of checks) {
    if (check.createdAt < plan.createdAt || !plan.namedChecks.includes(check.checkName)) continue;
    if (!latest.has(check.checkName)) latest.set(check.checkName, check);
  }
  return [...latest.values()];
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
  | { kind: "idle" };

const FINISHED_RUN_STATUSES = RunStatus.options.filter(isTerminal);
const HELPER_ASKING_STATUS = "waiting_input" satisfies RunStatus;

/**
 * Whose turn each task chat is, read as the chat reads its runs (`threadSnapshot` in the API, held
 * to this by a differential test): a run waits on the person, a helper's question included; else a
 * run works in the chat; else the newest finished run failed. One row per thread.
 */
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
          : { kind: "idle" },
    ]),
  );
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
  plans: readonly {
    id: string;
    version: number;
    workspaceGeneration: number;
    status: string;
    namedChecks: Prisma.JsonValue;
    createdAt: Date;
  }[];
  /** Approvals that still stand, as `taskPhaseGrantRead` reads them. */
  grants: readonly {
    planVersion: number;
    workspaceGeneration: number;
    operation: string;
    grantedAt: Date;
  }[];
  candidate: { planVersion: number; createdAt: Date } | null;
  /** The active candidate's checks, newest first. */
  checks: readonly CheckReceipt[];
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
  return {
    version: plan.version,
    createdAt: plan.createdAt,
    namedChecks: parsePlanStringList(plan.id, "namedChecks", plan.namedChecks),
    approved,
    mayWrite: approved && approvals.some((grant) => grant.operation === "workspace.write"),
    approvedAt: approvals.map((grant) => grant.grantedAt),
  };
}

/**
 * Whether the person or the agent moved the task on after the run ended. A check counts from when
 * its row was created, so one recorded before the run failed does not answer the failure; a reset
 * leaves no newer row, so the failure still shows after it.
 */
function movedOnSince(
  facts: TaskPhaseFacts,
  plan: ReturnType<typeof currentPlan>,
  ended: Date,
): boolean {
  return [
    plan?.createdAt,
    ...(plan?.approvedAt ?? []),
    facts.candidate?.createdAt,
    facts.checks[0]?.createdAt,
  ].some((at) => at !== undefined && at > ended);
}

export function taskPhase(facts: TaskPhaseFacts): DevTaskPhase {
  const { task, candidate, turn } = facts;
  if (task.archivedAt || task.status === "archived") return "archived";
  if (task.status === "interrupted") return "interrupted";
  if (task.status === "drifted") return "drifted";
  if (turn.kind === "asking") return "asking";
  if (facts.checks.some((check) => check.status === "queued" || check.status === "running")) {
    return "checking";
  }
  const plan = currentPlan(facts);
  if (turn.kind === "working") return plan?.mayWrite ? "working" : "planning";
  if (turn.kind === "failed" && !movedOnSince(facts, plan, turn.endedAt)) return "failed";
  // A new draft outranks an earlier candidate's results: the person approves it next.
  if (plan && !plan.approved) return "plan_ready";
  if (plan && candidate) {
    // Checks that pass on a change made under an earlier plan say nothing of the plan the person
    // has since allowed to write.
    if (candidate.planVersion < plan.version && plan.mayWrite) return "stopped";
    if (task.status === "verified") return "verified";
    const receipts = latestNamedCheckReceipts(facts.checks, plan);
    if (receipts.some((check) => check.status === "failed")) return "check_failed";
    if (receipts.some((check) => check.status === "interrupted")) return "check_interrupted";
    return "changed";
  }
  // An approved plan with no change yet: without a standing write approval (checks alone were
  // approved, or the write approval was withdrawn) the person has still to allow the change.
  if (plan) return plan.mayWrite ? "stopped" : "plan_ready";
  return "new";
}
