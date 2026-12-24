import type { RunStatus } from "@rakazo/contracts";
import {
  APP_CONNECTION_FOLLOW_UP_NONCE_PREFIX,
  CHAT_WAITING_RUN_TRIGGERS,
  GROUP_HANDOFF_NONCE_PREFIX,
  groupHandoffStage,
  HELPER_RESULT_TRIGGER,
  PERSON_RUN_TRIGGERS,
  QUEUE_HOLDING_RUN_STATUSES,
} from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import { HOLDS_CHAT, handQueuedRunToWorkingRun } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { dueRoutineHandoverPrompt } from "../../routines/routine-conversation.prompt.js";
import type { ExecutorDeps } from "../executor/executor-deps.js";
import { wakeRun } from "../wakeups/wake-run.js";
import { routineHandoverInstructions } from "./routine-skills.js";

/** How long a run waits for its busy chat before it looks again, or a scheduled task hands over. */
export const CHAT_WAIT_MS = 5 * 60_000;

const CHAT_WAITING_TRIGGERS: readonly string[] = CHAT_WAITING_RUN_TRIGGERS;

interface ChatWaitingRun {
  id: string;
  botId: string;
  threadId: string;
  taskId: string;
  trigger: string;
  clientNonce: string | null;
  status: string;
  startedAt: Date | null;
  wakeAt: Date | null;
  createdAt: Date;
  routine: { name: string; inChat: boolean } | null;
}

const waitingFollowUps = [APP_CONNECTION_FOLLOW_UP_NONCE_PREFIX, GROUP_HANDOFF_NONCE_PREFIX];
const waitingNonces = waitingFollowUps.map((startsWith) => ({ clientNonce: { startsWith } }));

function waitsForChat(run: Pick<ChatWaitingRun, "trigger" | "clientNonce">) {
  return (
    CHAT_WAITING_TRIGGERS.includes(run.trigger) ||
    (run.trigger === "follow_up" &&
      waitingFollowUps.some((prefix) => run.clientNonce?.startsWith(prefix)))
  );
}

type ClaimableRun = Pick<
  ChatWaitingRun,
  "id" | "botId" | "trigger" | "clientNonce" | "status" | "startedAt" | "createdAt"
>;

export function isWaitingForFirstChatTurn(
  run: Pick<ChatWaitingRun, "trigger" | "clientNonce" | "startedAt">,
) {
  return !run.startedAt && waitsForChat(run);
}

const UNDER_WAY: readonly string[] = ["leased", "running"] satisfies RunStatus[];
const NOT_BACKING_OFF: Prisma.RunWhereInput = { error: null };

function isReclaimed(run: Pick<ChatWaitingRun, "status">) {
  return UNDER_WAY.includes(run.status);
}

/**
 * A scheduled task, a bot message, a helper's result, a group handoff or an app follow-up waits for
 * its chat, so their messages never mix and it reads what that run did instead of doing the same
 * work at the same time: its claim waits for that run to end. Holds until then; after a while a
 * scheduled task hands itself to that run instead, so a run that goes on for hours does not hold it
 * back. A routine that runs alongside its chat starts on time. A check-in belongs to no routine and
 * runs in the chat.
 *
 * Any run of a task's chat can change the task's files, so there every claim waits for the run
 * under way, also a claim that resumes an answered run. A run reclaimed there from a dead worker
 * still has the chat and goes ahead of what is queued.
 */
export function claimWaitsForChat(run: ClaimableRun, now: Date): Prisma.RunWhereInput {
  if (isReclaimed(run) && !isWaitingForFirstChatTurn(run)) return {};
  const chatFree: Prisma.RunWhereInput = {
    thread: { runs: { none: blockingRunWhere(run, now) } },
  };
  if (run.trigger !== "routine") return chatFree;
  return { OR: [{ routine: { is: { inChat: false } } }, chatFree] };
}

/** A person's turn that never waits for its chat, so a chat-waiting run must not start first. */
const PERSON_TURN: Prisma.RunWhereInput = {
  trigger: { in: [...PERSON_RUN_TRIGGERS] },
  OR: [{ trigger: { not: "follow_up" } }, { clientNonce: null }, { NOT: waitingNonces }],
};

function blockingRunWhere(run: ClaimableRun, now: Date): Prisma.RunWhereInput {
  if (isWaitingForFirstChatTurn(run)) return busyRunWhere(run, now);
  return {
    id: { not: run.id },
    status: { in: [...UNDER_WAY] },
    thread: { devTaskBotId: { not: null } },
  };
}

/**
 * Another run in the chat is under way, or due and ahead of this one: queued earlier, or a
 * person's turn, since someone waiting for an answer goes before work queued for the bot. An
 * earlier helper result is ahead even while it waits, so the last result answers last.
 */
function busyRunWhere(run: ClaimableRun, now: Date): Prisma.RunWhereInput {
  const queuedEarlier: Prisma.RunWhereInput[] = [
    { createdAt: { lt: run.createdAt } },
    { createdAt: run.createdAt, id: { lt: run.id } },
  ];
  const busy: Prisma.RunWhereInput = {
    status: { in: [...QUEUE_HOLDING_RUN_STATUSES] },
    ...HOLDS_CHAT,
    AND: isReclaimed(run)
      ? { NOT: { status: "queued", thread: { devTaskBotId: { not: null } } } }
      : undefined,
    OR: [
      { startedAt: { not: null } },
      { status: { not: "queued" } },
      {
        OR: [...queuedEarlier, PERSON_TURN],
        AND: [{ OR: [{ wakeAt: null }, { wakeAt: { lte: now } }] }],
      },
      ...(run.trigger === HELPER_RESULT_TRIGGER
        ? [{ trigger: HELPER_RESULT_TRIGGER, OR: queuedEarlier }]
        : []),
    ],
  };
  // An unanswered question holds only the next stage of that same request.
  const requestId = groupHandoffStage(run.clientNonce)?.requestId;
  const target = { id: { not: run.id }, botId: run.botId };
  if (!requestId) return { ...target, ...busy };
  return {
    ...target,
    OR: [
      busy,
      {
        status: "waiting_input",
        OR: [
          { sourceMessageId: requestId },
          // A previous stage points to the handoff message, not the original request.
          { clientNonce: { startsWith: `${GROUP_HANDOFF_NONCE_PREFIX}${requestId}:` } },
          { steeringMessages: { some: { messageId: requestId } } },
        ],
      },
    ],
  };
}

