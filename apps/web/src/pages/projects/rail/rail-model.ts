import type { DevProject, DevTaskDetail, DevTaskSummary } from "@rakazo/contracts";
import type { TaskPhase } from "../task-phase";
import { TASK_PHASE_TURN } from "../task-phase";

/** Whose move a task is, as the server's phase says. */
export type RowTurn = (typeof TASK_PHASE_TURN)[TaskPhase] | "unknown";

export type RailTask = {
  id: string;
  title: string;
  turn: RowTurn;
  /** Lines added and removed by the current change, which only the full task carries. */
  stats: { additions: number; deletions: number } | null;
  checks: "passed" | "failed" | null;
};

export type RailRepository = {
  key: string;
  projectId: string;
  name: string;
  branch: string;
  tasks: RailTask[];
};

function railTask(summary: DevTaskSummary, open: DevTaskDetail | null): RailTask {
  // compat-shim(after v0.32.0): a server one release older sends no phase, and the row claims no
  // turn rather than guess one.
  const phase: TaskPhase | undefined = summary.phase;
  const files = open?.id === summary.id ? open.activeCandidate?.changedFiles : undefined;
  return {
    id: summary.id,
    title: summary.title,
    turn: phase ? TASK_PHASE_TURN[phase] : "unknown",
    stats: files
      ? {
          additions: files.reduce((total, file) => total + file.additions, 0),
          deletions: files.reduce((total, file) => total + file.deletions, 0),
        }
      : null,
    checks: phase === "verified" ? "passed" : phase === "check_failed" ? "failed" : null,
  };
}

/** One group per opened project, holding its tasks in the server's order. */
export function railRepositories(
  projects: readonly DevProject[],
  tasks: readonly DevTaskSummary[],
  open: DevTaskDetail | null,
): RailRepository[] {
  return projects.map((project) => ({
    key: project.repositoryKey,
    projectId: project.id,
    name: project.name,
    branch: project.defaultBaseRef,
    tasks: tasks
      .filter((task) => task.projectId === project.id)
      .map((task) => railTask(task, open)),
  }));
}
