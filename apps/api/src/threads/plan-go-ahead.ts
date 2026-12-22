import {
  ClientError,
  escapeSearchWildcards,
  isRunWaitingOnUser,
  planGoAheadNonce,
  readPlanGoAheadNonce,
} from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import type { ThreadTarget } from "./thread-target.js";

/** The approval this send starts work on, or null for any other message. */
export function readGoAhead(target: ThreadTarget, clientNonce: string | undefined) {
  if (target.kind !== "devTask") return null;
  const key = readPlanGoAheadNonce(clientNonce);
  return key && { ...key, taskId: target.devTaskId, threadId: target.threadId };
}

export type GoAhead = NonNullable<ReturnType<typeof readGoAhead>>;

/** The key of the newest go-ahead for the same approval that this sender had not seen. */
export async function unseenGoAheadKey(
  db: Pick<Prisma.TransactionClient, "message">,
  { threadId, grantKey, seenSeq }: GoAhead,
) {
  const firstKey = planGoAheadNonce(grantKey);
  const unseen = await db.message.findFirst({
    where: {
      threadId,
      seq: { gt: seenSeq },
      // Not `firstKey` as a prefix: an approval renewed after a withdrawal adds `:N` to it.
      OR: [
        { clientNonce: firstKey },
        { clientNonce: { startsWith: escapeSearchWildcards(`${firstKey}:after:`) } },
      ],
    },
    orderBy: { seq: "desc" },
    select: { clientNonce: true },
  });
  return unseen?.clientNonce;
}

/**
 * Refuses a go-ahead that is a repeat, would answer a question or no longer has its approval. The
 * caller holds the thread lock and read `activeRuns` under it, so no other send can slip in.
 */
export async function assertGoAhead(
  tx: Prisma.TransactionClient,
  goAhead: GoAhead,
  activeRuns: ReadonlyArray<{ status: string }>,
) {
  // The send's error path replays the unseen one instead of showing this refusal.
  if (await unseenGoAheadKey(tx, goAhead))
    throw new ClientError("CONFLICT", "The agent already has this go-ahead.");
  if (activeRuns.some((run) => isRunWaitingOnUser(run.status)))
    throw new ClientError("CONFLICT", "The agent is waiting for you. Answer it first.");
  // A first go-ahead still joins a working run: the approval is news to it.
  if (goAhead.seenSeq >= 0 && activeRuns.length > 0)
    throw new ClientError("CONFLICT", "The agent is already working on this task.");
  // A new plan, a workspace reset or a withdrawal invalidates the grant this key names.
  const grant = await tx.devPlanGrant.findFirst({
    where: {
      taskId: goAhead.taskId,
      operation: "workspace.write",
      operationKey: goAhead.grantKey,
      status: { in: ["granted", "consumed"] },
    },
    select: { id: true },
  });
  if (!grant)
    throw new ClientError(
      "CONFLICT",
      "This plan approval no longer applies. Review the current plan.",
    );
}
