import type { DevTaskDetail, ThinkingLevel } from "@rakazo/contracts";
import { ThinkingLevelSchema } from "@rakazo/contracts";
import { createKeyedListeners, newClientId } from "@rakazo/core";
import type { QueryClient, QueryKey } from "@tanstack/react-query";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useSyncExternalStore } from "react";
import { z } from "zod";
import {
  COMPOSER_SUBMISSION_STORAGE_PREFIX,
  composerDraftClearCount,
  readComposerDraft,
  trackComposerSend,
  writeComposerDraft,
} from "../../../lib/composer/composer-draft";
import { readStoredString, writeStoredString } from "../../../lib/preferences/stored-preference";
import { selectedSpaceId } from "../../../lib/query/rpc";

export type Sent = {
  text: string;
  botId: string;
  model: string | null;
  thinking: ThinkingLevel | null;
};

type Submission = {
  sent: Sent;
  clientNonce: string;
  outcome: { state: "pending" } | { state: "refused"; reason: string } | { state: "done" };
};

type TabSubmission = {
  sent: Sent;
  clientNonce: string;
  outcome:
    | { state: "pending" }
    | { state: "refused"; reason: string; dismissed: boolean }
    | { state: "done" };
};

type StartedTask = {
  repositoryKey: string;
  created: DevTaskDetail;
};

const storedSubmission: z.ZodType<Submission> = z.object({
  sent: z.object({
    text: z.string(),
    botId: z.string(),
    model: z.string().nullable(),
    thinking: ThinkingLevelSchema.nullable(),
  }),
  clientNonce: z.string(),
  outcome: z.discriminatedUnion("state", [
    z.object({ state: z.literal("pending") }),
    z.object({ state: z.literal("refused"), reason: z.string() }),
    z.object({ state: z.literal("done") }),
  ]),
});

const currentSpaceId = () => selectedSpaceId() ?? "";

export const draftKeyOf = (repositoryKey: string) =>
  `devTask:new:${currentSpaceId()}:${repositoryKey}`;

const storageKey = (draftKey: string) => `${COMPOSER_SUBMISSION_STORAGE_PREFIX}${draftKey}`;

