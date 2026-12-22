import type { DevTaskDetail } from "@rakazo/contracts";
import { hasActiveGrant, latestPlanRevision, planApprovalKey } from "../plan-state";

/** The key of the current plan's active grant, or the key its next approval will use. */
export function grantKey(
  task: DevTaskDetail,
  operation: "workspace.write" | "workspace.check",
): string {
  const grants = task.grants.filter(
    (grant) =>
      grant.planVersion === task.activePlanVersion &&
      grant.workspaceGeneration === task.workspaceGeneration &&
      grant.operation === operation,
  );
  const active = grants.find((grant) => grant.status !== "invalidated");
  if (active) return active.operationKey;
  const key = planApprovalKey(task.activePlanVersion, task.workspaceGeneration, operation);
  return grants.length ? `${key}:${grants.length}` : key;
}

export function approvalGrants(task: DevTaskDetail) {
  const plan = latestPlanRevision(task);
  if (!plan) return [];
  const operations = plan.namedChecks.length
    ? (["workspace.write", "workspace.check"] as const)
    : (["workspace.write"] as const);
  return operations
    .filter((operation) => !hasActiveGrant(task, plan, operation))
    .map((operation) => ({ operation, operationKey: grantKey(task, operation) }));
}
