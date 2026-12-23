import { Trans, useLingui } from "@lingui/react/macro";
import type { DevPlanRevision, DevPlanStep, DevTaskDetail } from "@rakazo/contracts";
import {
  Button,
  Checkbox,
  Field,
  FieldGroup,
  FieldLabel,
  FormActions,
  Textarea,
} from "@rakazo/ui-web";
import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import { Notice } from "../../../components/Notice";
import { useSavePlan } from "../screen/task-actions";
import { commandLine } from "./task-view";

const lines = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

const stepToText = ({ title, detail }: DevPlanStep) =>
  title.replace(/\s*[\r\n]\s*/g, " ") + (detail ? `\n${detail}`.replaceAll("\n", "\n    ") : "");

/** The first line and every unindented line are titles. The rest is the detail of the step above. */
function textToSteps(text: string): DevPlanStep[] {
  const steps: { title: string; detail: string; sharedIndent: number }[] = [];
  for (const line of text.split("\n")) {
    const step = steps.at(-1);
    const indent = line.search(/\S/);
    if (step && indent !== 0) {
      if (indent > 0) step.sharedIndent = Math.min(step.sharedIndent, indent);
      step.detail += `${line.slice(step.sharedIndent)}\n`;
    } else if (indent >= 0) {
      steps.push({ title: line.trim(), detail: "", sharedIndent: Number.POSITIVE_INFINITY });
    }
  }
  return steps.map(({ title, detail }, index) => {
    const step = { id: `step-${index + 1}`, title };
    return detail.trim() ? { ...step, detail: detail.trim() } : step;
  });
}

export function PlanForm({
  task,
  plan,
  currentPlan,
  onClose,
}: {
  task: DevTaskDetail;
  plan: DevPlanRevision;
  /** What a refused save shows below the person's words. */
  currentPlan: ReactNode;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const [summary, setSummary] = useState(plan.summary);
  const stepsBefore = plan.planSteps.map(stepToText).join("\n\n");
  const [steps, setSteps] = useState(stepsBefore);
  const [scope, setScope] = useState(() => plan.writeScope.join("\n"));
  const [checks, setChecks] = useState(plan.namedChecks);
  const first = useRef<HTMLTextAreaElement>(null);
  useEffect(() => first.current?.focus(), []);
  const save = useSavePlan(task, onClose);
  const refusal = useRef<HTMLElement>(null);
  useEffect(() => {
    // On Save plan, a repeated Enter would replace the newer plan. Who left the form stays there.
    const form = refusal.current?.closest("form");
    if (!save.pending && form?.contains(document.activeElement)) refusal.current?.focus();
  }, [save.pending]);
  const planSteps = steps === stepsBefore ? plan.planSteps : textToSteps(steps);
  const complete = Boolean(summary.trim()) && planSteps.length > 0;

  return (
    <form
      // A click beside a field, or on a button in Safari, focuses the form and not the page.
      tabIndex={-1}
      className="space-y-3 outline-none"
      onSubmit={(event) => {
        event.preventDefault();
        if (!complete) return;
        const configured = new Set(task.project.checkCommands.map((check) => check.name));
        save.run({
          summary: summary.trim(),
          planSteps,
          writeScope: lines(scope),
          namedChecks: checks.filter((name) => configured.has(name)),
        });
      }}
    >
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="plan-summary">
            <Trans>Summary</Trans>
          </FieldLabel>
          <Textarea
            ref={first}
            id="plan-summary"
            rows={2}
            value={summary}
            onChange={(event) => setSummary(event.target.value)}
            readOnly={save.pending}
            required
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="plan-steps">
            <Trans>Steps (one per line, with details indented below)</Trans>
          </FieldLabel>
          <Textarea
            id="plan-steps"
            rows={3}
            value={steps}
            onChange={(event) => setSteps(event.target.value)}
            readOnly={save.pending}
            required
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="plan-scope">
            <Trans>May edit (one path per line)</Trans>
          </FieldLabel>
          <Textarea
            id="plan-scope"
            rows={2}
            value={scope}
            onChange={(event) => setScope(event.target.value)}
            readOnly={save.pending}
            className="font-mono"
          />
        </Field>
        {task.project.checkCommands.map((check) => {
          const id = `plan-check-${check.name}`;
          return (
            <Field key={check.name} orientation="horizontal">
              <Checkbox
                id={id}
                checked={checks.includes(check.name)}
                readOnly={save.pending}
                onCheckedChange={(checked) =>
                  setChecks((current) => {
                    const others = current.filter((name) => name !== check.name);
                    return checked ? [...others, check.name] : others;
                  })
                }
              />
              <FieldLabel htmlFor={id} className="min-w-0 font-mono text-caption">
                {commandLine(check)}
              </FieldLabel>
            </Field>
          );
        })}
      </FieldGroup>
      {save.refusal ? (
        <>
          <section
            ref={refusal}
            aria-label={t`Save plan`}
            tabIndex={-1}
            className="scroll-mb-24 rounded-lg outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
          >
            <Notice tone="error">{save.refusal}</Notice>
          </section>
          {currentPlan}
        </>
      ) : null}
      <FormActions>
        <Button type="button" variant="secondary" onClick={onClose}>
          <Trans>Cancel</Trans>
        </Button>
        <Button
          type="submit"
          className="aria-disabled:pointer-events-none aria-disabled:opacity-50"
          disabled={save.pending || !complete}
          focusableWhenDisabled
        >
          <Trans>Save plan</Trans>
        </Button>
      </FormActions>
    </form>
  );
}
