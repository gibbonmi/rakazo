// Git writes into the person's own repository: new objects and branches under rakazo/.
// Their HEAD, index, working tree and other refs are never written.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { ClientError } from "@rakazo/core";
import { execGit } from "./workspace-git.js";
import { safeGitArgs, safeGitEnv } from "./workspace-security.js";

const execFileAsync = promisify(execFile);

const BRANCH_NAMESPACE = "refs/heads/rakazo";
export const ACCEPTED_BRANCH_PREFIX = `${BRANCH_NAMESPACE}/`;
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
 * Dated `date`, the time of acceptance, so each acceptance makes a commit of its own.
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
  if (!ref.startsWith(ACCEPTED_BRANCH_PREFIX)) {
    throw new Error(`Accept only writes branches under rakazo/, not "${ref}".`);
  }
}

/** Whether `commit` is still there as a commit of exactly `treeId` on `baseCommit` alone. */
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

/** The reflog message an accepted branch is created with, naming the candidate it holds. */
export function acceptReceipt(candidateId: string): string {
  return `rakazo: accepted candidate ${candidateId}`;
}

/** Whether Git refused (it exited with a status) rather than failed to run. */
function gitRefused(error: unknown): boolean {
  return typeof (error as { code?: unknown }).code === "number";
}

/** Runs a Git query whose refusal means "no"; any other failure is reported. */
async function gitSucceeds(repoPath: string, args: string[]): Promise<boolean> {
  try {
    await execGit(repoPath, args);
    return true;
  } catch (error) {
    if (gitRefused(error)) return false;
    throw error;
  }
}

