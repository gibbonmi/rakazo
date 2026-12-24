import type { DevTaskPhase } from "@rakazo/contracts";
import { DEV_TASK_PHASE_TURN, DevTaskStatusSchema } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import type { PlanStanding, TaskPhaseFacts } from "./workspace-task-phase.js";
import { planStanding, taskPhase } from "./workspace-task-phase.js";

const at = (minute: number) => new Date(Date.UTC(2026, 11, 19, 12, minute));

type Facts = TaskPhaseFacts;

function check(checkName: string, status: string, minute: number) {
  return { checkName, status, createdAt: at(minute) };
}

const failedAt = (minute: number): Facts["turn"] => ({ kind: "failed", endedAt: at(minute) });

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
  candidate: { planVersion: 1, createdAt: at(3), acceptedAt: null },
  checks: [],
  writerActive: false,
  turn: { kind: "idle" },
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
    "a failed check run again and passing, with the receipts listed oldest first",
    amend({
      checks: [
        check("patch-whitespace", "passed", 6),
        check("test", "failed", 7),
        check("test", "passed", 8),
      ],
    }),
    "changed",
  ],
  [
    "a check that passed after the run failed, with the receipts listed oldest first",
    amend(
      {
        checks: [check("patch-whitespace", "passed", 6), check("test", "passed", 8)],
        turn: failedAt(7),
      },
      { status: "verified" },
    ),
    "verified",
  ],
  [
    "a check that started before the run failed and passed after it",
    amend(
      {
        checks: [check("test", "passed", 6), check("patch-whitespace", "passed", 6)],
        turn: failedAt(7),
      },
      { status: "verified" },
    ),
    "failed",
  ],
  [
    "a reset after a failed run",
    amend(
      { candidate: null, turn: failedAt(7) },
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
    "a run stopped before the task has a plan",
    amend(
      { plans: [], grants: [], candidate: null, turn: { kind: "stopped" } },
      {
        status: "planning",
        activePlanVersion: 0,
        approvedPlanVersion: null,
        approvedWorkspaceGeneration: null,
      },
    ),
    "stopped",
  ],
  [
    "a reset after a stopped run, with the earlier plan still to offer",
    amend(
      { candidate: null, turn: { kind: "stopped" } },
      {
        status: "planning",
        workspaceGeneration: 2,
        approvedPlanVersion: null,
        approvedWorkspaceGeneration: null,
      },
    ),
    "new",
  ],
  [
    "the agent asks while a check runs",
    amend({
      checks: [check("test", "running", 6)],
      writerActive: true,
      turn: { kind: "asking", alsoWorking: false },
    }),
    "asking",
  ],
  [
    "a check running on a task still marked drifted",
    amend({ checks: [check("test", "running", 6)], writerActive: true }, { status: "drifted" }),
    "checking",
  ],
  [
    "a check left running with no writer on its task",
    amend({ checks: [check("test", "running", 6)] }),
    "check_interrupted",
  ],
  [
    "a check left running with no writer on a task still marked drifted",
    amend({ checks: [check("test", "running", 6)] }, { status: "drifted" }),
    "drifted",
  ],
  ["an edit ended mid-write", amend({}, { status: "interrupted" }), "interrupted"],
  ["files changed outside the task", amend({}, { status: "drifted" }), "drifted"],
  [
    "an accepted verified change",
    amend(
      { candidate: { planVersion: 1, createdAt: at(3), acceptedAt: at(9) } },
      { status: "verified" },
    ),
    "accepted",
  ],
  [
    "a change accepted while a check is failing",
    amend({
      candidate: { planVersion: 1, createdAt: at(3), acceptedAt: at(9) },
      checks: [check("test", "failed", 8)],
    }),
    "accepted",
  ],
  [
    "a change accepted after a failed run",
    amend({
      candidate: { planVersion: 1, createdAt: at(3), acceptedAt: at(9) },
      turn: failedAt(7),
    }),
    "accepted",
  ],
  [
    "a follow-up run that failed after the change was accepted",
    amend({
      candidate: { planVersion: 1, createdAt: at(3), acceptedAt: at(6) },
      turn: failedAt(8),
    }),
    "failed",
  ],
  [
    "an accepted earlier candidate after a newer plan is approved to write",
    amend(
      {
        plans: [
          ...changed.plans,
          {
            id: "plan-2",
            version: 2,
            workspaceGeneration: 1,
            status: "approved",
            namedChecks: ["test"],
            createdAt: at(7),
          },
        ],
        grants: [
          ...changed.grants,
          {
            planVersion: 2,
            workspaceGeneration: 1,
            operation: "workspace.write",
            grantedAt: at(8),
          },
        ],
        candidate: { planVersion: 1, createdAt: at(3), acceptedAt: at(6) },
      },
      { activePlanVersion: 2, approvedPlanVersion: 2 },
    ),
    "stopped",
  ],
  [
    "an earlier candidate accepted after a newer plan was approved to write",
    amend(
      {
        plans: [
          ...changed.plans,
          {
            id: "plan-2",
            version: 2,
            workspaceGeneration: 1,
            status: "approved",
            namedChecks: ["test"],
            createdAt: at(7),
          },
        ],
        grants: [
          ...changed.grants,
          {
            planVersion: 2,
            workspaceGeneration: 1,
            operation: "workspace.write",
            grantedAt: at(8),
          },
        ],
        candidate: { planVersion: 1, createdAt: at(3), acceptedAt: at(9) },
      },
      { activePlanVersion: 2, approvedPlanVersion: 2 },
    ),
    "accepted",
  ],
  [
    "an accepted change with no current plan",
    amend(
      {
        plans: [],
        grants: [],
        candidate: { planVersion: 0, createdAt: at(3), acceptedAt: at(6) },
      },
      { activePlanVersion: 0, approvedPlanVersion: null, approvedWorkspaceGeneration: null },
    ),
    "accepted",
  ],
  [
    "an accepted change whose worktree later drifted",
    amend(
      { candidate: { planVersion: 1, createdAt: at(3), acceptedAt: at(6) } },
      { status: "drifted" },
    ),
    "drifted",
  ],
  [
    "an accepted change while a follow-up run works",
    amend({
      candidate: { planVersion: 1, createdAt: at(3), acceptedAt: at(6) },
      turn: { kind: "working" },
    }),
    "working",
  ],
  [
    "an accepted change that was archived",
    amend(
      { candidate: { planVersion: 1, createdAt: at(3), acceptedAt: at(6) } },
      { archivedAt: at(10), status: "archived" },
    ),
    "archived",
  ],
])("%s", (_, facts, phase) => {
  expect(taskPhase(facts)).toBe(phase);
});

