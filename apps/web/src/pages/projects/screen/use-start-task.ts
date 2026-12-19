import { useLingui } from "@lingui/react/macro";
import type { DevTaskDetail } from "@rakazo/contracts";
import {
  credentialForModel,
  modelDefaultThinkingLevel,
  modelThinkingLevels,
  newClientId,
} from "@rakazo/core";
import { localizeModelEntry } from "@rakazo/i18n/model-provider";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useLocation } from "react-router-dom";
import {
  beginComposerDraftSubmission,
  keepComposerRetryNonce,
  readComposerDraft,
  readComposerRetryNonce,
  settleComposerDraftSubmission,
  subscribeComposerDraftAccepted,
  writeComposerDraft,
  writeComposerRetryNonce,
} from "../../../lib/composer/composer-draft";
import {
  connectedModelOptions,
  modelOptionKey,
  parseModelOptionKey,
} from "../../../lib/models/model-catalog";
import { useSave, useSpaceQueries } from "../../../lib/query/query";
import type { RpcClient } from "../../../lib/query/rpc";
import { selectedSpaceId } from "../../../lib/query/rpc";
import { errorText } from "../../../lib/query/user-error";
import { useMemberLimits } from "../../../lib/spaces/space-policy";
import { offeredModels } from "../first-run/offered-models";
import { taskTitle } from "../first-run/task-title";
import type { RailRepository } from "../rail/rail-model";
import { projectToCreate } from "../rail/rail-model";

type Submission = {
  draftKey: string;
  text: string;
  retryKey: string;
  botId: string;
  model?: string;
  thinking?: string;
};

export const openProject = (client: RpcClient, repository: RailRepository) =>
  client.devWorkspace.projects.create(projectToCreate(repository));

function useMarkedAddress() {
  const { key } = useLocation();
  const current = useRef(key);
  const marked = useRef<string | null>(null);
  useEffect(() => {
    current.current = key;
  }, [key]);
  return {
    mark: () => {
      marked.current = current.current;
    },
    isStillCurrent: () => marked.current === current.current,
  };
}

export function useStartTask({
  repository,
  lastUsedBotId,
  onStarted,
}: {
  repository: RailRepository;
  lastUsedBotId: string | null;
  onStarted: (task: DevTaskDetail) => void;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const botsQuery = useQuery(queries.bots.list.queryOptions());
  const credentials = useQuery(queries.models.credentials.queryOptions()).data ?? [];
  const catalog = useQuery(queries.models.list.queryOptions()).data ?? [];
  const lockedModel = useMemberLimits().model;
  const draftKey = `devTask:new:${selectedSpaceId() ?? ""}:${repository.key}`;
  const [text, setText] = useState(() => readComposerDraft(draftKey));
  const [pickedBotId, setBotId] = useState<string | null>(null);
  const [modelKey, setModelKey] = useState("");
  const [thinking, setThinking] = useState("");

  const sentFrom = useMarkedAddress();

  useEffect(
    () =>
      subscribeComposerDraftAccepted(draftKey, (sent) => {
        setText((current) => (current === sent ? "" : current));
      }),
    [draftKey],
  );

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
    save: async (submission: Submission, client) => {
      const { draftKey: key, text: message, retryKey } = submission;
      const sending = beginComposerDraftSubmission(key, message);
      writeComposerRetryNonce(key, retryKey);
      const picked = submission.model ? parseModelOptionKey(submission.model) : null;
      let created: DevTaskDetail;
      try {
        const projectId = repository.projectId ?? (await openProject(client, repository)).id;
        created = await client.devWorkspace.tasks.create({
          clientNonce: retryKey,
          projectId,
          botId: submission.botId,
          title: taskTitle(message),
          initialPrompt: message.trim(),
          ...(picked ? { modelProvider: picked.provider, modelId: picked.modelId } : {}),
          ...(submission.thinking ? { thinkingLevel: submission.thinking } : {}),
        });
      } catch (error) {
        settleComposerDraftSubmission(key, sending, false);
        keepComposerRetryNonce(key, sending, retryKey);
        throw error;
      }
      settleComposerDraftSubmission(key, sending, true);
      return created;
    },
    stale: [queries.devWorkspace.projects.list.key(), queries.devWorkspace.tasks.list.key()],
    onSaved: (created) => {
      setModelKey("");
      setThinking("");
      if (sentFrom.isStillCurrent()) onStarted(created);
    },
    failed: t`Could not create task`,
  });

  return {
    text,
    setText: (next: string) => {
      writeComposerDraft(draftKey, next);
      setText(next);
    },
    pending: save.pending,
    send: () => {
      if (!bot) return;
      sentFrom.mark();
      save.run({
        draftKey,
        text,
        retryKey: readComposerRetryNonce(draftKey) ?? `task:${newClientId()}`,
        botId: bot.id,
        ...(model ? { model: model.key } : {}),
        ...(thinkingLevel ? { thinking: thinkingLevel } : {}),
      });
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
