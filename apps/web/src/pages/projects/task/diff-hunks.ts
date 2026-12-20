import type { DevDiffLine } from "@rakazo/contracts";
import { parseDevDiffLines } from "@rakazo/contracts";

export function diffHunks(patch: string): { header: string; lines: DevDiffLine[] }[] {
  return patch
    .split(/^(?=@@ )/m)
    .filter((chunk) => chunk.startsWith("@@ "))
    .map((chunk) => ({ header: chunk.split("\n", 1)[0]!, lines: parseDevDiffLines(chunk) }));
}
