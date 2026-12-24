import { i18n } from "@lingui/core";
import { Trans, useLingui } from "@lingui/react/macro";
import { ChatMarkdown } from "@rakazo/chat-ui/web";
import type { DevTaskDetail } from "@rakazo/contracts";
import { canRetryRun, isRunWorking, normalizeRunError, runErrorOffersRetry } from "@rakazo/core";
import { translateRunError } from "@rakazo/i18n/run-error";
import { Button, Disclosure, FormActions, Spinner } from "@rakazo/ui-web";
import { CircleSlash, RotateCw, StepForward } from "lucide-react";
import type { RefObject } from "react";
import { useEffect, useRef } from "react";
import { AskCard } from "../../../components/messages/AskCard";
import { SubagentCard } from "../../../components/messages/SubagentCard";
import {
  ThinkingDisclosure,
  ToolActivityDisclosure,
  ToolSteps,
} from "../../../components/messages/ToolActivityDisclosure";
import { ToolQuestionCard } from "../../../components/messages/ToolQuestionCard";
import { Notice } from "../../../components/Notice";
import { toolStepCount } from "../../../lib/chat/tool-activity-view";
import { useQueryUserId } from "../../../lib/query/query";
import { threadRunError } from "../../../lib/query/thread-events";
import { approvedCurrentPlan, hasActiveGrant } from "../plan-state";
import type { PlanDecision, useApprovePlan } from "../screen/task-actions";
import { useRefusal } from "../screen/task-refusals";
import type { TaskThread } from "../screen/use-task-thread";
import { CheckRow } from "./CheckRow";
import { EditRow } from "./EditRow";
import { LiveMark } from "./LiveMark";
import { PlanCard } from "./PlanCard";
import { TaskComposer } from "./TaskComposer";
import type { TaskView } from "./task-view";
import type { TimelineItem } from "./timeline";

type Approval = { run: () => void; pending: boolean };

function Message({
  task,
  item,
  thread,
}: {
  task: DevTaskDetail;
  item: Extract<TimelineItem, { kind: "message" }>;
  thread: TaskThread;
}) {
  const { block, message, live } = item;
  switch (block.kind) {
    case "text":
    case "progress":
      return message.role === "user" ? (
        <div className="flex justify-end">
          <div className="max-w-[85%] rounded-xl bg-chat-user px-3.5 py-2 text-body break-words text-chat-user-foreground">
            <ChatMarkdown>{block.text}</ChatMarkdown>
          </div>
        </div>
      ) : (
        <div className="min-w-0 text-body break-words">
          <ChatMarkdown streaming={block.kind === "progress"}>{block.text}</ChatMarkdown>
        </div>
      );
    case "thinking":
      return (
        <ThinkingDisclosure text={block.text} live={live && block === message.blocks.at(-1)} />
      );
    case "subagent":
      return (
        <SubagentCard
          block={block}
          onStop={
            block.status === "running" && !message.id.startsWith("subagent:")
              ? () => thread.stopHelper(message.id)
              : undefined
          }
        />
      );
    case "ask": {
      const runId = message.runId ?? "";
      const plan = approvedCurrentPlan(task);
      const approvedSince =
        task.phase === "asking" &&
        block.status === "pending" &&
        plan?.approvedAt != null &&
        hasActiveGrant(task, plan, "workspace.write") &&
        Date.parse(plan.approvedAt) > Date.parse(message.createdAt);
      return (
        <div className="space-y-2">
          <AskCard
            block={block}
            canAnswer={block.status === "pending"}
            canDismiss={block.status === "pending"}
            onAnswer={(answer, fields, remember) =>
              thread.answer(runId, message.id, answer, {
                ...(fields ? { fields } : {}),
                ...(remember === false ? { remember: false } : {}),
              })
            }
            onDismiss={() => thread.answer(runId, message.id, "", { dismiss: true })}
          />
          {approvedSince ? (
            <p className="text-body-sm text-muted-foreground">
              <Trans>Plan approved. Answer this to continue.</Trans>
            </p>
          ) : null}
        </div>
      );
    }
    case "tool_question":
      return (
        <ToolQuestionCard
          block={block}
          messageId={message.id}
          target={{ devTaskId: task.id }}
          canAnswer={block.status === "pending"}
          onAnswered={() => void thread.moved()}
        />
      );
  }
}

function TimelineRow({
  task,
  item,
  thread,
  view,
  approval,
}: {
  task: DevTaskDetail;
  item: TimelineItem;
  thread: TaskThread;
  view: TaskView;
  approval: Approval;
}) {
  switch (item.kind) {
    case "message":
      return <Message task={task} item={item} thread={thread} />;
    case "activity":
      return (
        <ToolActivityDisclosure
          live={item.live}
          stepCount={toolStepCount(item.steps)}
          durationMs={item.durationMs}
        >
          <ToolSteps
            steps={item.steps}
            currentIndex={item.live ? item.steps.length - 1 : undefined}
          />
        </ToolActivityDisclosure>
      );
    case "plan":
      return (
        <PlanCard
          task={task}
          item={item}
          approve={
            view.next === "approve" || view.phase === "failed" || task.planApprovableWhileAsking
              ? { ...approval, primary: view.next === "approve" }
              : null
          }
          editable={view.turn === "you" || view.phase === "accepted"}
        />
      );
    case "edit":
      return <EditRow file={item.file} />;
    case "check":
      return <CheckRow run={item.run} defaultOpen={item.run.status === "failed"} />;
    case "tail":
      return <LiveMark since={item.since} />;
  }
}

