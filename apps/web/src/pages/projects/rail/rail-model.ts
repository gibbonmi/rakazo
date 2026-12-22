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

export type RowTurn = (typeof TASK_PHASE_TURN)[TaskPhase] | "unknown";
type RailAcceptedState = "present" | "moved" | "gone";

export type RailTask = {
  id: string;
  title: string;
  turn: RowTurn;
  phase: TaskPhase | undefined;
  bot: Pick<DevTaskSummary["bot"], "id" | "name">;
  answered: boolean;
  stats: { additions: number; deletions: number } | null;
  checks: "passed" | "failed" | null;
  accepted: RailAcceptedState | null;
};

export type RailRepository = {
  key: string;
  projectId: string | null;
  name: string;
  label: string;
  branch: string;
  tasks: RailTask[];
};

function railTask(summary: DevTaskSummary, open: DevTaskDetail | null): RailTask {
  // compat-shim(after v0.32.0): a server one release older sends no phase.
  const phase: TaskPhase | undefined = summary.phase;
  const openCandidate = open?.id === summary.id ? open.activeCandidate : undefined;
  const files = openCandidate?.changedFiles;
  const accepted: RailAcceptedState | null =
    phase === "accepted"
      ? openCandidate?.acceptedAt
        ? (openCandidate.acceptedRefState ?? "present")
        : "present"
      : null;
  return {
    id: summary.id,
    title: summary.title,
    phase,
    bot: summary.bot,
    answered: phase === "new" && summary.hasAnswer === true,
    turn: phase ? TASK_PHASE_TURN[phase] : "unknown",
    stats: files
      ? {
          additions: files.reduce((total, file) => total + file.additions, 0),
          deletions: files.reduce((total, file) => total + file.deletions, 0),
        }
      : null,
    checks: phase === "verified" ? "passed" : phase === "check_failed" ? "failed" : null,
    accepted,
  };
}

const keyEnd = (key: string, segments: number) => key.split("/").slice(-segments).join("/");

function apart(key: string, others: readonly string[]) {
  const segments = key.split("/").length;
  for (let length = 1; length < segments; length += 1) {
    const end = keyEnd(key, length);
    if (others.every((other) => keyEnd(other, length) !== end)) return end;
  }
  return key;
}

export function railRepositories(
  projects: readonly DevProject[],
  tasks: readonly DevTaskSummary[],
  open: DevTaskDetail | null,
  authorized: readonly AuthorizedRepository[],
): RailRepository[] {
  const opened = new Set(projects.map((project) => project.repositoryKey));
  const rows = [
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
  return rows.map((row) => {
    const alike = rows
      .filter((other) => other !== row && other.name === row.name && other.branch === row.branch)
      .map((other) => other.key);
    return { ...row, label: alike.length > 0 ? apart(row.key, alike) : row.name };
  });
}

const NAME_LIMIT =
  devWorkspaceRpc.devWorkspace.projects.create["~orpc"].inputSchema?.shape.name.maxLength ??
  Number.POSITIVE_INFINITY;

export function projectToCreate(repository: RailRepository) {
  let name = "";
  for (const character of repository.name.trim()) {
    if (name.length + character.length > NAME_LIMIT) break;
    name += character;
  }
  return { name, repositoryKey: repository.key, defaultBaseRef: repository.branch };
}

export type SetupLine =
  | { kind: "env"; text: string }
  | { kind: "command"; before: string; space: { id: string; name: string }; after: string }
  | { kind: "eligibility" };

export function setupLines(
  capabilities: DevWorkspaceCapabilities,
  space: { id: string; name: string } | undefined,
): SetupLine[] {
  const lines: SetupLine[] = [];
  if (!capabilities.workspaceConfigured) {
    lines.push({ kind: "env", text: "RAKAZO_WORKSPACE_ROOTS=/path/to/your/repository" });
  } else if (capabilities.spaceAllowed && capabilities.authorizedRepositories.length === 0) {
    lines.push({ kind: "eligibility" });
  }
  if (!capabilities.spaceAllowed && space) {
    lines.push({
      kind: "command",
      before:
        'pnpm --filter @rakazo/api exec node --env-file="$PWD/.env" --import tsx src/cli/admin.ts space projects ',
      space,
      after: " enable",
    });
  }
  return lines;
}
