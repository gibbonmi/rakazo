import { DevTaskPhaseSchema } from "@rakazo/contracts";

export const TASK_PHASES = DevTaskPhaseSchema.options;
export type TaskPhase = (typeof TASK_PHASES)[number];

/** Who the task is waiting for. */
type TaskTurn = "agent" | "you" | "closed";

export const TASK_PHASE_TURN: Record<TaskPhase, TaskTurn> = {
  new: "you",
  planning: "agent",
  plan_ready: "you",
  working: "agent",
  asking: "you",
  stopped: "you",
  changed: "you",
  checking: "agent",
  check_failed: "you",
  check_interrupted: "you",
  verified: "you",
  failed: "you",
  interrupted: "you",
  drifted: "you",
  archived: "closed",
};
