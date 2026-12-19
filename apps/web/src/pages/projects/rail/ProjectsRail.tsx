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
import { Check, Ellipsis, FolderGit2, Plus, Sparkles, X } from "lucide-react";
import { CopyButton } from "../../../components/CopyButton";
import { IconTooltip } from "../../../components/IconTooltip";
import { IconAction } from "../IconAction";
import { LineCounts } from "../task/LineCounts";
import { TurnMark } from "../task/TurnMark";
import type { RailRepository, RailTask, SetupLine } from "./rail-model";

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
        <TurnMark turn={task.turn} />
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

function SetupText({ line }: { line: SetupLine }) {
  if (!line.filled) return line.text;
  const at = line.text.indexOf(line.filled.value);
  return (
    <>
      {line.text.slice(0, at)}
      <var className="rounded-sm bg-accent px-1 font-sans text-foreground not-italic">
        {line.filled.shown}
      </var>
      {line.text.slice(at + line.filled.value.length)}
    </>
  );
}

function RepositoryGroup({
  repository,
  opening,
  selected,
  selectedTaskId,
  onSelectTask,
  onCompose,
  onShowPreferences,
}: {
  repository: RailRepository;
  opening: boolean;
  /** The message box is acting on this repository. */
  selected: boolean;
  selectedTaskId: string | null;
  onSelectTask: (projectId: string, taskId: string) => void;
  onCompose: () => void;
  onShowPreferences: (projectId: string) => void;
}) {
  const { t } = useLingui();
  const { projectId, tasks } = repository;
  return (
    <section aria-label={repository.name}>
      <div className="flex items-center">
        <button
          type="button"
          aria-current={selected ? "page" : undefined}
          onClick={onCompose}
          className={cn(
            "flex min-h-8 min-w-0 flex-1 items-center gap-2 rounded-lg px-2 text-start text-body-sm",
            selected ? "bg-sidebar-accent text-sidebar-accent-foreground" : "hover:bg-accent",
          )}
        >
          {opening ? (
            <Spinner className="size-4 shrink-0" />
          ) : (
            <FolderGit2 aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          )}
          <span className="truncate font-medium" title={repository.name}>
            {repository.name}
          </span>
          <span className="max-w-24 shrink-0 truncate font-mono text-caption text-faint-foreground">
            {repository.branch}
          </span>
        </button>
        {projectId ? (
          <DropdownMenu>
            <IconTooltip label={t`More actions`}>
              <DropdownMenuTrigger
                render={<Button variant="ghost" size="icon" aria-label={t`More actions`} />}
              >
                <Ellipsis aria-hidden />
              </DropdownMenuTrigger>
            </IconTooltip>
            <DropdownMenuContent align="end" className="w-auto min-w-40">
              <DropdownMenuItem onClick={() => onShowPreferences(projectId)}>
                <Sparkles aria-hidden />
                <Trans>Preferences</Trans>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
        <IconAction icon={Plus} name={t`New task`} onClick={onCompose} />
      </div>
      {projectId && tasks.length > 0 ? (
        <ul className="mt-0.5 space-y-0.5">
          {tasks.map((task) => (
            <TaskRow
              key={task.id}
              task={task}
              selected={task.id === selectedTaskId}
              onSelect={() => onSelectTask(projectId, task.id)}
            />
          ))}
        </ul>
      ) : null}
    </section>
  );
}

export function ProjectsRail({
  repositories,
  selectedTaskId,
  selectedRepositoryKey,
  loading,
  openingKey,
  setup,
  className,
  onSelectTask,
  onCompose,
  onShowPreferences,
}: {
  repositories: readonly RailRepository[];
  selectedTaskId: string | null;
  selectedRepositoryKey: string | null;
  loading: boolean;
  openingKey: string | null;
  setup: readonly SetupLine[];
  className?: string;
  onSelectTask: (projectId: string, taskId: string) => void;
  /** Describe a change to this repository, opening it first if it is not opened yet. */
  onCompose: (repository: RailRepository) => void;
  onShowPreferences: (projectId: string) => void;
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
          <RepositoryGroup
            key={repository.key}
            repository={repository}
            opening={repository.key === openingKey}
            selected={repository.key === selectedRepositoryKey}
            selectedTaskId={selectedTaskId}
            onSelectTask={onSelectTask}
            onCompose={() => onCompose(repository)}
            onShowPreferences={onShowPreferences}
          />
        ))
      )}
      {setup.map((line) => {
        const name = line.kind === "env" ? t`Copy setting` : t`Copy command`;
        return (
          <div key={line.kind} className="rounded-lg border border-sidebar-border">
            <div className="flex items-center justify-between gap-2 ps-2.5">
              <span className="font-mono text-caption text-faint-foreground">
                {line.kind === "env" ? ".env" : "$"}
              </span>
              <IconTooltip label={name}>
                <CopyButton text={line.text} label={name} iconOnly />
              </IconTooltip>
            </div>
            <code className="block px-2.5 pb-2 font-mono text-caption wrap-anywhere">
              <SetupText line={line} />
            </code>
            {line.kind === "env" ? (
              <p className="px-2.5 pb-2 text-caption text-muted-foreground">
                <Trans>Restart the API and worker.</Trans>
              </p>
            ) : null}
          </div>
        );
      })}
    </aside>
  );
}
