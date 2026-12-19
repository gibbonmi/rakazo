import { useLingui } from "@lingui/react/macro";
import type { DevCandidateFile, DevDiffLine } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { DiffLines } from "./DiffLines";
import { LineCounts } from "./LineCounts";

export function FileDiff({
  file,
  onLine,
  below,
}: {
  file: DevCandidateFile;
  onLine: ((line: DevDiffLine) => void) | undefined;
  below: (line: DevDiffLine) => ReactNode;
}) {
  const { t } = useLingui();
  // The letter `git status` prints for each kind of change.
  const [letter, status] = {
    added: ["A", t`Added`],
    modified: ["M", t`Modified`],
    deleted: ["D", t`Deleted`],
    renamed: ["R", t`Renamed`],
  }[file.status] as [string, string];
  return (
    <section aria-label={file.path} className="border-b border-border">
      <header className="sticky top-0 z-10 flex items-center gap-2 border-b border-border bg-background px-3 py-1.5">
        <span
          role="img"
          aria-label={status}
          className="font-mono text-caption text-muted-foreground"
        >
          {letter}
        </span>
        <code className="min-w-0 truncate font-mono text-body-sm">
          {file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
        </code>
        <span className="ms-auto">
          <LineCounts additions={file.additions} deletions={file.deletions} />
        </span>
      </header>
      <DiffLines file={file} onLine={onLine} below={below} />
    </section>
  );
}
