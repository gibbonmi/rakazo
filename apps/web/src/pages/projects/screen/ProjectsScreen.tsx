import { Trans, useLingui } from "@lingui/react/macro";
import type { DevProject, DevTaskDetail, DevTaskSummary } from "@rakazo/contracts";
import {
  buttonVariants,
  Empty,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Spinner,
  ToggleGroup,
  ToggleGroupItem,
} from "@rakazo/ui-web";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, FolderGit2 } from "lucide-react";
import type { ReactNode } from "react";
import { useEffect, useState } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import { Notice } from "../../../components/Notice";
import { useSave, useSpaceQueries } from "../../../lib/query/query";
import { errorText } from "../../../lib/query/user-error";
import { FirstRun } from "../first-run/FirstRun";
import { ProjectPreferences } from "../rail/ProjectPreferences";
import { ProjectsRail } from "../rail/ProjectsRail";
import type { RailRepository } from "../rail/rail-model";
import { railRepositories, setupLines } from "../rail/rail-model";
import { hasReview } from "../task/task-view";
import type { NarrowPane } from "./TaskPanes";
import { TaskPanes } from "./TaskPanes";
import { useProjectsData, useTaskDetail } from "./use-projects-data";
import { openProject } from "./use-start-task";

const projectPath = (projectId: string) => `/app/projects/${projectId}`;

const taskPath = (projectId: string, taskId: string) => `${projectPath(projectId)}/tasks/${taskId}`;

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

function useLandOnFirstTaskOncePerLocation(listedAtBareAddress: DevTaskSummary[] | null) {
  const navigate = useNavigate();
  const { key } = useLocation();
  const [landedAt, setLandedAt] = useState<string | null>(null);
  const landing = listedAtBareAddress !== null && landedAt !== key;
  const first = landing ? listedAtBareAddress[0] : undefined;
  useEffect(() => {
    if (!landing) return;
    setLandedAt(key);
    if (first) void navigate(taskPath(first.projectId, first.id), { replace: true });
  }, [landing, first, key, navigate]);
  return first !== undefined;
}

export function ProjectsScreen() {
  const { t } = useLingui();
  const navigate = useNavigate();
  const { projectId, taskId } = useParams<{ projectId?: string; taskId?: string }>();
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  const data = useProjectsData();

  const [preferencesProjectId, setPreferencesProjectId] = useState<string | null>(null);
  const [activePane, setActivePane] = useState<NarrowPane>(() => (taskId ? "chat" : "tasks"));
  const [focusRequested, setFocusRequested] = useState(false);

  const projects = data.projects.data ?? [];
  const tasks = data.tasks.data ?? [];
  const project = projects.find((item) => item.id === projectId);
  const summary = tasks.find((item) => item.id === taskId && item.projectId === projectId);

  const landingOnTask = useLandOnFirstTaskOncePerLocation(
    !projectId && !taskId && data.tasks.isSuccess ? tasks : null,
  );

  const detailQuery = useTaskDetail(summary?.id);
  const detail =
    summary &&
    detailQuery.data?.id === summary.id &&
    detailQuery.data.projectId === summary.projectId
      ? detailQuery.data
      : null;
  const capabilities = data.capabilities.data;
  const blocked = capabilities?.spaceAllowed === false;
  const loadError = data.capabilities.error ?? data.projects.error;
  const loading =
    !blocked &&
    !loadError &&
    (data.projects.isPending || (data.tasks.isPending && !data.tasks.error));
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
  const target = taskId
    ? undefined
    : projectId
      ? repositories.find((item) => item.projectId === projectId)
      : repositories[0];
  const preferencesProject = projects.find((item) => item.id === preferencesProjectId);

  const lastMade = tasks.reduce<DevTaskSummary | null>(
    (latest, task) => (!latest || task.createdAt > latest.createdAt ? task : latest),
    null,
  );

  function started(created: DevTaskDetail) {
    const listKey = queries.devWorkspace.tasks.list.queryKey({ input: {} });
    queryClient.setQueryData<DevTaskSummary[]>(listKey, (current) =>
      addFirst(current, taskDetailToSummary(created)),
    );
    const detailKey = queries.devWorkspace.tasks.get.queryKey({ input: { taskId: created.id } });
    queryClient.setQueryData<DevTaskDetail>(detailKey, created);
    setActivePane("chat");
    void navigate(taskPath(created.projectId, created.id));
  }

  function showComposer(inProject: string) {
    setActivePane("chat");
    setFocusRequested(true);
    void navigate(projectPath(inProject));
  }

  const offered: Record<NarrowPane, boolean> = {
    tasks: repositories.length > 0 || setup.length > 0,
    chat: true,
    review: Boolean(detail && hasReview(detail)),
  };
  const pane = offered[activePane] ? activePane : "chat";

  const openRepository = useSave({
    save: (repository: RailRepository, client) => openProject(client, repository),
    stale: [queries.devWorkspace.projects.list.key()],
    onSaved: (created) => {
      const key = queries.devWorkspace.projects.list.queryKey({ input: {} });
      queryClient.setQueryData<DevProject[]>(key, (current) => addFirst(current, created));
      showComposer(created.id);
    },
    failed: t`Could not open project`,
  });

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
      landingOnTask ||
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
    if (!taskId) {
      if (!target) return <NoRepository />;
      return repositories.map((repository) => (
        <FirstRun
          key={repository.key}
          repository={repository}
          hiddenToKeepSend={repository.key !== target.key}
          focusRequested={focusRequested}
          onFocused={() => setFocusRequested(false)}
          lastUsedBotId={lastMade?.botId ?? null}
          onStarted={started}
        />
      ));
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
        key={`${detail.id}:${detail.threadId}`}
        task={detail}
        activePane={pane}
        onTaskUpdated={data.refresh}
        onShowThread={() => setActivePane("chat")}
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
          openingKey={openRepository.pending ? (openRepository.input?.key ?? null) : null}
          setup={setup}
          selectedTaskId={summary?.id ?? null}
          selectedRepositoryKey={target?.key ?? null}
          loading={loading}
          className={pane === "tasks" ? "flex" : "hidden lg:flex"}
          onSelectTask={(inProject, selected) => {
            setActivePane("chat");
            void navigate(taskPath(inProject, selected));
          }}
          onCompose={(repository) => {
            if (repository.projectId) showComposer(repository.projectId);
            else openRepository.run(repository);
          }}
          onShowPreferences={setPreferencesProjectId}
        />
        <main className={`${pane === "tasks" ? "hidden" : "flex"} min-h-0 min-w-0 flex-1 lg:flex`}>
          {centre()}
        </main>
      </div>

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

function NoRepository() {
  return (
    <div className="flex flex-1 items-center justify-center p-6">
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <FolderGit2 />
          </EmptyMedia>
          <EmptyTitle>
            <Trans>No repository to open</Trans>
          </EmptyTitle>
        </EmptyHeader>
      </Empty>
    </div>
  );
}