function parseStored(raw: string | null): Submission | null {
  if (raw === null) return null;
  try {
    const parsed = storedSubmission.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const readStored = (draftKey: string) => parseStored(readStoredString(storageKey(draftKey)));

const sameSent = (a: Sent, b: Sent) =>
  a.text === b.text && a.botId === b.botId && a.model === b.model && a.thinking === b.thinking;

type TabSends = {
  clearCount: number;
  sending: Map<string, string>;
  records: Map<string, TabSubmission>;
  subscribe(listener: () => void): () => void;
  changed(): void;
  accepted: ReturnType<typeof createKeyedListeners<string>>;
  started: ReturnType<typeof createKeyedListeners<StartedTask>>;
};

const tabSends = new WeakMap<QueryClient, TabSends>();

function tabSendsOf(queryClient: QueryClient): TabSends {
  let tab = tabSends.get(queryClient);
  const clearCount = composerDraftClearCount();
  if (!tab) {
    const listeners = new Set<() => void>();
    tab = {
      clearCount,
      sending: new Map(),
      records: new Map(),
      subscribe(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      changed() {
        for (const listener of listeners) listener();
      },
      accepted: createKeyedListeners<string>(),
      started: createKeyedListeners<StartedTask>(),
    };
    tabSends.set(queryClient, tab);
  } else if (tab.clearCount !== clearCount) {
    tab.clearCount = clearCount;
    tab.sending.clear();
    tab.records.clear();
  }
  return tab;
}

function refusedReason(tab: TabSends, draftKey: string, text: string): string | null {
  const own = tab.records.get(draftKey);
  if (own) {
    return own.outcome.state === "refused" && !own.outcome.dismissed ? own.outcome.reason : null;
  }
  const stored = readStored(draftKey);
  return stored?.outcome.state === "refused" && stored.sent.text === text
    ? stored.outcome.reason
    : null;
}

function dismissRefusal(tab: TabSends, draftKey: string, currentText: string): void {
  const own = tab.records.get(draftKey);
  if (own) {
    if (own.outcome.state === "refused" && !own.outcome.dismissed) {
      tab.records.set(draftKey, { ...own, outcome: { ...own.outcome, dismissed: true } });
      tab.changed();
    }
    return;
  }
  const stored = readStored(draftKey);
  if (stored?.outcome.state === "refused" && stored.sent.text === currentText) {
    tab.records.set(draftKey, {
      sent: stored.sent,
      clientNonce: stored.clientNonce,
      outcome: { state: "refused", reason: stored.outcome.reason, dismissed: true },
    });
    tab.changed();
  }
}

async function submit({
  queryClient,
  spaceId,
  repositoryKey,
  draftKey,
  sent,
  request,
  stale,
  reasonOf,
}: {
  queryClient: QueryClient;
  spaceId: string;
  repositoryKey: string;
  draftKey: string;
  sent: Sent;
  request: (clientNonce: string) => Promise<DevTaskDetail>;
  stale: readonly QueryKey[];
  reasonOf: (error: unknown) => string;
}): Promise<DevTaskDetail | undefined> {
  const tab = tabSendsOf(queryClient);
  if (tab.sending.has(draftKey)) return undefined;
  const startClearCount = composerDraftClearCount();
  const previous = tab.records.get(draftKey) ?? readStored(draftKey);
  const clientNonce =
    previous && previous.outcome.state !== "done" && sameSent(previous.sent, sent)
      ? previous.clientNonce
      : `task:${newClientId()}`;
  const writeToStorage = (outcome: Submission["outcome"]) =>
    writeStoredString(storageKey(draftKey), JSON.stringify({ sent, clientNonce, outcome }));
  const settleStorage = (outcome: Submission["outcome"]) => {
    if (readStored(draftKey)?.clientNonce === clientNonce) writeToStorage(outcome);
  };

  tab.records.set(draftKey, { sent, clientNonce, outcome: { state: "pending" } });
  writeToStorage({ state: "pending" });
  tab.sending.set(draftKey, clientNonce);
  const releaseReloadGuard = trackComposerSend();
  tab.changed();

  let created: DevTaskDetail | undefined;
  try {
    const result = await request(clientNonce);
    if (composerDraftClearCount() !== startClearCount) return undefined;
    tab.records.set(draftKey, { sent, clientNonce, outcome: { state: "done" } });
    settleStorage({ state: "done" });
    if (readComposerDraft(draftKey) === sent.text) writeComposerDraft(draftKey, "");
    await Promise.allSettled(stale.map((queryKey) => queryClient.invalidateQueries({ queryKey })));
    if (composerDraftClearCount() !== startClearCount) return undefined;
    created = result;
  } catch (error) {
    if (composerDraftClearCount() === startClearCount) {
      const reason = reasonOf(error);
      tab.records.set(draftKey, {
        sent,
        clientNonce,
        outcome: { state: "refused", reason, dismissed: false },
      });
      settleStorage({ state: "refused", reason });
    }
    throw error;
  } finally {
    releaseReloadGuard();
    if (tab.sending.get(draftKey) === clientNonce) tab.sending.delete(draftKey);
    tab.changed();
  }

  tab.accepted.emit(draftKey, sent.text);
  tab.started.emit(spaceId, { repositoryKey, created });
  return created;
}

export function useSubmission({
  repositoryKey,
  draftKey,
  text,
  onAccepted,
}: {
  repositoryKey: string;
  draftKey: string;
  text: string;
  onAccepted: (text: string) => void;
}) {
  const queryClient = useQueryClient();
  const tab = tabSendsOf(queryClient);
  const spaceId = currentSpaceId();
  const refused = useSyncExternalStore(tab.subscribe, () => refusedReason(tab, draftKey, text));
  const sending = useSyncExternalStore(tab.subscribe, () => tab.sending.has(draftKey));
  useEffect(() => tab.accepted.subscribe(draftKey, onAccepted), [tab, draftKey, onAccepted]);
  return {
    refused,
    sending,
    dismissRefusal: (currentText: string) => dismissRefusal(tab, draftKey, currentText),
    submit: (
      sent: Sent,
      request: (clientNonce: string) => Promise<DevTaskDetail>,
      stale: readonly QueryKey[],
      reasonOf: (error: unknown) => string,
    ) =>
      submit({
        queryClient,
        spaceId,
        repositoryKey,
        draftKey,
        sent,
        request,
        stale,
        reasonOf,
      }),
  };
}

export function useTaskStarted(onStarted: (started: StartedTask) => void): void {
  const tab = tabSendsOf(useQueryClient());
  const spaceId = currentSpaceId();
  const latest = useRef(onStarted);
  latest.current = onStarted;
  useEffect(
    () => tab.started.subscribe(spaceId, (started) => latest.current(started)),
    [tab, spaceId],
  );
}
