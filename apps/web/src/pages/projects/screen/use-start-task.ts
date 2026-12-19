import { useLingui } from "@lingui/react/macro";
import type { DevTaskDetail, DevTaskSummary } from "@rakazo/contracts";
import { credentialForModel, modelDefaultThinkingLevel, modelThinkingLevels } from "@rakazo/core";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { readComposerDraft, writeComposerDraft } from "../../../lib/composer/composer-draft";
import { connectedModelOptions, parseModelOptionKey } from "../../../lib/models/model-catalog";
import { useSave, useSpaceQueries } from "../../../lib/query/query";
import { selectedSpaceId } from "../../../lib/query/rpc";
import { errorText } from "../../../lib/query/user-error";
import { useMemberLimits } from "../../../lib/spaces/space-policy";
import { offeredModels } from "../first-run/offered-models";
import { taskTitle } from "../first-run/task-title";
import { useRetryKeyPool } from "../inspector-helpers";
import { formatTaskModelLabel, useProjectLabels } from "../project-labels";
import type { RailRepository } from "../rail/rail-model";

/** The unsent description of a change, kept with the repository it is about. */
const draftKey = (repository: RailRepository) =>
  `devTask:new:${selectedSpaceId() ?? ""}:${repository.key}`;

/**
 * Describing a change starts a task: what can be chosen for it, the unsent words, and the send that
 * opens the repository if needed and creates the task from the message.
 */
export function useStartTask({
  tasks,
  onStarted,
}: {
  tasks: readonly DevTaskSummary[];
  onStarted: (task: DevTaskDetail) => void;
}) {
  const { t } = useLingui();
  const labels = useProjectLabels();
  const queries = useSpaceQueries();
  const botsQuery = useQuery(queries.bots.list.queryOptions());
  const credentials = useQuery(queries.models.credentials.queryOptions()).data ?? [];
  const catalog = useQuery(queries.models.list.queryOptions()).data ?? [];
  const lockedModel = useMemberLimits().model;
  const creationKeys = useRetryKeyPool();
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [pickedBotId, setBotId] = useState<string | null>(null);
  const [modelKey, setModelKey] = useState("");
  const [thinkingLevel, setThinkingLevel] = useState("");

  const bots = (botsQuery.data ?? []).filter((bot) => !bot.archivedAt);
  // The bot of the newest task, so a person who has settled on one is not asked again.
  const newest = tasks.reduce<DevTaskSummary | null>(
    (latest, task) => (!latest || task.createdAt > latest.createdAt ? task : latest),
    null,
  );
  const bot =
    bots.find((item) => item.id === pickedBotId) ??
    bots.find((item) => item.id === newest?.botId) ??
    bots[0] ??
    null;

  const modelOptions = lockedModel
    ? []
    : offeredModels(connectedModelOptions(credentials, catalog), bot);
  // A pick that is no longer offered is not sent from behind a hidden control.
  const model = modelOptions.some((option) => option.key === modelKey)
    ? parseModelOptionKey(modelKey)
    : null;
  const credential = credentialForModel(credentials, model?.provider, model?.modelId);
  const thinkingLevels = model
    ? modelThinkingLevels(
        credential,
        catalog.find((entry) => entry.provider === model.provider && entry.id === model.modelId),
        model.modelId,
      ).filter((level) => level !== "off")
    : [];
  const botModelLabel = bot?.modelId
    ? formatTaskModelLabel(
        { provider: bot.modelProvider, modelId: bot.modelId },
        catalog,
        credentials,
        labels.defaultModelLabel,
      )
    : null;

  const save = useSave({
    save: async (input: { repository: RailRepository; botId: string; message: string }, client) => {
      const { repository } = input;
      const projectId =
        repository.projectId ??
        (
          await client.devWorkspace.projects.create({
            name: repository.name,
            repositoryKey: repository.key,
            defaultBaseRef: repository.branch,
          })
        ).id;
      const task = {
        projectId,
        botId: input.botId,
        title: taskTitle(input.message),
        initialPrompt: input.message,
        ...(model ? { modelProvider: model.provider, modelId: model.modelId } : {}),
        ...(model && thinkingLevel ? { thinkingLevel } : {}),
      };
      // The same words for the same target reuse the key, so a retry cannot create a second task.
      const created = await client.devWorkspace.tasks.create({
        clientNonce: creationKeys.obtain(JSON.stringify(task), "task"),
        ...task,
      });
      creationKeys.clear();
      return created;
    },
    stale: [queries.devWorkspace.projects.list.key(), queries.devWorkspace.tasks.list.key()],
    onSaved: (created, { repository }) => {
      writeComposerDraft(draftKey(repository), "");
      setDrafts((current) => ({ ...current, [draftKey(repository)]: "" }));
      onStarted(created);
    },
    failed: t`Could not create task`,
  });

  return {
    bots,
    botId: bot?.id ?? null,
    setBotId,
    botsError: botsQuery.error ? errorText(botsQuery.error, t`Could not load bots`) : null,
    /** Whether the server has answered that there is no bot to do the work. */
    noBot: botsQuery.isSuccess && bots.length === 0,
    modelOptions,
    botModelLabel,
    modelKey,
    setModelKey: (key: string) => {
      setModelKey(key);
      setThinkingLevel("");
    },
    thinkingLevels,
    defaultThinkingLevel: model
      ? modelDefaultThinkingLevel(credential, model.modelId, thinkingLevels)
      : null,
    thinkingLevel,
    setThinkingLevel,
    draft: (repository: RailRepository) =>
      drafts[draftKey(repository)] ?? readComposerDraft(draftKey(repository)),
    setDraft: (repository: RailRepository, text: string) => {
      writeComposerDraft(draftKey(repository), text);
      setDrafts((current) => ({ ...current, [draftKey(repository)]: text }));
    },
    pending: save.pending,
    send: (repository: RailRepository, message: string) => {
      if (bot) save.run({ repository, botId: bot.id, message });
    },
  };
}
