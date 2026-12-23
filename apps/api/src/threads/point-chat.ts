import type { Actor, MessageBlock } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import { ChatMovedError, SpaceDeletionInProgressError, spaceTakesWork } from "@rakazo/db";

export class PointSourcesNeedPrivateChatError extends ClientError {
  constructor() {
    super("BAD_REQUEST", "Things picked on screen can only be sent to your own chat with a bot.");
  }
}

type PointUpload = { botId: string; groupId?: string; expectedThreadId?: string };

export function assertPointUpload(
  db: Pick<Prisma.TransactionClient, "spaceMember" | "thread">,
  actor: Pick<Actor, "spaceId" | "userId">,
  input: PointUpload,
) {
  if (!input.expectedThreadId || input.groupId) throw new PointSourcesNeedPrivateChatError();
  return assertPointChat(db, actor, input.botId, input.expectedThreadId);
}

export async function lockPointUpload(
  tx: Prisma.TransactionClient,
  actor: Pick<Actor, "spaceId" | "userId">,
  input: PointUpload,
  memberUserId: string | null,
) {
  if (!(await spaceTakesWork(tx, actor.spaceId))) throw new SpaceDeletionInProgressError();
  if ((await assertPointUpload(tx, actor, input)) !== memberUserId) throw new ChatMovedError();
}

async function assertPointChat(
  db: Pick<Prisma.TransactionClient, "spaceMember" | "thread">,
  actor: Pick<Actor, "spaceId" | "userId">,
  botId: string,
  threadId: string,
) {
  const { spaceId, userId } = actor;
  const thread = await db.thread.findUnique({
    where: {
      id: threadId,
      spaceId,
      memberBotId: botId,
    },
    select: { memberUserId: true },
  });
  if (
    thread?.memberUserId !== userId ||
    !(await db.spaceMember.findUnique({
      where: { spaceId_userId: { spaceId, userId } },
      select: { userId: true },
    }))
  )
    throw new PointSourcesNeedPrivateChatError();
  return userId;
}

export async function assertPointSources(
  db: Pick<Prisma.TransactionClient, "spaceMember" | "thread">,
  actor: Pick<Actor, "spaceId" | "userId">,
  target: { botId: string; threadId: string },
  sources: { imageArtifactId?: string | null }[],
  attachments: MessageBlock[],
) {
  await assertPointChat(db, actor, target.botId, target.threadId);
  const attached = new Set(
    attachments.flatMap((block) => (block.kind === "image" ? [block.artifactId] : [])),
  );
  if (sources.some(({ imageArtifactId }) => imageArtifactId && !attached.has(imageArtifactId)))
    throw new ClientError("BAD_REQUEST", "The picked image is missing.");
}
