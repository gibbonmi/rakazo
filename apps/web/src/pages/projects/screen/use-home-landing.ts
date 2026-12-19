import { useEffect, useSyncExternalStore } from "react";
import { useNavigate } from "react-router-dom";
import { hasReadAccount, subscribeLabs } from "../../../lib/bootstrap";
import { useLab } from "../../../lib/use-lab";
import { createHomeLanding } from "./home-landing";

const landsOnProjects = createHomeLanding(window.location);

export function useHomeLanding() {
  const accountRead = useSyncExternalStore(subscribeLabs, hasReadAccount, () => false);
  const projectsOn = useLab("projects");
  const navigate = useNavigate();
  useEffect(() => {
    if (accountRead && landsOnProjects(projectsOn)) {
      void navigate("/app/projects", { replace: true });
    }
  }, [accountRead, projectsOn, navigate]);
}
