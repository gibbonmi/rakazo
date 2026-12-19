import { useNow } from "@rakazo/chat-ui/hooks";
import { formatCompactDuration } from "@rakazo/core";
import { TurnMark } from "./TurnMark";

/** The agent has the turn, and this long since anything arrived: what tells working from stuck. */
export function LiveMark({ since }: { since: number }) {
  const seconds = Math.max(1, Math.floor((useNow(1000) - since) / 1000));
  return (
    <span className="flex shrink-0 items-center gap-1">
      <TurnMark turn="agent" />
      <span className="font-mono text-caption tabular-nums">
        {formatCompactDuration(seconds * 1000)}
      </span>
    </span>
  );
}
