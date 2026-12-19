const TITLE_LENGTH = 80;

/**
 * A task's title: the first line of what was asked, cut after a word to 80 characters, or at 80
 * when a single word runs past them.
 */
export function taskTitle(message: string): string {
  const [line = ""] = message.trim().split("\n");
  const characters = Array.from(line.trim());
  if (characters.length <= TITLE_LENGTH) return characters.join("");
  const cut = characters.slice(0, TITLE_LENGTH + 1).join("");
  const lastSpace = cut.lastIndexOf(" ");
  return lastSpace > 0
    ? cut.slice(0, lastSpace).trimEnd()
    : characters.slice(0, TITLE_LENGTH).join("");
}
