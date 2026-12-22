import { useLingui } from "@lingui/react/macro";
import type {
  DevFeedbackSide,
  DevPlanRevision,
  DevRecoveryAction,
  DevTaskDetail,
} from "@rakazo/contracts";
import { DEV_PLAN_CHANGED } from "@rakazo/contracts";
import { errorStatus, newClientId, newestSeq, planGoAheadNonce } from "@rakazo/core";
import { toast } from "@rakazo/ui-web";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import {
  beginComposerDraftSubmission,
  keepComposerRetryNonce,
  readComposerRetryNonce,
  settleComposerDraftSubmission,
} from "../../../lib/composer/composer-draft";
import { useSave, useSpaceQueries } from "../../../lib/query/query";
import { spaceChanged } from "../../../lib/query/space-changes";
import { errorCode, errorText } from "../../../lib/query/user-error";
import { planAsSeen, planBeforeStartOver } from "../plan-state";
import { approvalGrants, grantKey } from "../task/plan-approval";
import type { TaskPhase } from "../task-phase";
import {
  clearRefusalIfCurrent,
  refusalRevision,
  reviewRefusal,
  setRefusal,
  setRefusalIfCurrent,
  useRefusal,
} from "./task-refusals";
import type { TaskThread } from "./use-task-thread";

type AcceptanceAction = "accept" | "undo";

type AcceptanceState = {
  acceptedAt: string | null;
  acceptedRefState: "present" | "moved" | "gone" | null;
};

type PendingAcceptanceKey = {
  taskId: string;
  candidateId: string;
  action: AcceptanceAction;
  operationKey: string;
  started: AcceptanceState;
  errorRevision: number | null;
};

/** Go-aheads whose send failed: the error each left, and the newest message its sender had seen. */
const failedGoAheads = new Map<string, { errorRevision: number; seenSeq: number | null }>();
const pendingAcceptanceKeys = new Map<string, PendingAcceptanceKey>();

const UNCERTAIN_DELIVERY_STATUSES = new Set([408, 429, 502, 503, 504]);

function shouldKeepAcceptanceKey(error: unknown): boolean {
  const status = errorStatus(error);
  return status === undefined || UNCERTAIN_DELIVERY_STATUSES.has(status);
}

function acceptanceSlot(taskId: string, candidateId: string, action: AcceptanceAction): string {
  return `${taskId}:${candidateId}:${action}`;
}

function acceptanceStateOf(candidate: DevTaskDetail["activeCandidate"]): AcceptanceState {
  return {
    acceptedAt: candidate?.acceptedAt ?? null,
    acceptedRefState: candidate?.acceptedRefState ?? null,
  };
}

function sameAcceptanceState(left: AcceptanceState, right: AcceptanceState): boolean {
  return left.acceptedAt === right.acceptedAt && left.acceptedRefState === right.acceptedRefState;
}

function acceptanceActionLanded(
  action: AcceptanceAction,
  started: AcceptanceState,
  current: AcceptanceState,
): boolean {
  if (action === "accept") {
    if (started.acceptedAt === null) return current.acceptedAt !== null;
    return (
      current.acceptedAt !== null &&
      (current.acceptedRefState !== "gone" || current.acceptedAt !== started.acceptedAt)
    );
  }
  if (started.acceptedAt !== null) return current.acceptedAt === null;
  return current.acceptedRefState !== "present";
}

function acceptanceOutcomeObserved(
  task: DevTaskDetail,
  candidateId: string,
  action: AcceptanceAction,
  started: AcceptanceState,
): boolean {
  const activeCandidate = task.activeCandidate;
  if (!activeCandidate || activeCandidate.id !== candidateId) return true;
  return acceptanceActionLanded(action, started, acceptanceStateOf(activeCandidate));
}

