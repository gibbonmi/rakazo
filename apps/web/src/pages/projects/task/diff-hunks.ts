import type { DevDiffLine } from "@rakazo/contracts";
import { parseDevDiffLines } from "@rakazo/contracts";

export function diffHunks(patch: string): { header: string; lines: DevDiffLine[] }[] {
  // With the m flag, ^ would also match after a carriage return inside a file's text.
  return patch
    .split(/\n(?=@@ )/)
    .filter((chunk) => chunk.startsWith("@@ "))
    .map((chunk) => ({ header: chunk.split("\n", 1)[0]!, lines: parseDevDiffLines(chunk) }));
}

// Every new file names a mode, so only an executable one is worth a note above its lines.
const EXECUTABLE_BIT = /^(old mode|new mode|new file mode 100755)/;

export function diffNotes(patch: string): string[] {
  const notes: string[] = [];
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@ ")) return notes.filter((note) => EXECUTABLE_BIT.test(note));
    if (!line || line.startsWith("diff --git ") || line.startsWith("index ")) continue;
    notes.push(line);
    if (line === "GIT binary patch") break;
  }
  return notes;
}
