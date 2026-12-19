import { useLingui } from "@lingui/react/macro";
import { Spinner } from "@rakazo/ui-web";
import type { RowTurn } from "../rail/rail-model";

/** A spinner while the agent works, a dot while the task waits for the person. */
export function TurnMark({ turn }: { turn: RowTurn }) {
  const { t } = useLingui();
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