function reconcileTaskAcceptanceKeys(task: DevTaskDetail): void {
  const activeCandidate = task.activeCandidate;
  for (const [slot, pending] of pendingAcceptanceKeys) {
    if (pending.taskId !== task.id) continue;
    const observed = acceptanceOutcomeObserved(
      task,
      pending.candidateId,
      pending.action,
      pending.started,
    );
    if (
      !activeCandidate ||
      activeCandidate.id !== pending.candidateId ||
      !sameAcceptanceState(pending.started, acceptanceStateOf(activeCandidate))
    ) {
      pendingAcceptanceKeys.delete(slot);
    }
    if (observed && pending.errorRevision !== null) {
      clearRefusalIfCurrent(reviewRefusal(task.id), pending.errorRevision);
    }
  }
}

export function clearTaskActionKeys(): void {
  failedGoAheads.clear();
  pendingAcceptanceKeys.clear();
}

function useRetryKeys() {
  const keys = useRef(new Map<string, string>());
  return {
    peek(slot: string): string | undefined {
      return keys.current.get(slot);
    },
    obtain(slot: string, prefix: string): string {
      const key = keys.current.get(slot) ?? `${prefix}:${newClientId()}`;
      keys.current.set(slot, key);
      return key;
    },
    release(slot: string): void {
      keys.current.delete(slot);
    },
  };
}

type PlanEdit = {
  summary: string;
  planSteps: { id: string; title: string }[];
  writeScope: string[];
  namedChecks: string[];
};

function withPlan(task: DevTaskDetail, plan: DevPlanRevision): DevTaskDetail {
  return {
    ...task,
    plans: [...task.plans, plan],
    activePlanVersion: plan.version,
    workspaceGeneration: plan.workspaceGeneration,
  };
}

export type PlanDecision = "approve" | "continue";

export function useApprovePlan(task: DevTaskDetail, thread: TaskThread, phase: TaskPhase) {
  const { t } = useLingui();
  const queryClient = useQueryClient();
  const { snapshot } = thread;
  const refusal = useRefusal(task.id);

  // A lost reply leaves an error for a go-ahead that arrived. Clear only that error: the same
  // notice also holds typed messages and approvals that were refused.
  useEffect(() => {
    const failed = failedGoAheads.get(task.id);
    if (!refusal || !failed) return;
    const { errorRevision, seenSeq } = failed;
    const agentHasTurn = phase === "planning" || phase === "working" || phase === "asking";
    const arrived =
      seenSeq !== null &&
      snapshot?.messages.some((message) => message.role === "user" && message.seq > seenSeq);
    if (agentHasTurn || arrived) clearRefusalIfCurrent(task.id, errorRevision);
  }, [phase, refusal, snapshot, task.id]);

  const approve = useSave({
    save: async ({ clicked, resave, decision, seenSeq }: ReturnType<typeof submission>, client) => {
      const taskId = clicked.id;
      let sending = false;
      setRefusal(taskId, null);
      try {
        const active = resave
          ? withPlan(clicked, await client.devWorkspace.plans.save(resave))
          : clicked;
        const planVersion = active.activePlanVersion;
        const { workspaceGeneration } = active;
        for (const grant of approvalGrants(active)) {
          await client.devWorkspace.plans.approve({
            taskId,
            planVersion,
            workspaceGeneration,
            ...grant,
          });
        }
        sending = true;
        const input = { planVersion };
        await client.threads.send({
          devTaskId: taskId,
          expectedThreadId: active.threadId,
          text: t`Plan v${input.planVersion} is approved. Continue implementing the approved plan.`,
          clientNonce: planGoAheadNonce(
            grantKey(active, "workspace.write"),
            decision === "continue" ? seenSeq : null,
          ),
        });
      } catch (error) {
        const failed = sending ? t`Could not start implementation` : t`Could not approve plan`;
        setRefusal(taskId, errorText(error, failed));
        if (sending) {
          failedGoAheads.set(taskId, { errorRevision: refusalRevision(taskId), seenSeq });
        }
        throw error;
      } finally {
        await spaceChanged("projects", queryClient);
        if (sending) await thread.reload();
      }
    },
  });

  function submission(decision: PlanDecision) {
    const plan = planBeforeStartOver(task);
    const configured = new Set(task.project.checkCommands.map((check) => check.name));
    const resave = plan && {
      taskId: task.id,
      expectedPlanVersion: plan.version,
      summary: plan.summary,
      planSteps: plan.planSteps,
      writeScope: plan.writeScope,
      namedChecks: plan.namedChecks.filter((name) => configured.has(name)),
    };
    // -1 is an empty chat; null is a chat that has not loaded.
    const seenSeq = snapshot && (newestSeq(snapshot.messages) ?? -1);
    return { clicked: task, resave, decision, seenSeq };
  }

  return {
    pending: approve.pending,
    run: (decision: PlanDecision) => approve.run(submission(decision)),
  };
}

