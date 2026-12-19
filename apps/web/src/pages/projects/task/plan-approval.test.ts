import { describe, expect, it } from "vitest";
import { now, sampleTaskDetail } from "../../../../e2e/fixtures/projects-fixtures";
import { approvalGrants } from "./plan-approval";

describe("approvalGrants", () => {
  it("uses a new key for a grant the server withdrew", () => {
    const withdrawn = {
      id: "grant-1",
      taskId: "task-1",
      planRevisionId: "plan-1",
      planVersion: 1,
      workspaceGeneration: 1,
      operation: "workspace.write",
      operationKey: "approve:v1:g1:write",
      status: "invalidated" as const,
      grantedAt: now,
      consumedAt: null,
      invalidatedAt: now,
      invalidationReason: "Refused",
    };

    expect(approvalGrants({ ...sampleTaskDetail, grants: [withdrawn] })).toEqual([
      { operation: "workspace.write", operationKey: "approve:v1:g1:write:1" },
      { operation: "workspace.check", operationKey: "approve:v1:g1:check" },
    ]);
  });
});
