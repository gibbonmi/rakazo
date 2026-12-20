import type { ReactNode } from "react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { ProjectsScreen } from "../../src/pages/projects/screen/ProjectsScreen";
import type { TaskPhase } from "../../src/pages/projects/task-phase";
import { TASK_PHASES } from "../../src/pages/projects/task-phase";
import type { SetupState } from "./projects-fixtures";
import {
  openSpacePolicy,
  SETUP_FIXTURES,
  sampleBot,
  sampleCapabilities,
  sampleCatalog,
  sampleCredentials,
  sampleProject,
  summaryOf,
  TASK_PHASE_FIXTURES,
} from "./projects-fixtures";

type PageScenario = {
  id: string;
  label: string;
  render: () => ReactNode;
  answer: (pathname: string) => Promise<Response> | undefined;
};

const PAGE_ROUTES = [
  "/app/projects",
  "/app/projects/:projectId",
  "/app/projects/:projectId/tasks/:taskId",
];

function projectsScreen(id: string, path: string, reads: Record<string, unknown>): PageScenario {
  const answers: Record<string, unknown> = {
    "bots/list": [sampleBot],
    "models/credentials": sampleCredentials,
    "models/list": sampleCatalog,
    "spacePolicy/get": openSpacePolicy,
    "spaces/list": { current: { id: "space-1", name: "Product" }, spaces: [] },
    ...reads,
  };
  const name = id.slice("projects-".length).replace(/[-_]/g, " ");
  return {
    id,
    label: name.charAt(0).toUpperCase() + name.slice(1),
    render: () => (
      <div className="h-dvh text-foreground">
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            {PAGE_ROUTES.map((route) => (
              <Route key={route} path={route} element={<ProjectsScreen />} />
            ))}
          </Routes>
        </MemoryRouter>
      </div>
    ),
    answer: (pathname) => {
      const read = pathname.slice("/rpc/".length);
      if (read === "notifications/subscribe" || read === "threads/subscribe") {
        return new Promise<Response>(() => {});
      }
      return read in answers ? Promise.resolve(Response.json({ json: answers[read] })) : undefined;
    },
  };
}

function taskScenario(phase: TaskPhase): PageScenario {
  const { task, snapshot } = TASK_PHASE_FIXTURES[phase];
  return projectsScreen(
    `projects-task-${phase}`,
    `/app/projects/${task.projectId}/tasks/${task.id}`,
    {
      "devWorkspace/capabilities": sampleCapabilities,
      "devWorkspace/projects/list": [
        task.archivedAt ? { ...sampleProject, taskCount: 0 } : sampleProject,
      ],
      "devWorkspace/tasks/list": task.archivedAt ? [] : [summaryOf(task)],
      "devWorkspace/tasks/get": task,
      "threads/get": snapshot,
    },
  );
}

function acceptedBranchScenario(state: "moved" | "gone"): PageScenario {
  const { task, snapshot } = TASK_PHASE_FIXTURES.accepted;
  const variant = {
    ...task,
    activeCandidate: { ...task.activeCandidate!, acceptedRefState: state },
    candidates: [{ ...task.activeCandidate!, acceptedRefState: state }],
  };
  return projectsScreen(
    `projects-task-accepted-${state}`,
    `/app/projects/${variant.projectId}/tasks/${variant.id}`,
    {
      "devWorkspace/capabilities": sampleCapabilities,
      "devWorkspace/projects/list": [sampleProject],
      "devWorkspace/tasks/list": [summaryOf(variant)],
      "devWorkspace/tasks/get": variant,
      "threads/get": snapshot,
    },
  );
}

function setupScenario(id: `projects-setup-${SetupState}`): PageScenario {
  const { capabilities, projects } =
    SETUP_FIXTURES[id.slice("projects-setup-".length) as SetupState];
  return projectsScreen(id, "/app/projects", {
    "devWorkspace/capabilities": capabilities,
    "devWorkspace/projects/list": projects,
    "devWorkspace/tasks/list": [],
  });
}

export const projectsScenarios: PageScenario[] = [
  ...TASK_PHASES.map(taskScenario),
  acceptedBranchScenario("moved"),
  acceptedBranchScenario("gone"),
  setupScenario("projects-setup-space-not-enabled"),
  setupScenario("projects-setup-no-workspace-roots"),
  setupScenario("projects-setup-no-repository"),
  setupScenario("projects-setup-no-project"),
  setupScenario("projects-setup-no-tasks-unopened-repository"),
];
