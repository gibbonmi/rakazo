import { Trans, useLingui } from "@lingui/react/macro";
import type { DevTaskDetail } from "@rakazo/contracts";
import {
  Button,
  cn,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  FormActions,
  Spinner,
} from "@rakazo/ui-web";
import { Download, GitBranch, Play, RotateCcw, Undo2 } from "lucide-react";
import type { RefObject } from "react";
import { useEffect, useRef, useState } from "react";
import { ConfirmDialog } from "../../../components/ConfirmDialog";
import { CopyButton } from "../../../components/CopyButton";
import { IconTooltip } from "../../../components/IconTooltip";
import { Notice } from "../../../components/Notice";
import { IconAction } from "../IconAction";
import {
  useAcceptCandidate,
  useDownloadPatch,
  useRecover,
  useUndoAccept,
} from "../screen/task-actions";
import { reviewRefusal, useRefusal } from "../screen/task-refusals";
import type { AcceptanceView, CheckLine, TaskView } from "./task-view";
import { gitSwitchCommand } from "./task-view";

function AcceptedBranchRow({
  acceptance,
  copyPrimary,
  copyRef,
}: {
  acceptance: Exclude<AcceptanceView, { kind: "none" }>;
  copyPrimary: boolean;
  copyRef: RefObject<HTMLButtonElement | null>;
}) {
  const { t } = useLingui();
  const branchMissing = acceptance.kind === "accepted" && acceptance.refState === "gone";
  const branchHealthy = acceptance.kind === "accepted" && acceptance.refState === "present";
  const switchCommand = branchMissing ? null : gitSwitchCommand(acceptance.ref);

  return (
    <div className="flex min-w-0 items-center gap-2">
      <GitBranch
        aria-hidden
        className={cn("size-4 shrink-0", branchHealthy ? "text-success" : "text-warning")}
      />
      <code className="min-w-0 flex-1 truncate font-mono text-body-sm" title={acceptance.branch}>
        {acceptance.branch}
      </code>
      <code
        className="shrink-0 font-mono text-caption text-muted-foreground"
        title={acceptance.commit}
      >
        {acceptance.shortCommit}
      </code>
      {switchCommand ? (
        <IconTooltip label={t`Copy git switch command`}>
          <CopyButton
            ref={copyRef}
            text={switchCommand}
            label={t`Copy git switch command`}
            copiedLabel={t`Copied git switch command`}
            fallbackTitle={t`Copy git switch command`}
            iconOnly
            size="icon-sm"
            variant={copyPrimary ? "default" : "ghost"}
          />
        </IconTooltip>
      ) : null}
    </div>
  );
}

