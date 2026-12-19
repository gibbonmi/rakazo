import type { DevPlanRevision, DevTaskDetail } from "@rakazo/contracts";

export function latestPlanRevision(task: DevTaskDetail): DevPlanRevision | null {
  return (
    task.plans.find(
      (plan) =>
        plan.version === task.activePlanVersion &&
        plan.workspaceGeneration === task.workspaceGeneration,
    ) ?? null
  );
}

/** After a start over the plan is still the person's, but not yet saved for the new worktree. */
export function planBeforeStartOver(task: DevTaskDetail): DevPlanRevision | null {
  if (latestPlanRevision(task)) return null;
  return task.plans.find((plan) => plan.version === task.activePlanVersion) ?? null;
}

export function approvedCurrentPlan(task: DevTaskDetail): DevPlanRevision | null {
  if (
    task.approvedPlanVersion === null ||
    task.approvedWorkspaceGeneration !== task.workspaceGeneration
  ) {
    return null;
  }
  const matched = task.plans.find(
    (plan) =>
      plan.version === task.approvedPlanVersion &&
      plan.workspaceGeneration === task.workspaceGeneration &&
      plan.status === "approved",
  );
  return matched ?? null;
}

export function hasActiveGrant(
  task: DevTaskDetail,
  plan: DevPlanRevision | null,
  operation: "workspace.write" | "workspace.check",
): boolean {
  if (!plan) return false;
  return task.grants.some(
    (grant) =>
      grant.planVersion === plan.version &&
      grant.workspaceGeneration === task.workspaceGeneration &&
      grant.operation === operation &&
      (grant.status === "granted" || grant.status === "consumed"),
  );
}

export function planApprovalKey(
  planVersion: number,
  workspaceGeneration: number,
  operation: "workspace.write" | "workspace.check",
): string {
  const suffix = operation === "workspace.check" ? "check" : "write";
  return `approve:v${planVersion}:g${workspaceGeneration}:${suffix}`;
}
