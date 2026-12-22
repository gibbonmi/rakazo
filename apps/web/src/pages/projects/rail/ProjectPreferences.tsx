import { Trans, useLingui } from "@lingui/react/macro";
import type { DevProject } from "@rakazo/contracts";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Field,
  FieldLabel,
  FormActions,
  Input,
  OptionSelect,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { Trash2 } from "lucide-react";
import { useId, useState } from "react";
import { useSave, useSpaceQueries } from "../../../lib/query/query";

export function ProjectPreferences({
  project,
  onClose,
}: {
  project: DevProject;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const [preferenceName, setPreferenceName] = useState("");
  const [preferenceRule, setPreferenceRule] = useState("");
  const requiredSkillId = useId();
  const skills = useQuery(queries.agentSkills.list.queryOptions()).data ?? [];
  // Another member's skill, or one since removed, still shows as what the project requires.
  const skillNames = new Set([
    "",
    project.requiredSkill ?? "",
    ...skills.map((skill) => skill.name),
  ]);

  const requireSkill = useSave({
    save: (input: { projectId: string; requiredSkill: string | null }, client) =>
      client.devWorkspace.projects.update(input),
    stale: [queries.devWorkspace.projects.list.key(), queries.devWorkspace.tasks.get.key()],
    failed: t`Could not change the required skill`,
  });

  const promotePreference = useSave({
    save: async (input: { projectId: string; label: string; value: string }, client) => {
      await client.devWorkspace.projects.promotePreference(input);
      setPreferenceName("");
      setPreferenceRule("");
    },
    stale: [queries.devWorkspace.projects.list.key(), queries.devWorkspace.tasks.get.key()],
    failed: t`Could not save project preference`,
  });

  const removePreference = useSave({
    save: async (input: { projectId: string; preferenceId: string }, client) => {
      await client.devWorkspace.projects.removePreference(input);
    },
    stale: [queries.devWorkspace.projects.list.key(), queries.devWorkspace.tasks.get.key()],
    failed: t`Could not remove preference`,
  });

  return (
    <Dialog open onOpenChange={(open) => (open ? null : onClose())}>
      <DialogContent className="max-h-[calc(100%-2rem)] grid-rows-[auto_auto_minmax(0,1fr)_auto] pointer-fine:max-h-[calc(100%-5rem)]">
        <DialogHeader>
          <DialogTitle>
            <Trans>Preferences</Trans>
          </DialogTitle>
          <DialogDescription className="font-mono">{project.name}</DialogDescription>
        </DialogHeader>
        <Field orientation="horizontal">
          <FieldLabel htmlFor={requiredSkillId}>
            <Trans>Required skill for plans</Trans>
          </FieldLabel>
          <OptionSelect
            id={requiredSkillId}
            className="w-44"
            value={project.requiredSkill ?? ""}
            disabled={requireSkill.pending}
            options={[...skillNames].map((name) => ({ value: name, label: name || t`None` }))}
            onValueChange={(name) =>
              requireSkill.run({ projectId: project.id, requiredSkill: name || null })
            }
          />
        </Field>
        <ul className="min-h-0 space-y-4 overflow-y-auto empty:hidden">
          {project.preferences.map((preference) => (
            <li key={preference.id} className="flex items-start justify-between gap-2 text-body-sm">
              <div className="min-w-0">
                <p className="font-medium text-foreground">{preference.label}</p>
                <p className="text-muted-foreground">{preference.value}</p>
              </div>
              <Button
                size="icon"
                variant="ghost"
                aria-label={t`Remove preference`}
                onClick={() =>
                  removePreference.run({ projectId: project.id, preferenceId: preference.id })
                }
              >
                <Trash2 className="size-3.5 text-muted-foreground" />
              </Button>
            </li>
          ))}
        </ul>
        <form
          className="space-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (!preferenceName.trim() || !preferenceRule.trim()) return;
            promotePreference.run({
              projectId: project.id,
              label: preferenceName.trim(),
              value: preferenceRule.trim(),
            });
          }}
        >
          <Input
            aria-label={t`Preference name`}
            value={preferenceName}
            onChange={(event) => setPreferenceName(event.target.value)}
            placeholder={t`Preference name`}
          />
          <Input
            aria-label={t`Rule shared across tasks`}
            value={preferenceRule}
            onChange={(event) => setPreferenceRule(event.target.value)}
            placeholder={t`Rule shared across tasks`}
          />
          <FormActions>
            <Button
              type="submit"
              variant="secondary"
              disabled={
                promotePreference.pending || !preferenceName.trim() || !preferenceRule.trim()
              }
            >
              <Trans>Save preference</Trans>
            </Button>
          </FormActions>
        </form>
      </DialogContent>
    </Dialog>
  );
}
