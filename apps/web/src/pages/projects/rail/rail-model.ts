import type {
  AuthorizedRepository,
  DevProject,
  DevTaskDetail,
  DevTaskSummary,
  DevWorkspaceCapabilities,
} from "@rakazo/contracts";
import { devWorkspaceRpc } from "@rakazo/contracts";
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
  /** Null until opened: the server authorizes it, but the Space has not opened it yet. */
  projectId: string | null;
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

/**
 * The opened projects, each holding its tasks in the server's order, then the repositories the
 * server authorizes that are not opened yet.
 */
export function railRepositories(
  projects: readonly DevProject[],
  tasks: readonly DevTaskSummary[],
  open: DevTaskDetail | null,
  authorized: readonly AuthorizedRepository[],
): RailRepository[] {
  const opened = new Set(projects.map((project) => project.repositoryKey));
  return [
    ...projects.map((project) => ({
      key: project.repositoryKey,
      projectId: project.id,
      name: project.name,
      branch: project.defaultBaseRef,
      tasks: tasks
        .filter((task) => task.projectId === project.id)
        .map((task) => railTask(task, open)),
    })),
    ...authorized
      .filter((repository) => !opened.has(repository.repositoryKey))
      .map((repository) => ({
        key: repository.repositoryKey,
        projectId: null,
        name: repository.displayName,
        branch: repository.defaultBaseRef,
        tasks: [],
      })),
  ];
}

const NAME_LIMIT =
  devWorkspaceRpc.devWorkspace.projects.create["~orpc"].inputSchema?.shape.name.maxLength ??
  Number.POSITIVE_INFINITY;

/** Opening a repository names its project after the folder, cut to what the server accepts. */
export function projectToCreate(repository: RailRepository) {
  let name = "";
  for (const character of repository.name.trim()) {
    if (name.length + character.length > NAME_LIMIT) break;
    name += character;
  }
  return { name, repositoryKey: repository.key, defaultBaseRef: repository.branch };
}

export type SetupLine = {
  kind: "env" | "command";
  /** What the copy puts on the clipboard. */
  text: string;
  /** A value in the text that the screen shows by its name. */
  filled?: { value: string; shown: string };
};

/**
 * Lines an operator can copy for the settings the server reports missing, in the order to type
 * them. The command names the Space, so it waits until the Space is known.
 */
export function setupLines(
  capabilities: DevWorkspaceCapabilities,
  space: { id: string; name: string } | undefined,
): SetupLine[] {
  const lines: SetupLine[] = [];
  // The server lists no repository for a Space that has Projects off, whatever the roots are.
  const rootsFindNothing =
    capabilities.spaceAllowed && capabilities.authorizedRepositories.length === 0;
  if (!capabilities.workspaceConfigured || rootsFindNothing) {
    lines.push({ kind: "env", text: "RAKAZO_WORKSPACE_ROOTS=/path/to/your/repository" });
  }
  if (!capabilities.spaceAllowed && space) {
    lines.push({
      kind: "command",
      text: `pnpm --filter @rakazo/api exec node --env-file="$PWD/.env" --import tsx src/cli/admin.ts space projects ${space.id} enable`,
      filled: { value: space.id, shown: space.name },
    });
  }
  return lines;
}
