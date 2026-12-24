import type { Actor, GroupMember, MentionTargetInput } from "@rakazo/contracts";
import { GROUP_MEMBER_MIN, resolveBotAvatarSet } from "@rakazo/contracts";
import { resolveGroupTargets } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import {
  canViewBot,
  connectionIn,
  createGroupRepos,
  createRepos,
  IsolationError,
  lockSpaceGroup,
} from "@rakazo/db";

export type ThreadTarget =
  | {
      kind: "bot";
      botId: string;
      threadId: string;
      bot: Awaited<ReturnType<ReturnType<typeof createRepos>["getBot"]>>;
    }
  | {
      kind: "devTask";
      devTaskId: string;
      projectId: string;
      taskTitle: string;
      botId: string;
      threadId: string;
      ownerUserId: string;
      modelProvider: string | null;
      modelId: string | null;
      thinkingLevel: string | null;
      bot: Awaited<ReturnType<ReturnType<typeof createRepos>["getBot"]>>;
    }
  | {
      kind: "group";
      groupId: string;
      threadId: string;
      groupName: string;
      // A member's status changes with thread events, so the snapshot reads it with its cursor.
      members: Omit<GroupMember, "status">[];
      memberBotIds: string[];
    };

export function splitMentionTargets(mentions: MentionTargetInput[] | undefined) {
  const personMentionIds = new Set<string>();
  const botMentionIds = new Set<string>();
  const groupMentionIds = new Set<string>();
  const routineMentionIds = new Set<string>();
  const connectorMentionIds = new Set<string>();
  for (const mention of mentions ?? []) {
    if (typeof mention === "string") {
      botMentionIds.add(mention);
      continue;
    }
    if (mention.kind === "person") personMentionIds.add(mention.id);
    if (mention.kind === "bot") botMentionIds.add(mention.id);
    if (mention.kind === "group") groupMentionIds.add(mention.id);
    if (mention.kind === "routine") routineMentionIds.add(mention.id);
    if (mention.kind === "connector") connectorMentionIds.add(mention.id);
  }
  return {
    botMentionIds: [...botMentionIds],
    personMentionIds: [...personMentionIds],
    groupMentionIds: [...groupMentionIds],
    routineMentionIds: [...routineMentionIds],
    connectorMentionIds: [...connectorMentionIds],
  };
}

export async function resolveOwnedConnectorDisplayNames(
  tx: Prisma.TransactionClient,
  actor: Actor,
  connectionIds: string[],
) {
  if (!connectionIds.length) return [];
  const rows = await tx.connection.findMany({
    where: {
      id: { in: connectionIds },
      ...connectionIn(actor),
      status: "connected",
    },
    select: { id: true, displayName: true },
  });
  if (rows.length !== connectionIds.length) throw new IsolationError();
  const byId = new Map(rows.map((row) => [row.id, row.displayName]));
  return connectionIds.map((id) => byId.get(id) ?? "connector");
}

export async function lockAndLoadGroupMembers(
  tx: Prisma.TransactionClient,
  actor: Actor,
  target: Extract<ThreadTarget, { kind: "group" }>,
) {
  await lockSpaceGroup(tx, actor, target.groupId);
  const group = await tx.chatGroup.findFirst({
    where: {
      id: target.groupId,
      spaceId: actor.spaceId,
      archivedAt: null,
      thread: { id: target.threadId },
    },
    include: {
      members: {
        where: { bot: { archivedAt: null } },
        include: { bot: { select: { id: true, name: true, color: true, avatarSet: true } } },
        orderBy: [{ createdAt: "asc" }, { botId: "asc" }],
      },
    },
  });
  if (!group || group.members.length < GROUP_MEMBER_MIN) throw new IsolationError();
  return group.members.map((member) => ({
    botId: member.bot.id,
    name: member.bot.name,
    color: member.bot.color,
    avatarSet: resolveBotAvatarSet(member.bot.avatarSet),
  }));
}

export async function groupMentionPeople(
  db: Pick<Prisma.TransactionClient, "spaceMember">,
  actor: Actor,
  input: { text?: string; mentions?: MentionTargetInput[] },
) {
  if (
    !input.text?.includes("@") &&
    !input.mentions?.some((m) => typeof m !== "string" && m.kind === "person")
  )
    return [];
  const rows = await db.spaceMember.findMany({
    where: { spaceId: actor.spaceId },
    select: { userId: true, member: { select: { user: { select: { name: true } } } } },
  });
  return rows.map((row) => ({ userId: row.userId, name: row.member.user.name }));
}

