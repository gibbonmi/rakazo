import type { DevTaskDetail } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { ProjectsScreen } from "../../src/pages/projects/screen/ProjectsScreen";
import type { TaskPhase } from "../../src/pages/projects/task-phase";
import { TASK_PHASES } from "../../src/pages/projects/task-phase";
import type { SetupState } from "./projects-fixtures";
import {
  ASKING_BESIDE_PLAN,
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

type RpcResponder = () => Promise<Response> | Response;

const PAGE_ROUTES = [
  "/app/projects",
  "/app/projects/:projectId",
  "/app/projects/:projectId/tasks/:taskId",
];

function conflictResponse(message: string): Response {
  return Response.json(
    { json: { defined: false, code: "CONFLICT", status: 409, message } },
    { status: 409 },
  );
}

function projectsScreen(
  id: string,
  path: string,
  reads: Record<string, unknown>,
  handlers: Record<string, RpcResponder> = {},
): PageScenario {
  const answers: Record<string, unknown> = {
    "agentSkills/list": [],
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
      const handler = handlers[read];
      if (handler) return Promise.resolve(handler());
      return read in answers ? Promise.resolve(Response.json({ json: answers[read] })) : undefined;
    },
  };
}

function taskScreen(
  id: string,
  task: DevTaskDetail,
  snapshot: (typeof TASK_PHASE_FIXTURES)[TaskPhase]["snapshot"],
  handlers: Record<string, RpcResponder> = {},
): PageScenario {
  return projectsScreen(
    id,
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
    handlers,
  );
}

function taskScenario(phase: TaskPhase): PageScenario {
  const { task, snapshot } = TASK_PHASE_FIXTURES[phase];
  return taskScreen(`projects-task-${phase}`, task, snapshot);
}

function askingBesidePlanScenario(plan: keyof typeof ASKING_BESIDE_PLAN): PageScenario {
  const { task, snapshot } = ASKING_BESIDE_PLAN[plan];
  return taskScreen(`projects-task-asking-beside-${plan}-plan`, task, snapshot);
}

function acceptedBranchScenario(state: "moved" | "gone"): PageScenario {
  const { task, snapshot } = TASK_PHASE_FIXTURES.accepted;
  const variant: DevTaskDetail = {
    ...task,
    activeCandidate: { ...task.activeCandidate!, acceptedRefState: state },
    candidates: [{ ...task.activeCandidate!, acceptedRefState: state }],
  };
  const handlers: Record<string, RpcResponder> =
    state === "moved"
      ? {
          "devWorkspace/candidates/undoAccept": () =>
            conflictResponse(
              'Branch "rakazo/add-petabyte-support-a1b2c3d4" has moved since it was accepted, so it was left in place. Delete it yourself if you no longer want it, then undo again.',
            ),
        }
      : {};
  return taskScreen(`projects-task-accepted-${state}`, variant, snapshot, handlers);
}

function leftoverBranchScenario(): PageScenario {
  const { task: verified, snapshot } = TASK_PHASE_FIXTURES.verified;
  const accepted = TASK_PHASE_FIXTURES.accepted.task;
  const leftoverCandidate = {
    ...accepted.activeCandidate!,
    acceptedAt: null,
    acceptedRefState: "present" as const,
  };
  const variant: DevTaskDetail = {
    ...verified,
    acceptedRef: accepted.acceptedRef,
    activeCandidate: leftoverCandidate,
    candidates: [leftoverCandidate],
  };
  return taskScreen("projects-task-accepted-leftover", variant, snapshot);
}

function zeroCheckChangedScenario(): PageScenario {
  const { task, snapshot } = TASK_PHASE_FIXTURES.changed;
  const variant: DevTaskDetail = {
    ...task,
    plans: [{ ...task.plans[0]!, namedChecks: [] }],
  };
  return taskScreen("projects-task-changed-no-checks", variant, snapshot);
}

function pendingAcceptanceScenario(action: "accept" | "undo"): PageScenario {
  const fixture = action === "accept" ? TASK_PHASE_FIXTURES.verified : TASK_PHASE_FIXTURES.accepted;
  const endpoint =
    action === "accept" ? "devWorkspace/candidates/accept" : "devWorkspace/candidates/undoAccept";
  return taskScreen(`projects-task-${action}-pending`, fixture.task, fixture.snapshot, {
    [endpoint]: () => new Promise<Response>(() => {}),
  });
}

function acceptRefusalScenario(): PageScenario {
  const { task, snapshot } = TASK_PHASE_FIXTURES.verified;
  return taskScreen("projects-task-accept-refusal", task, snapshot, {
    "devWorkspace/candidates/accept": () =>
      conflictResponse(
        'Branch "rakazo/add-petabyte-support-a1b2c3d4" is in the way, so nothing was accepted. Rename it, then accept again.',
      ),
  });
}

function acceptRetryScenario(): PageScenario {
  const verified = TASK_PHASE_FIXTURES.verified.task;
  const accepted = TASK_PHASE_FIXTURES.accepted.task;
  const { snapshot } = TASK_PHASE_FIXTURES.verified;
  let current: DevTaskDetail = verified;
  let acceptAttempts = 0;
  let undoAttempts = 0;

  return taskScreen("projects-task-accept-retry", verified, snapshot, {
    "devWorkspace/tasks/list": () => Response.json({ json: [summaryOf(current)] }),
    "devWorkspace/tasks/get": () => Response.json({ json: current }),
    "devWorkspace/candidates/accept": () => {
      acceptAttempts += 1;
      if (acceptAttempts === 1) return Promise.reject(new TypeError("Failed to fetch"));
      current = accepted;
      return Response.json({ json: current });
    },
    "devWorkspace/candidates/undoAccept": () => {
      undoAttempts += 1;
      if (undoAttempts === 1) return Promise.reject(new TypeError("Failed to fetch"));
      current = verified;
      return Response.json({ json: { ...current, undone: "deleted" } });
    },
  });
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
  askingBesidePlanScenario("draft"),
  askingBesidePlanScenario("approved"),
  acceptedBranchScenario("moved"),
  acceptedBranchScenario("gone"),
  leftoverBranchScenario(),
  zeroCheckChangedScenario(),
  pendingAcceptanceScenario("accept"),
  pendingAcceptanceScenario("undo"),
  acceptRefusalScenario(),
  acceptRetryScenario(),
  setupScenario("projects-setup-space-not-enabled"),
  setupScenario("projects-setup-no-workspace-roots"),
  setupScenario("projects-setup-no-repository"),
  setupScenario("projects-setup-no-project"),
  setupScenario("projects-setup-no-tasks-unopened-repository"),
];
