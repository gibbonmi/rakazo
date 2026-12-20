import type { DevCandidateFile } from "@rakazo/contracts";
import { cn } from "@rakazo/ui-web";
import { diffHunks, diffNotes } from "./diff-hunks";

const SIGN = { add: "+", del: "−", context: " " } as const;
const TINT = { add: "bg-success/10", del: "bg-destructive/10", context: "" } as const;

export function DiffLines({ file }: { file: DevCandidateFile }) {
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
          {hunk.lines.map((line) => (
            <div
              key={`${line.side}:${line.lineNumber}`}
              className={cn("flex w-full items-start leading-5", TINT[line.side])}
            >
              <span className="w-9 shrink-0 pe-1 text-end text-muted-foreground select-none">
                {line.lineNumber}
              </span>
              <span className="w-4 shrink-0 text-center text-muted-foreground select-none">
                {SIGN[line.side]}
              </span>
              <span className="min-w-0 flex-1 pe-2 break-all whitespace-pre-wrap">
                {line.text || " "}
              </span>
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}
