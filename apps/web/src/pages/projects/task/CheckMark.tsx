import { useLingui } from "@lingui/react/macro";
import type { DevTaskCheck } from "@rakazo/contracts";
import { Spinner } from "@rakazo/ui-web";
import { Check, CircleDashed, CircleSlash, Clock, X } from "lucide-react";

type CheckState = DevTaskCheck["status"] | "not_run";

export function CheckMark({ state }: { state: CheckState }) {
  const { t } = useLingui();
  const size = "size-3.5 shrink-0";
  switch (state) {
    case "passed":
      return <Check role="img" aria-label={t`Passed`} className={`${size} text-success`} />;
    case "failed":
      return <X role="img" aria-label={t`Failed`} className={`${size} text-destructive`} />;
    case "running":
      return <Spinner aria-label={t`Running`} className={`${size} text-status-working`} />;
    case "queued":
      return <Clock role="img" aria-label={t`Queued`} className={size} />;
    case "interrupted":
      return (
        <CircleSlash role="img" aria-label={t`Interrupted`} className={`${size} text-warning`} />
      );
    case "not_run":
      return <CircleDashed role="img" aria-label={t`Not run`} className={size} />;
  }
}