/** Call it when the form opens: the task keeps refreshing behind the person's words. */
export function useSavePlan(task: DevTaskDetail, onSaved: () => void) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  const keys = useRetryKeys();
  const [planSeen, setPlanSeen] = useState(() => planAsSeen(task));
  const [refusal, setShownRefusal] = useState<string | null>(null);
  const save = useSave({
    save: async (input: ReturnType<typeof submission>, client) => {
      try {
        return await client.devWorkspace.plans.save(input);
      } finally {
        await spaceChanged("projects", queryClient);
      }
    },
    onSaved,
    onFailed: (error) => {
      const reason = errorText(error, t`Could not save plan`);
      const refreshed = queryClient.getQueryData<DevTaskDetail>(
        queries.devWorkspace.tasks.get.queryKey({ input: { taskId: task.id } }),
      );
      const planNow = refreshed ? planAsSeen(refreshed) : planSeen;
      const planMoved =
        planNow.expectedPlanVersion !== planSeen.expectedPlanVersion ||
        planNow.expectedPlanApproved !== planSeen.expectedPlanApproved;
      // Only a plan that is shown with its refusal counts as seen.
      if (errorCode(error) !== DEV_PLAN_CHANGED || !planMoved) {
        setShownRefusal(null);
        toast.error(reason);
        return;
      }
      setPlanSeen(planNow);
      setShownRefusal(reason);
    },
  });

  function submission(edit: PlanEdit) {
    const request = { taskId: task.id, ...planSeen, ...edit };
    return { ...request, clientNonce: keys.obtain(JSON.stringify(request), "plan") };
  }

  return {
    pending: save.pending,
    refusal,
    run: (edit: PlanEdit) => save.run(submission(edit)),
  };
}

export function useRunChecks(task: DevTaskDetail) {
  const { t } = useLingui();
  const queryClient = useQueryClient();
  const keys = useRetryKeys();
  const checks = useSave({
    save: async (input: ReturnType<typeof submission>, client) => {
      const { taskId, candidateId, grant } = input;
      setRefusal(reviewRefusal(taskId), null);
      try {
        if (grant) await client.devWorkspace.plans.approve({ ...grant, taskId });
        for (const checkName of input.names) {
          const slot = `${candidateId}:${checkName}`;
          const cached = keys.peek(slot);
          if (
            cached &&
            input.checks.some(
              (made) =>
                made.operationKey === cached &&
                made.status !== "queued" &&
                made.status !== "running",
            )
          ) {
            keys.release(slot);
          }
          const operationKey = keys.obtain(slot, `check:${candidateId}:${checkName}`);
          await client.devWorkspace.checks.run({ taskId, candidateId, checkName, operationKey });
          keys.release(slot);
        }
      } catch (error) {
        setRefusal(reviewRefusal(taskId), errorText(error, t`Could not run check`));
        throw error;
      } finally {
        await spaceChanged("projects", queryClient);
      }
    },
  });

  function submission(candidateId: string, names: string[]) {
    const missing = approvalGrants(task).find((grant) => grant.operation === "workspace.check");
    return {
      taskId: task.id,
      candidateId,
      names,
      checks: task.checks,
      grant: missing
        ? {
            ...missing,
            planVersion: task.activePlanVersion,
            workspaceGeneration: task.workspaceGeneration,
          }
        : null,
    };
  }

  return {
    pending: checks.pending,
    run: (names: string[]) => {
      const candidateId = task.activeCandidate?.id;
      if (candidateId) checks.run(submission(candidateId, names));
    },
  };
}

