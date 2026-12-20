import type { DevTaskDetail } from "@rakazo/contracts";
import { TaskWorkspaceInspector } from "../TaskWorkspaceInspector";
import { TaskHeader } from "../task/TaskHeader";
import { TaskTimeline } from "../task/TaskTimeline";
import { taskView } from "../task/task-view";
import { lastEventAt, timelineItems } from "../task/timeline";
import { useApprovePlan } from "./task-actions";
import { useTaskThread } from "./use-task-thread";

export type NarrowPane = "tasks" | "chat" | "review";

export function TaskPanes({
  task,
  repositoryLabel,
  activePane,
  onTaskUpdated,
}: {
  task: DevTaskDetail;
  repositoryLabel: string;
  activePane: NarrowPane;
  onTaskUpdated: () => void;
}) {
  const thread = useTaskThread(task, onTaskUpdated);
  const approval = useApprovePlan(task, thread.moved);
  const view = taskView(task, thread.snapshot?.run?.status ?? null);
  const quietSince =
    view.turn === "agent" ? lastEventAt(task, thread.snapshot, thread.heardAt) : null;
  const items = timelineItems(task, thread.snapshot, quietSince);

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <TaskHeader
        task={task}
        view={view}
        quietSince={quietSince}
        repositoryLabel={repositoryLabel}
      />
      <div className="flex min-h-0 min-w-0 flex-1">
        <TaskTimeline
          task={task}
          view={view}
          items={items}
          thread={thread}
          approval={approval}
          activeOnNarrow={activePane === "chat"}
        />
        <TaskWorkspaceInspector
          task={task}
          activeOnNarrow={activePane === "review"}
          className={
            activePane === "review"
              ? "flex w-full lg:w-[400px] xl:w-[460px]"
              : "hidden lg:flex lg:w-[400px] xl:w-[460px]"
          }
          onTaskUpdated={onTaskUpdated}
          onThreadUpdated={() => void thread.reload()}
        />
      </div>
    </div>
  );
}
