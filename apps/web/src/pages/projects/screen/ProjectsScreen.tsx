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
import { Link, useNavigate, useParams } from "react-router-dom";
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
import { useProjectsData, useTaskDetail } from "./use-projects-data";

const taskPath = (projectId: string, taskId: string) =>
  `/app/projects/${projectId}/tasks/${taskId}`;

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

/** Puts a just-created record first in a cached list, ahead of the server's next answer. */
function addFirst<T extends { id: string }>(list: T[] | undefined, item: T): T[] {
  if (!list) return [item];
  return list.some((existing) => existing.id === item.id) ? list : [item, ...list];
}

/** The Projects frame: the rail of repositories and tasks, and the open task beside it. */
export function ProjectsScreen() {
  const { t } = useLingui();
  const navigate = useNavigate();
  const { projectId, taskId } = useParams<{ projectId?: string; taskId?: string }>();
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  const data = useProjectsData();
  const botsQuery = useQuery(queries.bots.list.queryOptions());
  const modelCredentialsQuery = useQuery(queries.models.credentials.queryOptions());
  const modelCatalogQuery = useQuery(queries.models.list.queryOptions());
  const spacePolicyModel = useMemberLimits().model;

  const [openProjectOpen, setOpenProjectOpen] = useState(false);
  // Kept after closing, so a retried create reuses the dialog's operation key.
  const [newTask, setNewTask] = useState<{ projectId: string; open: boolean } | null>(null);
  const [preferencesProjectId, setPreferencesProjectId] = useState<string | null>(null);
  const [activePane, setActivePane] = useState<NarrowPane>(() => (taskId ? "chat" : "tasks"));

  const projects = data.projects.data ?? [];
  const tasks = data.tasks.data ?? [];
  const project = projectId ? projects.find((item) => item.id === projectId) : projects[0];
  const summary = tasks.find((item) => item.id === taskId && item.projectId === projectId);

  // The address names the open task, so a bare address moves on to the newest one.
  const newest = taskId
    ? undefined
    : tasks.find((item) => !projectId || item.projectId === projectId);
  const newestPath = newest ? taskPath(newest.projectId, newest.id) : null;
  useEffect(() => {
    if (newestPath) void navigate(newestPath, { replace: true });
  }, [newestPath, navigate]);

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

  const openNewTask = (inProject: string) => setNewTask({ projectId: inProject, open: true });
  const repositories = railRepositories(projects, tasks, detail);

  // A narrow screen offers only the columns that have something in them.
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
      newest ||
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
          <Button onClick={() => setOpenProjectOpen(true)}>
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
          onSelectTask={(inProject, selected) => {
            setActivePane("chat");
            void navigate(taskPath(inProject, selected));
          }}
          onSelectRepository={(selected) => void navigate(`/app/projects/${selected}`)}
          onNewTask={openNewTask}
          onShowPreferences={setPreferencesProjectId}
          onOpenProject={blocked ? undefined : () => setOpenProjectOpen(true)}
        />
        <main
          className={`${pane === "tasks" ? "hidden" : "flex"} min-h-0 min-w-0 flex-1 lg:flex`}
        >
          {centre()}
        </main>
      </div>

      <OpenProjectDialog
        open={openProjectOpen}
        onOpenChange={setOpenProjectOpen}
        repositories={data.capabilities.data?.authorizedRepositories ?? []}
        onCreated={(created) => {
          const key = queries.devWorkspace.projects.list.queryKey({ input: {} });
          queryClient.setQueryData<DevProject[]>(key, (current) => addFirst(current, created));
          setActivePane("tasks");
          data.refresh();
          void navigate(`/app/projects/${created.id}`);
        }}
      />

      {newTaskProject && newTask ? (
        <CreateTaskDialog
          key={newTaskProject.id}
          open={newTask.open}
          onOpenChange={(open) => setNewTask({ projectId: newTaskProject.id, open })}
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
            data.refresh();
            void navigate(taskPath(created.projectId, created.id));
          }}
        />
      ) : null}

      {preferencesProject ? (
        <ProjectPreferences
          key={preferencesProject.id}
          project={preferencesProject}
          onClose={() => setPreferencesProjectId(null)}
          onUpdated={data.refresh}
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

/** The one thing to do before there is a task to show. */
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
