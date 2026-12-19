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
