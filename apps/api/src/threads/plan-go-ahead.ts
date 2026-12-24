import {
  ClientError,
  escapeSearchWildcards,
  isRunWaitingOnUser,
  planGoAheadNonce,
  readPlanGoAheadNonce,
} from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import type { ThreadTarget } from "./thread-target.js";

export function readGoAhead(target: ThreadTarget, clientNonce: string | undefined) {
  if (target.kind !== "devTask") return null;
  const key = readPlanGoAheadNonce(clientNonce);
  return key && { ...key, taskId: target.devTaskId, threadId: target.threadId };
}

export type GoAhead = NonNullable<ReturnType<typeof readGoAhead>>;

export async function unseenGoAheadKey(
  db: Pick<Prisma.TransactionClient, "message">,
  { threadId, grantKey, seenSeq }: GoAhead,
) {
  const firstKey = planGoAheadNonce(grantKey);
  const unseen = await db.message.findFirst({
    where: {
      threadId,
      seq: { gt: seenSeq },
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

export async function assertGoAhead(
  tx: Prisma.TransactionClient,
  goAhead: GoAhead,
  activeRuns: ReadonlyArray<{ status: string }>,
  answeredRunId: string | undefined,
) {
  if (await unseenGoAheadKey(tx, goAhead))
    throw new ClientError("CONFLICT", "The agent already has this go-ahead.");
  if (!answeredRunId && activeRuns.some((run) => isRunWaitingOnUser(run.status)))
    throw new ClientError("CONFLICT", "The agent is waiting for you. Answer it first.");
  if (goAhead.seenSeq >= 0 && activeRuns.length > 0)
    throw new ClientError("CONFLICT", "The agent is already working on this task.");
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
