import { useLingui } from "@lingui/react/macro";
import type {
  DevFeedbackSide,
  DevPlanRevision,
  DevRecoveryAction,
  DevTaskDetail,
} from "@rakazo/contracts";
import { newClientId } from "@rakazo/core";
import { useQueryClient } from "@tanstack/react-query";
import { useRef } from "react";
import {
  beginComposerDraftSubmission,
  keepComposerRetryNonce,
  readComposerRetryNonce,
  settleComposerDraftSubmission,
} from "../../../lib/composer/composer-draft";
import { useSave, useSpaceQueries } from "../../../lib/query/query";
import { spaceChanged } from "../../../lib/query/space-changes";
import { errorText } from "../../../lib/query/user-error";
import { planBeforeStartOver } from "../plan-state";
import { approvalGrants } from "../task/plan-approval";
import { reviewRefusal, setRefusal } from "./task-refusals";

/** The retry key of a send that has not landed, kept across a switch to another task and back. */
const unsentContinues = new Map<string, string>();

/** One key per thing being retried, so a call that may have landed is not made twice. */
function useRetryKeys() {
  const keys = useRef(new Map<string, string>());
  return {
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

/** The task as it reads once `plan` is its current draft. */
function withPlan(task: DevTaskDetail, plan: DevPlanRevision): DevTaskDetail {
  return {
    ...task,
    plans: [...task.plans, plan],
    activePlanVersion: plan.version,
    workspaceGeneration: plan.workspaceGeneration,
  };
}

/** One act for approve and continue. All it sends is read at the click, never after an await. */
export function useApprovePlan(task: DevTaskDetail, afterSend: () => Promise<unknown>) {
  const { t } = useLingui();
  const queryClient = useQueryClient();
  const approve = useSave({
    save: async ({ clicked, resave }: ReturnType<typeof submission>, client) => {
      const taskId = clicked.id;
      let sending = false;
      setRefusal(taskId, null);
      try {
        const task = resave
          ? withPlan(clicked, await client.devWorkspace.plans.save(resave))
          : clicked;
        const planVersion = task.activePlanVersion;
        const { workspaceGeneration } = task;
        for (const grant of approvalGrants(task)) {
          await client.devWorkspace.plans.approve({
            taskId,
            planVersion,
            workspaceGeneration,
            ...grant,
          });
        }
        sending = true;
        const slot = `${taskId}:${planVersion}:${workspaceGeneration}`;
        const clientNonce = unsentContinues.get(slot) ?? `continue:${newClientId()}`;
        unsentContinues.set(slot, clientNonce);
        const input = { planVersion };
        await client.threads.send({
          devTaskId: taskId,
          expectedThreadId: task.threadId,
          text: t`Plan v${input.planVersion} is approved. Continue implementing the approved plan.`,
          clientNonce,
        });
        unsentContinues.delete(slot);
      } catch (error) {
        const failed = sending ? t`Could not start implementation` : t`Could not approve plan`;
        setRefusal(taskId, errorText(error, failed));
        throw error;
      } finally {
        // A call that failed part way still changed the task: read what is true now.
        await spaceChanged("projects", queryClient);
      }
      await afterSend();
    },
  });

  function submission() {
    const plan = planBeforeStartOver(task);
    const resave = plan && {
      taskId: task.id,
      summary: plan.summary,
      planSteps: plan.planSteps,
      writeScope: plan.writeScope,
      namedChecks: plan.namedChecks,
    };
    return { clicked: task, resave };
  }

  return { pending: approve.pending, run: () => approve.run(submission()) };
}

export function useSavePlan(taskId: string, onSaved: () => void) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  return useSave({
    save: (plan: PlanEdit, client) => client.devWorkspace.plans.save({ taskId, ...plan }),
    stale: [queries.devWorkspace.tasks.get.key(), queries.devWorkspace.tasks.list.key()],
    onSaved,
    failed: t`Could not save plan`,
  });
}

/** Runs named checks on the change, granting the run first where the plan's grant is missing. */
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
  /** The words as they stand in the box; the draft they came from holds exactly these. */
  text: string;
  taskId: string;
  candidateId: string;
  path: string;
  side: DevFeedbackSide;
  lineStart: number;
  lineEnd: number;
  selectedText: string;
};

/** A comment on a changed line, which asks the agent to redo with it. */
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
    return { slot, taskId: task.id, action, operationKey: keys.obtain(slot, `recover:${action}`) };
  }

  return {
    pending: recover.pending,
    run: (action: DevRecoveryAction) => recover.run(submission(action)),
  };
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