it.each<[string, Facts, PlanStanding]>([
  ["approved for edits", changed, "approved"],
  ["whose approval was withdrawn", amend({ grants: [] }), "draft"],
  [
    "approved only for checks",
    amend({ grants: changed.grants.filter(({ operation }) => operation === "workspace.check") }),
    "draft",
  ],
  ["approved before a reset", amend({}, { workspaceGeneration: 2 }), "before_reset"],
])("reports the standing of a plan %s", (_state, facts, standing) => {
  expect(planStanding(facts)).toBe(standing);
});

describe("every combination of a task's facts", () => {
  const writeGrant = { planVersion: 2, workspaceGeneration: 1, operation: "workspace.write" };
  const checkGrant = { planVersion: 2, workspaceGeneration: 1, operation: "workspace.check" };
  const planAt = (version: number, status: string) => ({
    id: `plan-${version}`,
    version,
    workspaceGeneration: 1,
    status,
    namedChecks: ["test"],
    createdAt: at(version),
  });
  const planCases: Record<string, Pick<Facts, "plans" | "grants"> & Partial<Facts["task"]>> = {
    none: { plans: [], grants: [], activePlanVersion: 0, approvedPlanVersion: null },
    draft: { plans: [planAt(2, "draft")], grants: [], approvedPlanVersion: null },
    "approved for checks": {
      plans: [planAt(2, "approved")],
      grants: [{ ...checkGrant, grantedAt: at(3) }],
    },
    "approved to write": {
      plans: [planAt(2, "approved")],
      grants: [
        { ...writeGrant, grantedAt: at(3) },
        { ...checkGrant, grantedAt: at(3) },
      ],
    },
    "a newer draft over an approved plan": {
      plans: [planAt(3, "draft"), planAt(2, "approved")],
      grants: [{ ...writeGrant, grantedAt: at(3) }],
      activePlanVersion: 3,
    },
  };
  const candidates: Record<string, Facts["candidate"]> = {
    none: null,
    "for the current plan": { planVersion: 2, createdAt: at(4), acceptedAt: null },
    "for the current plan, accepted": { planVersion: 2, createdAt: at(4), acceptedAt: at(6) },
    "for an earlier plan": { planVersion: 1, createdAt: at(4), acceptedAt: null },
    "for an earlier plan, accepted before v2": {
      planVersion: 1,
      createdAt: at(4),
      acceptedAt: at(2),
    },
    "for an earlier plan, accepted after v2": {
      planVersion: 1,
      createdAt: at(4),
      acceptedAt: at(6),
    },
  };
  const checkStatuses = ["none", "queued", "running", "failed", "interrupted", "passed"];
  const turns: Record<string, Facts["turn"]> = {
    asking: { kind: "asking", alsoWorking: false },
    working: { kind: "working" },
    "failed before the last action": failedAt(0),
    "failed after it": failedAt(30),
    stopped: { kind: "stopped" },
    idle: { kind: "idle" },
  };
  const statuses = DevTaskStatusSchema.options;

  const combinations = statuses.flatMap((status) =>
    [false, true].flatMap((archived) =>
      Object.entries(planCases).flatMap(([planName, { plans, grants, ...task }]) =>
        Object.entries(candidates).flatMap(([candidateName, candidate]) =>
          checkStatuses.flatMap((checkStatus) =>
            Object.entries(turns).flatMap(([turnName, turn]) =>
              [false, true].map((writerActive) => {
                const facts: Facts = {
                  task: {
                    status,
                    archivedAt: archived ? at(20) : null,
                    workspaceGeneration: 1,
                    activePlanVersion: 2,
                    approvedPlanVersion: 2,
                    approvedWorkspaceGeneration: 1,
                    ...task,
                  },
                  plans,
                  grants,
                  candidate,
                  checks: checkStatus === "none" ? [] : [check("test", checkStatus, 5)],
                  writerActive,
                  turn,
                };
                const name = [
                  `status ${status}`,
                  archived ? "archived" : "open",
                  `plan ${planName}`,
                  `candidate ${candidateName}`,
                  `check ${checkStatus}`,
                  `turn ${turnName}`,
                  writerActive ? "a writer on the task" : "no writer on the task",
                ].join(", ");
                return { name, facts, phase: taskPhase(facts) };
              }),
            ),
          ),
        ),
      ),
    ),
  );
  const isArchived = ({ facts }: (typeof combinations)[number]) =>
    facts.task.archivedAt !== null || facts.task.status === "archived";
  const open = combinations.filter((combination) => !isArchived(combination));
  const hasLiveCheck = ({ facts }: (typeof combinations)[number]) =>
    facts.writerActive &&
    facts.checks.some((check) => check.status === "queued" || check.status === "running");
  const violations = (
    holds: (combination: (typeof combinations)[number]) => boolean,
    among = combinations,
  ) =>
    among
      .filter((combination) => !holds(combination))
      .map(({ name, phase }) => `${name}: ${phase}`);

  it("tries every combination", () => {
    expect(combinations).toHaveLength(statuses.length * 2 * 5 * 6 * 6 * 6 * 2);
  });

  it("I1: an archived task is archived", () => {
    expect(
      violations(({ phase }) => phase === "archived", combinations.filter(isArchived)),
    ).toEqual([]);
  });

  it("I2: on an open task, a question wins", () => {
    expect(
      violations(
        ({ phase }) => phase === "asking",
        open.filter(({ facts }) => facts.turn.kind === "asking"),
      ),
    ).toEqual([]);
  });

  it("I3: on an open task, work wins next", () => {
    expect(
      violations(
        ({ phase }) => phase === "working" || phase === "planning",
        open.filter(({ facts }) => facts.turn.kind === "working"),
      ),
    ).toEqual([]);
  });

  it("I4: a phase gives the turn to the agent only while it works or a writer runs a check", () => {
    expect(
      violations(
        (combination) =>
          DEV_TASK_PHASE_TURN[combination.phase] !== "agent" ||
          combination.facts.turn.kind === "working" ||
          hasLiveCheck(combination),
      ),
    ).toEqual([]);
  });

  it("I5: on an open task with no question, a check a writer is running keeps the turn with the agent", () => {
    expect(
      violations(
        ({ phase }) => DEV_TASK_PHASE_TURN[phase] === "agent",
        open.filter(
          (combination) => combination.facts.turn.kind !== "asking" && hasLiveCheck(combination),
        ),
      ),
    ).toEqual([]);
  });

  it("I6: accepted phase occurs only on an open task whose candidate has acceptedAt", () => {
    expect(
      violations(
        (combination) =>
          combination.phase !== "accepted" ||
          (!isArchived(combination) && combination.facts.candidate?.acceptedAt !== null),
      ),
    ).toEqual([]);
  });
});
