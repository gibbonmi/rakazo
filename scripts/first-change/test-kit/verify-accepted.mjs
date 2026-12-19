#!/usr/bin/env node
// Judged commits are written from Git's object store as raw bytes: no index, no checkout, so no
// filter, attribute, export rule or hook of the copy changes what is judged.
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { deserialize } from "node:v8";
import { VARIANTS } from "./make-practice-repo.mjs";
import {
  inputsFor,
  PRACTICE,
  referenceOutcomes,
  sameOutcome,
  shown,
} from "./practice-reference.mjs";

export const EXIT = { accepted: 0, changed: 3, nothing: 4, error: 2 };
const CHECK_TIMEOUT_MS = 10_000;
// The answers come back on descriptor 3, so the library's own output cannot change them.
const ANSWER_FD = 3;

const RUNNER = `
import { readFileSync, writeSync } from "node:fs";
import { serialize } from "node:v8";
import { pathToFileURL } from "node:url";
const inputs = JSON.parse(readFileSync(0, "utf8"));
let library = {};
try {
  library = await import(pathToFileURL(process.cwd() + "/src/index.js").href);
} catch {}
const outcome = (id, args) => {
  try {
    const value = library[id](...args);
    serialize(value);
    return [true, value];
  } catch {
    return [false];
  }
};
const answers = {};
for (const [id, list] of Object.entries(inputs)) answers[id] = list.map((args) => outcome(id, args));
writeSync(${ANSWER_FD}, serialize(answers));
`;

// Git reads no user or system configuration, no variable that points it at another repository,
// and no replacement object that would make one commit read as another.
const GIT_ENV = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_NO_REPLACE_OBJECTS: "1",
};

function git(repository, args, options = {}) {
  return execFileSync("git", ["-C", repository, ...args], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
    env: GIT_ENV,
    ...options,
  });
}

function lines(text) {
  return text.split("\n").filter(Boolean);
}

export function candidateOutcomes(dir, inputs) {
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", RUNNER], {
    cwd: dir,
    input: JSON.stringify(inputs),
    timeout: CHECK_TIMEOUT_MS,
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["pipe", "ignore", "ignore", "pipe"],
    env: { PATH: process.env.PATH ?? "" },
  });
  if (result.error && result.error.code !== "ETIMEDOUT")
    throw new Error(`could not run Node for the check: ${result.error.message}`);
  try {
    return result.status === 0 ? deserialize(result.output[ANSWER_FD]) : null;
  } catch {
    return null;
  }
}

/** The faults whose function agrees with the reference on every input its README lists. */
export function faultsFixedIn(dir, faults) {
  const inputs = Object.fromEntries(faults.map((fault) => [fault.id, inputsFor(fault.id)]));
  const answers = candidateOutcomes(dir, inputs);
  if (!answers) return [];
  return faults
    .map((fault) => fault.id)
    .filter((id) =>
      referenceOutcomes(id).every((expected, index) =>
        sameOutcome(answers[id]?.[index] ?? [false], expected),
      ),
    );
}

function withTemporaryDir(run) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "first-change-check-"));
  try {
    return run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const KINDS = { 120000: "a symbolic link", 160000: "a submodule" };

/** A non-regular entry under src/ is an error: the library would not be what the commit holds. */
function writeTree(repository, tree, dir) {
  const entries = git(repository, ["ls-tree", "-r", "-z", "--full-tree", tree])
    .split("\0")
    .filter(Boolean)
    .map((entry) => {
      const tab = entry.indexOf("\t");
      const [mode, , object] = entry.slice(0, tab).split(" ");
      return { mode, object, file: entry.slice(tab + 1) };
    });
  const files = [];
  for (const { mode, object, file } of entries) {
    const target = path.resolve(dir, file);
    if (!target.startsWith(`${dir}${path.sep}`))
      throw new Error(`${file} in tree ${tree.slice(0, 9)} is not a path inside the repository`);
    if (mode === "100644" || mode === "100755") files.push({ object, target });
    else if (file.startsWith("src/"))
      throw new Error(
        `${file} in tree ${tree.slice(0, 9)} is ${KINDS[mode] ?? `an entry of mode ${mode}`}, not a regular file`,
      );
  }
  if (files.length === 0) return;
  const batch = git(repository, ["cat-file", "--batch"], {
    encoding: null,
    input: Buffer.from(`${files.map((entry) => entry.object).join("\n")}\n`),
  });
  let at = 0;
  for (const { object, target } of files) {
    const newline = batch.indexOf(10, at);
    const [id, type, size] = batch.subarray(at, newline).toString("utf8").split(" ");
    if (id !== object || type !== "blob")
      throw new Error(`git cat-file gave ${id} ${type} for ${object}`);
    const start = newline + 1;
    const end = start + Number(size);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, batch.subarray(start, end));
    at = end + 1;
  }
}

function faultsFixedInTree(repository, tree, faults) {
  return withTemporaryDir((dir) => {
    writeTree(repository, tree, dir);
    return faultsFixedIn(dir, faults);
  });
}

