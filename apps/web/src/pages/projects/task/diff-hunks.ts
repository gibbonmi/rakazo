import type { DevDiffLine } from "@rakazo/contracts";
import { parseDevDiffLines } from "@rakazo/contracts";

export function diffHunks(patch: string): { header: string; lines: DevDiffLine[] }[] {
  return patch
    .split(/^(?=@@ )/m)
    .filter((chunk) => chunk.startsWith("@@ "))
    .map((chunk) => ({ header: chunk.split("\n", 1)[0]!, lines: parseDevDiffLines(chunk) }));
}

export function diffNotes(patch: string): string[] {
  const notes: string[] = [];
  for (const line of patch.split("\n")) {
    if (!line || line.startsWith("diff --git ") || line.startsWith("index ")) continue;
    notes.push(line);
    if (line === "GIT binary patch") break;
  }
  return notes;
}
