import type { DevDiffLine } from "@rakazo/contracts";
import { parseDevDiffLines } from "@rakazo/contracts";

/** The shared line parser drops hunk headers, so split first: a gap between hunks has to show. */
export function diffHunks(patch: string): { header: string; lines: DevDiffLine[] }[] {
  return patch
    .split(/^(?=@@ )/m)
    .filter((chunk) => chunk.startsWith("@@ "))
    .map((chunk) => ({ header: chunk.split("\n", 1)[0]!, lines: parseDevDiffLines(chunk) }));
}
