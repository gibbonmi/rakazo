import { Trans, useLingui } from "@lingui/react/macro";
import type { DevProject, DevTaskDetail, DevTaskSummary } from "@rakazo/contracts";
import {
  Button,
  buttonVariants,
  Empty,
  EmptyContent,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Spinner,
  ToggleGroup,
  ToggleGroupItem,
} from "@rakazo/ui-web";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, FolderGit2, Plus } from "lucide-react";
import type { ReactNode } from "react";
import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { Notice } from "../../../components/Notice";
import { useSave, useSpaceQueries } from "../../../lib/query/query";
import { errorText } from "../../../lib/query/user-error";
import { useMemberLimits } from "../../../lib/spaces/space-policy";
import { CreateTaskDialog } from "../project-dialogs";
import { ProjectPreferences } from "../rail/ProjectPreferences";
import { ProjectsRail } from "../rail/ProjectsRail";
import type { RailRepository } from "../rail/rail-model";
import { projectToCreate, railRepositories, setupLines } from "../rail/rail-model";
import type { NarrowPane } from "./TaskPanes";
import { TaskPanes } from "./TaskPanes";
import type { Destination, Place } from "./use-place";
import { usePlace } from "./use-place";
import { useProjectsData, useTaskDetail } from "./use-projects-data";

function taskDetailToSummary(detail: DevTaskDetail): DevTaskSummary {
  const {
    project: _project,
    pinnedSkills: _pinnedSkills,
    taskPreferences: _taskPreferences,
    effectiveModel: _effectiveModel,
    plans: _plans,
    grants: _grants,
    candidates: _candidates,
    activeCandidate: _activeCandidate,
    feedback: _feedback,
    checks: _checks,
    reconciliation: _reconciliation,
    ...summary
  } = detail;
  return summary;
}

function addFirst<T extends { id: string }>(list: T[] | undefined, item: T): T[] {
  if (!list) return [item];
  return list.some((existing) => existing.id === item.id) ? list : [item, ...list];
}

function defaultPlace(
  repositories: readonly RailRepository[],
  tasks: readonly DevTaskSummary[],
): Destination | null {
  const [task] = tasks;
  const repository = task
    ? repositories.find((item) => item.projectId === task.projectId)
    : repositories[0];
  if (!repository) return null;
  return {
    repositoryKey: repository.key,
    projectId: repository.projectId,
    taskId: task?.id ?? null,
  };
}

