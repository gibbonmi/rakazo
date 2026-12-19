import { useSyncExternalStore } from "react";

/** Why the last thing asked of each task was refused. It outlives the screen that asked. */
const refusals = new Map<string, string>();
const listeners = new Set<() => void>();

/** A refusal about the change is shown with the change, not in the thread. */
export function reviewRefusal(taskId: string): string {
  return `review:${taskId}`;
}

export function setRefusal(taskId: string, reason: string | null): void {
  if (reason === null) refusals.delete(taskId);
  else refusals.set(taskId, reason);
  for (const listener of listeners) listener();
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
