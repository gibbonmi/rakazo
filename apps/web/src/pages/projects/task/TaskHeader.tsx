import { Trans, useLingui } from "@lingui/react/macro";
import type { DevTaskDetail } from "@rakazo/contracts";
import { Badge, cn, SectionHeading } from "@rakazo/ui-web";
import { Archive, GitBranch } from "lucide-react";
import { LiveMark } from "./LiveMark";
import { PermissionStrip } from "./PermissionStrip";
import { TurnMark } from "./TurnMark";
import type { TaskView } from "./task-view";

function PhaseMark({
  view,
  quietSince,
  answered,
}: {
  view: TaskView;
  quietSince: number | null;
  answered: boolean;
}) {
  const { t } = useLingui();
  if (view.phase === "archived") {
    return <Archive role="img" aria-label={t`Archived`} className="size-3.5 shrink-0" />;
  }
  if (view.phase === "accepted") {
    const refState = view.acceptance.kind === "accepted" ? view.acceptance.refState : "present";
    return (
      <span
        className={cn(
          "flex shrink-0 items-center gap-1",
          refState === "present" ? "text-success" : "text-warning",
        )}
      >
        <GitBranch aria-hidden className="size-3.5 shrink-0" />
        {refState === "moved" ? (
          <Trans>Accepted, branch moved</Trans>
        ) : refState === "gone" ? (
          <Trans>Accepted, branch removed</Trans>
        ) : (
          <Trans>Accepted</Trans>
        )}
      </span>
    );
  }
  if (quietSince !== null) return <LiveMark since={quietSince} />;
  if (answered) return <Trans>Answered</Trans>;
  return (
    <span className="flex shrink-0 items-center gap-1">
      <TurnMark turn={view.turn} />
      {view.phase === "failed" ? (
        <Badge variant="destructive">
          <Trans>Failed</Trans>
        </Badge>
      ) : view.phase === "stopped" ? (
        <Trans>Stopped</Trans>
      ) : null}
    </span>
  );
}

export function TaskHeader({
  task,
  view,
  quietSince,
  repositoryLabel,
}: {
  task: DevTaskDetail;
  view: TaskView;
  quietSince: number | null;
  repositoryLabel?: string;
}) {
  return (
    <header className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-b border-border px-4 py-2">
      <div className="min-w-0 flex-1 basis-56">
        <SectionHeading as="h2" variant="title" className="truncate">
          {task.title}
        </SectionHeading>
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-caption text-muted-foreground">
          <span className="truncate font-mono">{repositoryLabel ?? task.project.name}</span>
          <span className="flex min-w-0 items-center gap-0.5">
            <GitBranch aria-hidden className="size-3 shrink-0" />
            <span className="truncate font-mono">{task.baseRef}</span>
          </span>
          <PhaseMark
            view={view}
            quietSince={quietSince}
            answered={view.phase === "new" && task.hasAnswer === true}
          />
        </div>
      </div>
      <PermissionStrip permission={view.permission} />
    </header>
  );
}
