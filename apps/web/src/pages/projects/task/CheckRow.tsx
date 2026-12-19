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
  // Under a second says nothing about whether a check is slow or stuck.
  return elapsed < 1000 ? null : formatCompactDuration(elapsed);
}

/** A command as a terminal prompt shows it; a built-in check is not a shell command. */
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
            // A check with nothing to open yet is still live, so it keeps its full ink.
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
              <Badge variant="destructive">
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
          {/* A reversed column starts scrolled to its end, even in a pane not yet on screen. */}
          <div className="mt-1 flex max-h-50 flex-col-reverse overflow-auto rounded-lg bg-muted px-3 py-2">
            <pre className="shrink-0 font-mono text-caption leading-5 whitespace-pre-wrap">
              {output}
            </pre>
          </div>
        </CollapsibleContent>
      ) : null}
    </Collapsible>
  );
}
