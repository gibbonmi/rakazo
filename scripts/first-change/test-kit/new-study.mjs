#!/usr/bin/env node
// The folder must sit outside every Git work tree, so filled sheets never land in a repository.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const TEMPLATES = fileURLToPath(new URL("../../../docs/first-change-test/", import.meta.url));
const FILES = ["sheet.csv", "stalls.csv", "pauses.csv", "assists.md"];

/** The Git work tree that holds `target`, or null. `target` need not exist yet. */
export function workTreeHolding(target) {
  let dir = target;
  while (!existsSync(dir)) dir = path.dirname(dir);
  const result = spawnSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], {
    encoding: "utf8",
  });
  return result.status === 0 ? result.stdout.trim() : null;
}

/** Copies the templates into `target` and returns the paths written. */
export function newStudy(target) {
  const workTree = workTreeHolding(target);
  if (workTree)
    throw new Error(
      `${target} is inside the Git work tree ${workTree}. Pick a folder outside every repository.`,
    );
  const written = FILES.map((file) => path.join(target, file));
  const existing = written.filter((file) => existsSync(file));
  if (existing.length)
    throw new Error(`${existing.join(" and ")} already exist. Nothing was copied.`);
  mkdirSync(target, { recursive: true });
  for (const file of FILES) copyFileSync(path.join(TEMPLATES, file), path.join(target, file));
  return written;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [target, ...extra] = process.argv.slice(2);
  if (!target || extra.length) {
    process.stderr.write("Usage: new-study.mjs <folder>\n");
    process.exit(2);
  }
  try {
    for (const file of newStudy(path.resolve(target))) process.stdout.write(`Wrote ${file}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
}
