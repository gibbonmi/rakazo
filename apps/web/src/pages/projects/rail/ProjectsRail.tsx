import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { Button, cn, ListSearchInput, SectionHeading, Spinner } from "@rakazo/ui-web";
import { Check, FolderGit2, GitBranch, Plus, Sparkles, X } from "lucide-react";
import { useRef, useState } from "react";
import { CopyButton } from "../../../components/CopyButton";
import { IconTooltip } from "../../../components/IconTooltip";
import { IconAction } from "../IconAction";
import { LineCounts } from "../task/LineCounts";
import { TurnMark } from "../task/TurnMark";
import type { TaskPhase } from "../task-phase";
import type { RailRepository, RailTask, RowTurn, SetupLine } from "./rail-model";

function TaskRow({
  task,
  subtitle,
  selected,
  onSelect,
}: {
  task: RailTask;
  subtitle?: string;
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
        {task.answered ? <span className="size-4 shrink-0" /> : <TurnMark turn={task.turn} />}
        <span className="min-w-0 flex-1 py-1">
          <span className="block truncate" title={task.title}>
            {task.title}
          </span>
          {subtitle ? (
            <span className="flex gap-2 text-caption text-muted-foreground">
              <span className="shrink-0">{subtitle}</span>
              <span className="ms-auto truncate" title={task.bot.name}>
                {task.bot.name}
              </span>
            </span>
          ) : null}
        </span>
        {task.answered && !subtitle ? (
          <span className="shrink-0 text-caption text-muted-foreground">
            <Trans>Answered</Trans>
          </span>
        ) : null}
        {task.stats ? <LineCounts {...task.stats} /> : null}
        {task.accepted ? (
          <GitBranch
            role="img"
            aria-label={
              task.accepted === "moved"
                ? t`Accepted, branch moved`
                : task.accepted === "gone"
                  ? t`Accepted, branch removed`
                  : t`Accepted`
            }
            className={cn(
              "size-3.5 shrink-0",
              task.accepted === "present" ? "text-success" : "text-warning",
            )}
          />
        ) : task.checks === "passed" ? (
          <Check role="img" aria-label={t`Checks passed`} className="size-3.5 text-success" />
        ) : task.checks === "failed" ? (
          <X role="img" aria-label={t`Check failed`} className="size-3.5 text-destructive" />
        ) : null}
      </button>
    </li>
  );
}

function SetupCard({ line }: { line: Exclude<SetupLine, { kind: "eligibility" }> }) {
  const { t } = useLingui();
  const name = line.kind === "env" ? t`Copy setting` : t`Copy command`;
  return (
    <div className="rounded-lg border border-sidebar-border">
      <div className="flex items-center justify-between gap-2 ps-2.5">
        <span className="font-mono text-caption text-faint-foreground">
          {line.kind === "env" ? ".env" : "$"}
        </span>
        <IconTooltip label={name}>
          <CopyButton
            text={line.kind === "env" ? line.text : `${line.before}${line.space.id}${line.after}`}
            label={name}
            iconOnly
          />
        </IconTooltip>
      </div>
      <code className="block px-2.5 pb-2 font-mono text-caption wrap-anywhere">
        {line.kind === "env" ? (
          line.text
        ) : (
          <>
            {line.before}
            <var className="rounded-sm bg-accent px-1 font-sans text-foreground not-italic">
              {line.space.name}
            </var>
            {line.after}
          </>
        )}
      </code>
      {line.kind === "env" ? (
        <p className="px-2.5 pb-2 text-caption text-muted-foreground">
          <Trans>Restart the API and worker.</Trans>
        </p>
      ) : null}
    </div>
  );
}

/** An answer is worth reading but asks nothing, so it stays out of "Needs you". */
type RailGroup = RowTurn | "answered";

