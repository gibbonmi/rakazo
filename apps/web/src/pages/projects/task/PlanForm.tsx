import { Trans } from "@lingui/react/macro";
import type { DevPlanRevision, DevTaskDetail } from "@rakazo/contracts";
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
  const [summary, setSummary] = useState(plan.summary);
  const [steps, setSteps] = useState(() => plan.planSteps.map((step) => step.title).join("\n"));
  const [scope, setScope] = useState(() => plan.writeScope.join("\n"));
  const [checks, setChecks] = useState(plan.namedChecks);
  const first = useRef<HTMLTextAreaElement>(null);
  useEffect(() => first.current?.focus(), []);
  const save = useSavePlan(task, onClose);
  const complete = Boolean(summary.trim()) && lines(steps).length > 0;

  return (
    <form
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (!complete) return;
        const configured = new Set(task.project.checkCommands.map((check) => check.name));
        save.run({
          summary: summary.trim(),
          planSteps: lines(steps).map((title, index) => ({ id: `step-${index + 1}`, title })),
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
            <Trans>Steps (one per line)</Trans>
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
          <Notice tone="error">{save.refusal}</Notice>
          {currentPlan}
        </>
      ) : null}
      <FormActions>
        <Button type="button" variant="secondary" onClick={onClose}>
          <Trans>Cancel</Trans>
        </Button>
        <Button type="submit" disabled={save.pending || !complete}>
          <Trans>Save plan</Trans>
        </Button>
      </FormActions>
    </form>
  );
}
