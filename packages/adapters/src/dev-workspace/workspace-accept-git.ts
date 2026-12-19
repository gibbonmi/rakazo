// Git writes into the person's own repository: new objects and branches under rakazo/.
// Their HEAD, index, working tree and other refs are never written.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { ClientError } from "@rakazo/core";
import { execGit } from "./workspace-git.js";
import { safeGitArgs, safeGitEnv } from "./workspace-security.js";

const execFileAsync = promisify(execFile);

const BRANCH_NAMESPACE = "refs/heads/rakazo";
const MAX_BRANCH_NAMES = 20;
const MAX_BLOB_BYTES = 64 * 1024 * 1024;

/** Who an accepted commit is by. The reserved domain keeps personal data out of history. */
function acceptedCommitIdentity(botName: string): { name: string; email: string } {
  // Git refuses a name made of punctuation only.
  const name = /[\p{L}\p{N}]/u.test(botName) ? botName : "Rakazo agent";
  return { name, email: "bot@rakazo.invalid" };
}

// Git 2.54 also runs hooks defined in config (hook.<name>.command), which core.hooksPath does not
// reach. Each one is turned off by name, through environment config so that any name survives.
export async function configHooksOffEnv(repoPath: string): Promise<Record<string, string>> {
  const pattern = "^hook\\..*\\.(command|event)$";
  const listed = await execGit(repoPath, [
    "config",
    "-z",
    "--name-only",
    "--get-regexp",
    pattern,
  ]).catch((error: { code?: unknown }) => {
    if (error.code === 1) return { stdout: "" }; // Nothing matched.
    throw error;
  });
  const keys = listed.stdout.split("\0").filter(Boolean);
  const names = [...new Set(keys.map((key) => key.slice("hook.".length, key.lastIndexOf("."))))];
  const env: Record<string, string> = { GIT_CONFIG_COUNT: String(names.length) };
  for (const [index, name] of names.entries()) {
    env[`GIT_CONFIG_KEY_${index}`] = `hook.${name}.enabled`;
    env[`GIT_CONFIG_VALUE_${index}`] = "false";
  }
  return env;
}

function notReproducible(): ClientError {
  return new ClientError(
    "CONFLICT",
    "This change cannot be rebuilt exactly from its saved diff, so nothing was accepted. Binary files and converted line endings are not supported: ask for the change to be made without them.",
  );
}

/** buildTempIndexSnapshot's digest, read from the blobs of `tree` instead of worktree files. */
async function digestTree(repoPath: string, baseCommit: string, tree: string): Promise<string> {
  const { stdout } = await execGit(repoPath, [
    "diff-tree",
    "-r",
    "-z",
    "--no-renames",
    baseCommit,
    tree,
  ]);
  // Records alternate ":<old mode> <new mode> <old id> <new id> <status>" and the path.
  const fields = stdout.split("\0");
  const changes = new Map<string, { mode: string; oid: string }>();
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const [, mode, , oid] = fields[index]!.split(" ");
    changes.set(fields[index + 1]!, { mode: mode!, oid: oid! });
  }

  const hash = createHash("sha256");
  hash.update(`base:${baseCommit}\n`);
  for (const relPath of [...changes.keys()].sort()) {
    const { mode, oid } = changes.get(relPath)!;
    const isFile = mode === "100644" || mode === "100755";
    if (!isFile && mode !== "120000") {
      hash.update(`deleted:${relPath}\n`);
      continue;
    }
    const { stdout: bytes } = await execFileAsync(
      "git",
      safeGitArgs(repoPath, ["cat-file", "blob", oid]),
      { env: safeGitEnv(), encoding: "buffer", timeout: 20_000, maxBuffer: MAX_BLOB_BYTES },
    );
    const contentHash = createHash("sha256").update(bytes).digest("hex");
    hash.update(`${isFile ? "present" : "symlink"}:${relPath}:${contentHash}\n`);
  }
  return hash.digest("hex");
}

/**
 * One commit on the candidate's base holding the candidate's tree, rebuilt from its saved diff.
 * The same input always gives the same commit id.
 */