export function groupSendTargets(
  members: Array<{ botId: string; name: string }>,
  input: { text?: string; mentions?: MentionTargetInput[] },
  replied: string | undefined,
  people: { userId: string; name: string }[] = [],
) {
  const { botMentionIds, personMentionIds } = splitMentionTargets(input.mentions);
  if (personMentionIds.some((id) => !people.some((person) => person.userId === id)))
    throw new IsolationError();
  return resolveGroupTargets(
    {
      text: input.text ?? "",
      members: members.map((member) => ({ id: member.botId, name: member.name })),
      people: people.map((person) => ({ id: person.userId, name: person.name })),
      explicitMentions: botMentionIds,
      explicitPeople: personMentionIds,
    },
    replied,
  );
}

/** The bot whose message a send replies to, if any. */
export async function replyParentBotId(
  prisma: Pick<PrismaClient, "message">,
  target: { threadId: string },
  input: { replyToMessageId?: string; replyQuotes?: Array<{ messageId: string }> },
): Promise<string | undefined> {
  const id = input.replyToMessageId ?? input.replyQuotes?.[0]?.messageId;
  if (!id) return undefined;
  const reply = await prisma.message.findFirst({
    where: { id, threadId: target.threadId, role: "bot" },
    select: { botId: true },
  });
  return reply?.botId ?? undefined;
}

// In a single-bot chat only a picked teammate redirects a send. Plain text can
// refer to a person while asking the bot a question.
export function botChatRecipients(
  target: { kind: "bot" | "devTask"; botId: string },
  { personMentionIds, botMentionIds }: ReturnType<typeof splitMentionTargets>,
) {
  if (target.kind === "devTask") return { alertUserIds: undefined, wakeBot: true };
  return {
    alertUserIds: personMentionIds.length ? personMentionIds : undefined,
    wakeBot: !personMentionIds.length || botMentionIds.includes(target.botId),
  };
}

export async function assertBotChatRecipients(
  tx: Prisma.TransactionClient,
  actor: Actor,
  target: Exclude<ThreadTarget, { kind: "group" }>,
  alertUserIds: string[],
) {
  if (target.bot.thread?.memberUserId !== null || target.bot.access === "selected")
    throw new IsolationError();
  const members = await tx.spaceMember.count({
    where: { spaceId: actor.spaceId, userId: { in: alertUserIds } },
  });
  if (members !== alertUserIds.length) throw new IsolationError();
}

export function sendTargetBotIds(
  target:
    | { kind: "bot" | "devTask"; botId: string }
    | { kind: "group"; members: Array<{ botId: string; name: string }> },
  input: { text?: string; mentions?: MentionTargetInput[] },
  replied?: string,
  people: { userId: string; name: string }[] = [],
): string[] {
  if (target.kind !== "group")
    return botChatRecipients(target, splitMentionTargets(input.mentions)).wakeBot
      ? [target.botId]
      : [];
  return groupSendTargets(target.members, input, replied, people).botIds;
}

type DevTaskAuthDb = Pick<PrismaClient, "spaceMember" | "spacePolicy" | "devTask" | "bot"> &
  Partial<Pick<PrismaClient, "botMember">>;

async function isAuthorizedDevTaskAccess(
  db: DevTaskAuthDb,
  actor: Pick<Actor, "spaceId" | "userId">,
  devTaskId: string,
  botId: string,
  options: { includeArchived?: boolean } = {},
): Promise<boolean> {
  const [membership, policy, task, botVisible] = await Promise.all([
    db.spaceMember.findUnique({
      where: { spaceId_userId: { spaceId: actor.spaceId, userId: actor.userId } },
      select: { userId: true },
    }),
    db.spacePolicy.findUnique({
      where: { spaceId: actor.spaceId },
      select: { allowDevWorkspaces: true },
    }),
    db.devTask.findFirst({
      where: {
        id: devTaskId,
        spaceId: actor.spaceId,
        ownerUserId: actor.userId,
        botId,
        executorKind: "native",
        thread: { devTaskBotId: botId, memberUserId: actor.userId },
        ...(options.includeArchived
          ? {}
          : { archivedAt: null, project: { archivedAt: null }, bot: { archivedAt: null } }),
      },
      select: { id: true },
    }),
    canViewBot(db, actor, botId),
  ]);
  return Boolean(membership && policy?.allowDevWorkspaces === true && task && botVisible);
}

export async function assertDevTaskTargetAuthorized(
  db: PrismaClient | Prisma.TransactionClient,
  actor: Actor,
  target: ThreadTarget,
): Promise<void> {
  if (
    target.kind === "devTask" &&
    !(await isAuthorizedDevTaskAccess(db, actor, target.devTaskId, target.botId))
  ) {
    throw new IsolationError();
  }
}

