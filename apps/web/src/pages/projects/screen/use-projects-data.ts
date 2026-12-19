import { followStream } from "@rakazo/core";
import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect } from "react";
import { useSpaceQueries } from "../../../lib/query/query";
import { spaceChanged } from "../../../lib/query/space-changes";

export function useProjectsData() {
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();

  const capabilities = useQuery({
    ...queries.devWorkspace.capabilities.queryOptions(),
    refetchOnWindowFocus: "always",
  });
  const spaceAllowed = capabilities.data?.spaceAllowed === true;
  const projects = useQuery({
    ...queries.devWorkspace.projects.list.queryOptions({ input: {} }),
    enabled: spaceAllowed,
    refetchOnWindowFocus: "always",
  });
  const tasks = useQuery({
    ...queries.devWorkspace.tasks.list.queryOptions({ input: {} }),
    enabled: spaceAllowed,
    refetchOnWindowFocus: "always",
  });

  useEffect(
    () =>
      followStream(
        (signal) => queries.notifications.subscribe.call(undefined, { signal }),
        (frame) => {
          if (frame.type === "projects" || frame.type === "runs") {
            void spaceChanged(frame.type, queryClient);
          }
        },
      ),
    [queries, queryClient],
  );

  const refresh = useCallback(() => {
    void spaceChanged("projects", queryClient);
  }, [queryClient]);

  return { capabilities, projects, tasks, refresh };
}

export function useTaskDetail(taskId: string | undefined) {
  const queries = useSpaceQueries();
  return useQuery({
    ...queries.devWorkspace.tasks.get.queryOptions({
      input: taskId ? { taskId } : skipToken,
    }),
    refetchOnWindowFocus: "always",
  });
}