export async function buildAcceptedCommit(input: {
  repoPath: string;
  baseCommit: string;
  patchText: string;
  treeDigest: string;
  /** The tree captured from the workspace that was reviewed; null for older candidates. */
  treeId: string | null;
  title: string;
  botName: string;
  createdAt: Date;
}): Promise<string> {
  if (!input.patchText) {
    throw new ClientError(
      "CONFLICT",
      "This change has no file differences, so there is nothing to accept.",
    );
  }
  if (!input.treeId) {
    throw new ClientError(
      "CONFLICT",
      "This change was saved by an older version of Rakazo, which did not record its exact files, so it cannot be accepted. Ask for the change to be made again, then accept it.",
    );
  }
  const scratch = mkdtempSync(path.join(os.tmpdir(), "rakazo-dev-accept-"));
  try {
    const patchFile = path.join(scratch, "candidate.patch");
    writeFileSync(patchFile, input.patchText, "utf8");
    const extraEnv = {
      ...(await configHooksOffEnv(input.repoPath)),
      GIT_INDEX_FILE: path.join(scratch, "index"),
    };
    await execGit(input.repoPath, ["read-tree", input.baseCommit], { extraEnv });
    await execGit(input.repoPath, ["apply", "--cached", "--whitespace=nowarn", patchFile], {
      extraEnv,
    }).catch((error: { code?: unknown }) => {
      // A numeric code is Git's own refusal; anything else is a fault to report as one.
      throw typeof error.code === "number" ? notReproducible() : error;
    });
    const { stdout: treeOutput } = await execGit(input.repoPath, ["write-tree"], { extraEnv });
    const tree = treeOutput.trim();
    if (
      tree !== input.treeId ||
      (await digestTree(input.repoPath, input.baseCommit, tree)) !== input.treeDigest
    ) {
      throw notReproducible();
    }

    const identity = acceptedCommitIdentity(input.botName);
    const date = `@${Math.floor(input.createdAt.getTime() / 1000)} +0000`;
    const subject = input.title.replace(/\s+/g, " ").trim();
    const { stdout: commit } = await execGit(
      input.repoPath,
      ["commit-tree", "--no-gpg-sign", tree, "-p", input.baseCommit, "-m", subject],
      {
        extraEnv: {
          GIT_AUTHOR_NAME: identity.name,
          GIT_AUTHOR_EMAIL: identity.email,
          GIT_AUTHOR_DATE: date,
          GIT_COMMITTER_NAME: identity.name,
          GIT_COMMITTER_EMAIL: identity.email,
          GIT_COMMITTER_DATE: date,
        },
      },
    );
    return commit.trim();
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function readRakazoRefs(repoPath: string) {
  const { stdout } = await execGit(repoPath, [
    "for-each-ref",
    "--format=%(refname) %(objectname) %(symref)",
    BRANCH_NAMESPACE,
  ]);
  return new Map(
    stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [name, commit, symref] = line.split(" ");
        return [name!, { commit: commit!, symbolic: Boolean(symref) }];
      }),
  );
}

/** Points a new rakazo/ branch at `commit`, or adopts one that already does. Never overwrites. */
export async function createAcceptedBranch(input: {
  repoPath: string;
  slug: string;
  commit: string;
  botName: string;
}): Promise<string> {
  const first = `${BRANCH_NAMESPACE}/${input.slug}`;
  const names = Array.from({ length: MAX_BRANCH_NAMES }, (_, index) =>
    index === 0 ? first : `${first}-${index + 1}`,
  );
  const refs = await readRakazoRefs(input.repoPath);
  // A retry after a crash finds the branch made but never recorded.
  const adopted = names.find((name) => {
    const ref = refs.get(name);
    return ref?.commit === input.commit && !ref.symbolic;
  });
  if (adopted) return adopted;

  // The reflog records a committer, which would otherwise be guessed from the machine.
  const identity = acceptedCommitIdentity(input.botName);
  const extraEnv = {
    ...(await configHooksOffEnv(input.repoPath)),
    GIT_COMMITTER_NAME: identity.name,
    GIT_COMMITTER_EMAIL: identity.email,
  };
  const absent = "0".repeat(input.commit.length);
  let cause: unknown;
  for (const name of names) {
    if (refs.has(name)) continue;
    await execGit(input.repoPath, ["check-ref-format", name]);
    try {
      await execGit(input.repoPath, ["update-ref", "--no-deref", name, input.commit, absent], {
        extraEnv,
      });
      return name;
    } catch (error) {
      // Taken meanwhile, or another branch sits below this name: try the next one.
      cause = error;
    }
  }
  throw new ClientError(
    "CONFLICT",
    refs.has(BRANCH_NAMESPACE)
      ? 'A branch named "rakazo" stops new rakazo/ branches. Rename it, then accept again.'
      : "Could not create a rakazo/ branch for this change. Delete or rename old rakazo/ branches, then accept again.",
    undefined,
    { cause },
  );
}

/** Deletes `ref` only while it still points at `commit` and no checkout is on it. */
export async function deleteAcceptedBranch(input: {
  repoPath: string;
  ref: string;
  commit: string;
}): Promise<void> {
  const branch = input.ref.replace("refs/heads/", "");
  const moved = () =>
    new ClientError(
      "CONFLICT",
      `Branch "${branch}" has moved since it was accepted, so it was left in place. Delete it yourself if you no longer want it, then undo again.`,
    );
  const found = (await readRakazoRefs(input.repoPath)).get(input.ref);
  if (!found) return;
  if (found.symbolic || found.commit !== input.commit) throw moved();

  const { stdout } = await execGit(input.repoPath, ["worktree", "list", "--porcelain"]);
  if (stdout.split("\n").includes(`branch ${input.ref}`)) {
    throw new ClientError(
      "CONFLICT",
      `Branch "${branch}" is checked out. Switch that checkout to another branch, then undo again.`,
    );
  }
  try {
    await execGit(input.repoPath, ["update-ref", "--no-deref", "-d", input.ref, input.commit], {
      extraEnv: await configHooksOffEnv(input.repoPath),
    });
  } catch (error) {
    const current = (await readRakazoRefs(input.repoPath)).get(input.ref);
    if (!current) return;
    if (current.commit !== input.commit) throw moved();
    throw error;
  }
}
