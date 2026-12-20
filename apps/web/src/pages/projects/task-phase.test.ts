import type { DevTaskDetail } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { sampleTaskDetail, TASK_PHASE_FIXTURES } from "../../../e2e/fixtures/projects-fixtures";
import { phaseOf } from "./task-phase";

const { phase: _phase, ...older } = sampleTaskDetail;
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

  it("treats an omitted acceptedAt from a previous-release server as unaccepted", () => {
    const olderServerTask = (fixtureTask: DevTaskDetail): DevTaskDetail => {
      const { phase: _p, acceptedRef: _r, ...withoutPhase } = fixtureTask;
      const candidate = withoutPhase.activeCandidate;
      if (!candidate) return withoutPhase as DevTaskDetail;
      const {
        acceptedRef: _cRef,
        acceptedCommit: _cCommit,
        acceptedAt: _cAt,
        acceptedRefState: _cState,
        ...olderCandidate
      } = candidate;
      return {
        ...withoutPhase,
        activeCandidate: olderCandidate,
        candidates: [olderCandidate],
      } as DevTaskDetail;
    };

    expect(phaseOf(olderServerTask(TASK_PHASE_FIXTURES.verified.task), null)).toBe("verified");
    expect(phaseOf(olderServerTask(TASK_PHASE_FIXTURES.changed.task), null)).toBe("changed");
    expect(phaseOf(olderServerTask(TASK_PHASE_FIXTURES.check_failed.task), null)).toBe(
      "check_failed",
    );
    expect(phaseOf(olderServerTask(TASK_PHASE_FIXTURES.check_interrupted.task), null)).toBe(
      "check_interrupted",
    );
  });
});