export function ProjectsScreen() {
  const { t } = useLingui();
  const { projectId, taskId } = useParams<{ projectId?: string; taskId?: string }>();
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  const data = useProjectsData();
  const botsQuery = useQuery(queries.bots.list.queryOptions());
  const modelCredentialsQuery = useQuery(queries.models.credentials.queryOptions());
  const modelCatalogQuery = useQuery(queries.models.list.queryOptions());
  const spacePolicyModel = useMemberLimits().model;

  const [newTask, setNewTask] = useState<{
    projectId: string;
    open: boolean;
    startedIn: Place | null;
  } | null>(null);
  const [preferencesProjectId, setPreferencesProjectId] = useState<string | null>(null);
  const [activePane, setActivePane] = useState<NarrowPane>(() => (taskId ? "chat" : "tasks"));

  const projects = data.projects.data ?? [];
  const tasks = data.tasks.data ?? [];
  const { place, chosen, move } = usePlace(projects);
  const project = projects.find((item) => item.repositoryKey === place?.repositoryKey);
  const summary = tasks.find((item) => item.id === taskId && item.projectId === projectId);

  const detailQuery = useTaskDetail(summary?.id);
  const detail =
    summary &&
    detailQuery.data?.id === summary.id &&
    detailQuery.data.projectId === summary.projectId
      ? detailQuery.data
      : null;
  const blocked = data.capabilities.data?.spaceAllowed === false;
  const loadError = data.capabilities.error ?? data.projects.error;
  const loading =
    !blocked &&
    !loadError &&
    (data.projects.isPending || (data.tasks.isPending && !data.tasks.error));
  const capabilities = data.capabilities.data;
  const spaces = useQuery({
    ...queries.spaces.list.queryOptions(),
    enabled: capabilities?.spaceAllowed === false,
  });
  const setup = capabilities ? setupLines(capabilities, spaces.data?.current) : [];
  const repositories = railRepositories(
    projects,
    tasks,
    detail,
    blocked ? [] : (capabilities?.authorizedRepositories ?? []),
  );
  const here = repositories.find((item) => item.key === place?.repositoryKey);
  const listed = data.projects.isSuccess && data.tasks.isSuccess;
  const fallback = chosen || !listed ? null : defaultPlace(repositories, tasks);
  useEffect(() => {
    if (fallback) move(fallback, { by: "default" });
  }, [fallback, move]);
  const newTaskProject = projects.find((item) => item.id === newTask?.projectId);
  const preferencesProject = projects.find((item) => item.id === preferencesProjectId);

  const openNewTask = (inProject: string, startedIn: Place | null) =>
    setNewTask({ projectId: inProject, open: true, startedIn });

  const offered: Record<NarrowPane, boolean> = {
    tasks: repositories.length > 0 || setup.length > 0,
    chat: true,
    review: Boolean(detail),
  };
  const pane = offered[activePane] ? activePane : "chat";

  const openRepository = useSave({
    save: (input: { repository: RailRepository; thenNewTask: boolean }, client) =>
      client.devWorkspace.projects.create(projectToCreate(input.repository)),
    stale: [queries.devWorkspace.projects.list.key()],
    onSaved: (created, { repository, thenNewTask }) => {
      const key = queries.devWorkspace.projects.list.queryKey({ input: {} });
      queryClient.setQueryData<DevProject[]>(key, (current) => addFirst(current, created));
      const startedIn = { repositoryKey: repository.key, taskId: null };
      const stayed = move({ ...startedIn, projectId: created.id }, { by: "request", startedIn });
      if (stayed && thenNewTask) openNewTask(created.id, startedIn);
    },
    failed: t`Could not open project`,
  });
  const openingKey = openRepository.pending ? (openRepository.input?.repository.key ?? null) : null;
  const open = (repository: RailRepository, thenNewTask: boolean) => {
    move({ repositoryKey: repository.key, projectId: null, taskId: null }, { by: "person" });
    openRepository.run({ repository, thenNewTask });
  };

  function centre(): ReactNode {
    if (loadError) {
      return <Problem tone="error">{errorText(loadError, t`Could not load projects`)}</Problem>;
    }
    if (blocked) {
      return (
        <Problem tone="warning">
          <Trans>Development workspaces are disabled by this Space policy.</Trans>
        </Problem>
      );
    }
    if (
      loading ||
      fallback ||
      (projectId && !project && data.projects.isFetching) ||
      (taskId && !summary && data.tasks.isFetching)
    ) {
      return <Loading />;
    }
    if (data.tasks.error) {
      return <Problem tone="error">{errorText(data.tasks.error, t`Could not load tasks`)}</Problem>;
    }
    if (projectId && !project) {
      return (
        <Problem tone="warning">
          <Trans>Project unavailable</Trans>
        </Problem>
      );
    }
    if (taskId && !summary) {
      return (
        <Problem tone="warning">
          <Trans>Task unavailable</Trans>
        </Problem>
      );
    }
    if (!project) {
      if (!here) return <Start title={<Trans>No repository to open</Trans>} />;
      return (
        <Start>
          <Button disabled={openRepository.pending} onClick={() => open(here, false)}>
            {openingKey ? (
              <Spinner data-icon="inline-start" />
            ) : (
              <Plus className="size-4" data-icon="inline-start" />
            )}
            <Trans>Open {here.label}</Trans>
          </Button>
        </Start>
      );
    }
    if (!summary) {
      return (
        <Start title={<Trans>Create your first task in {project.name}</Trans>}>
          <Button onClick={() => openNewTask(project.id, place)}>
            <Plus className="size-4" data-icon="inline-start" />
            <Trans>New task</Trans>
          </Button>
        </Start>
      );
    }
    if (detailQuery.error) {
      return (
        <Problem tone="error">
          {errorText(detailQuery.error, t`Could not load task workspace`)}
        </Problem>
      );
    }
    if (!detail) return <Loading />;
    return (
      <TaskPanes
        key={detail.id}
        task={detail}
        activePane={pane}
        onShowChat={() => setActivePane("chat")}
        onTaskUpdated={data.refresh}
      />
    );
  }

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col bg-background">
      <nav
        aria-label={t`Projects navigation`}
        className="flex items-center justify-between gap-2 border-b border-border bg-sidebar px-3 py-2 lg:hidden"
      >
        <Link
          to="/app"
          aria-label={t`Back to chats`}
          className={buttonVariants({
            variant: "ghost",
            size: "sm",
            className: "gap-1 px-2 text-muted-foreground",
          })}
        >
          <ChevronLeft className="size-4" aria-hidden="true" />
          <Trans>Back to chats</Trans>
        </Link>
        {offered.tasks || offered.review ? (
          <ToggleGroup
            variant="segmented"
            size="sm"
            spacing={1}
            value={[pane]}
            onValueChange={(values) => {
              const next = values[0];
              if (next === "tasks" || next === "chat" || next === "review") setActivePane(next);
            }}
          >
            {offered.tasks ? (
              <ToggleGroupItem value="tasks">
                <Trans>Tasks</Trans>
              </ToggleGroupItem>
            ) : null}
            <ToggleGroupItem value="chat">
              <Trans>Chat</Trans>
            </ToggleGroupItem>
            {offered.review ? (
              <ToggleGroupItem value="review">
                <Trans>Review</Trans>
              </ToggleGroupItem>
            ) : null}
          </ToggleGroup>
        ) : null}
      </nav>

      <div className="flex min-h-0 min-w-0 flex-1">
        <ProjectsRail
          repositories={repositories}
          openingKey={openingKey}
          setup={setup}
          selectedTaskId={summary?.id ?? null}
          loading={loading}
          className={pane === "tasks" ? "flex" : "hidden lg:flex"}
          onSelectTask={(repository, selected) => {
            setActivePane("chat");
            move(
              { repositoryKey: repository.key, projectId: repository.projectId, taskId: selected },
              { by: "person" },
            );
          }}
          onSelectRepository={(repository) => {
            if (!repository.projectId) return open(repository, false);
            move(
              {
                repositoryKey: repository.key,
                projectId: repository.projectId,
                taskId: repository.tasks[0]?.id ?? null,
              },
              { by: "person" },
            );
          }}
          onNewTask={(repository) => {
            if (repository.projectId) openNewTask(repository.projectId, place);
            else open(repository, true);
          }}
          onShowPreferences={setPreferencesProjectId}
        />
        <main className={`${pane === "tasks" ? "hidden" : "flex"} min-h-0 min-w-0 flex-1 lg:flex`}>
          {centre()}
        </main>
      </div>

      {newTaskProject && newTask ? (
        <CreateTaskDialog
          key={newTaskProject.id}
          open={newTask.open}
          onOpenChange={(open) => setNewTask({ ...newTask, open })}
          project={newTaskProject}
          bots={botsQuery.data ?? []}
          credentials={modelCredentialsQuery.data ?? []}
          catalog={modelCatalogQuery.data ?? []}
          spacePolicyModel={spacePolicyModel}
          onCreated={(created) => {
            const listKey = queries.devWorkspace.tasks.list.queryKey({ input: {} });
            queryClient.setQueryData<DevTaskSummary[]>(listKey, (current) =>
              addFirst(current, taskDetailToSummary(created)),
            );
            const detailKey = queries.devWorkspace.tasks.get.queryKey({
              input: { taskId: created.id },
            });
            queryClient.setQueryData<DevTaskDetail>(detailKey, created);
            setActivePane("chat");
            move(
              {
                repositoryKey: created.project.repositoryKey,
                projectId: created.projectId,
                taskId: created.id,
              },
              { by: "request", startedIn: newTask.startedIn },
            );
          }}
        />
      ) : null}

      {preferencesProject ? (
        <ProjectPreferences
          key={preferencesProject.id}
          project={preferencesProject}
          onClose={() => setPreferencesProjectId(null)}
        />
      ) : null}
    </div>
  );
}

function Loading() {
  return (
    <div className="m-auto">
      <Spinner />
    </div>
  );
}

function Problem({ tone, children }: { tone: "error" | "warning"; children: ReactNode }) {
  return (
    <div className="m-auto p-6">
      <Notice tone={tone}>{children}</Notice>
    </div>
  );
}

function Start({ title, children }: { title?: ReactNode; children?: ReactNode }) {
  return (
    <div className="flex flex-1 items-center justify-center p-6">
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <FolderGit2 />
          </EmptyMedia>
          {title ? <EmptyTitle>{title}</EmptyTitle> : null}
        </EmptyHeader>
        {children ? <EmptyContent>{children}</EmptyContent> : null}
      </Empty>
    </div>
  );
}
