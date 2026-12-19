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
import { useSpaceQueries } from "../../../lib/query/query";
import { errorText } from "../../../lib/query/user-error";
import { useMemberLimits } from "../../../lib/spaces/space-policy";
import { CreateTaskDialog, OpenProjectDialog } from "../project-dialogs";
import { ProjectPreferences } from "../rail/ProjectPreferences";
import { ProjectsRail } from "../rail/ProjectsRail";
import { railRepositories } from "../rail/rail-model";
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
  projects: readonly DevProject[],
  tasks: readonly DevTaskSummary[],
): Destination | null {
  const [task] = tasks;
  const project = task ? projects.find((item) => item.id === task.projectId) : projects[0];
  if (!project) return null;
  return { repositoryKey: project.repositoryKey, projectId: project.id, taskId: task?.id ?? null };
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

  const [openProject, setOpenProject] = useState<{ startedIn: Place | null } | null>(null);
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

  const listed = data.projects.isSuccess && data.tasks.isSuccess;
  const fallback = chosen || !listed ? null : defaultPlace(projects, tasks);
  useEffect(() => {
    if (fallback) move(fallback, { by: "default" });
  }, [fallback, move]);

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
  const newTaskProject = projects.find((item) => item.id === newTask?.projectId);
  const preferencesProject = projects.find((item) => item.id === preferencesProjectId);

  const openNewTask = (inProject: string) =>
    setNewTask({ projectId: inProject, open: true, startedIn: place });
  const repositories = railRepositories(projects, tasks, detail);

  const offered: Record<NarrowPane, boolean> = {
    tasks: repositories.length > 0,
    chat: true,
    review: Boolean(detail),
  };
  const pane = offered[activePane] ? activePane : "chat";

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
      return (
        <Start title={<Trans>Open an authorized project</Trans>}>
          <Button onClick={() => setOpenProject({ startedIn: place })}>
            <Plus className="size-4" data-icon="inline-start" />
            <Trans>Open project</Trans>
          </Button>
        </Start>
      );
    }
    if (!summary) {
      return (
        <Start title={<Trans>Create your first task in {project.name}</Trans>}>
          <Button onClick={() => openNewTask(project.id)}>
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
          onSelectRepository={(repository) =>
            move(
              {
                repositoryKey: repository.key,
                projectId: repository.projectId,
                taskId: repository.tasks[0]?.id ?? null,
              },
              { by: "person" },
            )
          }
          onNewTask={openNewTask}
          onShowPreferences={setPreferencesProjectId}
          onOpenProject={blocked ? undefined : () => setOpenProject({ startedIn: place })}
        />
        <main className={`${pane === "tasks" ? "hidden" : "flex"} min-h-0 min-w-0 flex-1 lg:flex`}>
          {centre()}
        </main>
      </div>

      <OpenProjectDialog
        open={openProject !== null}
        onOpenChange={(open) => {
          if (!open) setOpenProject(null);
        }}
        repositories={data.capabilities.data?.authorizedRepositories ?? []}
        onCreated={(created) => {
          const key = queries.devWorkspace.projects.list.queryKey({ input: {} });
          queryClient.setQueryData<DevProject[]>(key, (current) => addFirst(current, created));
          setActivePane("tasks");
          move(
            { repositoryKey: created.repositoryKey, projectId: created.id, taskId: null },
            { by: "request", startedIn: openProject?.startedIn ?? null },
          );
        }}
      />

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

function Start({ title, children }: { title: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-1 items-center justify-center p-6">
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <FolderGit2 />
          </EmptyMedia>
          <EmptyTitle>{title}</EmptyTitle>
        </EmptyHeader>
        <EmptyContent>{children}</EmptyContent>
      </Empty>
    </div>
  );
}
