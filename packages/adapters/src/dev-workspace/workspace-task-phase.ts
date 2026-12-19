import type { DevTaskPhase } from "@rakazo/contracts";
import { isRunWaitingOnUser, isRunWorking } from "@rakazo/core";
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

interface ThreadRuns {
  latest: { status: string; completedAt: Date | null; updatedAt: Date } | null;
  /** Any run on the thread, not only the newest, can be waiting for the person's answer. */
  waitingInput: boolean;
}

/** One row per thread whatever its run history: the newest run by the same order as the chat. */
export async function readThreadRuns(
  prisma: PrismaClient,
  threadIds: readonly string[],
): Promise<Map<string, ThreadRuns>> {
  if (threadIds.length === 0) return new Map();
  const rows = await prisma.$queryRaw<
    Array<{
      threadId: string;
      status: string | null;
      completedAt: Date | null;
      updatedAt: Date | null;
      waitingInput: boolean;
    }>
  >`SELECT t.id AS "threadId", latest.status, latest."completedAt", latest."updatedAt",
      EXISTS (
        SELECT 1 FROM runs w WHERE w."threadId" = t.id AND w.status = 'waiting_input'
      ) AS "waitingInput"
    FROM unnest(${threadIds}::text[]) AS t(id)
    LEFT JOIN LATERAL (
      SELECT r.status, r."completedAt", r."updatedAt" FROM runs r
      WHERE r."threadId" = t.id
      ORDER BY r."createdAt" DESC, r.id DESC
      LIMIT 1
    ) latest ON true`;
  return new Map(
    rows.map((row) => [
      row.threadId,
      {
        latest:
          row.status && row.updatedAt
            ? { status: row.status, completedAt: row.completedAt, updatedAt: row.updatedAt }
            : null,
        waitingInput: row.waitingInput,
      },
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
  runs: ThreadRuns;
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
 * it started, so one already running when the run failed does not answer the failure; a reset
 * leaves no newer row, so the failure still shows after it.
 */
function movedOnSince(
  facts: TaskPhaseFacts,
  plan: ReturnType<typeof currentPlan>,
  run: NonNullable<ThreadRuns["latest"]>,
): boolean {
  const ended = run.completedAt ?? run.updatedAt;
  return [
    plan?.createdAt,
    ...(plan?.approvedAt ?? []),
    facts.candidate?.createdAt,
    facts.checks[0]?.createdAt,
  ].some((at) => at !== undefined && at > ended);
}

export function taskPhase(facts: TaskPhaseFacts): DevTaskPhase {
  const { task, candidate } = facts;
  const run = facts.runs.latest;
  if (task.archivedAt || task.status === "archived") return "archived";
  if (task.status === "interrupted") return "interrupted";
  if (task.status === "drifted") return "drifted";
  if (facts.runs.waitingInput || isRunWaitingOnUser(run?.status)) return "asking";
  if (facts.checks.some((check) => check.status === "queued" || check.status === "running")) {
    return "checking";
  }
  const plan = currentPlan(facts);
  if (isRunWorking(run?.status)) return plan?.mayWrite ? "working" : "planning";
  if (run?.status === "failed" && !movedOnSince(facts, plan, run)) return "failed";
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
  // Approved for checks alone, with no change yet: the person has still to allow one.
  if (plan) return plan.mayWrite ? "stopped" : "plan_ready";
  return "new";
}
