import type { DevTaskDetail } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { sampleTaskDetail } from "../../../e2e/fixtures/projects-fixtures";
import { phaseOf } from "./task-phase";

const { phase: _phase, ...older } = sampleTaskDetail;
// A server one release older sends a task without its phase.
const task = (over: Partial<DevTaskDetail>) => ({ ...older, ...over }) as DevTaskDetail;

describe("phaseOf without a phase from the server", () => {
  it("reads it from the run, the workspace and the plan", () => {
    const approved = task({
      approvedPlanVersion: 1,
      approvedWorkspaceGeneration: 1,
      plans: [{ ...sampleTaskDetail.plans[0]!, status: "approved" }],
      grants: [
        {
          planVersion: 1,
          workspaceGeneration: 1,
          operation: "workspace.write",
          status: "granted",
        } as DevTaskDetail["grants"][number],
      ],
      activeCandidate: null,
      latestCheckStatus: null,
    });

    expect(phaseOf(task({}), null)).toBe("plan_ready");
    expect(phaseOf(task({}), "queued")).toBe("planning");
    expect(phaseOf(approved, "running")).toBe("working");
    expect(phaseOf(approved, "waiting_input")).toBe("asking");
    expect(phaseOf(approved, "completed")).toBe("stopped");
    expect(phaseOf(task({ status: "drifted" }), null)).toBe("drifted");
    expect(
      phaseOf(
        task({
          approvedPlanVersion: 1,
          approvedWorkspaceGeneration: 1,
          plans: [{ ...sampleTaskDetail.plans[0]!, status: "approved" }],
          grants: [
            {
              planVersion: 1,
              workspaceGeneration: 1,
              operation: "workspace.write",
              status: "consumed",
              grantedAt: sampleTaskDetail.createdAt,
            } as DevTaskDetail["grants"][number],
          ],
          activeCandidate: {
            ...sampleTaskDetail.activeCandidate!,
            acceptedRef: "refs/heads/rakazo/add-petabyte-support-a1b2c3d4",
            acceptedCommit: "abcdef1234567890abcdef1234567890abcdef12",
            acceptedAt: "2026-12-18T00:05:00.000Z",
            acceptedRefState: "present",
          },
        }),
        null,
      ),
    ).toBe("accepted");
  });
});
