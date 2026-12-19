import { createKeyedListeners, newClientId } from "@rakazo/core";
import type { QueryClient } from "@tanstack/react-query";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { z } from "zod";
import {
  COMPOSER_SUBMISSION_STORAGE_PREFIX,
  readComposerDraft,
  writeComposerDraft,
} from "../../../lib/composer/composer-draft";
import { readStoredString, writeStoredString } from "../../../lib/preferences/stored-preference";
import { selectedSpaceId } from "../../../lib/query/rpc";

/** What one send carried. Its key belongs to exactly this content. */
export type Sent = { text: string; botId: string; model: string | null; thinking: string | null };

/** A repository's last send, stored beside its draft until the next send replaces it. */
export type Submission = {
  sent: Sent;
  key: string;
  outcome: { state: "pending" } | { state: "refused"; reason: string } | { state: "done" };
};

const storedSubmission: z.ZodType<Submission> = z.object({
  sent: z.object({
    text: z.string(),
    botId: z.string(),
    model: z.string().nullable(),
    thinking: z.string().nullable(),
  }),
  key: z.string(),
  outcome: z.discriminatedUnion("state", [
    z.object({ state: z.literal("pending") }),
    z.object({ state: z.literal("refused"), reason: z.string() }),
    z.object({ state: z.literal("done") }),
  ]),
});

export const draftKeyOf = (repositoryKey: string) =>
  `devTask:new:${selectedSpaceId() ?? ""}:${repositoryKey}`;

const storageKey = (draftKey: string) => `${COMPOSER_SUBMISSION_STORAGE_PREFIX}${draftKey}`;

function parse(raw: string | null): Submission | null {
  if (raw === null) return null;
  try {
    const parsed = storedSubmission.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const read = (draftKey: string) => parse(readStoredString(storageKey(draftKey)));

const sameSent = (a: Sent, b: Sent) =>
  a.text === b.text && a.botId === b.botId && a.model === b.model && a.thinking === b.thinking;

/** The sends this page has in flight, by draft key. Another tab has its own. */
type Page = {
  sending: Map<string, string>;
  inFlight: ReadonlySet<string>;
  subscribe(listener: () => void): () => void;
  changed(): void;
  accepted: ReturnType<typeof createKeyedListeners<string>>;
};

const pages = new WeakMap<QueryClient, Page>();

function pageOf(queryClient: QueryClient): Page {
  let page = pages.get(queryClient);
  if (!page) {
    const listeners = new Set<() => void>();
    const created: Page = {
      sending: new Map(),
      inFlight: new Set(),
      subscribe(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      changed() {
        created.inFlight = new Set(created.sending.keys());
        for (const listener of listeners) listener();
      },
      accepted: createKeyedListeners<string>(),
    };
    page = created;
    pages.set(queryClient, page);
  }
  return page;
}

/**
 * Sends once and keeps the outcome beside the draft. The same content as a send that did not go
 * through reuses its key, so the server answers a resend with the task it may already have made.
 */
async function submit<T>(
  page: Page,
  draftKey: string,
  sent: Sent,
  request: (key: string) => Promise<T>,
  reasonOf: (error: unknown) => string,
): Promise<T> {
  const last = read(draftKey);
  const key =
    last && last.outcome.state !== "done" && sameSent(last.sent, sent)
      ? last.key
      : `task:${newClientId()}`;
  const record = (outcome: Submission["outcome"]) =>
    writeStoredString(storageKey(draftKey), JSON.stringify({ sent, key, outcome }));
  const settle = (outcome: Submission["outcome"]) => {
    if (read(draftKey)?.key === key) record(outcome);
  };
  record({ state: "pending" });
  page.sending.set(draftKey, key);
  page.changed();
  try {
    const result = await request(key);
    settle({ state: "done" });
    if (readComposerDraft(draftKey) === sent.text) writeComposerDraft(draftKey, "");
    page.accepted.emit(draftKey, sent.text);
    return result;
  } catch (error) {
    settle({ state: "refused", reason: reasonOf(error) });
    throw error;
  } finally {
    if (page.sending.get(draftKey) === key) page.sending.delete(draftKey);
    page.changed();
  }
}

/** One repository's last send, whether this page has it in flight, and how to send. */
export function useSubmission(draftKey: string, onAccepted: (text: string) => void) {
  const page = pageOf(useQueryClient());
  const raw = useSyncExternalStore(page.subscribe, () => readStoredString(storageKey(draftKey)));
  const last = useMemo(() => parse(raw), [raw]);
  const sending = useSyncExternalStore(page.subscribe, () => page.sending.has(draftKey));
  useEffect(() => page.accepted.subscribe(draftKey, onAccepted), [page, draftKey, onAccepted]);
  return {
    last,
    sending,
    submit: <T>(
      sent: Sent,
      request: (key: string) => Promise<T>,
      reasonOf: (e: unknown) => string,
    ) => submit(page, draftKey, sent, request, reasonOf),
  };
}

/** The draft keys this page has a send in flight for. */
export function useSendsInFlight(): ReadonlySet<string> {
  const page = pageOf(useQueryClient());
  return useSyncExternalStore(page.subscribe, () => page.inFlight);
}
