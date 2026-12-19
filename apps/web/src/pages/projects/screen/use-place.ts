import { useCallback, useRef } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";

/** The repository the person is in, and the task they have open there. */
export type Place = { repositoryKey: string; taskId: string | null };

/** The only reasons the place changes. A list read is not one of them. */
type Reason = { by: "default" } | { by: "person" } | { by: "request"; startedIn: Place | null };

export type Destination = Place & { projectId: string | null };

const samePlace = (a: Place | null, b: Place | null) =>
  a === null || b === null ? a === b : a.repositoryKey === b.repositoryKey && a.taskId === b.taskId;

const projectPath = (projectId: string) => `/app/projects/${projectId}`;

const taskPath = (projectId: string, taskId: string) => `${projectPath(projectId)}/tasks/${taskId}`;

/**
 * The address holds the place: a project or task in its path, or a repository the bare address
 * was given. `move` is the only way to change it from the screen.
 */
export function usePlace(projects: readonly { id: string; repositoryKey: string }[]) {
  const navigate = useNavigate();
  const { state } = useLocation();
  const { projectId, taskId } = useParams<{ projectId?: string; taskId?: string }>();
  const given = (state as { repositoryKey?: string } | null)?.repositoryKey ?? null;
  const repositoryKey = projectId
    ? (projects.find((project) => project.id === projectId)?.repositoryKey ?? null)
    : given;
  const place = repositoryKey ? { repositoryKey, taskId: taskId ?? null } : null;
  const chosen = Boolean(projectId) || given !== null;
  const now = useRef({ place, chosen });
  now.current = { place, chosen };

  const move = useCallback(
    (to: Destination, reason: Reason) => {
      const here = now.current;
      if (reason.by === "default" && here.chosen) return false;
      if (reason.by === "request" && !samePlace(reason.startedIn, here.place)) return false;
      const replace = reason.by === "default" || samePlace(to, here.place);
      if (to.projectId && to.taskId) {
        void navigate(taskPath(to.projectId, to.taskId), { replace });
      } else if (to.projectId && reason.by !== "default") {
        void navigate(projectPath(to.projectId), { replace });
      } else {
        void navigate("/app/projects", { replace, state: { repositoryKey: to.repositoryKey } });
      }
      return true;
    },
    [navigate],
  );

  return { place, chosen, move };
}
