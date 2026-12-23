const PLAN_GO_AHEAD = /^continue:(approve:[A-Za-z0-9:-]+?)(?::after:(\d{1,9}))?$/;

export function planGoAheadNonce(writeGrantKey: string, seenSeq?: number | null): string {
  const first = `continue:${writeGrantKey}`;
  return (seenSeq ?? -1) < 0 ? first : `${first}:after:${seenSeq}`;
}

export function readPlanGoAheadNonce(
  clientNonce: string | null | undefined,
): { grantKey: string; seenSeq: number } | null {
  const [, grantKey, seenSeq] = PLAN_GO_AHEAD.exec(clientNonce ?? "") ?? [];
  return grantKey ? { grantKey, seenSeq: Number(seenSeq ?? -1) } : null;
}
