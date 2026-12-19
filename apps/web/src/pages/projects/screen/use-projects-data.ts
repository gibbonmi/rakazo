import { followStream } from "@rakazo/core";
import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect } from "react";
import { useSpaceQueries } from "../../../lib/query/query";
import { spaceChanged } from "../../../lib/query/space-changes";

/**
 * What the Projects screen reads: the server's capabilities, the opened projects and every task in
 * one list. It reads once, then again on the server's `projects` signal, on focus and on reconnect.
 */
export function useProjectsData() {
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();

  const capabilities = useQuery({
    ...queries.devWorkspace.capabilities.queryOptions(),
    refetchOnWindowFocus: "always",
  });
  // The server refuses the other reads while the Space does not allow workspaces.
  const enabled = capabilities.data?.spaceAllowed === true;
  const projects = useQuery({
    ...queries.devWorkspace.projects.list.queryOptions({ input: {} }),
    enabled,
    refetchOnWindowFocus: "always",
  });
  const tasks = useQuery({
    ...queries.devWorkspace.tasks.list.queryOptions({ input: {} }),
    enabled,
    refetchOnWindowFocus: "always",
  });

  useEffect(
    () =>
      followStream(
        (signal) => queries.notifications.subscribe.call(undefined, { signal }),
        (frame) => {
          if (frame.type === "projects") {
            void spaceChanged("projects", queryClient);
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

/** The open task in full, or nothing until a task is open. */
export function useTaskDetail(taskId: string | undefined) {
  const queries = useSpaceQueries();
  return useQuery({
    ...queries.devWorkspace.tasks.get.queryOptions({
      input: taskId ? { taskId } : skipToken,
    }),
    refetchOnWindowFocus: "always",
  });
}
