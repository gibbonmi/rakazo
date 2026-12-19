import { useLingui } from "@lingui/react/macro";
import { Spinner } from "@rakazo/ui-web";
import type { TaskPhase } from "../task-phase";
import { TASK_PHASE_TURN } from "../task-phase";

/** Whose move a task is: a spinner while the agent works, a dot while it waits for the person. */
export function TurnMark({ phase }: { phase: TaskPhase }) {
  const { t } = useLingui();
  const turn = TASK_PHASE_TURN[phase];
  return (
    <span className="flex size-4 shrink-0 items-center justify-center">
      {turn === "agent" ? (
        <Spinner className="size-3.5 text-status-working" aria-label={t`Agent working`} />
      ) : turn === "you" ? (
        <span
          role="img"
          aria-label={t`Your turn`}
          title={t`Your turn`}
          className="size-2 rounded-full bg-unread"
        />
      ) : null}
    </span>
  );
}
