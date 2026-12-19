import type { DevTaskDetail, RunStatus } from "@rakazo/contracts";
import { DEV_TASK_PHASE_TURN, DevTaskPhaseSchema } from "@rakazo/contracts";
import { isRunWaitingOnUser, isRunWorking } from "@rakazo/core";
import { approvedCurrentPlan, hasActiveGrant, latestPlanRevision } from "./inspector-helpers";

export const TASK_PHASES = DevTaskPhaseSchema.options;
export type TaskPhase = (typeof TASK_PHASES)[number];

export const TASK_PHASE_TURN = DEV_TASK_PHASE_TURN;

function phaseFromStatus(task: DevTaskDetail, runStatus: RunStatus | null): TaskPhase {
  if (task.archivedAt !== null || task.status === "archived") return "archived";
  if (isRunWaitingOnUser(runStatus)) return "asking";
  const plan = latestPlanRevision(task);
  const approved = plan !== null && approvedCurrentPlan(task)?.id === plan.id;
  const mayWrite = approved && hasActiveGrant(task, plan, "workspace.write");
  if (isRunWorking(runStatus)) return mayWrite ? "working" : "planning";
  if (task.latestCheckStatus === "queued" || task.latestCheckStatus === "running") {
    return "checking";
  }
  if (task.status === "interrupted") return "interrupted";
  if (task.status === "drifted") return "drifted";
  if (runStatus === "failed") return "failed";
  if (plan && !approved) return "plan_ready";
  const candidate = task.activeCandidate;
  if (plan && candidate) {
    if (candidate.planVersion < plan.version && mayWrite) return "stopped";
    if (task.status === "verified") return "verified";
    if (task.latestCheckStatus === "failed") return "check_failed";
    if (task.latestCheckStatus === "interrupted") return "check_interrupted";
    return "changed";
  }
  if (plan) return mayWrite ? "stopped" : "plan_ready";
  return "new";
}

export function phaseOf(task: DevTaskDetail, runStatus: RunStatus | null): TaskPhase {
  // compat-shim(after v0.32.0): a server one release older sends no phase.
  return task.phase ?? phaseFromStatus(task, runStatus);
}