function variantOf(repository) {
  const found = Object.entries(VARIANTS).filter(
    ([, variant]) =>
      spawnSync("git", ["-C", repository, "cat-file", "-e", `${variant.seed}^{commit}`], {
        env: GIT_ENV,
      }).status === 0,
  );
  if (found.length !== 1)
    throw new Error(`${repository} is not a practice copy: it holds no practice seed commit`);
  const [name, variant] = found[0];
  return { name, ...variant };
}

function clockTime(unixSeconds) {
  return new Date(unixSeconds * 1000).toTimeString().slice(0, 8);
}

function describe(variant, { id, stated }) {
  const expected = PRACTICE[id].reference(...structuredClone(stated));
  return `${variant.name}/${id}: ${id}(${stated.map(shown).join(", ")}) returns ${shown(expected)}`;
}

function worktreeFolders(repository) {
  return git(repository, ["worktree", "list", "--porcelain", "-z"])
    .split("\0")
    .filter((field) => field.startsWith("worktree "))
    .map((field) => field.slice("worktree ".length))
    .filter((dir) => existsSync(dir));
}

export function verifyAccepted(repository) {
  try {
    git(repository, ["rev-parse", "--git-dir"]);
  } catch {
    throw new Error(`${repository} is not a Git repository`);
  }
  const variant = variantOf(repository);
  const fixedByTree = new Map();
  const fixedAt = (commit) => {
    const tree = git(repository, [
      "rev-parse",
      "--verify",
      "--end-of-options",
      `${commit}^{tree}`,
    ]).trim();
    if (!fixedByTree.has(tree))
      fixedByTree.set(tree, faultsFixedInTree(repository, tree, variant.faults));
    return fixedByTree.get(tree);
  };

  const accepted = [];
  const unfixedBranches = [];
  // Full ref names, and revisions apart from paths, so no branch name can be read as a file.
  for (const ref of lines(git(repository, ["for-each-ref", "--format=%(refname)", "refs/heads"]))) {
    const branch = ref.slice("refs/heads/".length);
    const commits = lines(
      git(repository, ["rev-list", "--reverse", "--timestamp", ref, "--not", variant.seed, "--"]),
    ).map((entry) => {
      const [time, commit] = entry.split(" ");
      return { time: Number(time), commit };
    });
    if (commits.length === 0) continue;
    const fixedAtTip = fixedAt(commits.at(-1).commit);
    if (fixedAtTip.length === 0) unfixedBranches.push({ branch, count: commits.length });
    for (const id of fixedAtTip) {
      const first = commits.find(({ commit }) => fixedAt(commit).includes(id));
      accepted.push({ branch, fault: variant.faults.find((fault) => fault.id === id), ...first });
    }
  }
  if (accepted.length > 0) {
    accepted.sort((a, b) => a.time - b.time || a.branch.localeCompare(b.branch));
    const [first, ...others] = accepted;
    const also = others.length
      ? `; also ${others.map((entry) => `${entry.branch} (${variant.name}/${entry.fault.id})`).join(", ")}`
      : "";
    return {
      state: "accepted",
      line: `accepted: ${first.branch} fixes ${describe(variant, first.fault)}; first fixed in ${first.commit.slice(0, 9)} at ${clockTime(first.time)}${also}`,
    };
  }

  for (const worktree of worktreeFolders(repository)) {
    const fixed = withTemporaryDir((dir) => {
      cpSync(worktree, dir, {
        recursive: true,
        filter: (source) => ![".git", "node_modules"].includes(path.basename(source)),
      });
      return faultsFixedIn(dir, variant.faults);
    });
    if (fixed.length > 0) {
      const fault = variant.faults.find((entry) => entry.id === fixed[0]);
      return {
        state: "changed",
        line: `changed: the working tree at ${worktree} fixes ${describe(variant, fault)}, but no branch holds that fix`,
      };
    }
  }
  if (unfixedBranches.length > 0) {
    const where = unfixedBranches
      .map(({ branch, count }) => `${count} commit${count === 1 ? "" : "s"} on ${branch}`)
      .join(", ");
    return {
      state: "changed",
      line: `changed: ${where} after the seed, and no branch fixes a fault`,
    };
  }
  const edited = lines(
    git(repository, [
      "-c",
      "core.fsmonitor=false",
      "status",
      "--porcelain=v1",
      "--untracked-files=all",
    ]),
  );
  const edits = edited.length
    ? `; ${edited.length} path${edited.length === 1 ? "" : "s"} edited in the working tree fix nothing`
    : "";
  return {
    state: "nothing",
    line: `nothing: no commit after the seed and no fix in a working tree${edits}`,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [repository, ...extra] = process.argv.slice(2);
  if (!repository || extra.length) {
    process.stderr.write("verifier error: usage: verify-accepted.mjs <practice-copy>\n");
    process.exit(EXIT.error);
  }
  try {
    const { state, line } = verifyAccepted(path.resolve(repository));
    process.stdout.write(`${line}\n`);
    process.exit(EXIT[state]);
  } catch (error) {
    process.stderr.write(`verifier error: ${error.message.trim()}\n`);
    process.exit(EXIT.error);
  }
}
