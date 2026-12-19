import assert from "node:assert/strict";
import { test } from "node:test";
import { count } from "./ratchets/ui/no-bare-primary-mark.mjs";

test("a purple fill that marks a state needs the ring colour beside it", () => {
  const source = [
    '<span className={current ? "bg-primary text-primary-foreground" : "bg-muted"} />',
    '<span className={current ? "bg-primary text-primary-foreground ring-1 ring-ring" : ""} />',
    '<Tab className="data-selected:bg-primary" />',
    '<Tab className="data-selected:border-ring data-selected:bg-primary" />',
    '<Button className="hover:bg-primary-hover disabled:bg-primary-disabled bg-primary/10" />',
    ".choice:has(input:checked) { border-color: var(--primary); }",
    "input { accent-color: var(--ring); }",
    "--color-primary: var(--primary);",
  ].join("\n");
  assert.deepEqual(
    count(source).map((hit) => hit.line),
    [1, 3, 6],
  );
});
