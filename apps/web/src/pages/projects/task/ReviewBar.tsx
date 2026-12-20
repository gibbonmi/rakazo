import { Trans, useLingui } from "@lingui/react/macro";
import type { DevTaskDetail } from "@rakazo/contracts";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  FormActions,
} from "@rakazo/ui-web";
import { ChevronDown, Download, Play, RotateCcw } from "lucide-react";
import type { RefObject } from "react";
import { useRef, useState } from "react";
import { ConfirmDialog } from "../../../components/ConfirmDialog";
import { Notice } from "../../../components/Notice";
import { IconAction } from "../IconAction";
import { useDownloadPatch, useRecover } from "../screen/task-actions";
import { reviewRefusal, useRefusal } from "../screen/task-refusals";
import type { CheckLine, TaskView } from "./task-view";

/** The next move on the change, on screen under whichever pane is showing. */
export function ReviewBar({
  task,
  view,
  unrun,
  onRun,
  running,
  composer,
  onShowThread,
}: {
  task: DevTaskDetail;
  view: TaskView;
  unrun: readonly CheckLine[];
  /** Absent while nothing can be run. */
  onRun: ((names: string[]) => void) | undefined;
  running: boolean;
  composer: RefObject<HTMLTextAreaElement | null>;
  onShowThread: () => void;
}) {
  const { t } = useLingui();
  const refusal = useRefusal(reviewRefusal(task.id));
  const recover = useRecover(task);
  const download = useDownloadPatch(task.id);
  const [confirming, setConfirming] = useState(false);
  const asked = useRef(false);
  const goToBox = () => {
    asked.current = true;
    onShowThread();
  };
  // The menu and the dialog would hand focus back to their button; the next words go in the box.
  const finalFocus = () => {
    const toBox = asked.current;
    asked.current = false;
    return toBox ? composer.current : true;
  };

  const { driftDetected, interrupted } = task.reconciliation;
  const recovering = view.turn !== "closed" && (driftDetected || interrupted);
  const changed = task.activeCandidate?.changedFiles.length ? task.activeCandidate : null;
  // A waiting question is answered first: starting over would pull the files from under it.
  const redoable =
    changed !== null && !recovering && view.turn === "you" && view.phase !== "asking";
  const runnable = onRun !== undefined && unrun.length > 0;
  if (!refusal && !recovering && !changed) return null;

  const stuck = recover.pending || view.turn === "agent";
  // Stays beside the recovery choices: it is the copy to take before starting over.
  const patch = changed ? (
    <IconAction
      icon={Download}
      name={t`Download patch`}
      variant={view.next === "accept" ? "default" : "ghost"}
      size="icon-sm"
      disabled={download.pending}
      onClick={() => download.run(changed.id)}
    />
  ) : null;
  return (
    <section
      aria-label={t`Change actions`}
      className="col-start-1 row-start-2 min-w-0 space-y-2 border-t border-border bg-background p-3 lg:col-start-2"
    >
      {refusal ? <Notice tone="error">{refusal}</Notice> : null}
      {recovering ? (
        <>
          <Notice tone="warning">
            {interrupted ? (
              <Trans>A write stopped partway</Trans>
            ) : (
              <Trans>Files changed outside the agent</Trans>
            )}
          </Notice>
          <FormActions
            destructive={
              <Button
                type="button"
                size="sm"
                variant="destructive-secondary"
                disabled={stuck}
                onClick={() => setConfirming(true)}
              >
                <Trans>Start over</Trans>
              </Button>
            }
          >
            {patch}
            {driftDetected ? (
              <Button
                type="button"
                size="sm"
                disabled={stuck}
                onClick={() => recover.run("capture_drift")}
              >
                <Trans>Keep these edits</Trans>
              </Button>
            ) : null}
            {interrupted ? (
              <Button
                type="button"
                size="sm"
                disabled={stuck}
                onClick={() => recover.run("clear_interruption")}
              >
                <Trans>Resume</Trans>
              </Button>
            ) : null}
          </FormActions>
        </>
      ) : null}
      {changed && !recovering ? (
        <FormActions
          destructive={
            redoable ? (
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      type="button"
                      size="sm"
                      variant={view.next === "redo" ? "default" : "secondary"}
                    />
                  }
                >
                  <RotateCcw data-icon="inline-start" aria-hidden />
                  <Trans>Redo</Trans>
                  <ChevronDown data-icon="inline-end" aria-hidden />
                </DropdownMenuTrigger>
                <DropdownMenuContent className="w-auto" finalFocus={finalFocus}>
                  <DropdownMenuItem onClick={goToBox}>
                    <Trans>Ask for changes</Trans>
                  </DropdownMenuItem>
                  <DropdownMenuItem variant="destructive" onClick={() => setConfirming(true)}>
                    <Trans>Start over</Trans>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null
          }
        >
          {patch}
          {runnable ? (
            <Button
              type="button"
              size="sm"
              variant={view.next === "run-checks" ? "default" : "secondary"}
              disabled={running}
              onClick={() => onRun(unrun.map((line) => line.name))}
            >
              <Play data-icon="inline-start" aria-hidden />
              <Trans>Run checks</Trans>
            </Button>
          ) : null}
        </FormActions>
      ) : null}
      <ConfirmDialog
        open={confirming}
        onCancel={() => setConfirming(false)}
        title={t`Start over from ${task.baseRef}?`}
        description={t`Everything changed in this task's worktree is discarded, and the plan needs approving again.`}
        confirmLabel={t`Start over`}
        finalFocus={finalFocus}
        onConfirm={() => {
          goToBox();
          setConfirming(false);
          recover.run("reset_to_base");
        }}
      />
    </section>
  );
}
