import { describe, expect, it } from "vitest";
import { diffHunks } from "./diff-hunks";

describe("diffHunks", () => {
  it("keeps every line of a hunk when one holds a carriage return and then @@", () => {
    const patch = `diff --git a/run.sh b/run.sh
--- a/run.sh
+++ b/run.sh
@@ -1 +1,2 @@
 echo one\r@@ step
+echo two
@@ -8 +9 @@
-echo eight
+echo nine
`;

    expect(diffHunks(patch).map((hunk) => hunk.lines.map((line) => line.raw))).toEqual([
      [" echo one\r@@ step", "+echo two"],
      ["-echo eight", "+echo nine"],
    ]);
  });
});
