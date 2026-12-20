import { useEffect } from "react";
import { useNavigate } from "react-router-dom";
import { useLabOnceRead } from "../../../lib/use-lab";
import { createOneTimeHomeLanding } from "./home-landing";

let landOnProjectsOnce: ReturnType<typeof createOneTimeHomeLanding> | null = null;

export function captureOpeningAddress(opened: { pathname: string; search: string }) {
  landOnProjectsOnce = createOneTimeHomeLanding(opened);
}

export function useHomeLanding() {
  const projectsOn = useLabOnceRead("projects");
  const navigate = useNavigate();
  useEffect(() => {
    if (projectsOn !== null && landOnProjectsOnce?.(projectsOn)) {
      void navigate("/app/projects", { replace: true });
    }
  }, [projectsOn, navigate]);
}