type LineComment = {
  draftKey: string;
  text: string;
  taskId: string;
  candidateId: string;
  path: string;
  side: DevFeedbackSide;
  lineStart: number;
  lineEnd: number;
  selectedText: string;
};

export function useLineComment(
  onSent: (draftKey: string) => void,
  afterSend: () => Promise<unknown>,
) {
  const { t } = useLingui();
  const queryClient = useQueryClient();
  return useSave({
    save: async ({ draftKey, text, ...line }: LineComment, client) => {
      const clientNonce = readComposerRetryNonce(draftKey) ?? `feedback:${newClientId()}`;
      const submission = beginComposerDraftSubmission(draftKey, text);
      setRefusal(reviewRefusal(line.taskId), null);
      try {
        await client.devWorkspace.feedback.submit({
          ...line,
          comment: text.trim(),
          sendToThread: true,
          clientNonce,
        });
      } catch (error) {
        settleComposerDraftSubmission(draftKey, submission, false);
        keepComposerRetryNonce(draftKey, submission, clientNonce);
        setRefusal(reviewRefusal(line.taskId), errorText(error, t`Could not send comment`));
        throw error;
      }
      settleComposerDraftSubmission(draftKey, submission, true);
      await spaceChanged("projects", queryClient);
      await afterSend();
    },
    onSaved: (_, { draftKey }) => onSent(draftKey),
  });
}

export function useRecover(task: DevTaskDetail) {
  const { t } = useLingui();
  const queryClient = useQueryClient();
  const keys = useRetryKeys();
  const recover = useSave({
    save: async (input: ReturnType<typeof submission>, client) => {
      const { slot, ...request } = input;
      setRefusal(reviewRefusal(request.taskId), null);
      try {
        await client.devWorkspace.workspace.recover(request);
        keys.release(slot);
      } catch (error) {
        const failed = t`Could not recover workspace`;
        setRefusal(reviewRefusal(request.taskId), errorText(error, failed));
        throw error;
      } finally {
        await spaceChanged("projects", queryClient);
      }
    },
  });

  function submission(action: DevRecoveryAction) {
    const slot = `${task.id}:${task.version}:${task.workspaceGeneration}:${action}`;
    // Every tab sends one key per worktree, so a tab that is behind cannot reset the next one.
    const operationKey =
      action === "reset_to_base"
        ? `recover:${action}:g${task.workspaceGeneration}`
        : keys.obtain(slot, `recover:${action}`);
    return { slot, taskId: task.id, action, operationKey };
  }

  return {
    pending: recover.pending,
    run: (action: DevRecoveryAction) => recover.run(submission(action)),
  };
}

type AcceptanceRunInput = {
  taskId: string;
  candidateId: string;
  slot: string;
  oppositeSlot: string;
  operationKey: string;
  started: AcceptanceState;
  onSettled?: (detail: DevTaskDetail) => void;
};