/** Every branch, packed ones included. Broken and dangling refs are not listed. */
async function readBranches(repoPath: string) {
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

/** Whether two ref names could be the same file, or one a folder holding the other. */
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

/** `read()`'s result, or null when the path is not there. */
function ifPresent<T>(read: () => T): T | null {
  try {
    return read();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

/** A small regular file's text; a link, a pipe or anything large is not read. */
function readSmallFile(filePath: string): string | null {
  return ifPresent(() => {
    const flags = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK;
    const fd = openSync(filePath, flags);
    try {
      const stat = fstatSync(fd);
      return stat.isFile() && stat.size <= 4096 ? readFileSync(fd, "utf8") : null;
    } finally {
      closeSync(fd);
    }
  });
}

/** Branches a checkout has as HEAD or is rebasing or bisecting: those `git branch -d` keeps. */
async function branchesInUse(repoPath: string): Promise<string[]> {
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
  const named = adminDirs.flatMap((dir) =>
    ["rebase-merge/head-name", "rebase-apply/head-name", "BISECT_START"].flatMap((file) => {
      const value = readSmallFile(path.join(dir, file))?.trim();
      if (!value) return [];
      return [value.startsWith("refs/") ? value : `refs/heads/${value}`];
    }),
  );
  return [...(await checkedOutBranches(repoPath)), ...named];
}

/** The first of `names` that no branch or checkout, whatever its case, could be confused with. */
async function firstFreeBranchName(repoPath: string, names: string[]): Promise<string | null> {
  const taken = [
    ...(await readBranches(repoPath)).map((branch) => branch.name),
    ...(await checkedOutBranches(repoPath)),
  ];
  for (const name of names) {
    if (taken.some((other) => refNamesCollide(other, name))) continue;
    if (await refExists(repoPath, name)) continue;
    return name;
  }
  return null;
}

type AcceptedBranchState = "ours" | "gone" | "moved" | "unproven";

/**
 * Whether `ref` is the branch accepting this candidate made: a direct ref at `commit` whose
 * reflog holds one entry, its creation at `commit` with the candidate's receipt. Deleting a
 * branch deletes its reflog, so a branch recreated by anyone else never carries the receipt.
 */
export async function inspectAcceptedBranch(input: {
  repoPath: string;
  ref: string;
  commit: string;
  candidateId: string;
}): Promise<AcceptedBranchState> {
  const { repoPath, ref, commit } = input;
  const found = (await readBranches(repoPath)).find((branch) => branch.name === ref);
  if (!found) return (await refExists(repoPath, ref)) ? "moved" : "gone";
  if (found.symbolic || found.commit !== commit) return "moved";

  const { stdout } = await execGit(repoPath, ["reflog", "show", "--format=%H%x00%gs", ref, "--"]);
  const entries = stdout.split("\n").filter(Boolean);
  if (entries.length !== 1 || entries[0] !== `${commit}\0${acceptReceipt(input.candidateId)}`) {
    return "unproven";
  }
  // Past the oldest entry Git answers with that entry's old value, unless it created the ref.
  return (await gitSucceeds(repoPath, ["rev-parse", "--verify", "-q", `${ref}@{1}`]))
    ? "unproven"
    : "ours";
}

/** What the repository holds now for an accepted branch, as the task detail reports it. */
export async function readAcceptedRefState(input: {
  repoPath: string;
  ref: string;
  commit: string;
  candidateId: string;
}): Promise<"present" | "moved" | "gone"> {
  const state = await inspectAcceptedBranch(input);
  return state === "ours" ? "present" : state === "gone" ? "gone" : "moved";
}

/**
 * Creates `ref` at `commit` with the candidate's receipt; false if anything already sits there.
 * Never overwrites.
 */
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
    ...(await configHooksOffEnv(input.repoPath)),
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

/** The names an accepted branch may take, in order: rakazo/<slug>, then -2 up to -20. */
export function acceptedBranchNames(slug: string): string[] {
  const first = `${BRANCH_NAMESPACE}/${slug}`;
  return Array.from({ length: MAX_BRANCH_NAMES }, (_, index) =>
    index === 0 ? first : `${first}-${index + 1}`,
  );
}

async function noFreeBranchName(repoPath: string): Promise<ClientError> {
  const blocked =
    (await readBranches(repoPath)).some(
      (branch) => foldRefName(branch.name) === foldRefName(BRANCH_NAMESPACE),
    ) || (await refExists(repoPath, BRANCH_NAMESPACE));
  return new ClientError(
    "CONFLICT",
    blocked
      ? 'A branch named "rakazo" stops new rakazo/ branches. Rename it, then accept again.'
      : "Could not create a rakazo/ branch for this change. Delete or rename old rakazo/ branches, then accept again.",
  );
}

/**
 * Makes sure this acceptance's branch exists at `commit` and returns its name. Keeps `ref`, the
 * name already recorded, while that branch is provably ours or the name is still free; otherwise
 * takes the next free name from `names`, handing it to `record` before creating it.
 * Never overwrites or adopts a branch it cannot prove this candidate's accept made.
 */
export async function placeAcceptedBranch(input: {
  repoPath: string;
  names: readonly string[];
  ref: string | null;
  commit: string;
  candidateId: string;
  botName: string;
  record: (ref: string) => Promise<void>;
  signal?: AbortSignal;
}): Promise<string> {
  const tried = new Set<string>();
  let ref = input.ref;
  for (;;) {
    if (ref) {
      const state = await inspectAcceptedBranch({ ...input, ref });
      if (state === "ours") return ref;
      if (state === "gone" && (await firstFreeBranchName(input.repoPath, [ref])) === ref) {
        input.signal?.throwIfAborted();
        if (await createBranch({ ...input, ref })) return ref;
      }
      tried.add(ref);
    }
    const next = await firstFreeBranchName(
      input.repoPath,
      input.names.filter((name) => !tried.has(name)),
    );
    if (!next) throw await noFreeBranchName(input.repoPath);
    input.signal?.throwIfAborted();
    await input.record(next);
    ref = next;
  }
}

/** Deletes `ref` only while it is provably the branch this candidate's accept made and unused. */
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
  const state = await inspectAcceptedBranch(input);
  if (state === "gone") return;
  if (state === "moved") throw moved();
  if (state === "unproven") {
    throw new ClientError(
      "CONFLICT",
      `Rakazo cannot prove it made branch "${branch}", so it will not delete it. If you no longer want it, run: git branch -D ${branch}`,
    );
  }

  // Between this look and the delete a checkout could still start using it, as with git branch -d.
  const users = await branchesInUse(input.repoPath);
  if (users.some((user) => refNamesCollide(user, input.ref))) {
    throw new ClientError(
      "CONFLICT",
      `Branch "${branch}" is checked out, or a rebase or bisect is using it. Switch that checkout to another branch or finish the rebase or bisect, then undo again.`,
    );
  }
  try {
    await execGit(input.repoPath, ["update-ref", "--no-deref", "-d", input.ref, input.commit], {
      extraEnv: await configHooksOffEnv(input.repoPath),
    });
  } catch (error) {
    if ((await inspectAcceptedBranch(input)) === "gone") return;
    if (gitRefused(error)) throw moved();
    throw error;
  }
}
