import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { newStudy } from "./new-study.mjs";

const templates = new URL("../../../docs/first-change-test/", import.meta.url);

function withDir(run) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "first-change-study-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a study folder inside a Git work tree is refused and nothing is written", () => {
  withDir((dir) => {
    execFileSync("git", ["init", "--quiet", dir], {
      env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    });
    const target = path.join(dir, "notes", "study");
    assert.throws(
      () => newStudy(target),
      new RegExp(
        `is inside the Git work tree ${dir}\\. Pick a folder outside every repository\\.$`,
      ),
    );
    assert.equal(existsSync(path.join(dir, "notes")), false);
  });
});

test("outside a work tree it copies the templates once and never overwrites", () => {
  withDir((dir) => {
    const target = path.join(dir, "study");
    newStudy(target);
    for (const file of ["sheet.csv", "stalls.csv", "pauses.csv", "assists.md"])
      assert.equal(
        readFileSync(path.join(target, file), "utf8"),
        readFileSync(new URL(file, templates), "utf8"),
      );
    assert.throws(() => newStudy(target), /already exist\. Nothing was copied\.$/);
  });
});
