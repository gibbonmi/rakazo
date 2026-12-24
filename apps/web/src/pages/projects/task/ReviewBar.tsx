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
import { useEffect, useId, useRef, useState } from "react";
import { ConfirmDialog } from "../../../components/ConfirmDialog";
import { CopyButton } from "../../../components/CopyButton";
import { Notice } from "../../../components/Notice";
import { useEventListener } from "../../../lib/use-event-listener";
import { IconAction } from "../IconAction";
import type { useAcceptCandidate, useRecover, useUndoAccept } from "../screen/task-actions";
import { useDownloadPatch } from "../screen/task-actions";
import { reviewRefusal, useRefusal } from "../screen/task-refusals";
import type { AcceptanceView, CheckLine, TaskView } from "./task-view";
import { acceptanceOf, gitSwitchCommand } from "./task-view";

function AcceptedBranchRow({
  acceptance,
}: {
  acceptance: Exclude<AcceptanceView, { kind: "none" }>;
}) {
  const branchHealthy = acceptance.kind === "accepted" && acceptance.refState === "present";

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
        <Trans>Branch moved since accept. Undo leaves it in place.</Trans>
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

type PendingFocus = { target: "copy" | "accept"; fromTask: DevTaskDetail };

function checkScope(lines: readonly CheckLine[]) {
  if (lines.length === 0) return <Trans>No checks in this plan</Trans>;
  if (!lines.every(({ run }) => run?.status === "passed")) return null;
  if (lines.every(({ run }) => run?.commandSummary === "builtin patch-whitespace")) {
    return <Trans>Only whitespace was checked. Review the diff.</Trans>;
  }
  return <Trans>Checks passed. Verify the requested behavior.</Trans>;
}

export function ReviewBar({
  task,
  view,
  lines,
  onRun,
  running,
  recover,
  accept,
  undo,
  composer,
  onShowThread,
}: {
  task: DevTaskDetail;
  view: TaskView;
  lines: readonly CheckLine[];
  onRun: ((names: string[]) => void) | undefined;
  running: boolean;
  recover: ReturnType<typeof useRecover>;
  accept: ReturnType<typeof useAcceptCandidate>;
  undo: ReturnType<typeof useUndoAccept>;
  composer: RefObject<HTMLTextAreaElement | null>;
  onShowThread: () => void;
}) {
  const { t } = useLingui();
  const refusal = useRefusal(reviewRefusal(task.id));
  const download = useDownloadPatch(task.id);
  const sectionRef = useRef<HTMLElement>(null);
  const copyRef = useRef<HTMLButtonElement>(null);
  const acceptRef = useRef<HTMLButtonElement>(null);
  const taskRef = useRef(task);
  taskRef.current = task;
  const [startingOver, setStartingOver] = useState<DevTaskDetail | null>(null);
  const [pendingFocus, setPendingFocus] = useState<PendingFocus | null>(null);
  const asked = useRef(false);
  const busy =
    accept.pending || undo.pending || recover.pending || running || view.turn === "agent";

  const focusWithinBar = () => {
    const active = document.activeElement;
    return active === document.body || Boolean(active && sectionRef.current?.contains(active));
  };

  const runAccept = () => {
    accept.run((settledDetail) => {
      if (!focusWithinBar()) return;
      const settledAcceptance = acceptanceOf(settledDetail);
      if (
        settledAcceptance.kind === "accepted" &&
        settledAcceptance.refState !== "gone" &&
        gitSwitchCommand(settledAcceptance.ref) !== null
      ) {
        setPendingFocus({ target: "copy", fromTask: taskRef.current });
      }
    });
  };

  const runUndo = () => {
    undo.run((settledDetail) => {
      if (!focusWithinBar()) return;
      if (acceptanceOf(settledDetail).kind === "none") {
        setPendingFocus({ target: "accept", fromTask: taskRef.current });
      }
    });
  };

  useEventListener(pendingFocus ? document : null, "focusin", (event) => {
    const nextTarget = event.target;
    if (nextTarget instanceof Node && !sectionRef.current?.contains(nextTarget)) {
      setPendingFocus(null);
    }
  });

  useEffect(() => {
    if (!pendingFocus) return;
    if (!focusWithinBar()) {
      setPendingFocus(null);
      return;
    }
    if (busy) return;
    if (pendingFocus.target === "copy" && view.acceptance.kind === "accepted") {
      if (view.acceptance.refState !== "gone") copyRef.current?.focus();
      setPendingFocus(null);
    } else if (pendingFocus.target === "accept" && view.acceptance.kind === "none") {
      acceptRef.current?.focus();
      setPendingFocus(null);
    } else if (task !== pendingFocus.fromTask) {
      setPendingFocus(null);
    }
  }, [pendingFocus, task, view.acceptance, busy]);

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
  const canAct =
    changed !== null &&
    !recovering &&
    view.phase !== "archived" &&
    view.phase !== "asking" &&
    view.turn !== "agent";
  const scopeId = useId();
  const unrun = lines.filter((line) => !line.run || line.run.status === "interrupted");
  const runnable = onRun !== undefined && unrun.length > 0 && acceptance.kind === "none";
  if (!refusal && !recovering && !changed) return null;

  const patch = changed ? (
    <IconAction
      icon={Download}
      name={t`Download patch`}
      variant="ghost"
      size="icon-sm"
      disabled={download.pending || recover.pending}
      onClick={() => download.run(changed.id)}
    />
  ) : null;

  const redoMenu = canAct ? (
    <DropdownMenu>
      <DropdownMenuTrigger
        disabled={busy}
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
      </DropdownMenuTrigger>
      <DropdownMenuContent
        className="w-auto bg-popover shadow-lg ring-1 ring-border data-open:animate-none"
        finalFocus={finalFocus}
      >
        <DropdownMenuItem onClick={goToBox}>
          <Trans>Ask for changes</Trans>
        </DropdownMenuItem>
        <DropdownMenuItem variant="destructive" onClick={() => setStartingOver(task)}>
          <Trans>Start over</Trans>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  ) : null;

  const scope = canAct && acceptance.kind === "none" ? checkScope(lines) : null;
  const acceptButton = canAct ? (
    <Button
      ref={acceptRef}
      aria-describedby={scope ? scopeId : undefined}
      type="button"
      size="sm"
      variant={view.next === "accept" ? "default" : "secondary"}
      disabled={busy}
      aria-busy={accept.pending || undefined}
      onClick={runAccept}
    >
      {accept.pending ? (
        <Spinner className="size-3.5" data-icon="inline-start" aria-hidden />
      ) : (
        <GitBranch data-icon="inline-start" aria-hidden />
      )}
      {acceptance.kind === "none" ? <Trans>Accept on new branch</Trans> : <Trans>Accept</Trans>}
    </Button>
  ) : null;

  const branchMissing = acceptance.kind === "accepted" && acceptance.refState === "gone";
  const switchCommand =
    acceptance.kind !== "none" && !branchMissing ? gitSwitchCommand(acceptance.ref) : null;

  const copySwitchButton =
    canAct && switchCommand ? (
      <CopyButton
        ref={copyRef}
        text={switchCommand}
        label={t`Copy git switch`}
        copiedLabel={t`Copied git switch`}
        fallbackTitle={t`Copy git switch command`}
        title={switchCommand}
        size="sm"
        variant={view.next === "copy" ? "default" : "ghost"}
        disabled={busy}
      />
    ) : null;

  const undoLabel =
    acceptance.kind === "leftover_branch" ? (
      <Trans>Remove branch</Trans>
    ) : branchMissing ? (
      <Trans>Clear accepted</Trans>
    ) : (
      <Trans>Undo</Trans>
    );

  const undoButton = canAct ? (
    <Button
      type="button"
      size="sm"
      variant={view.next === "undo" ? "default" : "secondary"}
      disabled={busy}
      aria-busy={undo.pending || undefined}
      onClick={runUndo}
    >
      {undo.pending ? (
        <Spinner className="size-3.5" data-icon="inline-start" aria-hidden />
      ) : (
        <Undo2 data-icon="inline-start" aria-hidden />
      )}
      {undoLabel}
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
                onClick={() => setStartingOver(task)}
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
                variant={interrupted ? "secondary" : "default"}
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
          <AcceptedBranchRow acceptance={acceptance} />
          {acceptance.kind === "leftover_branch" ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                {redoMenu}
                <div className="ms-auto flex items-center gap-2">
                  {patch}
                  {copySwitchButton}
                </div>
              </div>
              <FormActions>
                {acceptButton}
                {undoButton}
              </FormActions>
            </>
          ) : (
            <FormActions destructive={redoMenu}>
              {patch}
              {undoButton}
              {branchMissing ? acceptButton : copySwitchButton}
            </FormActions>
          )}
        </>
      ) : null}
      {scope ? (
        <p id={scopeId} className="text-body-sm text-muted-foreground">
          {scope}
        </p>
      ) : null}
      {changed && !recovering && acceptance.kind === "none" ? (
        <FormActions
          destructive={
            <div className="flex items-center gap-2">
              {redoMenu}
              {patch}
            </div>
          }
        >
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
        open={startingOver !== null}
        onCancel={() => setStartingOver(null)}
        title={t`Start over from ${task.baseRef}?`}
        description={t`Everything changed in this task's worktree is discarded, and the plan needs approving again.`}
        confirmLabel={t`Start over`}
        finalFocus={finalFocus}
        onConfirm={() => {
          goToBox();
          setStartingOver(null);
          if (startingOver) recover.run("reset_to_base", startingOver);
        }}
      />
    </section>
  );
}
