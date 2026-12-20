import { DEV_TASK_PHASE_TURN, DevTaskPhaseSchema } from "@rakazo/contracts";

export const TASK_PHASES = DevTaskPhaseSchema.options;
export type TaskPhase = (typeof TASK_PHASES)[number];

export const TASK_PHASE_TURN = DEV_TASK_PHASE_TURN;
