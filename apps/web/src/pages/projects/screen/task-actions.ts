import { useLingui } from "@lingui/react/macro";
import type { DevPlanRevision, DevTaskDetail } from "@rakazo/contracts";
import { newClientId } from "@rakazo/core";
import { useQueryClient } from "@tanstack/react-query";
import { useSave, useSpaceQueries } from "../../../lib/query/query";
import { spaceChanged } from "../../../lib/query/space-changes";
import { errorText } from "../../../lib/query/user-error";
import { planBeforeStartOver } from "../plan-state";
import { approvalGrants } from "../task/plan-approval";
import { setRefusal } from "./task-refusals";

const pendingContinueNonces = new Map<string, string>();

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

export function useApprovePlan(task: DevTaskDetail, afterSend: () => Promise<unknown>) {
  const { t } = useLingui();
  const queryClient = useQueryClient();
  const approve = useSave({
    save: async ({ clicked, resave }: ReturnType<typeof submission>, client) => {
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
        const slot = `${taskId}:${planVersion}:${workspaceGeneration}`;
        const clientNonce = pendingContinueNonces.get(slot) ?? `continue:${newClientId()}`;
        pendingContinueNonces.set(slot, clientNonce);
        const input = { planVersion };
        await client.threads.send({
          devTaskId: taskId,
          expectedThreadId: active.threadId,
          text: t`Plan v${input.planVersion} is approved. Continue implementing the approved plan.`,
          clientNonce,
        });
        pendingContinueNonces.delete(slot);
      } catch (error) {
        const failed = sending ? t`Could not start implementation` : t`Could not approve plan`;
        setRefusal(taskId, errorText(error, failed));
        throw error;
      } finally {
        await spaceChanged("projects", queryClient);
      }
      await afterSend();
    },
  });

  function submission() {
    const plan = planBeforeStartOver(task);
    const configured = new Set(task.project.checkCommands.map((check) => check.name));
    const resave = plan && {
      taskId: task.id,
      summary: plan.summary,
      planSteps: plan.planSteps,
      writeScope: plan.writeScope,
      namedChecks: plan.namedChecks.filter((name) => configured.has(name)),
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