function useCandidateAcceptanceAction(
  task: DevTaskDetail,
  action: AcceptanceAction,
  fallback: string,
) {
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();

  useEffect(() => {
    reconcileTaskAcceptanceKeys(task);
  }, [task]);

  const mutation = useSave({
    save: async (input: AcceptanceRunInput, client) => {
      const { taskId, candidateId, slot, oppositeSlot, operationKey, started } = input;
      setRefusal(reviewRefusal(taskId), null);
      let outcome:
        | { saved: true }
        | { saved: false; uncertain: boolean; message: string; failureRevision: number }
        | null = null;
      let savedDetail: DevTaskDetail | null = null;
      try {
        if (action === "accept") {
          savedDetail = await client.devWorkspace.candidates.accept({
            taskId,
            candidateId,
            operationKey,
          });
        } else {
          savedDetail = await client.devWorkspace.candidates.undoAccept({
            taskId,
            candidateId,
            operationKey,
          });
        }
        pendingAcceptanceKeys.delete(slot);
        pendingAcceptanceKeys.delete(oppositeSlot);
        outcome = { saved: true };
      } catch (error) {
        const uncertain = shouldKeepAcceptanceKey(error);
        const message = errorText(error, fallback);
        const failureRevision = refusalRevision(reviewRefusal(taskId));
        if (uncertain) {
          pendingAcceptanceKeys.set(slot, {
            taskId,
            candidateId,
            action,
            operationKey,
            started,
            errorRevision: null,
          });
        } else {
          pendingAcceptanceKeys.delete(slot);
        }
        outcome = { saved: false, uncertain, message, failureRevision };
        throw error;
      } finally {
        try {
          await spaceChanged("projects", queryClient);
        } finally {
          const refreshed = queryClient.getQueryData<DevTaskDetail>(
            queries.devWorkspace.tasks.get.queryKey({ input: { taskId } }),
          );
          if (outcome && !outcome.saved) {
            const observed =
              outcome.uncertain &&
              refreshed !== undefined &&
              acceptanceOutcomeObserved(refreshed, candidateId, action, started);
            if (!observed) {
              const writtenRevision = setRefusalIfCurrent(
                reviewRefusal(taskId),
                outcome.failureRevision,
                outcome.message,
              );
              if (outcome.uncertain && writtenRevision !== null) {
                const pending = pendingAcceptanceKeys.get(slot);
                if (pending && pending.operationKey === operationKey) {
                  pending.errorRevision = writtenRevision;
                }
              }
            }
            if (outcome.uncertain && refreshed) reconcileTaskAcceptanceKeys(refreshed);
          }
        }
      }
      const refreshed = queryClient.getQueryData<DevTaskDetail>(
        queries.devWorkspace.tasks.get.queryKey({ input: { taskId } }),
      );
      return refreshed ?? savedDetail;
    },
    onSaved: (detail, input) => {
      if (detail) input.onSettled?.(detail);
    },
  });

  return {
    pending: mutation.pending,
    run: (onSettled?: (detail: DevTaskDetail) => void) => {
      const candidate = task.activeCandidate;
      if (!candidate) return;
      reconcileTaskAcceptanceKeys(task);
      const slot = acceptanceSlot(task.id, candidate.id, action);
      const oppositeAction: AcceptanceAction = action === "accept" ? "undo" : "accept";
      const oppositeSlot = acceptanceSlot(task.id, candidate.id, oppositeAction);
      const started = acceptanceStateOf(candidate);
      const cached = pendingAcceptanceKeys.get(slot);
      const operationKey =
        cached && sameAcceptanceState(cached.started, started)
          ? cached.operationKey
          : `${action}:${newClientId()}`;
      pendingAcceptanceKeys.set(slot, {
        taskId: task.id,
        candidateId: candidate.id,
        action,
        operationKey,
        started,
        errorRevision: null,
      });
      mutation.run({
        taskId: task.id,
        candidateId: candidate.id,
        slot,
        oppositeSlot,
        operationKey,
        started,
        onSettled,
      });
    },
  };
}

export function useAcceptCandidate(task: DevTaskDetail) {
  const { t } = useLingui();
  return useCandidateAcceptanceAction(task, "accept", t`Could not accept change`);
}

export function useUndoAccept(task: DevTaskDetail) {
  const { t } = useLingui();
  return useCandidateAcceptanceAction(task, "undo", t`Could not undo accept`);
}

export function useDownloadPatch(taskId: string) {
  const { t } = useLingui();
  return useSave({
    save: async (candidateId: string, client) => {
      const exported = await client.devWorkspace.candidates.exportPatch({ taskId, candidateId });
      const blob = new Blob([exported.patchText], { type: "text/x-diff;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = exported.filename;
      anchor.click();
      URL.revokeObjectURL(url);
    },
    failed: t`Could not download the patch`,
  });
}
