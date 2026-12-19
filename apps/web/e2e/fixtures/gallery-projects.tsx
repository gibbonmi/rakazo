import type { ReactNode } from "react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { ProjectsPage } from "../../src/pages/projects/ProjectsPage";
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

// The real Projects page over fake reads: one scenario for each phase a task can be in, and one
// for each state before a task exists. scripts/checks/task-phase-gallery.test.mjs keeps the task
// scenarios mapped from TASK_PHASES.

type PageScenario = {
  id: string;
  label: string;
  render: () => ReactNode;
  /** The answer to a read the page makes, or undefined for one that has no fake. */
  answer: (pathname: string) => Promise<Response> | undefined;
};

const PAGE_ROUTES = [
  "/app/projects",
  "/app/projects/:projectId",
  "/app/projects/:projectId/tasks/:taskId",
];

function projectsPage(id: string, path: string, reads: Record<string, unknown>): PageScenario {
  const answers: Record<string, unknown> = {
    "bots/list": [sampleBot],
    "models/credentials": sampleCredentials,
    "models/list": sampleCatalog,
    "spacePolicy/get": openSpacePolicy,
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
              <Route key={route} path={route} element={<ProjectsPage />} />
            ))}
          </Routes>
        </MemoryRouter>
      </div>
    ),
    answer: (pathname) => {
      const read = pathname.slice("/rpc/".length);
      // Live streams stay open and say nothing.
      if (read === "notifications/subscribe" || read === "threads/subscribe") {
        return new Promise<Response>(() => {});
      }
      return read in answers ? Promise.resolve(Response.json({ json: answers[read] })) : undefined;
    },
  };
}

function taskScenario(phase: TaskPhase): PageScenario {
  const { task, snapshot } = TASK_PHASE_FIXTURES[phase];
  return projectsPage(
    `projects-task-${phase}`,
    `/app/projects/${task.projectId}/tasks/${task.id}`,
    {
      "devWorkspace/capabilities": sampleCapabilities,
      // As the server does, the count and the list leave archived tasks out.
      "devWorkspace/projects/list": [
        task.archivedAt ? { ...sampleProject, taskCount: 0 } : sampleProject,
      ],
      "devWorkspace/tasks/list": task.archivedAt ? [] : [summaryOf(task)],
      "devWorkspace/tasks/get": task,
      "threads/get": snapshot,
    },
  );
}

function setupScenario(id: `projects-setup-${SetupState}`): PageScenario {
  const { capabilities, projects } =
    SETUP_FIXTURES[id.slice("projects-setup-".length) as SetupState];
  return projectsPage(id, "/app/projects", {
    "devWorkspace/capabilities": capabilities,
    "devWorkspace/projects/list": projects,
    "devWorkspace/tasks/list": [],
  });
}

export const projectsScenarios: PageScenario[] = [
  ...TASK_PHASES.map(taskScenario),
  setupScenario("projects-setup-space-not-enabled"),
  setupScenario("projects-setup-no-workspace-roots"),
  setupScenario("projects-setup-no-repository"),
  setupScenario("projects-setup-no-project"),
  setupScenario("projects-setup-no-tasks"),
];
