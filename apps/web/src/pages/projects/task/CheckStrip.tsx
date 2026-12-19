import { useLingui } from "@lingui/react/macro";
import { Play } from "lucide-react";
import { IconAction } from "../IconAction";
import { CheckMark } from "./CheckMark";
import { asShell, CheckRow } from "./CheckRow";
import type { CheckLine } from "./task-view";

export function CheckStrip({
  lines,
  onRun,
  pending,
}: {
  lines: readonly CheckLine[];
  /** Absent while nothing can be run. */
  onRun: ((name: string) => void) | undefined;
  pending: boolean;
}) {
  const { t } = useLingui();
  if (lines.length === 0) return null;
  return (
    <div className="space-y-1 border-b border-border p-2">
      {lines.map(({ name, summary, run }) => {
        const action = onRun ? (
          <IconAction
            key={name}
            icon={Play}
            name={t`Run ${name}`}
            size="icon-sm"
            disabled={pending}
            onClick={() => onRun(name)}
          />
        ) : null;
        return run ? (
          <CheckRow key={`${name}:${run.status}`} run={run} action={action} />
        ) : (
          <div key={name} className="flex items-center gap-1">
            <span className="flex min-w-0 flex-1 items-center gap-1 px-2.5 py-1 text-body-sm">
              <CheckMark state="not_run" />
              <code className="min-w-0 truncate font-mono">{asShell(summary)}</code>
            </span>
            {action}
          </div>
        );
      })}
    </div>
  );
}
