import { useLingui } from "@lingui/react/macro";
import type { DevCandidateFile, DevDiffLine, DevTaskDetail } from "@rakazo/contracts";
import { MessageSquare } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useLineComment } from "../screen/task-actions";
import { CheckStrip } from "./CheckStrip";
import { CommentBox } from "./CommentBox";
import { FileDiff } from "./FileDiff";
import type { CheckLine } from "./task-view";

export function ReviewPane({
  task,
  lines,
  onRun,
  running,
  recovering,
  onCommented,
  activeOnNarrow,
}: {
  task: DevTaskDetail;
  lines: readonly CheckLine[];
  onRun: ((name: string) => void) | undefined;
  running: boolean;
  recovering: boolean;
  onCommented: () => Promise<unknown>;
  activeOnNarrow: boolean;
}) {
  const { t } = useLingui();
  const [commenting, setCommenting] = useState<string | null>(null);
  const returnFocusTo = useRef<HTMLButtonElement | null>(null);
  const wasCommenting = useRef(false);
  useEffect(() => {
    if (wasCommenting.current && commenting === null) {
      const button = returnFocusTo.current;
      returnFocusTo.current = null;
      if (button?.isConnected) button.focus();
    }
    wasCommenting.current = commenting !== null;
  }, [commenting]);
  const comment = useLineComment(
    (sent) => setCommenting((open) => (open === sent ? null : open)),
    onCommented,
  );
  const candidate = task.activeCandidate;
  const { driftDetected, interrupted } = task.reconciliation;
  const commentable = task.archivedAt === null && !driftDetected && !interrupted && !recovering;

  const keyOf = (candidateId: string, file: DevCandidateFile, line: DevDiffLine) =>
    `devTask:comment:${task.id}:${candidateId}:${file.path}:${line.side}:${line.lineNumber}:${line.text.slice(0, 80)}`;

  const below = (candidateId: string, file: DevCandidateFile, line: DevDiffLine) => {
    const key = keyOf(candidateId, file, line);
    const said = task.feedback.filter(
      (item) =>
        item.candidateId === candidateId &&
        item.path === file.path &&
        item.side === line.side &&
        item.lineStart === line.lineNumber,
    );
    return (
      <>
        {said.map((item) => (
          <p
            key={item.id}
            className="flex gap-1.5 border-y border-border bg-background px-3 py-1.5 font-sans text-body-sm"
          >
            <MessageSquare
              role="img"
              aria-label={t`Comment`}
              className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
            />
            <span className="min-w-0 break-words whitespace-pre-wrap">{item.comment}</span>
          </p>
        ))}
        {commenting === key ? (
          <CommentBox
            draftKey={key}
            pending={comment.pending}
            onClose={() => setCommenting(null)}
            onSend={(text) =>
              comment.run({
                draftKey: key,
                text,
                taskId: task.id,
                candidateId,
                path: file.path,
                side: line.side,
                lineStart: line.lineNumber,
                lineEnd: line.lineNumber,
                selectedText: line.text,
              })
            }
          />
        ) : null}
      </>
    );
  };

  return (
    <aside
      aria-label={t`Review`}
      data-pane="review"
      data-pane-active={activeOnNarrow ? "true" : "false"}
      className={`${activeOnNarrow ? "flex" : "hidden lg:flex"} col-start-1 row-start-1 min-h-0 min-w-0 flex-col overflow-y-auto bg-background lg:col-start-2`}
    >
      <CheckStrip lines={lines} onRun={onRun} pending={running} />
      {candidate?.changedFiles.map((file) => (
        <FileDiff
          key={file.path}
          file={file}
          onLine={
            commentable
              ? (line, trigger) => {
                  returnFocusTo.current = trigger;
                  setCommenting(keyOf(candidate.id, file, line));
                }
              : undefined
          }
          below={(line) => below(candidate.id, file, line)}
        />
      ))}
    </aside>
  );
}
