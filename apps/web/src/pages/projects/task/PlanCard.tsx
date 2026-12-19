import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import type { DevPlanRevision, DevTaskDetail } from "@rakazo/contracts";
import { Button, Collapsible, CollapsibleContent, CollapsibleTrigger } from "@rakazo/ui-web";
import { Check, ChevronRight, Pencil, Play } from "lucide-react";
import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import { IconAction } from "../IconAction";
import { CheckMark } from "./CheckMark";
import { Chip } from "./Chip";
import { PlanForm } from "./PlanForm";
import { commandLine } from "./task-view";
import type { TimelineItem } from "./timeline";

type PlanItem = Extract<TimelineItem, { kind: "plan" }>;

function ChipRow({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <div className="flex items-start gap-2">
      <span className="w-16 shrink-0 py-0.5 text-caption text-muted-foreground">{label}</span>
      <div className="flex min-w-0 flex-wrap gap-1.5">{children}</div>
    </div>
  );
}

/** For the tick only; the server decides what may be written. */
function touches(rule: string, path: string): boolean {
  const base = rule.replace(/^\.\//, "").replace(/\/?\**$/, "");
  return base === "" || base === "." || path === base || path.startsWith(`${base}/`);
}

function PlanBody({
  task,
  plan,
  approved,
}: {
  task: DevTaskDetail;
  plan: DevPlanRevision;
  approved: boolean;
}) {
  const { t } = useLingui();
  const candidate = approved ? task.activeCandidate : null;
  const commands = plan.namedChecks.map((name) => {
    const check = task.project.checkCommands.find((configured) => configured.name === name);
    const run = task.checks
      .filter((made) => made.checkName === name && made.candidateId === candidate?.id)
      .toSorted((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
      .at(-1);
    return { name, command: check ? commandLine(check) : name, run };
  });
  const written = (rule: string) =>
    candidate?.changedFiles.some((file) => touches(rule, file.path));
  return (
    <div className="space-y-3">
      <p className="text-body-sm break-words">{plan.summary}</p>
      <ol className="list-decimal space-y-1 ps-5 text-body-sm">
        {plan.planSteps.map((step) => (
          <li key={step.id} className="break-words">
            {step.title}
            {step.detail ? (
              <span className="block text-caption text-muted-foreground">{step.detail}</span>
            ) : null}
          </li>
        ))}
      </ol>
      <div className="space-y-1.5">
        <ChipRow label={<Trans>May edit</Trans>}>
          {plan.writeScope.map((path) => (
            <Chip
              key={path}
              mark={
                written(path) ? (
                  <Check role="img" aria-label={t`Edited`} className="size-3 text-success" />
                ) : null
              }
            >
              {path}
            </Chip>
          ))}
        </ChipRow>
        <ChipRow label={<Trans>May run</Trans>}>
          {commands.map(({ name, command, run }) => (
            <Chip key={name} mark={run ? <CheckMark state={run.status} /> : null}>
              {command}
            </Chip>
          ))}
        </ChipRow>
      </div>
    </div>
  );
}

/**
 * The plan as the thing it permits: its steps, the paths it may edit and the commands it may run.
 * A draft asks for one yes; an approved plan folds to a row.
 */
export function PlanCard({
  task,
  item,
  approve,
  editable,
}: {
  task: DevTaskDetail;
  item: PlanItem;
  /** Offered while the draft waits on the person; `primary` when approving is the next move. */
  approve: { run: () => void; pending: boolean; primary: boolean } | null;
  editable: boolean;
}) {
  const { t } = useLingui();
  const [editing, setEditing] = useState(false);
  const [open, setOpen] = useState(false);
  const pencil = useRef<HTMLButtonElement>(null);
  const wasEditing = useRef(false);
  // Closing the form hands the cursor back to the control that opened it.
  useEffect(() => {
    if (wasEditing.current && !editing) pencil.current?.focus();
    wasEditing.current = editing;
  }, [editing]);
  const { plan, revision, standing } = item;
  const title = (
    <span className="text-body-sm font-medium">
      {revision === null ? <Trans>Plan</Trans> : <Trans>Plan v{revision}</Trans>}
    </span>
  );

  if (editing) {
    return (
      <section aria-label={t`Plan`} className="space-y-3 rounded-xl border border-border p-3">
        {title}
        <PlanForm task={task} plan={plan} onClose={() => setEditing(false)} />
      </section>
    );
  }

  const edit = editable ? (
    <IconAction ref={pencil} icon={Pencil} name={t`Edit plan`} onClick={() => setEditing(true)} />
  ) : null;

  if (standing === "draft") {
    return (
      <section aria-label={t`Plan`} className="space-y-3 rounded-xl border border-border p-3">
        {title}
        <PlanBody task={task} plan={plan} approved={false} />
        <div className="flex justify-end gap-2">
          {edit}
          {approve ? (
            <IconAction
              icon={Check}
              name={t`Approve`}
              variant={approve.primary ? "default" : "secondary"}
              disabled={approve.pending}
              onClick={approve.run}
            />
          ) : null}
        </div>
      </section>
    );
  }

  const paths = plan.writeScope.length;
  const checks = plan.namedChecks.length;
  return (
    <section aria-label={t`Plan`} className="rounded-xl border border-border">
      <Collapsible open={open} onOpenChange={setOpen}>
        <CollapsibleTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              className="group h-auto w-full justify-start gap-2 px-3 py-2"
            />
          }
        >
          <Check role="img" aria-label={t`Approved`} className="size-3.5 text-success" />
          {title}
          <span className="flex items-center gap-2 font-mono text-caption">
            <span
              role="img"
              aria-label={plural(paths, { one: "# path", other: "# paths" })}
              className="flex items-center gap-1"
            >
              <Pencil aria-hidden className="size-3" />
              {paths}
            </span>
            <span
              role="img"
              aria-label={plural(checks, { one: "# check", other: "# checks" })}
              className="flex items-center gap-1"
            >
              <Play aria-hidden className="size-3" />
              {checks}
            </span>
          </span>
          <ChevronRight
            aria-hidden
            className="ms-auto size-3.5 transition-transform duration-150 group-data-panel-open:rotate-90"
          />
        </CollapsibleTrigger>
        <CollapsibleContent>
          <div className="space-y-2 border-t border-border p-3">
            <PlanBody task={task} plan={plan} approved />
            {edit ? <div className="flex justify-end">{edit}</div> : null}
          </div>
        </CollapsibleContent>
      </Collapsible>
    </section>
  );
}