function AcceptanceNotice({
  acceptance,
}: {
  acceptance: Exclude<AcceptanceView, { kind: "none" }>;
}) {
  if (acceptance.kind === "leftover_branch") {
    return (
      <Notice tone="warning">
        <Trans>Branch still exists in repository</Trans>
      </Notice>
    );
  }
  if (acceptance.refState === "moved") {
    return (
      <Notice tone="warning">
        <Trans>Branch moved since accept</Trans>
      </Notice>
    );
  }
  if (acceptance.refState === "gone") {
    return (
      <Notice tone="warning">
        <Trans>Branch removed from repository</Trans>
      </Notice>
    );
  }
  return null;
}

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
  const sectionRef = useRef<HTMLElement>(null);
  const copyRef = useRef<HTMLButtonElement>(null);
  const acceptRef = useRef<HTMLButtonElement>(null);
  const [confirming, setConfirming] = useState(false);
  const [pendingFocus, setPendingFocus] = useState<"copy" | "accept" | null>(null);
  const asked = useRef(false);

  const focusWithinBar = () => {
    const active = document.activeElement;
    return active === document.body || Boolean(active && sectionRef.current?.contains(active));
  };
  const accept = useAcceptCandidate(task, () => {
    if (focusWithinBar()) setPendingFocus("copy");
  });
  const undo = useUndoAccept(task, () => {
    if (focusWithinBar()) setPendingFocus("accept");
  });

  useEffect(() => {
    if (!pendingFocus) return;
    if (
      pendingFocus === "copy" &&
      view.acceptance.kind === "accepted" &&
      view.acceptance.refState !== "gone"
    ) {
      copyRef.current?.focus();
      setPendingFocus(null);
    } else if (pendingFocus === "accept" && view.acceptance.kind === "none") {
      acceptRef.current?.focus();
      setPendingFocus(null);
    }
  }, [pendingFocus, view.acceptance]);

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
  const recovering = view.phase !== "archived" && (driftDetected || interrupted);
  const changed = task.activeCandidate?.changedFiles.length ? task.activeCandidate : null;
  const acceptance = view.acceptance;
  // A waiting question is answered first: mutating the change would pull the files from under it.
  const canAct =
    changed !== null &&
    !recovering &&
    view.phase !== "archived" &&
    view.phase !== "asking" &&
    view.turn !== "agent";
  const busy =
    accept.pending || undo.pending || recover.pending || running || view.turn === "agent";
  const runnable = onRun !== undefined && unrun.length > 0 && acceptance.kind === "none";
  if (!refusal && !recovering && !changed) return null;

  // Stays beside the recovery and review choices as a secondary export.
  const patch = changed ? (
    <IconAction
      icon={Download}
      name={t`Download patch`}
      variant="ghost"
      size="icon-sm"
      disabled={download.pending}
      onClick={() => download.run(changed.id)}
    />
  ) : null;

  const redoMenu = canAct ? (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            type="button"
            size="sm"
            variant={view.next === "redo" ? "default" : "secondary"}
            disabled={busy}
          />
        }
      >
        <RotateCcw data-icon="inline-start" aria-hidden />
        <Trans>Redo</Trans>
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
  ) : null;

  const acceptButton = canAct ? (
    <Button
      ref={acceptRef}
      type="button"
      size="sm"
      variant={view.next === "accept" ? "default" : "secondary"}
      disabled={busy}
      aria-busy={accept.pending || undefined}
      onClick={accept.run}
    >
      {accept.pending ? (
        <Spinner className="size-3.5" data-icon="inline-start" aria-hidden />
      ) : (
        <GitBranch data-icon="inline-start" aria-hidden />
      )}
      <Trans>Accept</Trans>
    </Button>
  ) : null;

  const undoButton = canAct ? (
    <Button
      type="button"
      size="sm"
      variant={view.next === "undo" ? "default" : "secondary"}
      disabled={busy}
      aria-busy={undo.pending || undefined}
      onClick={undo.run}
    >
      {undo.pending ? (
        <Spinner className="size-3.5" data-icon="inline-start" aria-hidden />
      ) : (
        <Undo2 data-icon="inline-start" aria-hidden />
      )}
      <Trans>Undo</Trans>
    </Button>
  ) : null;

  const runChecksButton = runnable ? (
    <Button
      type="button"
      size="sm"
      variant={view.next === "run-checks" ? "default" : "secondary"}
      disabled={busy}
      onClick={() => onRun(unrun.map((line) => line.name))}
    >
      <Play data-icon="inline-start" aria-hidden />
      <Trans>Run checks</Trans>
    </Button>
  ) : null;

  const showReaccept =
    acceptance.kind === "leftover_branch" ||
    (acceptance.kind === "accepted" && acceptance.refState === "gone");

  return (
    <section
      ref={sectionRef}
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
                disabled={busy}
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
                disabled={busy}
                onClick={() => recover.run("capture_drift")}
              >
                <Trans>Keep these edits</Trans>
              </Button>
            ) : null}
            {interrupted ? (
              <Button
                type="button"
                size="sm"
                disabled={busy}
                onClick={() => recover.run("clear_interruption")}
              >
                <Trans>Resume</Trans>
              </Button>
            ) : null}
          </FormActions>
        </>
      ) : null}
      {changed && !recovering && acceptance.kind !== "none" ? (
        <>
          <AcceptanceNotice acceptance={acceptance} />
          <AcceptedBranchRow
            acceptance={acceptance}
            copyPrimary={view.next === "copy"}
            copyRef={copyRef}
          />
          <FormActions destructive={redoMenu}>
            {patch}
            {acceptance.kind === "leftover_branch" ? (
              <>
                {acceptButton}
                {undoButton}
              </>
            ) : (
              <>
                {undoButton}
                {showReaccept ? acceptButton : null}
              </>
            )}
          </FormActions>
        </>
      ) : null}
      {changed && !recovering && acceptance.kind === "none" ? (
        <FormActions destructive={redoMenu}>
          {patch}
          {view.next === "run-checks" ? (
            <>
              {acceptButton}
              {runChecksButton}
            </>
          ) : (
            <>
              {runChecksButton}
              {acceptButton}
            </>
          )}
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
