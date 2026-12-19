import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { EXAMPLE_ROWS } from "../first-change/test-kit/example-rows.test-support.mjs";
import {
  PAUSE_COLUMNS,
  SHEET_COLUMNS,
  STALL_COLUMNS,
} from "../first-change/test-kit/summarise.mjs";

// The repository is public: no results file may sit beside the templates.
const KIT_DOCS = fileURLToPath(new URL("../../docs/first-change-test/", import.meta.url));
const TEMPLATES = {
  "sheet.csv": `${SHEET_COLUMNS.join(",")}\n${EXAMPLE_ROWS.sheet}\n`,
  "stalls.csv": `${STALL_COLUMNS.join(",")}\n${EXAMPLE_ROWS.stalls}\n`,
  "pauses.csv": `${PAUSE_COLUMNS.join(",")}\n${EXAMPLE_ROWS.pauses}\n`,
};

function templateProblems(dir) {
  const problems = [];
  for (const [file, expected] of Object.entries(TEMPLATES)) {
    let text = null;
    try {
      text = readFileSync(path.join(dir, file), "utf8");
    } catch {}
    if (text !== expected)
      problems.push(
        `${file} must hold only its header and the example row. Keep study data in the folder new-study.mjs made.`,
      );
  }
  for (const entry of readdirSync(dir, { recursive: true })) {
    if (entry.toLowerCase().endsWith(".csv") && !(entry in TEMPLATES))
      problems.push(
        `${entry} is a results file. Move it to the folder new-study.mjs made, outside the repository.`,
      );
  }
  return problems;
}

test("the first-change templates hold no study data and nothing sits beside them", () => {
  const problems = templateProblems(KIT_DOCS);
  assert.deepEqual(problems, [], problems.join("\n"));
});

test("an edited template and a stray results file are caught", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "first-change-templates-"));
  try {
    for (const [file, text] of Object.entries(TEMPLATES)) writeFileSync(path.join(dir, file), text);
    assert.deepEqual(templateProblems(dir), []);
    writeFileSync(path.join(dir, "sheet.csv"), `${TEMPLATES["sheet.csv"]}P1,new\n`);
    mkdirSync(path.join(dir, "day-1"));
    writeFileSync(path.join(dir, "day-1", "Results.CSV"), "P1\n");
    assert.deepEqual(templateProblems(dir), [
      "sheet.csv must hold only its header and the example row. Keep study data in the folder new-study.mjs made.",
      `${path.join("day-1", "Results.CSV")} is a results file. Move it to the folder new-study.mjs made, outside the repository.`,
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
