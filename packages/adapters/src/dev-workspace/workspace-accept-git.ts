// Git writes into the person's own repository: new objects and branches under rakazo/.
// Their HEAD, index, working tree and other refs are never written.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { DevTaskCandidate } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { execGit } from "./workspace-git.js";
import { safeGitArgs, safeGitEnv } from "./workspace-security.js";

const execFileAsync = promisify(execFile);

const BRANCH_NAMESPACE = "refs/heads/rakazo";
const MAX_BLOB_BYTES = 64 * 1024 * 1024;

/** The reserved domain keeps an email address out of history; the bot's name still goes in. */
function acceptedCommitIdentity(botName: string): { name: string; email: string } {
  // Stricter than Git, which refuses a name that is empty or only spaces, angle brackets and such.
  const name = /[\p{L}\p{N}]/u.test(botName) ? botName : "Rakazo agent";
  return { name, email: "bot@rakazo.invalid" };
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

export async function buildAcceptedCommit(input: {
  repoPath: string;
  baseCommit: string;
  patchText: string;
  treeDigest: string;
  /** The tree captured from the workspace that was reviewed; null for older candidates. */
  treeId: string | null;
  title: string;
  botName: string;
  date: Date;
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
    const extraEnv = { GIT_INDEX_FILE: path.join(scratch, "index") };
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
    const date = `@${Math.floor(input.date.getTime() / 1000)} +0000`;
    const subject = input.title.replace(/\s+/g, " ").trim();
    const { stdout: commit } = await execGit(
      input.repoPath,
      [
        // The repository's own i18n.commitEncoding would otherwise change the commit.
        "-c",
        "i18n.commitEncoding=UTF-8",
        "commit-tree",
        "--no-gpg-sign",
        tree,
        "-p",
        input.baseCommit,
        "-m",
        subject,
      ],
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

function assertAcceptedBranchName(ref: string): void {
  if (!ref.startsWith(`${BRANCH_NAMESPACE}/`)) {
    throw new Error(`Accept only writes branches under rakazo/, not "${ref}".`);
  }
}

/**
 * The one branch a candidate owns: the task title at its first accept and a token of its id. Two
 * candidates whose tokens clash get one name; the second is refused as another change's branch.
 */
export function acceptedBranchName(titleSlug: string, candidateId: string): string {
  const token = createHash("sha256").update(candidateId).digest("hex").slice(0, 8);
  return `${BRANCH_NAMESPACE}/${titleSlug.replace(/-+$/, "") || "task"}-${token}`;
}

export async function isAcceptedCommitIntact(input: {
  repoPath: string;
  commit: string;
  treeId: string | null;
  baseCommit: string;
}): Promise<boolean> {
  let text: string;
  try {
    text = (await execGit(input.repoPath, ["cat-file", "commit", input.commit])).stdout;
  } catch (error) {
    if (gitRefused(error)) return false;
    throw error;
  }
  const header = text.slice(0, text.indexOf("\n\n")).split("\n");
  const parents = header.filter((line) => line.startsWith("parent "));
  return (
    header[0] === `tree ${input.treeId}` &&
    parents.length === 1 &&
    parents[0] === `parent ${input.baseCommit}`
  );
}

function acceptReceipt(candidateId: string): string {
  return `rakazo: accepted candidate ${candidateId}`;
}

function gitRefused(error: unknown): boolean {
  return typeof (error as { code?: unknown }).code === "number";
}

async function gitSucceeds(repoPath: string, args: string[]): Promise<boolean> {
  try {
    await execGit(repoPath, args);
    return true;
  } catch (error) {
    if (gitRefused(error)) return false;
    throw error;
  }
}

export type Branches = Array<{ name: string; commit: string; symbolic: boolean }>;

/** Every branch, packed ones included. Broken and dangling refs are not listed. */
export async function readBranches(repoPath: string): Promise<Branches> {
  const { stdout } = await execGit(repoPath, [
    "for-each-ref",
    "--format=%(refname)%00%(objectname)%00%(symref)",
    "refs/heads",
  ]);
  return stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [name, commit, symref] = line.split("\0");
      return { name: name!, commit: commit!, symbolic: Boolean(symref) };
    });
}

/** Whether anything, a dangling symbolic ref included, sits at exactly this name. */
async function refExists(repoPath: string, ref: string): Promise<boolean> {
  return (
    (await gitSucceeds(repoPath, ["symbolic-ref", "-q", ref])) ||
    (await gitSucceeds(repoPath, ["rev-parse", "--verify", "-q", ref]))
  );
}

/**
 * A ref name as a case-insensitive, normalization-insensitive file system might see it, erring
 * towards a match: two names that fold alike could be the same file on some machine.
 */
function foldRefName(name: string): string {
  return name
    .normalize("NFKC")
    .replace(/[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g, "")
    .toUpperCase()
    .toLowerCase()
    .normalize("NFKC")
    .split("/")
    .map((part) => part.replace(/\.+$/, ""))
    .join("/");
}

function refNamesCollide(a: string, b: string): boolean {
  const [x, y] = [foldRefName(a), foldRefName(b)];
  return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
}

/** Branches some checkout has as HEAD, unborn ones included. */
async function checkedOutBranches(repoPath: string): Promise<string[]> {
  const { stdout } = await execGit(repoPath, ["worktree", "list", "--porcelain", "-z"]);
  return stdout
    .split("\0")
    .filter((line) => line.startsWith("branch "))
    .map((line) => line.slice("branch ".length));
}

function ifPresent<T>(read: () => T): T | null {
  try {
    return read();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

// Any rebase or bisect in any checkout counts, whatever branch it names: a rebase can hold
// branches it will update in state this code does not read, such as --update-refs.
async function rebaseOrBisectInProgress(repoPath: string): Promise<boolean> {
  const { stdout } = await execGit(repoPath, [
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ]);
  const commonDir = stdout.trim();
  const linked = path.join(commonDir, "worktrees");
  const adminDirs = [
    commonDir,
    ...(ifPresent(() => readdirSync(linked)) ?? []).map((id) => path.join(linked, id)),
  ];
  return adminDirs.some((dir) =>
    ["rebase-merge", "rebase-apply", "BISECT_START"].some(
      (name) => ifPresent(() => lstatSync(path.join(dir, name))) !== null,
    ),
  );
}

/**
 * What the candidate's name holds, judged first by its oldest log entry, where accept writes its
 * receipt. "present": a direct ref at `commit` whose only entry is this candidate's receipt,
 * creating it. "foreign": another candidate's receipt. "unproven": no receipt, at `commit`.
 * "moved": anything else listed. "gone": not listed. The log is taken as the repository keeps it.
 */
export async function readAcceptedBranch(input: {
  repoPath: string;
  branches: Branches;
  ref: string;
  commit: string;
  candidateId: string;
}): Promise<NonNullable<DevTaskCandidate["acceptedRefState"]> | "foreign"> {
  const { repoPath, ref, commit } = input;
  const found = input.branches.find((branch) => branch.name === ref);
  if (!found) return "gone";
  const { stdout } = await execGit(repoPath, ["reflog", "show", "--format=%H%x00%gs", ref, "--"]);
  const entries = stdout.split("\n").filter(Boolean);
  const oldest = entries.at(-1)?.split("\0")[1] ?? "";
  const atCommit = !found.symbolic && found.commit === commit;
  if (!oldest.startsWith(acceptReceipt(""))) return atCommit ? "unproven" : "moved";
  if (oldest !== acceptReceipt(input.candidateId)) return "foreign";
  if (!atCommit || entries.length !== 1 || entries[0] !== `${commit}\0${oldest}`) return "moved";
  // Past the oldest entry Git answers with that entry's old value, unless it created the ref.
  return (await gitSucceeds(repoPath, ["rev-parse", "--verify", "-q", `${ref}@{1}`]))
    ? "moved"
    : "present";
}

/** Refuses when a name this one could share a file with, or a checkout of it, is in the way. */
async function assertNameFree(repoPath: string, branches: Branches, ref: string): Promise<void> {
  const blocking =
    [...branches.map((branch) => branch.name), ...(await checkedOutBranches(repoPath))].find(
      (name) => refNamesCollide(name, ref),
    ) ?? ((await refExists(repoPath, ref)) ? ref : null);
  if (!blocking) return;
  throw new ClientError(
    "CONFLICT",
    foldRefName(blocking) === foldRefName(BRANCH_NAMESPACE)
      ? 'A branch named "rakazo" stops new rakazo/ branches. Rename it, then accept again.'
      : `Branch "${blocking.replace("refs/heads/", "")}" is in the way of this change's branch, so nothing was accepted. Rename it, then accept again.`,
  );
}

async function createBranch(input: {
  repoPath: string;
  ref: string;
  commit: string;
  candidateId: string;
  botName: string;
}): Promise<boolean> {
  assertAcceptedBranchName(input.ref);
  // The reflog records a committer, which would otherwise be guessed from the machine.
  const identity = acceptedCommitIdentity(input.botName);
  const extraEnv = {
    GIT_COMMITTER_NAME: identity.name,
    GIT_COMMITTER_EMAIL: identity.email,
  };
  await execGit(input.repoPath, ["check-ref-format", input.ref]);
  const absent = "0".repeat(input.commit.length);
  try {
    await execGit(
      input.repoPath,
      [
        "update-ref",
        "--no-deref",
        "--create-reflog",
        "-m",
        acceptReceipt(input.candidateId),
        input.ref,
        input.commit,
        absent,
      ],
      { extraEnv },
    );
    return true;
  } catch (error) {
    if (gitRefused(error)) return false;
    throw error;
  }
}

/** Creates the branch when its name is free, else nothing; says what the name holds after. */
export async function placeAcceptedBranch(input: {
  repoPath: string;
  branches: Branches;
  ref: string;
  commit: string;
  candidateId: string;
  botName: string;
  signal?: AbortSignal;
}): Promise<"present" | "moved" | "unproven"> {
  let state = await readAcceptedBranch(input);
  if (state === "gone") {
    await assertNameFree(input.repoPath, input.branches, input.ref);
    input.signal?.throwIfAborted();
    if (await createBranch(input)) return "present";
    state = await readAcceptedBranch({ ...input, branches: await readBranches(input.repoPath) });
  }
  if (state === "gone" || state === "foreign") {
    throw new ClientError(
      "CONFLICT",
      `Branch "${input.ref.replace("refs/heads/", "")}" ${state === "gone" ? "could not be created" : "was made for another change"}, so nothing was accepted. Rename whatever holds that name, then accept again.`,
    );
  }
  return state;
}

export async function deleteAcceptedBranch(input: {
  repoPath: string;
  ref: string;
  commit: string;
  candidateId: string;
}): Promise<void> {
  assertAcceptedBranchName(input.ref);
  const branch = input.ref.replace("refs/heads/", "");
  const moved = () =>
    new ClientError(
      "CONFLICT",
      `Branch "${branch}" has moved since it was accepted, so it was left in place. Delete it yourself if you no longer want it, then undo again.`,
    );
  const read = async () =>
    readAcceptedBranch({ ...input, branches: await readBranches(input.repoPath) });
  const state = await read();
  if (state === "gone" || state === "foreign") return;
  if (state === "moved") throw moved();
  if (state === "unproven") {
    throw new ClientError(
      "CONFLICT",
      `Rakazo cannot prove it made branch "${branch}", so it will not delete it. If you no longer want it, run: git branch -D ${branch}`,
    );
  }

  // A checkout or a rebase could still start between this look and the delete.
  const checkedOut = await checkedOutBranches(input.repoPath);
  if (
    checkedOut.some((name) => refNamesCollide(name, input.ref)) ||
    (await rebaseOrBisectInProgress(input.repoPath))
  ) {
    throw new ClientError(
      "CONFLICT",
      `Branch "${branch}" is checked out, or a rebase or bisect is in progress in this repository, so it was left in place. Switch to another branch or finish the rebase or bisect, then undo again. To delete it yourself, run: git branch -D ${branch}`,
    );
  }
  try {
    await execGit(input.repoPath, ["update-ref", "--no-deref", "-d", input.ref, input.commit]);
  } catch (error) {
    if ((await read()) === "gone") return;
    if (gitRefused(error)) throw moved();
    throw error;
  }
}
