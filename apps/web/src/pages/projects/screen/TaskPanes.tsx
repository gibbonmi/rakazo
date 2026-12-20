import type { DevTaskDetail } from "@rakazo/contracts";
import { useRef } from "react";
import { ReviewBar } from "../task/ReviewBar";
import { ReviewPane } from "../task/ReviewPane";
import { TaskHeader } from "../task/TaskHeader";
import { TaskTimeline } from "../task/TaskTimeline";
import { checkLines, hasReview, mayRunChecks, taskView } from "../task/task-view";
import { lastEventAt, timelineItems } from "../task/timeline";
import {
  useAcceptCandidate,
  useApprovePlan,
  useRecover,
  useRunChecks,
  useUndoAccept,
} from "./task-actions";
import { useTaskThread } from "./use-task-thread";

export type NarrowPane = "tasks" | "chat" | "review";

export function TaskPanes({
  task,
  repositoryLabel,
  activePane,
  onTaskUpdated,
  onShowThread,
}: {
  task: DevTaskDetail;
  repositoryLabel: string;
  activePane: NarrowPane;
  onTaskUpdated: () => void;
  onShowThread: () => void;
}) {
  const thread = useTaskThread(task, onTaskUpdated);
  const approval = useApprovePlan(task, thread.moved);
  const checks = useRunChecks(task);
  const recover = useRecover(task);
  const accept = useAcceptCandidate(task);
  const undo = useUndoAccept(task);
  const composer = useRef<HTMLTextAreaElement>(null);
  const view = taskView(task, thread.snapshot?.run?.status ?? null);
  const quietSince =
    view.turn === "agent" ? lastEventAt(task, thread.snapshot, thread.heardAt) : null;
  const items = timelineItems(task, thread.snapshot, quietSince);

  const review = hasReview(task);
  const lines = checkLines(task);
  const runnable = mayRunChecks(task, view);
  const unrun = lines.filter((line) => !line.run || line.run.status === "interrupted");

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <TaskHeader
        task={task}
        view={view}
        quietSince={quietSince}
        repositoryLabel={repositoryLabel}
      />
      <div
        className={`grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)] grid-rows-[minmax(0,1fr)_auto] ${
          review ? "lg:grid-cols-[minmax(0,1fr)_400px] xl:grid-cols-[minmax(0,1fr)_460px]" : ""
        }`}
      >
        <TaskTimeline
          task={task}
          view={view}
          items={items}
          thread={thread}
          approval={approval}
          activeOnNarrow={!review || activePane === "chat"}
          composer={composer}
        />
        {review ? (
          <>
            <ReviewPane
              task={task}
              lines={lines}
              onRun={runnable ? (name) => checks.run([name]) : undefined}
              running={checks.pending || recover.pending || accept.pending || undo.pending}
              recovering={recover.pending}
              onCommented={thread.moved}
              activeOnNarrow={activePane === "review"}
            />
            <ReviewBar
              task={task}
              view={view}
              unrun={unrun}
              onRun={runnable ? checks.run : undefined}
              running={checks.pending}
              recover={recover}
              accept={accept}
              undo={undo}
              composer={composer}
              onShowThread={onShowThread}
            />
          </>
        ) : null}
      </div>
    </div>
  );
}
