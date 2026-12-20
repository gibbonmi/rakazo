import { useLingui } from "@lingui/react/macro";
import { devWorkspaceRpc } from "@rakazo/contracts";
import { credentialForModel, modelDefaultThinkingLevel, modelThinkingLevels } from "@rakazo/core";
import { localizeModelEntry } from "@rakazo/i18n/model-provider";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import { readComposerDraft, writeComposerDraft } from "../../../lib/composer/composer-draft";
import {
  connectedModelOptions,
  modelOptionKey,
  parseModelOptionKey,
} from "../../../lib/models/model-catalog";
import { useSave, useSpaceQueries } from "../../../lib/query/query";
import type { RpcClient } from "../../../lib/query/rpc";
import { errorText } from "../../../lib/query/user-error";
import { useMemberLimits } from "../../../lib/spaces/space-policy";
import { offeredModels } from "../first-run/offered-models";
import type { Sent } from "../first-run/submission";
import { draftKeyOf, useSubmission } from "../first-run/submission";
import { taskTitle } from "../first-run/task-title";
import type { RailRepository } from "../rail/rail-model";
import { projectToCreate } from "../rail/rail-model";

const PROMPT_LIMIT =
  devWorkspaceRpc.devWorkspace.tasks.create["~orpc"].inputSchema?.shape.initialPrompt.unwrap()
    .maxLength ?? Number.POSITIVE_INFINITY;

export const openProject = (client: RpcClient, repository: RailRepository) =>
  client.devWorkspace.projects.create(projectToCreate(repository));

export function useStartTask({
  repository,
  lastUsedBotId,
}: {
  repository: RailRepository;
  lastUsedBotId: string | null;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const botsQuery = useQuery(queries.bots.list.queryOptions());
  const credentials = useQuery(queries.models.credentials.queryOptions()).data ?? [];
  const catalog = useQuery(queries.models.list.queryOptions()).data ?? [];
  const lockedModel = useMemberLimits().model;
  const draftKey = draftKeyOf(repository.key);
  const [text, setText] = useState(() => readComposerDraft(draftKey));
  const [pickedBotId, setBotId] = useState<string | null>(null);
  const [modelKey, setModelKey] = useState("");
  const [thinking, setThinking] = useState("");

  const clearIfSent = useCallback((sent: string) => {
    setText((current) => (current === sent ? "" : current));
    setModelKey("");
    setThinking("");
  }, []);
  const submission = useSubmission({
    repositoryKey: repository.key,
    draftKey,
    text,
    onAccepted: clearIfSent,
  });

  const bots = (botsQuery.data ?? []).filter((bot) => !bot.archivedAt);
  const bot =
    bots.find((item) => item.id === pickedBotId) ??
    bots.find((item) => item.id === lastUsedBotId) ??
    bots[0] ??
    null;

  const connected = connectedModelOptions(credentials, catalog);
  const modelOptions = lockedModel ? [] : offeredModels(connected, bot);
  const model = modelOptions.find((option) => option.key === modelKey) ?? null;
  const ownKey =
    bot?.modelProvider && bot.modelId ? modelOptionKey(bot.modelProvider, bot.modelId) : null;
  const botModel = connected.find((option) => option.key === ownKey) ?? null;
  const entryOf = (option: { provider: string; modelId: string }) =>
    catalog.find((entry) => entry.provider === option.provider && entry.id === option.modelId);
  const botEntry = botModel ? entryOf(botModel) : undefined;
  const runsOn = lockedModel ? null : (model ?? botModel);
  const credential = runsOn
    ? credentialForModel(credentials, runsOn.provider, runsOn.modelId)
    : undefined;
  const thinkingLevels = runsOn
    ? modelThinkingLevels(credential, entryOf(runsOn), runsOn.modelId).filter(
        (level) => level !== "off",
      )
    : [];
  const thinkingLevel = thinkingLevels.find((level) => level === thinking) ?? null;

  const save = useSave({
    save: (sent: Sent, client) =>
      submission.submit(
        sent,
        async (clientNonce) => {
          const picked = sent.model ? parseModelOptionKey(sent.model) : null;
          const projectId = repository.projectId ?? (await openProject(client, repository)).id;
          return client.devWorkspace.tasks.create({
            clientNonce,
            projectId,
            botId: sent.botId,
            title: taskTitle(sent.text),
            initialPrompt: sent.text.trim(),
            ...(picked ? { modelProvider: picked.provider, modelId: picked.modelId } : {}),
            ...(sent.thinking ? { thinkingLevel: sent.thinking } : {}),
          });
        },
        [queries.devWorkspace.projects.list.key(), queries.devWorkspace.tasks.list.key()],
        (error) => errorText(error, t`Could not create task`),
      ),
  });
  const over = Math.max(0, text.trim().length - PROMPT_LIMIT);

  return {
    text,
    setText: (next: string) => {
      writeComposerDraft(draftKey, next);
      setText(next);
      if (next !== text) submission.dismissRefusal(text);
    },
    pending: submission.sending,
    over,
    refused: submission.refused,
    send: () => {
      if (!bot || submission.sending) return;
      save.run({ text, botId: bot.id, model: model?.key ?? null, thinking: thinkingLevel });
    },
    bots,
    botId: bot?.id ?? null,
    setBotId,
    botsError: botsQuery.error ? errorText(botsQuery.error, t`Could not load bots`) : null,
    noBot: botsQuery.isSuccess && bots.length === 0,
    modelOptions,
    modelKey: model?.key ?? "",
    setModelKey: (key: string) => {
      setModelKey(key);
      setThinking("");
    },
    botModelLabel: botEntry ? localizeModelEntry(botEntry).label : null,
    thinkingLevels,
    defaultThinkingLevel: runsOn
      ? modelDefaultThinkingLevel(credential, runsOn.modelId, thinkingLevels)
      : null,
    thinkingLevel: thinkingLevel ?? "",
    setThinkingLevel: setThinking,
  };
}
