import { useLingui } from "@lingui/react/macro";
import type { DevTaskDetail } from "@rakazo/contracts";
import { newClientId } from "@rakazo/core";
import { useQueryClient } from "@tanstack/react-query";
import { useSave, useSpaceQueries } from "../../../lib/query/query";
import { spaceChanged } from "../../../lib/query/space-changes";
import { errorText } from "../../../lib/query/user-error";
import { approvalGrants } from "../task/plan-approval";
import { setRefusal } from "./task-refusals";

/** The retry key of a send that has not landed, kept across a switch to another task and back. */
const unsentContinues = new Map<string, string>();

type PlanEdit = {
  summary: string;
  planSteps: { id: string; title: string }[];
  writeScope: string[];
  namedChecks: string[];
};

/** One act for approve and continue. All it sends is read at the click, never after an await. */
export function useApprovePlan(task: DevTaskDetail, afterSend: () => Promise<unknown>) {
  const { t } = useLingui();
  const queryClient = useQueryClient();
  const approve = useSave({
    save: async (input: ReturnType<typeof submission>, client) => {
      const { taskId, planVersion, workspaceGeneration } = input;
      let sending = false;
      setRefusal(taskId, null);
      try {
        for (const grant of input.grants) {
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
        await client.threads.send({
          devTaskId: taskId,
          expectedThreadId: input.threadId,
          text: input.text,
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
    const input = { planVersion: task.activePlanVersion };
    return {
      taskId: task.id,
      threadId: task.threadId,
      planVersion: input.planVersion,
      workspaceGeneration: task.workspaceGeneration,
      grants: approvalGrants(task),
      text: t`Plan v${input.planVersion} is approved. Continue implementing the approved plan.`,
    };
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
