const CURRENT_SENTENCES = {
  "files-unread":
    "Rakazo could not read the workspace files, so it cannot tell whether they changed. The next read compares them again.",
  "files-unread-pass-hidden":
    "Rakazo could not read the workspace files, so it cannot tell whether they changed. The next read compares them again. If they still match, the passed checks count again.",
};

export type UnreadReason = keyof typeof CURRENT_SENTENCES;

const SENTENCES_IN_OLD_ROWS = new Map<string, UnreadReason>([
  [
    "Rakazo could not read the workspace files, so it cannot tell whether they changed. The next read compares them again.",
    "files-unread",
  ],
  [
    "Rakazo could not read the workspace files, so it cannot tell whether they changed. The next read compares them again. If they still match, the passed checks count again.",
    "files-unread-pass-hidden",
  ],
]);

function isUnreadReason(savedReason: string): savedReason is UnreadReason {
  return Object.hasOwn(CURRENT_SENTENCES, savedReason);
}

export function readUnreadReason(savedReason: string | null): UnreadReason | null {
  if (savedReason === null) return null;
  return isUnreadReason(savedReason)
    ? savedReason
    : (SENTENCES_IN_OLD_ROWS.get(savedReason) ?? null);
}

export function interruptionSentence(savedReason: string | null): string | null {
  const unread = readUnreadReason(savedReason);
  return unread ? CURRENT_SENTENCES[unread] : savedReason;
}
