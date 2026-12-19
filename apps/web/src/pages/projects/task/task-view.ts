import type { DevTaskDetail, ProjectCheckCommand, RunStatus } from "@rakazo/contracts";
import { approvedCurrentPlan, hasActiveGrant } from "../inspector-helpers";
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
  | "review";

/** What the task screen may offer. Every control reads this and nothing else. */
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
  verified: "review",
  failed: "retry",
  interrupted: "recover",
  drifted: "recover",
  archived: null,
};

export function commandLine(check: ProjectCheckCommand): string {
  const argv = check.command === "builtin" ? check.args : [check.command, ...check.args];
  return argv.join(" ");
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
    next: NEXT[phase],
  };
}
