import { useSyncExternalStore } from "react";

const refusals = new Map<string, string>();
const revisions = new Map<string, number>();
const listeners = new Set<() => void>();

export function reviewRefusal(taskId: string): string {
  return `review:${taskId}`;
}

export function refusalRevision(taskId: string): number {
  return revisions.get(taskId) ?? 0;
}

export function setRefusal(taskId: string, reason: string | null): void {
  if (reason === null) {
    refusals.delete(taskId);
  } else {
    refusals.set(taskId, reason);
    revisions.set(taskId, refusalRevision(taskId) + 1);
  }
  for (const listener of listeners) listener();
}

export function setRefusalIfCurrent(
  taskId: string,
  expectedRevision: number,
  reason: string,
): number | null {
  if (refusalRevision(taskId) !== expectedRevision) return null;
  setRefusal(taskId, reason);
  return refusalRevision(taskId);
}

export function clearRefusalIfCurrent(taskId: string, expectedRevision: number): void {
  if (refusalRevision(taskId) === expectedRevision && refusals.has(taskId)) {
    setRefusal(taskId, null);
  }
}

export function clearRefusals(): void {
  refusals.clear();
  revisions.clear();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export function useRefusal(taskId: string): string | null {
  return useSyncExternalStore(subscribe, () => refusals.get(taskId) ?? null);
}