function RunError({ task, thread }: { task: DevTaskDetail; thread: TaskThread }) {
  const { t } = useLingui();
  const viewerUserId = useQueryUserId() ?? task.ownerUserId;
  const error = threadRunError(thread.snapshot);
  if (!error) return null;
  const run = thread.snapshot?.run;
  const normalized = normalizeRunError(error, translateRunError, i18n.locale || "en");
  const retryable =
    run && canRetryRun(run, viewerUserId) && (!normalized || runErrorOffersRetry(normalized));
  return (
    <div data-testid="task-run-error" className="mb-3 space-y-2">
      <Notice tone="error">{normalized?.summary ?? error}</Notice>
      {normalized?.details ? (
        <Disclosure key={error} summary={t`Details`}>
          <pre className="mt-2 max-h-40 overflow-auto break-words whitespace-pre-wrap text-label text-muted-foreground">
            {normalized.details}
          </pre>
        </Disclosure>
      ) : null}
      {retryable ? (
        <FormActions>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={thread.retry.pending || thread.send.pending}
            onClick={() => thread.retry.run(run.id)}
          >
            <RotateCw className="size-3.5" data-icon="inline-start" aria-hidden="true" />
            <Trans>Try again</Trans>
          </Button>
        </FormActions>
      ) : null}
    </div>
  );
}

export function TaskTimeline({
  task,
  view,
  items,
  thread,
  approval,
  activeOnNarrow,
  composer,
}: {
  task: DevTaskDetail;
  view: TaskView;
  items: readonly TimelineItem[];
  thread: TaskThread;
  approval: ReturnType<typeof useApprovePlan>;
  activeOnNarrow: boolean;
  composer: RefObject<HTMLTextAreaElement | null>;
}) {
  const { t } = useLingui();
  const refusal = useRefusal(task.id);
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [items.length]);

  const decide = (decision: PlanDecision) => {
    approval.run(decision);
    composer.current?.focus();
  };
  const run = thread.snapshot?.run;
  const runSeen = run && isRunWorking(run.status) ? run.id : undefined;
  const stoppedEmpty = view.phase === "stopped" && task.activeCandidate === null;
  useEffect(() => {
    if (stoppedEmpty && document.activeElement === document.body) composer.current?.focus();
  }, [stoppedEmpty, composer]);

  return (
    <section
      aria-label={t`Task conversation`}
      data-pane="chat"
      data-pane-active={activeOnNarrow ? "true" : "false"}
      className={`${activeOnNarrow ? "flex" : "hidden lg:flex"} min-h-0 min-w-0 flex-1 col-start-1 row-start-1 flex-col border-border bg-background lg:row-span-2 lg:border-e`}
    >
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-3 px-4 py-4">
          {thread.loading ? <Spinner className="mx-auto" /> : null}
          {thread.loadError ? <Notice tone="error">{thread.loadError}</Notice> : null}
          {items.map((item) => (
            <TimelineRow
              key={item.key}
              task={task}
              item={item}
              thread={thread}
              view={view}
              approval={{ run: () => decide("approve"), pending: approval.pending }}
            />
          ))}
          {view.next === "continue" ? (
            <div className="flex items-center justify-end gap-3">
              {stoppedEmpty ? (
                <span className="me-auto flex items-center gap-2 text-body-sm text-muted-foreground">
                  <CircleSlash aria-hidden className="size-3.5" />
                  <Trans>No changes</Trans>
                </span>
              ) : null}
              <Button
                type="button"
                disabled={approval.pending || !thread.snapshot}
                onClick={() => decide("continue")}
              >
                <StepForward data-icon="inline-start" aria-hidden />
                <Trans>Continue</Trans>
              </Button>
            </div>
          ) : null}
          <div ref={end} />
        </div>
      </div>
      <div className="border-t border-border p-3">
        <RunError task={task} thread={thread} />
        {refusal ? (
          <Notice tone="error" className="mb-3">
            {refusal}
          </Notice>
        ) : null}
        <TaskComposer
          value={thread.draft}
          onChange={thread.setDraft}
          onSend={() => thread.send.run(thread.draft)}
          label={t`Message for ${task.title}`}
          placeholder={t`Ask ${task.bot.name} to plan, revise, or implement...`}
          pending={thread.send.pending}
          disabled={view.phase === "archived"}
          chips={null}
          footer={null}
          error={null}
          inputRef={composer}
          stop={
            view.turn === "agent" && view.phase !== "checking"
              ? { run: () => thread.stop.run(runSeen), pending: thread.stop.pending }
              : undefined
          }
        />
      </div>
    </section>
  );
}
