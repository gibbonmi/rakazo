import { useLingui } from "@lingui/react/macro";
import type { DevCandidateFile, DevDiffLine } from "@rakazo/contracts";
import { cn } from "@rakazo/ui-web";
import { MessageSquarePlus } from "lucide-react";
import type { ReactNode } from "react";
import { Fragment } from "react";
import { diffHunks, diffNotes } from "./diff-hunks";

const SIGN = { add: "+", del: "−", context: " " } as const;
const TINT = { add: "bg-success/10", del: "bg-destructive/10", context: "" } as const;

export function DiffLines({
  file,
  onLine,
  below,
}: {
  file: DevCandidateFile;
  onLine?: (line: DevDiffLine, trigger: HTMLButtonElement) => void;
  below?: (line: DevDiffLine) => ReactNode;
}) {
  const { t } = useLingui();
  const hunks = diffHunks(file.patch);
  if (hunks.length === 0) {
    const notes = diffNotes(file.patch);
    if (notes.length === 0) return null;
    return (
      <div className="px-3 py-1.5 font-mono text-caption leading-5 text-muted-foreground">
        {notes.map((line, index) => (
          <div key={`${index}:${line}`} className="break-all whitespace-pre-wrap">
            {line}
          </div>
        ))}
      </div>
    );
  }
  return (
    <div className="font-mono text-caption">
      {hunks.map((hunk, index) => (
        <div key={hunk.header}>
          {index > 0 ? (
            <div className="bg-muted px-3 py-0.5 text-muted-foreground">{hunk.header}</div>
          ) : null}
          {hunk.lines.map((line) => {
            const sign = SIGN[line.side];
            const cells = (
              <>
                <span className="w-9 shrink-0 pe-1 text-end text-muted-foreground select-none">
                  {line.lineNumber}
                </span>
                <span className="flex w-4 shrink-0 justify-center text-muted-foreground select-none">
                  {onLine ? (
                    <>
                      <span className="group-hover/line:hidden group-focus-visible/line:hidden">
                        {sign}
                      </span>
                      <MessageSquarePlus
                        aria-hidden
                        className="mt-1 hidden size-3 group-hover/line:block group-focus-visible/line:block"
                      />
                    </>
                  ) : (
                    sign
                  )}
                </span>
                <span className="min-w-0 flex-1 pe-2 break-all whitespace-pre-wrap">
                  {line.text || " "}
                </span>
              </>
            );
            const row = cn("flex w-full items-start text-start leading-5", TINT[line.side]);
            return (
              <Fragment key={`${line.side}:${line.lineNumber}`}>
                {onLine ? (
                  <button
                    type="button"
                    title={t`Comment`}
                    onClick={(event) => onLine(line, event.currentTarget)}
                    className={cn(
                      row,
                      "group/line outline-none hover:bg-accent focus-visible:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                    )}
                  >
                    {cells}
                  </button>
                ) : (
                  <div className={row}>{cells}</div>
                )}
                {below?.(line)}
              </Fragment>
            );
          })}
        </div>
      ))}
    </div>
  );
}
