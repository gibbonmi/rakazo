import type {
  DevTaskCheck,
  DevTaskDetail,
  ProjectCheckCommand,
  RunStatus,
} from "@rakazo/contracts";
import {
  approvedCurrentPlan,
  hasActiveGrant,
  latestPlanRevision,
  planBeforeStartOver,
} from "../plan-state";
import type { TaskPhase } from "../task-phase";
import { phaseOf, TASK_PHASE_TURN } from "../task-phase";

/** What the agent may do without asking. Both lists empty means it can only read. */
export type Permission = { paths: string[]; commands: string[] };

type NextStep =
  | "message"
  | "approve"
  | "continue"
  | "answer"
  | "retry"
  | "recover"
  | "run-checks"
  | "redo"
  | "accept"
  | "copy";

/** What the task's phase lets the screen offer. */
export type TaskView = {
  phase: TaskPhase;
  turn: (typeof TASK_PHASE_TURN)[TaskPhase];
  permission: Permission;
  next: NextStep | null;
};

const NEXT: Record<TaskPhase, NextStep | null> = {
  new: "message",
  planning: null,
  plan_ready: "approve",
  working: null,
  asking: "answer",
  stopped: "continue",
  changed: "run-checks",
  checking: null,
  check_failed: "redo",
  check_interrupted: "run-checks",
  verified: "accept",
  accepted: "copy",
  failed: "retry",
  interrupted: "recover",
  drifted: "recover",
  archived: null,
};

export function commandLine(check: ProjectCheckCommand): string {
  const argv = check.command === "builtin" ? check.args : [check.command, ...check.args];
  return argv.join(" ");
}

/** One check the plan names, with its latest run on the change as it stands. */
export type CheckLine = { name: string; summary: string; run: DevTaskCheck | null };

export function checkLines(task: DevTaskDetail): CheckLine[] {
  const plan = latestPlanRevision(task);
  if (!plan) return [];
  return plan.namedChecks.map((name) => {
    const configured = task.project.checkCommands.find((check) => check.name === name);
    const run = task.checks
      .filter(
        (made) =>
          made.checkName === name &&
          made.candidateId === task.activeCandidate?.id &&
          // A run from before this plan says nothing about it; the server reads it the same way.
          Date.parse(made.createdAt) >= Date.parse(plan.createdAt),
      )
      .toSorted((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
      .at(-1);
    const summary = configured ? [configured.command, ...configured.args].join(" ") : name;
    return { name, summary, run: run ?? null };
  });
}

/** Whether the person can run a check now: the server refuses one in any other state. */
export function mayRunChecks(task: DevTaskDetail, view: TaskView): boolean {
  const { driftDetected, interrupted } = task.reconciliation;
  return (
    view.turn === "you" &&
    !driftDetected &&
    !interrupted &&
    task.activeCandidate !== null &&
    approvedCurrentPlan(task) !== null
  );
}

/** Whether there is a plan or a change to show beside the thread, or files to recover. */
export function hasReview(task: DevTaskDetail): boolean {
  const { driftDetected, interrupted } = task.reconciliation;
  return (
    latestPlanRevision(task) !== null ||
    task.activeCandidate !== null ||
    driftDetected ||
    interrupted
  );
}

function permissionOf(task: DevTaskDetail): Permission {
  const plan = approvedCurrentPlan(task);
  const { driftDetected, interrupted } = task.reconciliation;
  if (!plan || task.archivedAt !== null || driftDetected || interrupted) {
    return { paths: [], commands: [] };
  }
  return {
    paths: hasActiveGrant(task, plan, "workspace.write") ? plan.writeScope : [],
    commands: hasActiveGrant(task, plan, "workspace.check")
      ? plan.namedChecks.map((name) => {
          const configured = task.project.checkCommands.find((check) => check.name === name);
          return configured ? commandLine(configured) : name;
        })
      : [],
  };
}

export function taskView(task: DevTaskDetail, runStatus: RunStatus | null): TaskView {
  const phase = phaseOf(task, runStatus);
  return {
    phase,
    turn: TASK_PHASE_TURN[phase],
    permission: permissionOf(task),
    next: phase === "new" && planBeforeStartOver(task) ? "approve" : NEXT[phase],
  };
}
