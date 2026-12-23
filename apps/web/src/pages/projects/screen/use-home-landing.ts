import { useEffect } from "react";
import { useNavigate } from "react-router-dom";
import { landsOnProjects } from "../../../lib/home-landing";
import { useLabOnceRead } from "../../../lib/use-lab";

export function useHomeLanding() {
  const projectsOn = useLabOnceRead("projects");
  const navigate = useNavigate();
  useEffect(() => {
    if (projectsOn !== null && landsOnProjects(projectsOn)) {
      void navigate("/app/projects", { replace: true });
    }
  }, [projectsOn, navigate]);
}
