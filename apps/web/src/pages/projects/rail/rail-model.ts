import type { DevProject, DevTaskDetail, DevTaskSummary, RunStatus } from "@rakazo/contracts";
import type { TaskPhase } from "../task-phase";
import { phaseOf } from "../task-phase";

export type RailTask = {
  id: string;
  title: string;
  phase: TaskPhase;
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

/** The open task in full, with the status of the run its thread is following. */
type OpenTask = { task: DevTaskDetail; runStatus: RunStatus | null };

function railTask(summary: DevTaskSummary, open: OpenTask | null): RailTask {
  const detail = open?.task.id === summary.id ? open.task : null;
  const phase = phaseOf(detail ?? summary, detail ? (open?.runStatus ?? null) : null);
  const files = detail?.activeCandidate?.changedFiles;
  return {
    id: summary.id,
    title: (detail ?? summary).title,
    phase,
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
  open: OpenTask | null,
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