function TaskList({
  tasks,
  selectedTaskId,
  onSelect,
}: {
  tasks: RailTask[];
  selectedTaskId: string | null;
  onSelect: (taskId: string) => void;
}) {
  const { t } = useLingui();
  const [query, setQuery] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const filter = query.trim().toLowerCase();
  const rowsByGroup: Record<RailGroup, RailTask[]> = {
    you: [],
    agent: [],
    answered: [],
    unknown: [],
    closed: [],
  };
  let hidden = 0;
  for (const task of tasks) {
    const group = task.answered ? "answered" : task.turn;
    if (
      !filter ||
      task.title.toLowerCase().includes(filter) ||
      task.bot.name.toLowerCase().includes(filter)
    ) {
      rowsByGroup[group].push(task);
    } else if (group === "you") {
      hidden++;
    }
  }
  const bots = new Set(
    rowsByGroup.agent.filter((task) => task.phase !== "checking").map((task) => task.bot.id),
  ).size;
  const phases: Record<TaskPhase, string> = {
    new: t`New`,
    planning: t`Planning`,
    plan_ready: t`Plan ready`,
    working: t`Working`,
    asking: t`Waiting for input`,
    stopped: t`Stopped`,
    changed: t`Changes ready`,
    checking: t`Checking`,
    check_failed: t`Check failed`,
    check_interrupted: t`Check interrupted`,
    verified: t`Checks passed`,
    accepted: t`Accepted`,
    failed: t`Failed`,
    interrupted: t`Interrupted`,
    drifted: t`Workspace changed`,
    archived: t`Archived`,
  };
  const labels: Record<RailGroup, string> = {
    you: t`Needs you`,
    agent: t`In progress`,
    answered: t`Answered`,
    unknown: t`Status unavailable`,
    closed: t`Closed`,
  };
  const statusOf = (task: RailTask) =>
    task.answered ? labels.answered : task.phase ? phases[task.phase] : labels.unknown;
  const grouped = tasks.length > 1 || query !== "";
  return (
    <>
      {grouped && (
        <div className="sticky top-0 z-10 bg-sidebar py-1">
          <ListSearchInput
            inputRef={search}
            query={query}
            setQuery={setQuery}
            type="search"
            label={t`Find a task or bot`}
            placeholder={t`Find a task or bot`}
          />
          {hidden > 0 && (
            <Button
              variant="text"
              size="sm"
              className="ms-2"
              onClick={() => {
                setQuery("");
                search.current?.focus();
                search.current?.closest("section")?.scrollIntoView?.({ block: "start" });
              }}
            >
              {t`${plural(hidden, { one: "Show # hidden decision", other: "Show # hidden decisions" })}`}
            </Button>
          )}
        </div>
      )}
      {Object.values(rowsByGroup).every((rows) => rows.length === 0) && (
        <p className="p-2 text-body-sm text-muted-foreground">
          <Trans>No matching tasks</Trans>
        </p>
      )}
      {(["you", "agent", "answered", "unknown", "closed"] as const).map((group) => {
        const rows = rowsByGroup[group];
        if (!rows.length) return null;
        return (
          <div key={group}>
            {grouped && (
              <SectionHeading variant="label" className="flex items-center gap-1.5 px-2 pt-2 pb-1">
                {labels[group]} <span>{rows.length}</span>
                {group === "agent" && bots > 0 && (
                  <span className="ms-auto">{t`${plural(bots, { one: "# bot", other: "# bots" })}`}</span>
                )}
              </SectionHeading>
            )}
            <ul className="mt-0.5 space-y-0.5">
              {rows.map((task) => (
                <TaskRow
                  key={task.id}
                  task={task}
                  subtitle={grouped ? statusOf(task) : undefined}
                  selected={task.id === selectedTaskId}
                  onSelect={() => onSelect(task.id)}
                />
              ))}
            </ul>
          </div>
        );
      })}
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
  selected: boolean;
  selectedTaskId: string | null;
  onSelectTask: (repository: RailRepository, taskId: string) => void;
  onCompose: () => void;
  onShowPreferences: (projectId: string) => void;
}) {
  const { t } = useLingui();
  const { projectId, tasks } = repository;
  return (
    <section aria-label={repository.label}>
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
          <span className="truncate font-medium" title={repository.label}>
            {repository.label}
          </span>
          <span className="max-w-24 shrink-0 truncate font-mono text-caption text-faint-foreground">
            {repository.branch}
          </span>
        </button>
        {projectId ? (
          <IconAction
            icon={Sparkles}
            name={t`Preferences`}
            onClick={() => onShowPreferences(projectId)}
          />
        ) : null}
        <IconAction icon={Plus} name={t`New task`} onClick={onCompose} />
      </div>
      {projectId && tasks.length > 0 ? (
        <TaskList
          tasks={tasks}
          selectedTaskId={selectedTaskId}
          onSelect={(taskId) => onSelectTask(repository, taskId)}
        />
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
  onSelectTask: (repository: RailRepository, taskId: string) => void;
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
      {setup.map((line) =>
        line.kind === "eligibility" ? (
          <p key={line.kind} className="px-2 text-caption text-muted-foreground">
            <Trans>
              A Git repository shows here once it has a commit and is in a folder this server may
              open.
            </Trans>
          </p>
        ) : (
          <SetupCard key={line.kind} line={line} />
        ),
      )}
    </aside>
  );
}
