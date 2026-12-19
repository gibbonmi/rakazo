import type { DevTaskDetail, RunStatus } from "@rakazo/contracts";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useSpaceQueries } from "../../../lib/query/query";
import { formatTaskModelLabel, useProjectLabels } from "../project-labels";
import { TaskThreadPane } from "../TaskThreadPane";
import { TaskWorkspaceInspector } from "../TaskWorkspaceInspector";

/** Which column a narrow screen shows: the rail, the conversation or the review. */
export type NarrowPane = "tasks" | "chat" | "review";

/** The open task inside the Projects frame: its conversation beside its workspace. */
export function TaskPanes({
  task,
  activePane,
  onShowChat,
  onTaskUpdated,
  onRunStatus,
}: {
  task: DevTaskDetail;
  activePane: NarrowPane;
  onShowChat: () => void;
  onTaskUpdated: () => void;
  onRunStatus: (status: RunStatus | null) => void;
}) {
  const labels = useProjectLabels();
  const queries = useSpaceQueries();
  const credentials = useQuery(queries.models.credentials.queryOptions());
  const catalog = useQuery(queries.models.list.queryOptions());
  const [threadRefreshToken, setThreadRefreshToken] = useState(0);
  const modelLabel = formatTaskModelLabel(
    task.effectiveModel,
    catalog.data ?? [],
    credentials.data ?? [],
    labels.defaultModelLabel,
  );

  return (
    <>
      <TaskThreadPane
        key={`${task.id}:${task.threadId}`}
        task={task}
        modelLabel={modelLabel}
        refreshToken={threadRefreshToken}
        activeOnNarrow={activePane === "chat"}
        className={activePane === "chat" ? "flex" : "hidden lg:flex"}
        onTaskUpdated={onTaskUpdated}
        onRunStatus={onRunStatus}
      />
      <TaskWorkspaceInspector
        key={task.id}
        task={task}
        activeOnNarrow={activePane === "review"}
        className={
          activePane === "review"
            ? "flex w-full lg:w-[400px] xl:w-[460px]"
            : "hidden lg:flex lg:w-[400px] xl:w-[460px]"
        }
        onTaskUpdated={onTaskUpdated}
        onThreadUpdated={() => setThreadRefreshToken((current) => current + 1)}
        onShowChat={onShowChat}
      />
    </>
  );
}
