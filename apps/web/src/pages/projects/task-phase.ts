/**
 * Every form a task takes on screen, in the order a first change passes through them. The server
 * status alone cannot tell these apart: it never says the agent is working, and it has one value
 * for a result with no checks, a failed check and a passed one. These are names only: nothing here
 * works out which phase a task is in.
 */
export const TASK_PHASES = [
  "new",
  "planning",
  "plan_ready",
  "working",
  "asking",
  "stopped",
  "changed",
  "checking",
  "check_failed",
  "check_interrupted",
  "verified",
  "failed",
  "interrupted",
  "drifted",
  "archived",
] as const;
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
