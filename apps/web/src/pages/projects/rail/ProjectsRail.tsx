import { Trans, useLingui } from "@lingui/react/macro";
import {
  Button,
  cn,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Spinner,
} from "@rakazo/ui-web";
import { Check, Ellipsis, FolderGit2, FolderPlus, Plus, Sparkles, X } from "lucide-react";
import { IconTooltip } from "../../../components/IconTooltip";
import { IconAction } from "../IconAction";
import { LineCounts } from "../task/LineCounts";
import { TurnMark } from "../task/TurnMark";
import type { RailRepository, RailTask } from "./rail-model";

function TaskRow({
  task,
  selected,
  onSelect,
}: {
  task: RailTask;
  selected: boolean;
  onSelect: () => void;
}) {
  const { t } = useLingui();
  return (
    <li>
      <button
        type="button"
        aria-current={selected ? "page" : undefined}
        onClick={onSelect}
        className={cn(
          "flex min-h-8 w-full items-center gap-2 rounded-lg ps-4 pe-2 text-start text-body-sm",
          selected ? "bg-sidebar-accent text-sidebar-accent-foreground" : "hover:bg-accent",
        )}
      >
        <TurnMark phase={task.phase} />
        <span className="min-w-0 flex-1 truncate">{task.title}</span>
        {task.stats ? <LineCounts {...task.stats} /> : null}
        {task.checks === "passed" ? (
          <Check role="img" aria-label={t`Checks passed`} className="size-3.5 text-success" />
        ) : task.checks === "failed" ? (
          <X role="img" aria-label={t`Check failed`} className="size-3.5 text-destructive" />
        ) : null}
      </button>
    </li>
  );
}

/** Repositories and their tasks as one tree, like an editor's source-control view. */
export function ProjectsRail({
  repositories,
  selectedTaskId,
  loading,
  className,
  onSelectTask,
  onSelectRepository,
  onNewTask,
  onShowPreferences,
  onOpenProject,
}: {
  repositories: readonly RailRepository[];
  selectedTaskId: string | null;
  loading: boolean;
  className?: string;
  onSelectTask: (projectId: string, taskId: string) => void;
  onSelectRepository: (projectId: string) => void;
  onNewTask: (projectId: string) => void;
  onShowPreferences: (projectId: string) => void;
  /** Left out while nothing can be opened. */
  onOpenProject?: () => void;
}) {
  const { t } = useLingui();
  return (
    <aside
      aria-label={t`Repositories and tasks`}
      className={cn(
        "min-h-0 w-full shrink-0 flex-col gap-3 overflow-y-auto border-e border-sidebar-border bg-sidebar p-2 lg:w-70",
        className,
      )}
    >
      {loading ? (
        <div className="flex justify-center py-8">
          <Spinner />
        </div>
      ) : (
        repositories.map((repository) => (
          <section key={repository.key} aria-label={repository.name}>
            <div className="flex items-center">
              <button
                type="button"
                onClick={() => onSelectRepository(repository.projectId)}
                className="flex min-h-8 min-w-0 flex-1 items-center gap-2 rounded-lg px-2 text-start text-body-sm hover:bg-accent"
              >
                <FolderGit2 aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                <span className="truncate font-medium" title={repository.name}>
                  {repository.name}
                </span>
                <span className="max-w-24 shrink-0 truncate font-mono text-caption text-faint-foreground">
                  {repository.branch}
                </span>
              </button>
              <IconAction
                icon={Plus}
                name={t`New task`}
                onClick={() => onNewTask(repository.projectId)}
              />
              <DropdownMenu>
                <IconTooltip label={t`More actions`}>
                  <DropdownMenuTrigger
                    render={<Button variant="ghost" size="icon" aria-label={t`More actions`} />}
                  >
                    <Ellipsis aria-hidden />
                  </DropdownMenuTrigger>
                </IconTooltip>
                <DropdownMenuContent align="end" className="w-auto min-w-40">
                  <DropdownMenuItem onClick={() => onShowPreferences(repository.projectId)}>
                    <Sparkles aria-hidden />
                    <Trans>Preferences</Trans>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
            {repository.tasks.length > 0 ? (
              <ul className="mt-0.5 space-y-0.5">
                {repository.tasks.map((task) => (
                  <TaskRow
                    key={task.id}
                    task={task}
                    selected={task.id === selectedTaskId}
                    onSelect={() => onSelectTask(repository.projectId, task.id)}
                  />
                ))}
              </ul>
            ) : null}
          </section>
        ))
      )}
      {onOpenProject ? (
        <Button variant="ghost" size="sm" className="justify-start" onClick={onOpenProject}>
          <FolderPlus aria-hidden data-icon="inline-start" />
          <Trans>Open project</Trans>
        </Button>
      ) : null}
    </aside>
  );
}