/**
 * After a refused claim: hold a run its chat keeps busy. A scheduled task hands itself to the
 * working run once its wait is over. A message from another bot keeps waiting for a turn of its
 * own, because its reply goes back to that bot.
 */
export async function holdRunForChat(deps: ExecutorDeps, run: ChatWaitingRun): Promise<void> {
  if (run.status !== "queued") return;
  // Read again: the claim saw the routine as it is now, which an edit may have changed since the
  // run was loaded.
  const current = await deps.prisma.run.findUnique({
    where: { id: run.id },
    select: {
      status: true,
      routine: { select: { inChat: true } },
      thread: { select: { devTaskBotId: true } },
    },
  });
  if (current?.status === "cancelled") return passCancelledChatTurn(deps, run);
  if (!current?.thread?.devTaskBotId && !isWaitingForFirstChatTurn(run)) return;
  if (current?.routine && !current.routine.inChat) return;
  const now = new Date();
  // Not due yet: its wake comes back here.
  if (run.wakeAt && run.wakeAt > now) return;
  const chatBusy = async () =>
    (await deps.prisma.run.findFirst({
      where: { threadId: run.threadId, ...blockingRunWhere(run, new Date()) },
      select: { id: true },
    })) !== null;
  if (!(await chatBusy())) return;
  const waitEnds = new Date(run.createdAt.getTime() + CHAT_WAIT_MS);
  if (run.trigger === "routine" && now >= waitEnds) {
    const task = await deps.prisma.task.findUnique({
      where: { id: run.taskId },
      select: {
        prompt: true,
        spaceId: true,
        userId: true,
        routinePromptPluginFree: true,
        routinePromptSnapshot: true,
      },
    });
    const prompt = task && (await routineHandoverInstructions(deps.prisma, task));
    const handed = prompt
      ? await handQueuedRunToWorkingRun(deps.prisma, {
          runId: run.id,
          text: dueRoutineHandoverPrompt(run.routine?.name ?? null, prompt),
        })
      : null;
    if (handed) {
      getLogger().info("routine.handed_to_working_run", {
        "run.id": run.id,
        "run.working_id": handed.workingRunId,
      });
      await deps.events.notify(handed.threadId, handed.seq);
      if (deps.events.publishSpaceChange)
        await bestEffort(
          "publish routine handover",
          deps.events.publishSpaceChange(handed.spaceId, "runs"),
        );
      return;
    }
  }
  // The run ending first starts this one sooner; see startNextRunWaitingOnChat.
  await wakeRun(deps.jobs, run.id, {
    at: now < waitEnds ? waitEnds : new Date(now.getTime() + CHAT_WAIT_MS),
  });
  // A run that ended before the wake time was saved found nothing to start.
  if (!(await chatBusy())) await wakeRun(deps.jobs, run.id);
}

/** A waiter cancelled before claim never reaches finishRunAttempt to wake its successor. */
export async function passCancelledChatTurn(deps: ExecutorDeps, run: ChatWaitingRun) {
  await bestEffort(
    "start next run after cancellation",
    (async () => {
      if (!isWaitingForFirstChatTurn(run)) {
        const thread = await deps.prisma.thread.findUnique({
          where: { id: run.threadId },
          select: { devTaskBotId: true },
        });
        if (!thread?.devTaskBotId) return;
      }
      await startNextRunWaitingOnChat(deps, run);
    })(),
  );
}

/**
 * A run stopped working on its chat: the oldest run waiting on it may start now. Waiting runs start
 * one at a time, so the rest stay asleep until that one ends or their own wait is over.
 */
export async function startNextRunWaitingOnChat(
  deps: ExecutorDeps,
  run: { id: string; botId: string; threadId: string },
): Promise<void> {
  const waiting = await deps.prisma.run.findMany({
    where: {
      id: { not: run.id },
      threadId: run.threadId,
      botId: run.botId,
      status: "queued",
      OR: [
        {
          startedAt: null,
          OR: [
            {
              trigger: { in: [...CHAT_WAITING_TRIGGERS] },
              OR: [{ routineId: null }, { routine: { is: { inChat: true } } }],
              wakeAt: { gt: new Date() },
            },
            {
              // The active turn can finish before the follow-up has recorded its wait.
              trigger: "follow_up",
              OR: waitingNonces,
            },
          ],
          // A retry, or a run backing off after a failed attempt, keeps its own delay.
          retryOfRunId: null,
          attempts: { none: {} },
        },
        {
          thread: { devTaskBotId: { not: null } },
          wakeAt: { gt: new Date() },
          ...NOT_BACKING_OFF,
        },
      ],
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, trigger: true, clientNonce: true },
  });
  const next = waiting.find((candidate) => !waitsForChat(candidate)) ?? waiting[0];
  if (next) await wakeRun(deps.jobs, next.id);
}
