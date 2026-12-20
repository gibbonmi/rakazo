import type { PrismaClient } from "@rakazo/db";
import { heldLeases } from "@rakazo/db";

export function taskWriterLeaseKey(taskId: string): string {
  return `dev-task-writer:${taskId}`;
}

export async function activeTaskWriters(
  prisma: PrismaClient,
  taskIds: readonly string[],
): Promise<Set<string>> {
  const held = await heldLeases(prisma, taskIds.map(taskWriterLeaseKey));
  return new Set(taskIds.filter((taskId) => held.has(taskWriterLeaseKey(taskId))));
}

export async function isTaskWriterActive(prisma: PrismaClient, taskId: string) {
  return (await activeTaskWriters(prisma, [taskId])).has(taskId);
}
