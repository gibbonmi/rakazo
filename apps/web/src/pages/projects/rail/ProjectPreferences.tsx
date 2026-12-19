import { Trans, useLingui } from "@lingui/react/macro";
import type { DevProject } from "@rakazo/contracts";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  FormActions,
  Input,
  toast,
} from "@rakazo/ui-web";
import { Trash2 } from "lucide-react";
import { useState } from "react";
import { useSave, useSpaceQueries } from "../../../lib/query/query";

/** The rules one repository's tasks share, opened from its rail row. */
export function ProjectPreferences({
  project,
  onClose,
  onUpdated,
}: {
  project: DevProject;
  onClose: () => void;
  onUpdated: () => void;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const [preferenceName, setPreferenceName] = useState("");
  const [preferenceRule, setPreferenceRule] = useState("");

  const promotePreference = useSave({
    save: async (input: { projectId: string; label: string; value: string }, client) => {
      await client.devWorkspace.projects.promotePreference(input);
      setPreferenceName("");
      setPreferenceRule("");
      onUpdated();
    },
    stale: [queries.devWorkspace.projects.list.key(), queries.devWorkspace.tasks.get.key()],
    onSaved: () => toast.success(t`Preference saved to project`),
    failed: t`Could not save project preference`,
  });

  const removePreference = useSave({
    save: async (input: { projectId: string; preferenceId: string }, client) => {
      await client.devWorkspace.projects.removePreference(input);
      onUpdated();
    },
    stale: [queries.devWorkspace.projects.list.key(), queries.devWorkspace.tasks.get.key()],
    onSaved: () => toast.success(t`Preference removed`),
    failed: t`Could not remove preference`,
  });

  return (
    <Dialog open onOpenChange={(open) => (open ? null : onClose())}>
      <DialogContent className="max-h-[calc(100%-2rem)] grid-rows-[auto_minmax(0,1fr)_auto] pointer-fine:max-h-[calc(100%-5rem)]">
        <DialogHeader>
          <DialogTitle>
            <Trans>Preferences</Trans>
          </DialogTitle>
          <DialogDescription className="font-mono">{project.name}</DialogDescription>
        </DialogHeader>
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
