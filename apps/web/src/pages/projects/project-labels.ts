import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { DevFeedbackSide, DevTaskCheck } from "@rakazo/contracts";

export function useProjectLabels() {
  const { t } = useLingui();

  const checkStatusLabels: Record<DevTaskCheck["status"], string> = {
    queued: t`Queued`,
    running: t`Running`,
    passed: t`Passed`,
    failed: t`Failed`,
    interrupted: t`Interrupted`,
  };

  const feedbackSideLabels: Record<DevFeedbackSide, string> = {
    add: t`Added`,
    del: t`Removed`,
    context: t`Context`,
  };

  return {
    checkStatusLabel: (status: DevTaskCheck["status"]) => checkStatusLabels[status],
    feedbackSideLabel: (side: DevFeedbackSide) => feedbackSideLabels[side],
    changedFileCountLabel: (count: number) =>
      t`${plural(count, { one: "# file", other: "# files" })}`,
  };
}
