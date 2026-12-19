import type { DevTaskDetail, DevTaskSummary, RunStatus } from "@rakazo/contracts";
import { DevTaskPhaseSchema } from "@rakazo/contracts";
import { isRunWaitingOnUser, isRunWorking } from "@rakazo/core";
import { approvedCurrentPlan, hasActiveGrant } from "./inspector-helpers";

export const TASK_PHASES = DevTaskPhaseSchema.options;
export type TaskPhase = (typeof TASK_PHASES)[number];

type TaskTurn = "agent" | "you" | "closed";

export const TASK_PHASE_TURN: Record<TaskPhase, TaskTurn> = {
  new: "you",
  planning: "agent",
  plan_ready: "you",
  working: "agent",
  asking: "you",
  stopped: "you",
  changed: "you",
  checking: "agent",
  check_failed: "you",
  check_interrupted: "you",
  verified: "you",
  failed: "you",
  interrupted: "you",
  drifted: "you",
  archived: "closed",
};

/**
 * The phase of a task, from the task and the status of the latest run on its thread. A task list
 * row passes the summary; the full task also says whether the plan's write grant still stands.
 */
export function phaseOf(
  task: DevTaskSummary | DevTaskDetail,
  runStatus: RunStatus | null,
): TaskPhase {
  // compat-shim(after v0.32.0): a server that does not send the task's phase leaves it to be
  // derived here from the task's status fields and its run's status.
  if (task.archivedAt || task.status === "archived") return "archived";
  if (task.status === "interrupted") return "interrupted";
  if (task.status === "drifted") return "drifted";
  if (task.hasPendingApproval || isRunWaitingOnUser(runStatus)) return "asking";
  if (task.latestCheckStatus === "running" || task.latestCheckStatus === "queued") {
    return "checking";
  }
  const plan = planState(task);
  // An approved plan whose write grant was withdrawn lets the agent edit nothing.
  const writing =
    plan === "approved" &&
    (!("grants" in task) || hasActiveGrant(task, approvedCurrentPlan(task), "workspace.write"));
  if (isRunWorking(runStatus)) return writing ? "working" : "planning";
  if (runStatus === "failed") return "failed";
  // A new plan keeps the earlier change and its checks, but the person has to approve it next.
  if (plan === "draft") return "plan_ready";
  if (task.activeCandidateId) {
    if (task.status === "verified") return "verified";
    if (task.latestCheckStatus === "failed") return "check_failed";
    if (task.latestCheckStatus === "interrupted") return "check_interrupted";
    return "changed";
  }
  if (writing) return "stopped";
  return plan === "approved" ? "plan_ready" : "new";
}

function planState(task: DevTaskSummary | DevTaskDetail): "none" | "draft" | "approved" {
  if (task.activePlanVersion === 0) return "none";
  return task.approvedPlanVersion === task.activePlanVersion &&
    task.approvedWorkspaceGeneration === task.workspaceGeneration
    ? "approved"
    : "draft";
}
