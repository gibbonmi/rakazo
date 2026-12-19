import { useLingui } from "@lingui/react/macro";
import type { DevTaskDetail, LoginFieldInput, ThreadSnapshot } from "@rakazo/contracts";
import {
  isThreadSnapshotEvent,
  needsThreadSnapshotAfterEvent,
  newClientId,
  reduceThreadSnapshot,
  runThreadSubscription,
} from "@rakazo/core";
import { toast } from "@rakazo/ui-web";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  beginComposerDraftSubmission,
  keepComposerRetryNonce,
  readComposerDraft,
  readComposerRetryNonce,
  settleComposerDraftSubmission,
  subscribeComposerDraftAccepted,
  writeComposerDraft,
} from "../../../lib/composer/composer-draft";
import { useSave, useSpaceQueries } from "../../../lib/query/query";
import { errorText } from "../../../lib/query/user-error";
import { setRefusal } from "./task-refusals";

type AnswerExtra = { fields?: LoginFieldInput[]; remember?: false; dismiss?: true };

export function useTaskThread(task: DevTaskDetail, onTaskUpdated: () => void) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const [snapshot, setSnapshot] = useState<ThreadSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [heardAt, setHeardAt] = useState(0);
  const draftKey = `devTask:${task.spaceId}:${task.ownerUserId}:${task.threadId}`;
  const [draft, setDraft] = useState(() => readComposerDraft(draftKey));

  useEffect(
    () =>
      subscribeComposerDraftAccepted(draftKey, (text) => {
        setDraft((current) => (current === text ? "" : current));
      }),
    [draftKey],
  );

  const snapshotRef = useRef<ThreadSnapshot | null>(null);
  const activeControllerRef = useRef<AbortController | null>(null);

  const reload = useCallback(
    async (signal?: AbortSignal) => {
      const effectiveSignal = signal ?? activeControllerRef.current?.signal;
      try {
        const next = await queries.threads.get.call(
          { devTaskId: task.id },
          effectiveSignal ? { signal: effectiveSignal } : undefined,
        );
        if (effectiveSignal?.aborted) return null;
        if (snapshotRef.current && next.cursor < snapshotRef.current.cursor) {
          return snapshotRef.current;
        }
        snapshotRef.current = next;
        setSnapshot(next);
        setLoadError(null);
        return next;
      } catch (error) {
        if (effectiveSignal?.aborted) return null;
        setLoadError(errorText(error, t`Could not load task conversation`));
        return null;
      } finally {
        if (!effectiveSignal?.aborted) setLoading(false);
      }
    },
    [queries, task.id, t],
  );

  useEffect(() => {
    const controller = new AbortController();
    activeControllerRef.current = controller;
    void runThreadSubscription({
      signal: controller.signal,
      loadInitial: () => reload(controller.signal),
      loadHead: () =>
        queries.threads.head.call({ devTaskId: task.id }, { signal: controller.signal }),
      // A reconnect may have missed the run's end, which the task's own reads do not hear.
      refresh: () => {
        onTaskUpdated();
        return reload(controller.signal);
      },
      currentSnapshot: () => snapshotRef.current,
      subscribe: (cursor, signal) =>
        queries.threads.subscribe.call({ devTaskId: task.id, cursor }, { signal }),
      applyEvent: (event) => {
        if (!isThreadSnapshotEvent(event)) return;
        const reduced = reduceThreadSnapshot(snapshotRef.current, event);
        if (reduced) {
          snapshotRef.current = reduced;
          setSnapshot(reduced);
        }
      },
      onEvent: (event) => {
        setHeardAt(Date.now());
        if (needsThreadSnapshotAfterEvent(event)) {
          void reload(controller.signal);
          onTaskUpdated();
        }
      },
    });
    return () => {
      controller.abort();
      if (activeControllerRef.current === controller) {
        activeControllerRef.current = null;
      }
    };
  }, [task.id, queries, reload, onTaskUpdated]);

  const moved = useCallback(async () => {
    onTaskUpdated();
    await reload();
  }, [onTaskUpdated, reload]);

  const send = useSave({
    save: async (text: string, client) => {
      const clientNonce = readComposerRetryNonce(draftKey) ?? newClientId();
      const submission = beginComposerDraftSubmission(draftKey, text);
      setRefusal(task.id, null);
      try {
        await client.threads.send({
          devTaskId: task.id,
          text: text.trim(),
          expectedThreadId: task.threadId,
          clientNonce,
        });
      } catch (error) {
        settleComposerDraftSubmission(draftKey, submission, false);
        keepComposerRetryNonce(draftKey, submission, clientNonce);
        setRefusal(task.id, errorText(error, t`Could not send message`));
        throw error;
      }
      settleComposerDraftSubmission(draftKey, submission, true);
      await moved();
    },
  });

  const stop = useSave({
    save: async (_: undefined, client) => {
      await client.threads.stop({ devTaskId: task.id });
      await moved();
    },
    failed: t`Could not stop run`,
  });

  const retry = useSave({
    save: async (runId: string, client) => {
      await client.threads.retry({ devTaskId: task.id, runId });
      await moved();
    },
    failed: t`Could not try again`,
  });

  const stopHelper = async (messageId: string) => {
    try {
      await queries.threads.stopHelper.call({ devTaskId: task.id, messageId });
      await moved();
    } catch (error) {
      toast.error(errorText(error, t`Could not stop helper`));
    }
  };

  const answer = async (runId: string, messageId: string, text: string, extra?: AnswerExtra) => {
    await queries.threads.answer.call({
      devTaskId: task.id,
      expectedThreadId: task.threadId,
      runId,
      messageId,
      answer: text,
      ...extra,
    });
    await moved();
  };

  return {
    snapshot,
    loading,
    loadError,
    /** When the stream last delivered anything, or 0 before it has. */
    heardAt,
    draft,
    setDraft: (text: string) => {
      writeComposerDraft(draftKey, text);
      setDraft(text);
    },
    reload: () => reload(),
    moved,
    send,
    stop,
    retry,
    stopHelper,
    answer,
  };
}

export type TaskThread = ReturnType<typeof useTaskThread>;