export function devTaskPinnedModel(target: ThreadTarget) {
  return target.kind === "devTask" && target.modelProvider && target.modelId
    ? {
        modelProvider: target.modelProvider,
        modelId: target.modelId,
        thinkingLevel: target.thinkingLevel ?? undefined,
        modelPinned: true as const,
      }
    : undefined;
}

export async function resolveThreadTarget(
  prisma: PrismaClient,
  actor: Actor,
  input: { botId?: string; groupId?: string; devTaskId?: string; sideThreadId?: string },
  options: { includeArchived?: boolean } = {},
): Promise<ThreadTarget> {
  const repos = createRepos(prisma);
  const groupRepos = createGroupRepos(prisma);
  if (input.botId) {
    const bot = await repos.getBot(actor, input.botId, options);
    if (!bot.thread) throw new IsolationError();
    if (input.sideThreadId) {
      const thread = await prisma.thread.findFirst({
        where: {
          id: input.sideThreadId,
          spaceId: actor.spaceId,
          memberUserId: actor.userId,
          sideChatOfMessage: { threadId: bot.thread.id },
        },
      });
      if (!thread) throw new IsolationError();
      return { kind: "bot", botId: bot.id, threadId: thread.id, bot: { ...bot, thread } };
    }
    return {
      kind: "bot",
      botId: bot.id,
      threadId: bot.thread.id,
      bot,
    };
  }
  if (input.devTaskId) {
    const [membership, policy] = await Promise.all([
      prisma.spaceMember.findUnique({
        where: { spaceId_userId: { spaceId: actor.spaceId, userId: actor.userId } },
        select: { userId: true },
      }),
      prisma.spacePolicy.findUnique({
        where: { spaceId: actor.spaceId },
        select: { allowDevWorkspaces: true },
      }),
    ]);
    if (!membership || !policy?.allowDevWorkspaces) throw new IsolationError();
    const devTask = await prisma.devTask.findFirst({
      where: {
        id: input.devTaskId,
        spaceId: actor.spaceId,
        ownerUserId: actor.userId,
        executorKind: "native",
        thread: { memberUserId: actor.userId },
        ...(options.includeArchived ? {} : { archivedAt: null, project: { archivedAt: null } }),
      },
      select: {
        id: true,
        projectId: true,
        title: true,
        botId: true,
        threadId: true,
        ownerUserId: true,
        modelProvider: true,
        modelId: true,
        thinkingLevel: true,
        thread: { select: { devTaskBotId: true } },
      },
    });
    if (!devTask || devTask.thread.devTaskBotId !== devTask.botId) throw new IsolationError();
    const bot = await repos.getBot(actor, devTask.botId, options);
    return {
      kind: "devTask",
      devTaskId: devTask.id,
      projectId: devTask.projectId,
      taskTitle: devTask.title,
      botId: bot.id,
      threadId: devTask.threadId,
      ownerUserId: devTask.ownerUserId,
      modelProvider: devTask.modelProvider,
      modelId: devTask.modelId,
      thinkingLevel: devTask.thinkingLevel,
      bot,
    };
  }
  if (input.groupId) {
    const group = await groupRepos.getGroupTarget(actor, input.groupId);
    if (!group.thread) throw new IsolationError();
    const members = group.members.map((member) => ({
      botId: member.bot.id,
      name: member.bot.name,
      color: member.bot.color,
      avatarSet: resolveBotAvatarSet(member.bot.avatarSet),
    }));
    return {
      kind: "group",
      groupId: group.id,
      threadId: group.thread.id,
      groupName: group.name,
      members,
      memberBotIds: members.map((member) => member.botId),
    };
  }
  throw new IsolationError();
}

export async function threadHead(prisma: PrismaClient, target: ThreadTarget) {
  const latest = await prisma.event.findFirst({
    where: { threadId: target.threadId },
    orderBy: { seq: "desc" },
    select: { seq: true },
  });
  return { threadId: target.threadId, cursor: latest?.seq ?? -1 };
}

export function canReadBotThread(
  prisma: PrismaClient,
  actor: Actor,
  target: Exclude<ThreadTarget, { kind: "group" }>,
) {
  return target.kind === "devTask"
    ? isAuthorizedDevTaskAccess(prisma, actor, target.devTaskId, target.botId)
    : canViewBot(prisma, actor, target.botId);
}

export function devTaskFollowUp(actor: Actor, target: ThreadTarget) {
  if (target.kind !== "devTask") return {};
  const { modelProvider, modelId, thinkingLevel } = target;
  return {
    ...(modelProvider && modelId ? { modelPin: { modelProvider, modelId, thinkingLevel } } : {}),
    claim: async (tx: Prisma.TransactionClient) => {
      await assertDevTaskTargetAuthorized(tx, actor, target);
      return true;
    },
  };
}
