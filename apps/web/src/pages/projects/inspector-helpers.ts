import type { DevPlanGrant, DevPlanRevision, DevTaskDetail } from "@rakazo/contracts";
import { newClientId } from "@rakazo/core";
import { useRef } from "react";

export {
  approvedCurrentPlan,
  hasActiveGrant,
  latestPlanRevision,
  planApprovalKey,
} from "./plan-state";

export function useRetryKeyPool() {
  const keysRef = useRef(new Map<string, string>());
  return {
    obtain(slot: string, prefix: string): string {
      const existing = keysRef.current.get(slot);
      if (existing) return existing;
      const next = `${prefix}:${newClientId()}`;
      keysRef.current.set(slot, next);
      return next;
    },
    release(slot: string): void {
      keysRef.current.delete(slot);
    },
    clear(): void {
      keysRef.current.clear();
    },
  };
}

export function applyApprovedPlanToTaskDetail(
  current: DevTaskDetail | undefined,
  plan: DevPlanRevision,
  grant: Partial<DevPlanGrant> & { id: string },
  operation: "workspace.write" | "workspace.check",
  operationKey: string,
): DevTaskDetail | undefined {
  if (!current) return current;
  const normalizedGrant: DevPlanGrant = {
    id: grant.id,
    taskId: grant.taskId ?? current.id,
    planRevisionId: grant.planRevisionId ?? plan.id,
    planVersion: grant.planVersion ?? plan.version,
    workspaceGeneration: grant.workspaceGeneration ?? current.workspaceGeneration,
    operation: grant.operation ?? operation,
    operationKey: grant.operationKey ?? operationKey,
    status: grant.status ?? "granted",
    grantedAt: grant.grantedAt ?? new Date().toISOString(),
    consumedAt: grant.consumedAt ?? null,
    invalidatedAt: grant.invalidatedAt ?? null,
    invalidationReason: grant.invalidationReason ?? null,
  };
  const nextPlans = current.plans.some((item) => item.id === plan.id)
    ? current.plans.map((item) => (item.id === plan.id ? plan : item))
    : [plan, ...current.plans];
  const nextGrants = current.grants.some((item) => item.id === normalizedGrant.id)
    ? current.grants.map((item) => (item.id === normalizedGrant.id ? normalizedGrant : item))
    : [normalizedGrant, ...current.grants];
  return {
    ...current,
    approvedPlanVersion: plan.version,
    approvedWorkspaceGeneration: current.workspaceGeneration,
    status: current.status === "planning" ? "ready" : current.status,
    plans: nextPlans,
    grants: nextGrants,
  };
}
