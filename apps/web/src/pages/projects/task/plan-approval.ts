import type { DevTaskDetail } from "@rakazo/contracts";
import { hasActiveGrant, latestPlanRevision, planApprovalKey } from "../inspector-helpers";

/** The grants approving the current plan still needs, each with the key that makes a retry safe. */
export function approvalGrants(task: DevTaskDetail) {
  const plan = latestPlanRevision(task);
  if (!plan) return [];
  const operations = plan.namedChecks.length
    ? (["workspace.write", "workspace.check"] as const)
    : (["workspace.write"] as const);
  return operations
    .filter((operation) => !hasActiveGrant(task, plan, operation))
    .map((operation) => {
      // The server refuses a key whose grant it withdrew, so each withdrawal needs a new one.
      const withdrawn = task.grants.filter(
        (grant) =>
          grant.planVersion === plan.version &&
          grant.workspaceGeneration === task.workspaceGeneration &&
          grant.operation === operation &&
          grant.status === "invalidated",
      ).length;
      const key = planApprovalKey(plan.version, task.workspaceGeneration, operation);
      return { operation, operationKey: withdrawn ? `${key}:${withdrawn}` : key };
    });
}
