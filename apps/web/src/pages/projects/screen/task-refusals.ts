import { useSyncExternalStore } from "react";

const refusals = new Map<string, string>();
const listeners = new Set<() => void>();

export function reviewRefusal(taskId: string): string {
  return `review:${taskId}`;
}

export function setRefusal(taskId: string, reason: string | null): void {
  if (reason === null) refusals.delete(taskId);
  else refusals.set(taskId, reason);
  for (const listener of listeners) listener();
}

export function clearRefusalIf(taskId: string, expected: string): void {
  if (refusals.get(taskId) === expected) setRefusal(taskId, null);
}

export function clearRefusals(): void {
  refusals.clear();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export function useRefusal(taskId: string): string | null {
  return useSyncExternalStore(subscribe, () => refusals.get(taskId) ?? null);
}
