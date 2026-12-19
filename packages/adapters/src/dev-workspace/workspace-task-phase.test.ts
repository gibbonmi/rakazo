import type { DevTaskPhase } from "@rakazo/contracts";
import { expect, it } from "vitest";
import type { TaskPhaseFacts } from "./workspace-task-phase.js";
import { taskPhase } from "./workspace-task-phase.js";

const at = (minute: number) => new Date(Date.UTC(2026, 11, 19, 12, minute));

type Facts = TaskPhaseFacts;

function check(checkName: string, status: string, minute: number) {
  return { checkName, status, createdAt: at(minute) };
}

function runs(status: string, minute: number, waitingInput = false): Facts["runs"] {
  const ended = status === "failed" || status === "completed" ? at(minute) : null;
  return { latest: { status, completedAt: ended, updatedAt: at(minute) }, waitingInput };
}

/** A change under approved plan v1, both checks approved, and every check that ran passed. */
const changed: Facts = {
  task: {
    status: "review",
    archivedAt: null,
    workspaceGeneration: 1,
    activePlanVersion: 1,
    approvedPlanVersion: 1,
    approvedWorkspaceGeneration: 1,
  },
  plans: [
    {
      id: "plan-1",
      version: 1,
      workspaceGeneration: 1,
      status: "approved",
      namedChecks: ["patch-whitespace", "test"],
      createdAt: at(1),
    },
  ],
  grants: [
    { planVersion: 1, workspaceGeneration: 1, operation: "workspace.write", grantedAt: at(2) },
    { planVersion: 1, workspaceGeneration: 1, operation: "workspace.check", grantedAt: at(5) },
  ],
  candidate: { planVersion: 1, createdAt: at(3) },
  checks: [],
  runs: runs("completed", 4),
};

const amend = (facts: Partial<Facts>, task: Partial<Facts["task"]> = {}): Facts => ({
  ...changed,
  ...facts,
  task: { ...changed.task, ...task },
});

it.each<[string, Facts, DevTaskPhase]>([
  [
    "a verified task whose check is run again and fails",
    amend(
      {
        checks: [
          check("test", "failed", 8),
          check("test", "passed", 7),
          check("patch-whitespace", "passed", 6),
        ],
      },
      { status: "review" },
    ),
    "check_failed",
  ],
  [
    "a check that started before the run failed and passed after it",
    amend(
      {
        checks: [check("test", "passed", 6), check("patch-whitespace", "passed", 6)],
        runs: runs("failed", 7),
      },
      { status: "verified" },
    ),
    "failed",
  ],
  [
    "a reset after a failed run",
    amend(
      { candidate: null, runs: runs("failed", 7) },
      {
        status: "planning",
        workspaceGeneration: 2,
        approvedPlanVersion: null,
        approvedWorkspaceGeneration: null,
      },
    ),
    "failed",
  ],
  [
    "the agent asks while a check runs",
    amend({ checks: [check("test", "running", 6)], runs: runs("waiting_input", 7) }),
    "asking",
  ],
  ["an older run still waits on an answer", amend({ runs: runs("running", 6, true) }), "asking"],
  ["an edit ended mid-write", amend({}, { status: "interrupted" }), "interrupted"],
  ["files changed outside the task", amend({}, { status: "drifted" }), "drifted"],
])("%s", (_, facts, phase) => {
  expect(taskPhase(facts)).toBe(phase);
});
