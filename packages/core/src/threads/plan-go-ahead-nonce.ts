/**
 * clientNonce of the message that starts work on an approved plan: `continue:` and the write
 * grant's operationKey. Every client that approves a plan sends this same key, so its shape is
 * fixed. A later Continue adds `:after:` and the newest message seq its sender had seen, which
 * tells a new decision from a repeat whose reply was lost.
 */
const PLAN_GO_AHEAD = /^continue:(approve:[A-Za-z0-9:-]+?)(?::after:(\d{1,9}))?$/;

/** Without a seq, the sender has seen no message, so any go-ahead for the approval is new to it. */
export function planGoAheadNonce(writeGrantKey: string, seenSeq?: number | null): string {
  const first = `continue:${writeGrantKey}`;
  return (seenSeq ?? -1) < 0 ? first : `${first}:after:${seenSeq}`;
}

/** Null for any other message. `seenSeq` is -1 when the sender had seen none: seq starts at 0. */
export function readPlanGoAheadNonce(
  clientNonce: string | null | undefined,
): { grantKey: string; seenSeq: number } | null {
  const [, grantKey, seenSeq] = PLAN_GO_AHEAD.exec(clientNonce ?? "") ?? [];
  return grantKey ? { grantKey, seenSeq: Number(seenSeq ?? -1) } : null;
}
