import { Trans } from "@lingui/react/macro";
import type { DevTaskCheck } from "@rakazo/contracts";
import { formatCompactDuration } from "@rakazo/core";
import { Badge, Button, Collapsible, CollapsibleContent, CollapsibleTrigger } from "@rakazo/ui-web";
import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import { CheckMark } from "./CheckMark";

function duration(run: DevTaskCheck): string | null {
  if (!run.startedAt || !run.finishedAt) return null;
  const elapsed = Date.parse(run.finishedAt) - Date.parse(run.startedAt);
  return elapsed < 1000 ? null : formatCompactDuration(elapsed);
}

export function asShell(summary: string): string {
  return summary.startsWith("builtin ") ? summary.slice("builtin ".length) : `$ ${summary}`;
}

export function CheckRow({
  run,
  defaultOpen = false,
  action,
}: {
  run: DevTaskCheck;
  defaultOpen?: boolean;
  action?: ReactNode;
}) {
  const { exitCode } = run;
  const output = run.output.trimEnd();
  return (
    <Collapsible defaultOpen={defaultOpen}>
      <div className="flex items-center gap-1">
        <CollapsibleTrigger
          disabled={!output}
          render={
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="group min-w-0 flex-1 justify-start disabled:opacity-100"
            />
          }
        >
          <CheckMark state={run.status} />
          <code className="min-w-0 truncate font-mono">{asShell(run.commandSummary)}</code>
          <span className="ms-auto flex shrink-0 items-center gap-2 font-mono text-caption">
            {exitCode ? (
              <Badge variant="outline" className="border-destructive/40 text-destructive">
                <Trans>exit {exitCode}</Trans>
              </Badge>
            ) : null}
            {duration(run)}
          </span>
          {output ? (
            <ChevronRight
              aria-hidden
              className="transition-transform duration-150 group-data-panel-open:rotate-90"
            />
          ) : null}
        </CollapsibleTrigger>
        {action}
      </div>
      {output ? (
        <CollapsibleContent>
          <div className="mt-1 rounded-lg bg-muted py-2">
            {/* A reversed column starts scrolled to its end, even in a pane not yet on screen. */}
            <div className="flex max-h-50 flex-col-reverse overflow-y-auto px-3">
              <pre className="shrink-0 font-mono text-caption leading-5 break-words whitespace-pre-wrap">
                {output}
              </pre>
            </div>
          </div>
        </CollapsibleContent>
      ) : null}
    </Collapsible>
  );
}
